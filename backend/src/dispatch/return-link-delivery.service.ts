import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { BillingService } from '../billing/billing.service';
import { LiveTrackingLinkService } from './live-tracking-link.service';
import { AuditService } from '../audit/audit.service';
import { deliveryAnchor, isWithinReturnWindow, RETURN_WINDOW_DAYS } from '../returns/return-window';

/**
 * How long a staff reissue waits for the mail provider. The provider calls have no timeout of
 * their own, so an unbounded wait would hold the staff response, and the URL with it, hostage to
 * a stalled send. After this, staff get the link with send-failed, and can copy it.
 */
export const REISSUE_EMAIL_DEADLINE_MS = 10_000;

/**
 * Waits for work up to `ms`. The rejection handler is attached before the race, so a send that
 * fails after the deadline is handled here rather than surfacing as an unhandled rejection.
 */
async function settleWithin<T>(work: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  const settled = work.then((value) => ({ done: true as const, value }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ done: false }>((resolve) => {
    timer = setTimeout(() => resolve({ done: false }), ms);
  });
  try {
    return await Promise.race([settled, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why a reissued link was not emailed. The URL is still returned to staff in every case,
 * so a parcel can be handed over by hand when the email cannot go.
 */
export type ReturnLinkNotSentReason =
  | 'not-delivered'
  | 'no-delivery-time'
  | 'outside-window'
  | 'returns-not-enabled'
  | 'no-recipient-email'
  | 'send-failed';

export type ReissuedReturnLink =
  | { url: string; sent: true }
  | { url: string; sent: false; reason: ReturnLinkNotSentReason };

/**
 * Staff reissue of a return link (decision 2026-11-08, option C): the link is minted through the
 * same path as before, so nothing already with a customer is rotated, and it is emailed to the
 * recipient on file when a return is possible. Previously the route returned the URL and sent
 * nothing, and the return QR said a link had been sent with the order.
 */
@Injectable()
export class ReturnLinkDeliveryService {
  private readonly logger = new Logger(ReturnLinkDeliveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly email: EmailService,
    private readonly billing: BillingService,
    private readonly links: LiveTrackingLinkService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Revokes the parcel's return link, then issues and sends a replacement. Every link already out
   * stops resolving at once, including one that leaked. Revoking is not gated by the returns
   * entitlement or the window: killing a link must always work. The reissue step reports why no
   * replacement went out. Each revoke is audited, with no token in the record.
   */
  async revokeAndReissue(
    actor: { id: string; email: string },
    companyId: string,
    waybillId: string,
  ): Promise<(ReissuedReturnLink & { revoked: boolean }) | null> {
    const outcome = await this.links.rotateReturnToken(companyId, waybillId);
    if (outcome === 'not-found') return null;
    if (outcome === 'raced') {
      throw new ConflictException('This return link was changed a moment ago. Try again.');
    }
    await this.audit.record({
      action: 'return_link.revoked',
      actorType: 'tenant',
      actorId: actor.id,
      actorEmail: actor.email,
      targetType: 'waybill',
      targetId: waybillId,
      metadata: { companyId, previouslyIssued: outcome === 'rotated' },
    });
    const reissued = await this.reissue(companyId, waybillId);
    if (!reissued) return null;
    return { ...reissued, revoked: outcome === 'rotated' };
  }

  async reissue(companyId: string, waybillId: string): Promise<ReissuedReturnLink | null> {
    const link = await this.links.returnLinkFor(companyId, waybillId);
    if (!link) return null;
    const url = link.url;

    // Read inside the caller's tenant. The waybill belongs to the caller, or it is not found.
    const waybill = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: {
          trackingNumber: true,
          status: true,
          recipientName: true,
          recipientEmail: true,
          podDeliveredAt: true,
          company: { select: { name: true, brandName: true } },
        },
      }),
    );
    if (!waybill) return null;

    if (waybill.status !== 'DELIVERED') return { url, sent: false, reason: 'not-delivered' };
    // The window starts at the proof-of-delivery time, or at the first DELIVERED scan when the
    // proof of delivery is missing. Neither present means the window cannot be measured.
    const deliveredScan = waybill.podDeliveredAt
      ? null
      : await this.prisma.withTenant(companyId, (tx) =>
          tx.trackingEvent.findFirst({
            where: { waybillId, companyId, event: 'DELIVERED' },
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
          }),
        );
    const anchor = deliveryAnchor(waybill.podDeliveredAt, deliveredScan?.createdAt);
    if (!anchor) return { url, sent: false, reason: 'no-delivery-time' };
    if (!isWithinReturnWindow(anchor)) return { url, sent: false, reason: 'outside-window' };
    if (!(await this.billing.hasFeature(companyId, 'returns'))) {
      return { url, sent: false, reason: 'returns-not-enabled' };
    }
    if (!waybill.recipientEmail) return { url, sent: false, reason: 'no-recipient-email' };

    const company = waybill.company.brandName || waybill.company.name;
    const first = (waybill.recipientName || 'there').split(/\s+/)[0];
    try {
      // sensitive: the link is a capability, so the body stays out of the logs.
      const attempt = await settleWithin(this.email.send({
        to: waybill.recipientEmail,
        sensitive: true,
        subject: `Start a return for parcel ${waybill.trackingNumber}`,
        text:
          `Hi ${first}, you can start a return for parcel ${waybill.trackingNumber} from ${company} ` +
          `within ${RETURN_WINDOW_DAYS} days of delivery: ${url}\n\nThe link works only during that time.`,
        html:
          `<p>Hi ${escapeHtml(first)},</p>` +
          `<p>You can start a return for parcel <strong>${escapeHtml(waybill.trackingNumber)}</strong> from ${escapeHtml(company)} ` +
          `within ${RETURN_WINDOW_DAYS} days of delivery.</p>` +
          `<p><a href="${url}">Start a return</a></p>` +
          `<p style="color:#64748b;font-size:12px">The link works only during that time.</p>`,
      }), REISSUE_EMAIL_DEADLINE_MS);
      if (!attempt.done) {
        // The provider may still deliver it. That is harmless: same token, nothing new granted. The
        // emailed marker is not written, so the automatic send can repeat it later.
        this.logger.warn('Reissued return link email passed its deadline; staff were given the link');
        return { url, sent: false, reason: 'send-failed' };
      }
      if (attempt.value !== true) return { url, sent: false, reason: 'send-failed' };
      await this.recordEmailed(companyId, waybillId, link.token);
      return { url, sent: true };
    } catch (err: any) {
      this.logger.warn(`Reissued return link not emailed: ${err?.message ?? err}`);
      return { url, sent: false, reason: 'send-failed' };
    }
  }

  /**
   * Marks the link as emailed, so the automatic delivery send does not send it again. A staff reissue
   * is a deliberate resend and is not gated by this marker. A failed write after an accepted send is
   * logged and left at that: the email went, and the reissue result already says so.
   */
  private async recordEmailed(companyId: string, waybillId: string, sentToken: string): Promise<void> {
    try {
      await this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.updateMany({
          // Only the token that was emailed. A revoke during the send has replaced it, and that link is not marked sent.
          where: { id: waybillId, companyId, returnToken: sentToken },
          data: { returnLinkEmailedAt: new Date(), returnLinkClaimedUntil: null },
        }),
      );
    } catch (err: any) {
      this.logger.warn(`Reissued return link sent but not recorded: ${err?.message ?? err}`);
    }
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c]);
}
