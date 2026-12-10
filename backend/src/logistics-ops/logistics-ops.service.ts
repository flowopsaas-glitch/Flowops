import { Injectable, Logger, NotFoundException, BadRequestException, ForbiddenException, ConflictException, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { DriverComplianceService } from '../common/compliance/driver-compliance.service';
import { guardTransition, isLegalTransition } from '../waybills/waybill-status.machine';
import { WaybillStatus, FailedDeliveryReason, PrismaClient, Prisma } from '@prisma/client';
import { assertFleetDispatchAllowed } from '../fleet-maintenance/fleet-compliance';
import { withCompanyId } from '../common/security/tenant.util';
import { withoutCapabilityTokens } from '../common/security/waybill-redaction.util';
import {
  REATTEMPT_REASON_MIN_LENGTH,
  assertWaybillLocked,
  closeShipmentAsFailed,
  createReattemptShipment,
  findLiveShipment,
  liveHolderToClose,
  lockWaybillForUpdate,
} from '../shipments/shipment-custody';

/** Valid failed-delivery reason codes, mirrored from the Prisma enum for
 *  runtime validation of client-supplied codes. */
export const FAILED_DELIVERY_REASONS: readonly string[] = [
  'CUSTOMER_NOT_HOME', 'CUSTOMER_REFUSED', 'INCORRECT_ADDRESS', 'ADDRESS_NOT_FOUND',
  'ACCESS_RESTRICTED', 'BUSINESS_CLOSED', 'NO_SAFE_DROP_LOCATION', 'COD_PAYMENT_UNAVAILABLE',
  'DAMAGED_IN_TRANSIT', 'WEATHER_OR_HAZARD', 'VEHICLE_BREAKDOWN', 'OUTSIDE_DELIVERY_WINDOW', 'OTHER',
];

const EXCEPTION_ACTIONS = ['REVIEWED', 'ESCALATION_STARTED', 'REATTEMPT_CONFIRMED', 'RETURN_CONFIRMED'] as const;
/** Roles that may choose the driver of a reattempt: dispatch and the tenant owner. */
const DRIVER_ASSIGNING_ROLES: readonly string[] = ['ADMIN', 'COMPANY_ADMIN', 'DISPATCH'];
type ExceptionAction = typeof EXCEPTION_ACTIONS[number];

/** Hub intake/arrival are the only transitions this service may perform. */
const HUB_TARGET_STATUSES: readonly WaybillStatus[] = ['AT_ORIGIN_HUB', 'AT_DESTINATION_HUB'];

/** A failed attempt may only be recorded while the parcel is still deliverable. */
const ATTEMPTABLE_STATUSES: readonly string[] = [
  'OUT_FOR_DELIVERY', 'IN_TRANSIT', 'AT_DESTINATION_HUB', 'AT_ORIGIN_HUB',
];

/**
 * Logistics Operations Service — World-Class Features
 *
 * Handles:
 *  1. 3-Signature Chain of Custody (sender + driver + receiver)
 *  2. Delivery Attempts (3x retry with auto-schedule)
 *  3. Address Book (saved addresses for quick-fill)
 *  4. Multi-Leg Tracking Timeline (granular journey visibility)
 *  5. Hub status transitions (AT_ORIGIN_HUB / AT_DESTINATION_HUB)
 *  6. Auto-reassign on branch receive
 *
 * State-transition rules for hub flows (hardened):
 *  - only AT_ORIGIN_HUB / AT_DESTINATION_HUB may be requested here;
 *  - the transition must be legal for the current status (strict — an illegal
 *    transition is rejected AND audited, never applied);
 *  - the write is a compare-and-set on the current status, so two concurrent
 *    scans cannot both win and the timeline can never run backwards;
 *  - every tenant-scoped read/write carries companyId.
 */
@Injectable()
export class LogisticsOpsService {
  private readonly logger = new Logger('LogisticsOps');

  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
    private compliance: DriverComplianceService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 1. PROOF OF COLLECTION (3-Signature Chain)
  // ══════════════════════════════════════════════════════════════════════════

  async captureProofOfCollection(waybillId: string, companyId: string, dto: {
    senderSignatureBase64?: string;
    senderName?: string;
    driverSignatureBase64?: string;
    collectionPhotoBase64?: string;
  }) {
    const wb = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({ where: { id: waybillId, companyId } }));
    if (!wb) throw new NotFoundException('Waybill not found');

    if (!['PENDING', 'COLLECTED'].includes(wb.status)) {
      throw new BadRequestException(
        `Proof of collection can only be captured while the parcel is PENDING/COLLECTED (current: ${wb.status}).`,
      );
    }

    const data: any = { pocCollectedAt: wb.pocCollectedAt ?? new Date() };
    if (dto.senderName) data.pocSenderName = dto.senderName;
    if (dto.senderSignatureBase64) data.pocSenderSignatureUrl = dto.senderSignatureBase64;
    if (dto.driverSignatureBase64) data.pocDriverSignatureUrl = dto.driverSignatureBase64;
    if (dto.collectionPhotoBase64) data.pocCollectionPhotoUrl = dto.collectionPhotoBase64;

    // Advance status to COLLECTED if still PENDING (through the state machine).
    const advancing = wb.status === 'PENDING';
    if (advancing) {
      this.assertLegalTransition(wb.status, 'COLLECTED', wb, 'proof-of-collection');
      data.status = 'COLLECTED';
    }

    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      // Compare-and-set on the status we validated, so a concurrent transition
      // cannot be silently overwritten (the POC fields still get written).
      const claimed = await tx.waybill.updateMany({
        where: { id: waybillId, companyId, status: wb.status },
        data,
      });
      if (claimed.count === 0) {
        throw new ConflictException('Waybill status changed while capturing proof of collection — refresh');
      }
      const fresh = await tx.waybill.findFirstOrThrow({ where: { id: waybillId, companyId } });
      await tx.trackingEvent.create({
        data: {
          waybillId,
          companyId,
          event: advancing ? 'COLLECTED' : 'POC_CAPTURED',
          status: fresh.status,
          description: `Parcel collected from ${dto.senderName ?? wb.senderName ?? 'sender'}. Sender signed. Driver acknowledged.`,
          actorType: 'DRIVER',
        },
      });
      return fresh;
    });

    this.logger.log(`POC captured for ${wb.trackingNumber}: sender=${dto.senderName ?? 'n/a'}`);
    return withoutCapabilityTokens(updated);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 2. DELIVERY ATTEMPTS (3x retry)
  // ══════════════════════════════════════════════════════════════════════════

  async recordFailedAttempt(
    waybillId: string,
    companyId: string,
    dto: {
      reason: string;
      reasonCode?: string;
      rescheduleHours?: number;
      expectedAttemptCount?: number;
      expectedDriverId?: string | null;
    },
  ) {
    const wb = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({ where: { id: waybillId, companyId } }));
    if (!wb) throw new NotFoundException('Waybill not found');

    if (!ATTEMPTABLE_STATUSES.includes(wb.status)) {
      throw new BadRequestException(
        `A failed attempt cannot be recorded for a waybill in status ${wb.status}.`,
      );
    }
    if (!dto?.reason || !String(dto.reason).trim()) {
      throw new BadRequestException('A reason is required for a failed delivery attempt');
    }

    // Structured reason code (for analytics), validated against the enum.
    const reasonCode = this.normaliseFailReason(dto.reasonCode);

    const attemptCount = wb.attemptCount ?? 0;
    // The reporter may name the attempt count it saw. A report that names an older count is a retry of
    // a failure already recorded, or a report about a trip that has since been replaced. Refusing it
    // stops a lost response from consuming another attempt or closing the successor trip. Callers that
    // omit the count keep the previous behaviour.
    if (dto.expectedAttemptCount !== undefined && dto.expectedAttemptCount !== null) {
      if (!Number.isInteger(dto.expectedAttemptCount) || dto.expectedAttemptCount < 0) {
        throw new BadRequestException('expectedAttemptCount must be a non-negative whole number');
      }
      if (dto.expectedAttemptCount !== attemptCount) {
        throw new ConflictException(
          `This parcel already has ${attemptCount} recorded attempt(s). If this failure was already reported, do not report it again. Otherwise refresh and report it on the current trip.`,
        );
      }
    }
    const newAttemptCount = attemptCount + 1;
    const maxAttempts = wb.maxAttempts ?? 3;
    const exhausted = newAttemptCount >= maxAttempts;

    const rescheduleHours = Number(dto.rescheduleHours ?? 24);
    if (!Number.isFinite(rescheduleHours) || rescheduleHours < 0) {
      throw new BadRequestException('rescheduleHours must be a non-negative number');
    }
    const nextAttemptAt = exhausted ? null : new Date(Date.now() + rescheduleHours * 3_600_000);

    const newStatus: WaybillStatus = exhausted ? 'RETURNED' : 'FAILED_DELIVERY';
    this.assertLegalTransition(wb.status, newStatus, wb, 'failed-attempt');

    const data: any = {
      attemptCount: newAttemptCount,
      lastAttemptNote: dto.reason,
      lastAttemptReasonCode: reasonCode,
      status: newStatus,
      returnToSender: exhausted,
      nextAttemptAt,
    };

    const desc = exhausted
      ? `Delivery attempt ${newAttemptCount}/${maxAttempts} failed: ${dto.reason}. Max attempts reached — returning to sender.`
      : `Delivery attempt ${newAttemptCount}/${maxAttempts} failed: ${dto.reason}. Next attempt scheduled.`;

    // The trip that was out when the failure was reported. Read outside the transaction, and
    // compared under the lock. Status and count alone are not enough: a status can go out and
    // back in at the same count (the trip closes, a reattempt opens another), and this write
    // would then close the later trip for a failure that was about the earlier one.
    const holderAtRead = await this.prisma.withTenant(companyId, (tx) =>
      findLiveShipment(tx, waybillId, companyId));
    // The reporter may name the driver whose failure it reports. A trip keeps its id when its driver
    // is reassigned, so the attempt count alone cannot tell two drivers' reports apart.
    // null names "no LIVE trip", so it must match a parcel with none. Omitted (service callers only) skips the check.
    if (dto.expectedDriverId !== undefined) {
      // null asserts that no LIVE trip exists at all, so a trip with no driver still refuses it.
      const matches =
        dto.expectedDriverId === null ? holderAtRead == null : holderAtRead?.driverId === dto.expectedDriverId;
      if (!matches) {
        throw new ConflictException(
          'The driver of this parcel is not the driver this failure was reported for. Refresh and report it on the current trip.',
        );
      }
    }

    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      // Lock first, then re-read the state the checks above were made on. Those
      // reads happened outside this transaction. An office PATCH or a reattempt
      // can change custody in between without changing attemptCount, and this
      // write would then close the new trip. Refuse rather than act on stale state.
      assertWaybillLocked(await lockWaybillForUpdate(tx, waybillId, companyId));
      const fresh = await tx.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: { status: true, attemptCount: true },
      });
      if (!fresh || fresh.status !== wb.status || (fresh.attemptCount ?? 0) !== attemptCount) {
        throw new ConflictException('This delivery changed while the failed attempt was recorded. Refresh and try again.');
      }
      // The same trip must still hold the parcel. The lock covers the waybill row, so this
      // read is stable until commit.
      const holderNow = await liveHolderToClose(tx, waybillId, companyId);
      if (
        (holderNow?.id ?? null) !== (holderAtRead?.id ?? null) ||
        (holderNow?.driverId ?? null) !== (holderAtRead?.driverId ?? null)
      ) {
        throw new ConflictException('This delivery changed while the failed attempt was recorded. Refresh and try again.');
      }
      // Optimistic concurrency on attemptCount: two drivers tapping "failed"
      // at once must not both increment from the same base. The loser retries
      // against fresh state instead of double-counting an attempt.
      const claimed = await tx.waybill.updateMany({
        where: {
          id: waybillId,
          companyId,
          attemptCount: wb.attemptCount,
          status: { notIn: ['DELIVERED', 'RETURNED', 'CANCELLED'] },
        },
        data,
      });
      if (claimed.count === 0) {
        throw new ConflictException(
          'Another delivery attempt was recorded concurrently — refresh and try again',
        );
      }

      await tx.trackingEvent.create({
        data: {
          waybillId,
          companyId,
          event: exhausted ? 'RETURNED' : 'FAILED',
          status: newStatus,
          description: desc,
          actorType: 'DRIVER',
          metadata: { attemptNumber: newAttemptCount, reason: dto.reason, reasonCode, nextAttemptAt },
        },
      });

      if (exhausted) {
        await tx.notification.create({
          data: {
            companyId,
            title: '📦 Parcel returning to sender',
            body: `${wb.trackingNumber} — ${maxAttempts} delivery attempts failed (${dto.reason}). Returning to sender.`,
            type: 'STATUS_UPDATE',
          },
        });
      }

      // The shipment that was out on this attempt is now history. Without this
      // step it stays IN_TRANSIT and LIVE, so the reattempt that follows is
      // refused as "already has a live shipment". The claim above holds the
      // waybill row lock, so no other writer can change custody between this
      // read and the update. A second LIVE shipment is refused, not closed.
      if (holderNow) await closeShipmentAsFailed(tx, holderNow, companyId);

      return tx.waybill.findFirstOrThrow({ where: { id: waybillId, companyId } });
    });

    // Customer notification is a side effect of a committed write.
    void this.notifications.notifyWaybillStatus(updated);

    this.logger.log(
      `Failed attempt ${newAttemptCount}/${maxAttempts} for ${wb.trackingNumber}: [${reasonCode}] ${dto.reason}`,
    );
    // The row goes out without its capability tokens. A WAREHOUSE caller can read this response,
    // and a returnToken in it would let them start a customer return. The raw row above is what
    // the notification received.
    return { ...withoutCapabilityTokens(updated), exhausted, nextAttemptAt, reasonCode };
  }

  /**
   * The driver who takes a reattempt out must be one this tenant owns, must be
   * fleet-dispatchable, and must pass the same compliance gate as assignment.
   * Runs in the caller's transaction.
   */
  private async assertReattemptDriver(
    tx: Prisma.TransactionClient,
    driverId: string,
    companyId: string,
  ): Promise<void> {
    const driver = await tx.driver.findFirst({
      where: { id: driverId, companyId },
      select: { id: true, companyId: true, currentKm: true, nextServiceKm: true, nextServiceDate: true },
    });
    if (!driver) throw new NotFoundException('Driver not found in your company');
    assertFleetDispatchAllowed(driver);
    await this.compliance.assertDispatchable(driverId, companyId, {}, tx);
  }

  async acknowledgeException(
    waybillId: string,
    companyId: string,
    action: string,
    note?: string,
    nextAttemptAt?: string,
    actor?: { id?: string; role?: string },
    reattempt?: { driverId?: string; reason?: string; expectedAttemptCount?: number },
  ) {
    const waybill = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({
        where: { id: waybillId, companyId, status: { in: ['FAILED_DELIVERY', 'RETURNED'] } },
        select: { id: true, trackingNumber: true, status: true, attemptCount: true, maxAttempts: true },
      }));
    if (!waybill) throw new NotFoundException('Open delivery exception not found');

    const normalised = String(action ?? '').toUpperCase().trim();
    if (!(EXCEPTION_ACTIONS as readonly string[]).includes(normalised)) {
      throw new BadRequestException(`Unsupported exception action. Use: ${EXCEPTION_ACTIONS.join(', ')}`);
    }
    const role = String(actor?.role ?? '').toUpperCase();
    const privilegedActions = ['ESCALATION_STARTED', 'REATTEMPT_CONFIRMED', 'RETURN_CONFIRMED'];
    if (privilegedActions.includes(normalised) && !['ADMIN', 'COMPANY_ADMIN', 'MANAGER', 'DISPATCH'].includes(role)) {
      throw new ForbiddenException('Only operations staff may confirm this exception action');
    }
    // Sending a parcel out again names a driver, which is a dispatch decision. It is the tenant owner's
    // and dispatch's to make. Warehouse can acknowledge an exception but cannot choose a driver for it,
    // and neither can a manager. The canonical assignment routes stay as they are.
    if (normalised === 'REATTEMPT_CONFIRMED' && !DRIVER_ASSIGNING_ROLES.includes(role)) {
      throw new ForbiddenException('Only dispatch or the tenant owner may send a parcel out again with a driver');
    }

    const parsedNextAttempt = nextAttemptAt ? new Date(nextAttemptAt) : new Date();
    if (normalised === 'REATTEMPT_CONFIRMED' && Number.isNaN(parsedNextAttempt.getTime())) {
      throw new BadRequestException('nextAttemptAt must be a valid date');
    }
    if (normalised === 'REATTEMPT_CONFIRMED' && waybill.status !== 'FAILED_DELIVERY') {
      throw new BadRequestException('Only failed deliveries can be confirmed for reattempt');
    }
    // A reattempt is a new shipment, so it needs the driver who takes it out and
    // a reason that says what changed. Both are checked before any write.
    const reattemptDriverId = String(reattempt?.driverId ?? '').trim();
    const reattemptReason = String(reattempt?.reason ?? '').trim();
    if (normalised === 'REATTEMPT_CONFIRMED') {
      if (!reattemptDriverId) {
        throw new BadRequestException('Choose the driver who will take the parcel back out');
      }
      if (reattemptReason.length < REATTEMPT_REASON_MIN_LENGTH) {
        throw new BadRequestException(
          `Say what has changed for the next attempt (at least ${REATTEMPT_REASON_MIN_LENGTH} characters)`,
        );
      }
      // The failure is identified by its attempt count, which each failed attempt increments.
      // A confirmation about an earlier failure must not commission a trip for a later one.
      const expectedAttemptCount = reattempt?.expectedAttemptCount;
      if (!Number.isInteger(expectedAttemptCount) || (expectedAttemptCount as number) < 0) {
        throw new BadRequestException(
          'Reload the exception before reattempting: the failed delivery it is for is not identified.',
        );
      }
    }
    let reattemptShipment: { id: string; reattemptOfId: string | null } | null = null;

    const result = await this.prisma.withTenant(companyId, async (tx) => {
      let status = waybill.status;
      if (normalised === 'REATTEMPT_CONFIRMED') {
        // The new shipment is created BEFORE the waybill is reopened, in the same
        // transaction, under the waybill lock. The driver belongs to this tenant
        // and passes the dispatch compliance gate. If anything after this refuses,
        // the shipment is rolled back with it, so the parcel is never out without a
        // holder.
        assertWaybillLocked(await lockWaybillForUpdate(tx, waybillId, companyId));
        // The status and count checked above were read outside this transaction. Under the
        // lock, the reattempt may only proceed on the failure the operator saw: still failed,
        // and still at the attempt count they confirmed. Otherwise someone else has actioned it.
        const stillFailed = await tx.waybill.findFirst({
          where: { id: waybillId, companyId, status: 'FAILED_DELIVERY' },
          select: { id: true, attemptCount: true },
        });
        if (!stillFailed) {
          throw new BadRequestException('This delivery was already actioned by someone else — reload the exception.');
        }
        if ((stillFailed.attemptCount ?? 0) !== reattempt?.expectedAttemptCount) {
          throw new ConflictException(
            'This failed delivery changed after you opened it. Reload the exception and choose again.',
          );
        }
        await this.assertReattemptDriver(tx, reattemptDriverId, companyId);
        reattemptShipment = await createReattemptShipment(tx, {
          waybillId,
          companyId,
          driverId: reattemptDriverId,
          reason: reattemptReason,
        });
        guardTransition(waybill.status, 'OUT_FOR_DELIVERY', {
          waybillId,
          trackingNumber: waybill.trackingNumber,
          actor: actor?.id ?? 'operations',
        }, (message) => { throw new BadRequestException(message); });
        status = 'OUT_FOR_DELIVERY';
        // guardTransition above decided against a status it read outside this
        // transaction. Two operators confirming the same failed delivery both
        // pass it and both write, producing two tracking events and two
        // notifications for one reattempt. Claim against the live row.
        const claimed = await tx.waybill.updateMany({
          where: { id: waybillId, companyId, status: 'FAILED_DELIVERY' },
          data: {
            status,
            returnToSender: false,
            nextAttemptAt: parsedNextAttempt,
          },
        });
        if (claimed.count === 0) {
          throw new BadRequestException(
            'This delivery was already actioned by someone else — reload the exception.',
          );
        }
      } else if (normalised === 'RETURN_CONFIRMED') {
        await tx.waybill.update({
          where: { id: waybillId },
          data: { returnToSender: true, nextAttemptAt: null },
        });
      }

      return tx.trackingEvent.create({
        data: {
          waybillId,
          companyId,
          event: `EXCEPTION_${normalised}`,
          status,
          description: note?.trim() || `Exception ${normalised.toLowerCase().replaceAll('_', ' ')} by operations`,
          actorType: actor?.role ?? 'OPERATIONS',
          actorId: actor?.id,
          metadata: {
            action: normalised as ExceptionAction,
            nextAttemptAt: normalised === 'REATTEMPT_CONFIRMED' ? parsedNextAttempt : null,
            ...(reattemptShipment
              ? {
                  reattemptShipmentId: reattemptShipment.id,
                  reattemptOfShipmentId: reattemptShipment.reattemptOfId,
                }
              : {}),
            attemptCount: waybill.attemptCount,
            maxAttempts: waybill.maxAttempts,
          },
        },
      });
    });

    if (normalised === 'ESCALATION_STARTED' || normalised === 'RETURN_CONFIRMED') {
      await this.prisma.withTenant(companyId, (tx) =>
        tx.notification.create({
          data: {
            companyId,
            title: normalised === 'ESCALATION_STARTED' ? 'Delivery exception escalated' : 'Return to sender confirmed',
            body: `${waybill.trackingNumber}: ${note?.trim() || normalised.toLowerCase().replaceAll('_', ' ')}`,
            type: 'DISPATCH',
          },
        }));
    }

    return result;
  }

  /** Coerce a client-supplied reason code to a valid FailedDeliveryReason.
   *  Unknown/blank → OTHER (never rejects the failed-attempt record). */
  private normaliseFailReason(code?: string): FailedDeliveryReason {
    if (!code) return 'OTHER' as FailedDeliveryReason;
    const upper = String(code).toUpperCase().trim();
    return (FAILED_DELIVERY_REASONS as readonly string[]).includes(upper)
      ? (upper as FailedDeliveryReason)
      : ('OTHER' as FailedDeliveryReason);
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 3. ADDRESS BOOK (tenant-scoped on every operation)
  // ══════════════════════════════════════════════════════════════════════════

  async getAddressBook(companyId: string, type?: string) {
    const where: any = { companyId, isActive: true };
    if (type && type !== 'ALL') where.type = type;
    return this.prisma.withTenant(companyId, (tx) =>
      tx.addressBookEntry.findMany({
        where,
        orderBy: [{ usageCount: 'desc' }, { name: 'asc' }],
        take: 200,
      }));
  }

  async createAddress(companyId: string, dto: any) {
    // withCompanyId strips client-supplied companyId/id/timestamps and pins the
    // tenant from the session, so a body cannot create a row in another tenant.
    return this.prisma.withTenant(companyId, (tx) =>
      tx.addressBookEntry.create({
        data: withCompanyId(companyId, dto) as any,
      }));
  }

  async updateAddress(id: string, companyId: string, dto: any) {
    // Tenant scope is part of the WHERE, not a check after the fact: an id from
    // another tenant now matches 0 rows and surfaces as NotFound.
    const patch = withCompanyId(companyId, dto) as any;
    delete patch.companyId; // never allow a tenant to be rewritten
    const result = await this.prisma.withTenant(companyId, (tx) =>
      tx.addressBookEntry.updateMany({
        where: { id, companyId },
        data: patch,
      }));
    if (result.count === 0) throw new NotFoundException('Address not found');
    return this.prisma.withTenant(companyId, (tx) =>
      tx.addressBookEntry.findFirstOrThrow({ where: { id, companyId } }));
  }

  async deleteAddress(id: string, companyId: string) {
    const result = await this.prisma.withTenant(companyId, (tx) =>
      tx.addressBookEntry.updateMany({
        where: { id, companyId },
        data: { isActive: false },
      }));
    if (result.count === 0) throw new NotFoundException('Address not found');
    return { deleted: true };
  }

  /** Increment usage count when an address is used (call from waybill/collection creation) */
  async markAddressUsed(id: string, companyId: string) {
    const result = await this.prisma.withTenant(companyId, (tx) =>
      tx.addressBookEntry.updateMany({
        where: { id, companyId },
        data: { usageCount: { increment: 1 }, lastUsedAt: new Date() },
      }));
    if (result.count === 0) throw new NotFoundException('Address not found');
    return { ok: true };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 4. MULTI-LEG TRACKING TIMELINE
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Public customer timeline.
   *
   * This endpoint has no authentication (customers follow a tracking number),
   * so it returns the JOURNEY only: statuses, timestamps and event labels with
   * personal data removed. Full names/addresses are available to authenticated
   * tenant users elsewhere; exposing them here let anyone enumerate tracking
   * numbers for recipient names and addresses.
   */
  async getTrackingTimeline(trackingNumber: string) {
    // The public tracking page: a recipient opens this from a link with no
    // session and no JWT, so there is no tenant to scope by — the row has to
    // be found by its tracking number first. That makes this lookup the one
    // unavoidable unscoped read, the same shape as a Paystack callback
    // arriving with a reference.
    // A tracking number is unique per company, not across them: every company's first
    // waybill is FO25000001. An unguarded findFirst served whichever tenant's row came first,
    // so the public timeline could show another company's parcel. Read two rows and refuse
    // a collision, the same rule as /track and the returns portal.
    const matches = await this.platform.waybill.findMany({
      where: { trackingNumber },
      select: {
        // Carried through so everything AFTER this lookup can be scoped: the
        // moment the row is read, its company is known.
        id: true, companyId: true, trackingNumber: true, status: true,
        podDeliveredAt: true, pocCollectedAt: true,
        attemptCount: true, maxAttempts: true, returnToSender: true,
        createdAt: true, updatedAt: true,
      },
      take: 2,
    });
    if (matches.length === 0) throw new NotFoundException('Waybill not found');
    if (matches.length > 1) {
      throw new NotFoundException(
        'That tracking number is used by more than one company. Please use the direct tracking link sent with your order.',
      );
    }
    const wb = matches[0];

    // Everything below runs in the tenant of the waybill just resolved.
    const events = await this.prisma.withTenant(wb.companyId, (tx) =>
      tx.trackingEvent.findMany({
        where: { waybillId: wb.id },
        orderBy: { createdAt: 'asc' },
        select: { event: true, status: true, createdAt: true, location: true },
      }));

    return {
      trackingNumber: wb.trackingNumber,
      currentStatus: wb.status,
      createdAt: wb.createdAt,
      deliveredAt: wb.podDeliveredAt,
      collectedAt: wb.pocCollectedAt,
      attemptCount: wb.attemptCount,
      maxAttempts: wb.maxAttempts,
      returnToSender: wb.returnToSender,
      timeline: events.map((e) => ({
        event: e.event,
        status: e.status,
        description: PUBLIC_EVENT_LABELS[e.event] ?? 'Shipment update',
        // Granular positions are shown only to authorised users; the public
        // feed keeps an approximate city/hub label only.
        location: null,
        timestamp: e.createdAt,
      })),
    };
  }

  async recordTrackingEvent(waybillId: string, companyId: string, dto: {
    event: string;
    location?: string;
    description?: string;
    lat?: number;
    lng?: number;
  }, user?: any) {
    const wb = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({ where: { id: waybillId, companyId } }));
    if (!wb) throw new NotFoundException('Waybill not found');

    return this.createEvent(waybillId, companyId, {
      ...dto,
      description: dto.description ?? `${dto.event} at ${dto.location ?? 'unknown location'}`,
      actorType: 'DISPATCH',
      actorId: user?.id,
      actorName: user?.name,
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 5. HUB STATUS TRANSITIONS + AUTO-REASSIGN
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Move a waybill to a hub state (receiving at origin, arriving at destination).
   * Strict: illegal transitions are rejected and audited; the write is a CAS.
   */
  async transitionToHub(
    waybillId: string,
    companyId: string,
    status: string,
    location?: string,
    user?: any,
  ) {
    if (!(HUB_TARGET_STATUSES as readonly string[]).includes(status)) {
      throw new BadRequestException(
        `Hub transitions may only target ${HUB_TARGET_STATUSES.join(' or ')} (got "${String(status).slice(0, 40)}").`,
      );
    }

    const wb = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({ where: { id: waybillId, companyId } }));
    if (!wb) throw new NotFoundException('Waybill not found');

    const target = status as WaybillStatus;
    if (!isLegalTransition(wb.status, target)) {
      // Reject cleanly AND leave an audit trail: "we refused to move this
      // parcel from X to Y" is exactly the event an investigation needs.
      const message = `Illegal waybill transition ${wb.status} → ${target} (waybill ${wb.trackingNumber}).`;
      await this.createEvent(waybillId, companyId, {
        event: 'TRANSITION_REJECTED',
        status: wb.status,
        description: `${message} Rejected before any state change.`,
        location,
        actorType: user ? 'WAREHOUSE' : 'SYSTEM',
        actorId: user?.id,
        actorName: user?.name,
        metadata: { from: wb.status, attempted: target, reason: 'illegal_transition' },
      });
      throw new BadRequestException(message);
    }

    const desc = target === 'AT_ORIGIN_HUB'
      ? `Parcel scanned into ${location ?? 'origin hub'}. Awaiting sorting and dispatch.`
      : `Parcel arrived at ${location ?? 'destination hub'}. Ready for last-mile assignment.`;

    const result = await this.prisma.withTenant(companyId, async (tx) => {
      // Compare-and-set: if another scan/branch receive moved this waybill
      // first, we must not overwrite it (that is how timelines run backwards).
      const claimed = await tx.waybill.updateMany({
        where: { id: waybillId, companyId, status: wb.status },
        data: { status: target },
      });
      if (claimed.count === 0) {
        throw new ConflictException(
          'Waybill status changed while receiving — the parcel was moved by another scan',
        );
      }

      const event = await tx.trackingEvent.create({
        data: {
          waybillId,
          companyId,
          event: target === 'AT_ORIGIN_HUB' ? 'SCANNED_IN' : 'ARRIVED',
          status: target,
          description: desc,
          location,
          actorType: user ? 'WAREHOUSE' : 'SYSTEM',
          actorId: user?.id,
          actorName: user?.name,
          metadata: { from: wb.status, to: target },
        },
      });

      return { success: true as const, status: target, waybillId, eventId: event.id };
    });

    // AUTO-REASSIGN runs after the receive commits; a failure here surfaces as
    // an explicit "no compliant driver" outcome instead of a silent skip.
    if (target === 'AT_DESTINATION_HUB') {
      await this.autoReassignAtDestination(waybillId, companyId, location);
    }

    return result;
  }

  /**
   * pendingHubReceive — the warehouse clerk's inbound worklist: parcels that
   * have been COLLECTED (a driver picked them up) but not yet received/checked
   * into the depot. These are the parcels waiting on AT_ORIGIN_HUB scan-in.
   */
  async pendingHubReceive(companyId: string) {
    const rows = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findMany({
        where: { companyId, status: 'COLLECTED' },
        orderBy: { updatedAt: 'asc' },
        take: 200,
        select: {
          id: true, trackingNumber: true, senderName: true, senderAddress: true,
          recipientName: true, recipientAddress: true, description: true, updatedAt: true,
        },
      }));
    return { count: rows.length, waybills: rows };
  }

  /**
   * receiveAtHub — warehouse clerk checks a batch of parcels into the origin
   * depot. Accepts tracking numbers OR waybill ids. Each parcel goes through
   * the strict, concurrency-safe transition above and gets a per-parcel result
   * so the clerk sees exactly what was received, what was already in, and what
   * was refused (and why).
   */
  async receiveAtHub(companyId: string, refs: string[], location?: string, user?: any) {
    const received: string[] = [];
    const already: string[] = [];
    const notFound: string[] = [];
    const rejected: { ref: string; reason: string }[] = [];

    for (const rawRef of refs ?? []) {
      const ref = String(rawRef ?? '').trim();
      if (!ref) continue;
      const wb = await this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.findFirst({
          where: { companyId, OR: [{ id: ref }, { trackingNumber: ref }] },
          select: { id: true, trackingNumber: true, status: true },
        }));
      if (!wb) { notFound.push(ref); continue; }
      if (wb.status === 'AT_ORIGIN_HUB') { already.push(wb.trackingNumber); continue; }
      try {
        await this.transitionToHub(wb.id, companyId, 'AT_ORIGIN_HUB', location, user);
        received.push(wb.trackingNumber);
      } catch (err: any) {
        rejected.push({ ref: wb.trackingNumber, reason: err?.message ?? 'transition rejected' });
      }
    }

    return {
      success: true,
      receivedCount: received.length,
      received, already, notFound, rejected,
      message: `Received ${received.length} parcel(s) into ${location ?? 'the depot'}.`,
    };
  }

  /**
   * Auto-reassign: when a waybill arrives at the destination hub, find the
   * nearest AVAILABLE, COMPLIANT driver at that branch and hand them custody.
   *
   * Rules:
   *  - only compliant drivers are considered (the same policy as every other
   *    assignment path — a hub scan must not resurrect a suspended driver);
   *  - the shipment hand-over happens in one transaction with the custody
   *    event, so the board and the timeline cannot disagree;
   *  - if no compliant driver exists, nothing is written and the outcome is
   *    reported (no silent catch that hides a stuck parcel).
   */
  private async autoReassignAtDestination(waybillId: string, companyId: string, location?: string) {
    const drivers = await this.prisma.withTenant(companyId, (tx) =>
      tx.driver.findMany({
        where: { companyId, isActive: true, status: 'AVAILABLE' },
        orderBy: { lastSeen: 'desc' },
        take: 10,
        select: {
          id: true, name: true, companyId: true, isActive: true, status: true,
          licenseExpiry: true, insuranceExpiry: true, backgroundCheckExpiry: true,
          nextServiceDate: true, currentKm: true, nextServiceKm: true,
          complianceHold: true, complianceHoldReason: true,
        },
      }));

    const eligible = this.compliance
      .filterDispatchable(drivers.map((d) => ({ ...d, driverId: d.id, name: d.name })))
      .map(({ snapshot }) => ({ id: snapshot.driverId, name: snapshot.name ?? 'Unnamed driver' }));

    if (eligible.length === 0) {
      await this.createEvent(waybillId, companyId, {
        event: 'AUTO_ASSIGN_SKIPPED',
        status: 'AT_DESTINATION_HUB',
        description: `No compliant driver available at ${location ?? 'the destination hub'} — awaiting manual dispatch.`,
        location,
        actorType: 'SYSTEM',
        actorName: 'FlowOps AI',
        metadata: { reason: 'no_compliant_driver', candidatesConsidered: drivers.length },
      });
      this.logger.warn(`Auto-reassign skipped for ${waybillId}: no compliant driver`);
      return null;
    }

    const driver = eligible[0];

    return this.prisma.withTenant(companyId, async (tx) => {
      // The waybill must still be at the destination hub, otherwise another
      // process (a manual dispatcher, a second scan) already moved it.
      //
      // This was a findFirst, which is a plain read: it takes no lock, so two
      // concurrent reassignments both saw AT_DESTINATION_HUB and both went on
      // to write the shipment — the loser silently taking custody from the
      // winner. It is now a claim. The UPDATE locks the row and re-evaluates
      // the status after any competing commit, so exactly one caller can hold
      // the hub for this waybill. The write is a no-op on purpose: we are
      // claiming the row, not changing it.
      const stillHere = await tx.waybill.updateMany({
        where: { id: waybillId, companyId, status: 'AT_DESTINATION_HUB' },
        data: { updatedAt: new Date() },
      });
      if (stillHere.count === 0) return null;

      // The claim above is an UPDATE on this waybill row, so its row lock is
      // held here. Only a LIVE shipment is handed over; a delivered or failed
      // one is history and is never revived (see shipment-custody.ts).
      const existing = await findLiveShipment(tx, waybillId, companyId);

      if (existing) {
        // Never overwrite a shipment that is already on the road.
        if (existing.status === 'IN_TRANSIT' && existing.driverId && existing.driverId !== driver.id) {
          this.logger.warn(
            `Auto-reassign skipped for ${waybillId}: already IN_TRANSIT with another driver`,
          );
          return null;
        }
        const claimed = await tx.shipment.updateMany({
          where: {
            id: existing.id,
            companyId,
            driverId: existing.driverId,
            status: existing.status,
          },
          data: { driverId: driver.id, status: 'PENDING' },
        });
        if (claimed.count === 0) return null; // custody moved; leave it alone
      } else {
        await tx.shipment.create({
          data: { waybillId, companyId, driverId: driver.id, status: 'PENDING' },
        });
      }

      await tx.trackingEvent.create({
        data: {
          waybillId,
          companyId,
          event: 'AUTO_ASSIGNED',
          status: 'AT_DESTINATION_HUB',
          description: `Auto-assigned to driver ${driver.name} for last-mile delivery.`,
          location,
          actorType: 'SYSTEM',
          actorName: 'FlowOps AI',
          metadata: { driverId: driver.id },
        },
      });

      return driver;
    });
  }

  // ══════════════════════════════════════════════════════════════════════════
  // HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  /** Throw (with context) when a transition is not legal for the current state. */
  private assertLegalTransition(
    from: WaybillStatus,
    to: WaybillStatus,
    wb: { id: string; trackingNumber?: string | null },
    actor: string,
  ): void {
    if (isLegalTransition(from, to)) return;
    throw new BadRequestException(
      `Illegal waybill transition ${from} → ${to} (waybill ${wb.trackingNumber ?? wb.id}, by ${actor}).`,
    );
  }

  private async createEvent(waybillId: string, companyId: string, data: {
    event: string;
    status?: string;
    description: string;
    location?: string;
    lat?: number;
    lng?: number;
    actorType?: string;
    actorId?: string;
    actorName?: string;
    metadata?: any;
  }) {
    // Audit rows for transitions are NOT best-effort: a state change without a
    // timeline entry is unauditable, so this propagates failures to the caller.
    return this.prisma.withTenant(companyId, (tx) =>
      tx.trackingEvent.create({
        data: { waybillId, ...withCompanyId(companyId, data) },
      }));
  }
}

/** Customer-safe labels for public tracking events (no PII, no driver names). */
const PUBLIC_EVENT_LABELS: Record<string, string> = {
  PENDING: 'Order received',
  COLLECTED: 'Parcel collected',
  POC_CAPTURED: 'Collection confirmed',
  SCANNED_IN: 'Checked in at origin hub',
  SORTED: 'Sorted for the next leg',
  LOADED: 'Loaded for transport',
  IN_TRANSIT: 'In transit',
  ARRIVED: 'Arrived at destination hub',
  AT_ORIGIN_HUB: 'At origin hub',
  AT_DESTINATION_HUB: 'At destination hub',
  AUTO_ASSIGNED: 'Allocated to a driver',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  FAILED: 'Delivery attempt failed',
  RETURNED: 'Returning to sender',
  CANCELLED: 'Cancelled',
  TRANSITION_REJECTED: 'Update rejected',
};
