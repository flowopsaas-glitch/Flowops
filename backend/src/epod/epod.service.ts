import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../webhooks/outbox.service';
import { CaptureEpodDto, VerifyEpodDto, DisputeEpodDto } from './dto/epod.dto';
import {
  getTransitionMode,
  guardTransition,
  illegalTransitionMessage,
  isLegalTransition,
} from '../waybills/waybill-status.machine';
import {
  findShipmentRows,
  LIVE_SHIPMENT_STATUSES,
  pickCurrentShipment,
  assertSingleLiveTrip,
  pickLiveShipment,
} from '../shipments/shipment-custody';

/**
 * Is this a URL a customer can safely be shown?
 *
 * Only absolute http(s) is accepted. Refused deliberately:
 *   `javascript:` — executes in the tracking page's origin
 *   `data:`       — bypasses the size/type checks the upload path enforces, and
 *                   can carry SVG with script in it
 *   `//host/path` — protocol-relative, resolves against whatever origin renders
 *                   it, which is not the one the operator thinks
 *
 * Exported so the rule can be asserted directly, and so a future caller writes
 * the check rather than re-deriving it.
 */
export function validatePodUrl(value: unknown, field: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new BadRequestException(`${field} must be a non-empty URL string`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new BadRequestException(`${field} must be an absolute URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BadRequestException(`${field} must be an http(s) URL`);
  }
  if (parsed.username || parsed.password) {
    throw new BadRequestException(`${field} must not embed credentials`);
  }
}


/**
 * Actor context for an ePOD capture. Carries who is capturing so we can enforce
 * proper chain of custody: the parcel is delivered by the DRIVER it was assigned
 * to, and ops staff (admins/managers/dispatch) may capture on a driver's behalf.
 */
export interface EpodActor {
  userId?: string;
  /**
   * The authenticated DRIVER id, when the caller is the driver portal (the
   * driver token's subject). DriverAuthGuard has already verified this id
   * against the driver's session, so it is trusted here — but it must still
   * match the driver the parcel was dispatched to.
   */
  driverId?: string;
  role?: string;
}

/** Roles allowed to capture a POD on behalf of a driver (back-office / ops). */
const OPS_CAPTURE_ROLES = new Set(['ADMIN', 'COMPANY_ADMIN', 'MANAGER', 'DISPATCH']);

/** Waybill states from which a delivery may legitimately be completed. */
const CAPTURABLE_WAYBILL_STATUSES = ['OUT_FOR_DELIVERY', 'AT_DESTINATION_HUB', 'FAILED_DELIVERY'];

/**
 * ELECTRONIC PROOF OF DELIVERY — one capture, one delivery, one transaction.
 *
 * The previous implementation:
 *   - wrote the ElectronicPod row, the waybill status and the shipment status in
 *     three separate statements, so a failure between them left an ePOD with no
 *     delivery (or a delivery with no evidence);
 *   - never checked for an existing POD, so a retried/double-submitted capture
 *     created a second record and re-ran the delivery side effects.
 *
 * Now:
 *   - custody is checked (tenant + the driver the parcel is assigned to);
 *   - the lifecycle transition is validated before any write;
 *   - the waybill is claimed with a compare-and-set on `podDeliveredAt: null`,
 *     which is what makes a second concurrent capture impossible (Postgres
 *     locks the row; the loser sees count === 0 and gets a 409);
 *   - POD evidence, waybill delivery, shipment delivery and the tracking event
 *     are written in the SAME transaction, so evidence and state can never
 *     disagree.
 */
@Injectable()
export class EpodService {
  private readonly logger = new Logger(EpodService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  async capture(companyId: string, dto: CaptureEpodDto, actor: EpodActor = {}) {
    if (!dto?.waybillId) throw new BadRequestException('waybillId is required');

    // The POD mirror fields are written from the request and read back by the
    // PUBLIC tracking endpoint, which needs no authentication to reach. A
    // `javascript:` or `data:` value here is stored-XSS material on a customer's
    // own receipt, so the shape is checked before it reaches the row.
    if (dto.signatureUrl != null) validatePodUrl(dto.signatureUrl, 'signatureUrl');
    if (dto.photoUrls != null) {
      if (!Array.isArray(dto.photoUrls)) throw new BadRequestException('photoUrls must be an array');
      dto.photoUrls.forEach((url, i) => validatePodUrl(url, `photoUrls[${i}]`));
    }

    // Load the waybill WITH its assigned shipment/driver so we can enforce the
    // real logistics procedure (correct lifecycle + assigned-driver custody).
    const waybill = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({
        where: { id: dto.waybillId, companyId },
        include: {
          // All shipments, newest first: the CURRENT one is chosen below (newest
          // live, else newest overall), the same rule every other writer uses.
          shipments: {
            select: { id: true, driverId: true, status: true, createdAt: true },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          },
        },
      }));
    if (!waybill) throw new NotFoundException('Waybill not found');

    // ── Idempotency / duplicate capture ─────────────────────────────────────
    if (waybill.podDeliveredAt || waybill.status === 'DELIVERED') {
      throw new ConflictException('An ePOD has already been captured for this waybill');
    }
    const existingPod = await this.prisma.withTenant(companyId, (tx) =>
      tx.electronicPod.findFirst({
        where: { waybillId: dto.waybillId, companyId },
        select: { id: true, status: true },
      }));
    if (existingPod) {
      throw new ConflictException(
        `An ePOD (${existingPod.id}, ${existingPod.status}) already exists for this waybill`,
      );
    }

    // ── Chain of custody: who is allowed to capture this POD ────────────────
    // The shipment is compared by identity as well as by driver. A reattempt can
    // hand the parcel back to the SAME driver on a new shipment. A driver-only
    // check would then pass, and this proof would be written to the new trip.
    // Custody is the LIVE holder only. A history-only shipment (delivered or failed)
    // holds nothing: after a failed attempt the parcel has no holder until it is
    // reattempted, so a capture against that trip is refused for drivers, and a
    // capture by operations must not rewrite it.
    const shipmentRows = ((waybill as any).shipments ?? []) as Array<{
      id: string; driverId: string | null; status: string; createdAt: Date | string | null;
    }>;
    const liveHolder = pickLiveShipment(shipmentRows as any);
    const liveHolderId = liveHolder?.id ?? null;
    const liveHolderDriverId = liveHolder?.driverId ?? null;
    // Attribution only, for an ops capture with no driver named: the newest trip, even if it is history.
    const attributionSnapshot = pickCurrentShipment(shipmentRows as any);
    const assignedDriverId = liveHolderDriverId ?? attributionSnapshot?.driverId ?? null;
    const isOps = actor.role ? OPS_CAPTURE_ROLES.has(String(actor.role).toUpperCase()) : false;

    let callerDriverId: string | null = null;
    if (actor.driverId) {
      // Driver-portal caller: confirm the id really is a driver in this tenant.
      const driver = await this.prisma.withTenant(companyId, (tx) =>
        tx.driver.findFirst({ where: { id: actor.driverId, companyId }, select: { id: true } }));
      callerDriverId = driver?.id ?? null;
    } else if (actor.userId) {
      const driver = await this.prisma.withTenant(companyId, (tx) =>
        tx.driver.findFirst({ where: { userId: actor.userId, companyId }, select: { id: true } }));
      callerDriverId = driver?.id ?? null;
    }

    if (!isOps) {
      // Non-ops caller must be the assigned driver of this waybill.
      if (!callerDriverId || !liveHolderDriverId || callerDriverId !== liveHolderDriverId) {
        throw new ForbiddenException(
          'Only the driver assigned to this delivery (or an operations manager) may capture its proof of delivery.',
        );
      }
      // The proof must name the trip it was captured on. A reattempt can give the parcel
      // back to the same driver on a new shipment, so a proof from the old trip is refused.
      // Identity, not the device clock, is the check.
      if (!dto.shipmentId) {
        throw new BadRequestException('shipmentId is required: name the trip the proof was captured on');
      }
    }

    // A named trip must be the LIVE holder for every caller. The operations role may omit the
    // trip, but a named trip that is not the holder (a failed trip, or the old trip after a
    // reattempt) must not take the proof. The locked recheck below cannot catch it: both reads
    // see the same newer holder, so it would pass.
    if (dto.shipmentId && dto.shipmentId !== liveHolderId) {
      throw new ConflictException(
        'This parcel moved to a new trip while this proof was being captured. Reload and capture again.',
      );
    }

    // ── Lifecycle: a parcel can only be delivered from a valid prior state ──
    if (!CAPTURABLE_WAYBILL_STATUSES.includes(waybill.status)) {
      throw new BadRequestException(
        `Waybill ${waybill.trackingNumber} is ${waybill.status}; a POD can only be captured for ${CAPTURABLE_WAYBILL_STATUSES.join('/')}.`,
      );
    }
    const transitionCtx = {
      waybillId: waybill.id,
      trackingNumber: (waybill as any).trackingNumber,
      actor: actor.driverId ?? actor.userId ?? 'epod',
    };
    // Audit the ATTEMPT before refusing it. In strict mode (the default) the
    // refusal happens before any write, so this audit row is the only evidence
    // that someone tried to complete a parcel that never went out for delivery
    // — exactly the case a settlement dispute turns on.
    if (!isLegalTransition(waybill.status, 'DELIVERED')) {
      await this.audit.record({
        action: 'waybill.transition_rejected',
        actorType: 'tenant',
        actorId: actor.driverId ?? actor.userId ?? null,
        targetType: 'waybill',
        targetId: waybill.id,
        targetName: (waybill as any).trackingNumber ?? null,
        metadata: {
          companyId,
          from: waybill.status,
          attempted: 'DELIVERED',
          reason: 'illegal_transition',
          source: 'epod.capture',
          enforcement: getTransitionMode(),
          detail: illegalTransitionMessage(waybill.status, 'DELIVERED', transitionCtx),
        },
      });
    }
    guardTransition(waybill.status, 'DELIVERED', transitionCtx, (msg) => {
      throw new BadRequestException(msg);
    });

    // Attribute the capture to the assigned driver when the client didn't send
    // one (or sent a mismatching id) — never trust a client-supplied driverId
    // for a non-ops caller.
    const attributedDriverId = isOps
      ? (dto.driverId ?? assignedDriverId ?? null)
      : (callerDriverId ?? assignedDriverId ?? null);

    // An ops capture on behalf of a driver must name a driver in this tenant.
    if (isOps && dto.driverId) {
      const named = await this.prisma.withTenant(companyId, (tx) =>
        tx.driver.findFirst({ where: { id: dto.driverId, companyId }, select: { id: true } }));
      if (!named) throw new BadRequestException('driverId does not belong to this company');
    }

    const deliveredAt = new Date();

    const result = await this.prisma.withTenant(companyId, async (tx) => {
      // Compare-and-set: the delivery claim. Two concurrent captures cannot both
      // match `podDeliveredAt: null` — the row lock serialises them.
      const claim = await tx.waybill.updateMany({
        where: {
          id: dto.waybillId,
          companyId,
          podDeliveredAt: null,
          status: { in: CAPTURABLE_WAYBILL_STATUSES as any },
        },
        data: { status: 'DELIVERED', podDeliveredAt: deliveredAt },
      });
      if (claim.count === 0) {
        throw new ConflictException('This waybill was already marked delivered by another capture');
      }

      // Re-check custody under the row lock the claim above just took. The
      // holder read earlier, outside this transaction, may be stale: a
      // reassignment in between would record this POD against a driver who
      // no longer holds the parcel. assignDriver takes the same lock first.
      const rowsNow = await findShipmentRows(tx, dto.waybillId, companyId);
      const holderNowRow = pickLiveShipment(rowsNow);
      if ((holderNowRow?.id ?? null) !== liveHolderId || (holderNowRow?.driverId ?? null) !== liveHolderDriverId) {
        throw new ConflictException(
          'The delivery was reassigned while this proof of delivery was being captured. Reload and capture again.',
        );
      }
      // With no LIVE holder, the proof is attributed to the newest trip (attributedDriverId). That
      // trip is re-read under the lock too. A reattempt that starts and fails in between, by another
      // driver, changes the attribution without changing the holder. Refuse rather than name the old driver.
      const attributionNow = pickCurrentShipment(rowsNow);
      if (
        (attributionNow?.id ?? null) !== (attributionSnapshot?.id ?? null) ||
        (attributionNow?.driverId ?? null) !== (attributionSnapshot?.driverId ?? null)
      ) {
        throw new ConflictException(
          'The delivery was reassigned while this proof of delivery was being captured. Reload and capture again.',
        );
      }
      // A second LIVE trip would be completed by the status write below, with no proof of its own.
      // Refused, as recordDelivery refuses it. Nothing is closed.
      await assertSingleLiveTrip(tx, dto.waybillId, companyId);

      // 1. POD evidence.
      const epod = await tx.electronicPod.create({
        data: {
          companyId,
          waybillId: dto.waybillId,
          driverId: attributedDriverId ?? undefined,
          status: 'CAPTURED',
          signatureUrl: dto.signatureUrl,
          photoUrls: dto.photoUrls || [],
          recipientName: dto.recipientName,
          recipientId: dto.recipientId,
          notes: dto.notes,
          geoLat: dto.geoLat,
          geoLng: dto.geoLng,
          capturedAt: deliveredAt,
        },
      });

      // 1b. The lifecycle event — integrators learn about the proof with the proof.
      await this.outbox.enqueue(tx, companyId, 'epod.captured', {
        epodId: epod.id, waybillId: dto.waybillId,
        driverId: attributedDriverId ?? null, capturedAt: deliveredAt.toISOString(),
      });

      // 2. The waybill's POD mirror fields (kept for the existing UI/reports).
      const updated = await tx.waybill.update({
        where: { id: dto.waybillId },
        data: {
          // `signatureUrl` and `photoUrls` arrive from the client and are read
          // back by the PUBLIC tracking endpoint, which needs no authentication.
          // An unvalidated value there is stored-XSS material at best and a
          // phishing link on a customer's receipt at worst, so it is checked
          // before it touches the row rather than when it is rendered.
          podSignatureUrl: dto.signatureUrl ?? undefined,
          podImageUrl: dto.photoUrls?.[0] ?? undefined,
          podRecipient: dto.recipientName ?? undefined,
        },
      });

      // 3. The LIVE holder is the one delivered; the dispatch board reads it.
      //    Every other shipment is history and is never rewritten: a FAILED or
      //    DELIVERED trip stays as it was. The re-check above has just confirmed
      //    this is still the holder, under the lock the claim took.
      if (liveHolderId) {
        await tx.shipment.updateMany({
          where: { id: liveHolderId, companyId, status: { in: [...LIVE_SHIPMENT_STATUSES] } },
          data: { status: 'DELIVERED', deliveredAt },
        });
      }

      // 4. Tracking event — the customer-visible timeline.
      await tx.trackingEvent.create({
        data: {
          waybillId: dto.waybillId,
          companyId,
          event: 'DELIVERED',
          status: 'DELIVERED',
          description: `Parcel delivered to ${dto.recipientName ?? 'recipient'}. ePOD ${epod.id} captured.`,
          location: dto.notes ?? null,
          actorType: isOps ? 'DISPATCH' : 'DRIVER',
          actorId: attributedDriverId ?? undefined,
          metadata: { epodId: epod.id, capturedBy: actor.userId ?? actor.driverId ?? null },
        },
      });

      return { epod, waybill: updated };
    });

    this.logger.log(
      `ePOD ${result.epod.id} captured for ${waybill.trackingNumber} by ${
        isOps ? `ops:${actor.userId ?? 'unknown'}` : `driver:${attributedDriverId}`
      }`,
    );

    return result.epod;
  }

  async findAll(companyId: string, query?: { status?: string; waybillId?: string }) {
    const where: any = { companyId };
    if (query?.status) where.status = query.status;
    if (query?.waybillId) where.waybillId = query.waybillId;

    return this.prisma.withTenant(companyId, (tx) =>
      tx.electronicPod.findMany({
        where,
        orderBy: { createdAt: 'desc' },
      }));
  }

  async findOne(id: string, companyId: string) {
    const epod = await this.prisma.withTenant(companyId, (tx) =>
      tx.electronicPod.findFirst({ where: { id, companyId } }));
    if (!epod) throw new NotFoundException('ePOD not found');
    return epod;
  }

  async findByWaybill(waybillId: string, companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.electronicPod.findFirst({
        where: { waybillId, companyId },
        orderBy: { createdAt: 'desc' },
      }));
  }

  async verify(id: string, companyId: string, dto: VerifyEpodDto) {
    const epod = await this.findOne(id, companyId);
    // CAS so two verifiers cannot both "win" and so a DISPUTED POD cannot be
    // quietly flipped back to VERIFIED.
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const u = await tx.electronicPod.updateMany({
        where: { id, companyId, status: 'CAPTURED' },
        data: { status: 'VERIFIED', verifiedBy: dto.verifiedBy, verifiedAt: new Date() },
      });
      if (u.count > 0) {
        await this.outbox.enqueue(tx, companyId, 'epod.verified', {
          epodId: id, waybillId: epod.waybillId, verifiedBy: dto.verifiedBy,
        });
      }
      return u;
    });
    if (updated.count === 0) {
      throw new ConflictException(`Only captured ePODs can be verified (current status: ${epod.status})`);
    }
    return this.findOne(id, companyId);
  }

  async dispute(id: string, companyId: string, dto: DisputeEpodDto) {
    if (!dto?.reason?.trim()) throw new BadRequestException('A dispute reason is required');
    const epod = await this.findOne(id, companyId);
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const u = await tx.electronicPod.updateMany({
        where: { id, companyId, status: { not: 'DISPUTED' } },
        data: { status: 'DISPUTED', disputeReason: dto.reason },
      });
      if (u.count > 0) {
        await this.outbox.enqueue(tx, companyId, 'epod.disputed', {
          epodId: id, waybillId: epod.waybillId, reason: dto.reason.slice(0, 500),
        });
      }
      return u;
    });
    if (updated.count === 0) {
      throw new ConflictException(`ePOD is already disputed (current status: ${epod.status})`);
    }
    return this.findOne(id, companyId);
  }

  /**
   * Resolve a disputed ePOD — the money gate:
   *  - CLEARED: the dispute was wrong; the POD becomes VERIFIED and billing flows.
   *  - UPHELD:  the POD stays DISPUTED and the waybill stays on billing hold
   *             until it is settled with the client or credited.
   */
  async resolveDispute(id: string, companyId: string, dto: { resolution: 'CLEARED' | 'UPHELD'; resolvedBy: string; note?: string }) {
    const epod = await this.findOne(id, companyId);
    if (epod.status !== 'DISPUTED') {
      throw new ConflictException(`Only a disputed ePOD can be resolved (current status: ${epod.status})`);
    }
    if (!['CLEARED', 'UPHELD'].includes(dto.resolution)) {
      throw new BadRequestException("resolution must be 'CLEARED' or 'UPHELD'");
    }
    const resolvedBy = (dto.resolvedBy ?? '').trim().slice(0, 160) || 'unspecified';
    const resolvedAt = new Date();

    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const u = await tx.electronicPod.updateMany({
        where: { id, companyId, status: 'DISPUTED', disputeResolvedAt: null },
        data: {
          disputeResolution: dto.resolution,
          disputeResolvedBy: resolvedBy,
          disputeResolvedAt: resolvedAt,
          // CLEARED restores the proof to VERIFIED (billing flows); UPHELD keeps
          // the DISPUTED status on purpose — the hold stands.
          ...(dto.resolution === 'CLEARED'
            ? { status: 'VERIFIED', verifiedBy: resolvedBy, verifiedAt: resolvedAt }
            : {}),
        },
      });
      if (u.count > 0) {
        await this.outbox.enqueue(tx, companyId, 'epod.dispute_resolved', {
          epodId: id, waybillId: epod.waybillId, resolution: dto.resolution,
          resolvedBy, note: dto.note ?? null,
        });
      }
      return u;
    });
    if (updated.count === 0) {
      throw new ConflictException('This dispute was already resolved by someone else.');
    }
    return this.findOne(id, companyId);
  }

  /**
   * Delivery-completion statistics. `verificationRate` is null — not 0 — when
   * nothing has been captured yet, so a new tenant's dashboard cannot show
   * "0% verified" as if verification were failing.
   */
  async getStats(companyId: string) {
    // One tenant context for all four, so they stay parallel rather than
    // being serialised into a chain of separate transactions.
    const [total, captured, verified, disputed] = await this.prisma.withTenant(companyId, (tx) =>
      Promise.all([
        tx.electronicPod.count({ where: { companyId } }),
        tx.electronicPod.count({ where: { companyId, status: 'CAPTURED' } }),
        tx.electronicPod.count({ where: { companyId, status: 'VERIFIED' } }),
        tx.electronicPod.count({ where: { companyId, status: 'DISPUTED' } }),
      ]));
    return {
      total,
      captured,
      verified,
      disputed,
      verificationRate: total ? Math.round((verified / total) * 100) : null,
    };
  }
}
