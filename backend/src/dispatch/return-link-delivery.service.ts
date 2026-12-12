import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { BillingService } from '../billing/billing.service';
import { LiveTrackingLinkService } from './live-tracking-link.service';
import { deliveryAnchor, isWithinReturnWindow, RETURN_WINDOW_DAYS } from '../returns/return-window';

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
  ) {}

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
      const sent = await this.email.send({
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
      });
      return sent === true ? { url, sent: true } : { url, sent: false, reason: 'send-failed' };
    } catch (err: any) {
      this.logger.warn(`Reissued return link not emailed: ${err?.message ?? err}`);
      return { url, sent: false, reason: 'send-failed' };
    }
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c]);
}
