import {
  Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException,
  ServiceUnavailableException, Logger,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EcommerceService } from '../ecommerce/ecommerce.service';
import { Prisma, WaybillStatus } from '@prisma/client';
import { guardTransition } from './waybill-status.machine';
import { v4 as uuid } from 'uuid';
import { BillingService } from '../billing/billing.service';
import { EventsGateway } from '../gateway/events.gateway';
import { assertFleetDispatchAllowed } from '../fleet-maintenance/fleet-compliance';
import { DriverComplianceService } from '../common/compliance/driver-compliance.service';
import { AuditService } from '../audit/audit.service';
import { FileUploadValidator } from '../common/guards/file-upload.guard';
import { withoutCapabilityTokens } from '../common/security/waybill-redaction.util';
import { claimTransition } from '../common/state-transition';
import {
  isLiveShipment,
  assertReattemptCustody,
  assertWaybillLocked,
  findLiveShipment,
  closeShipmentAsFailed,
  assertSingleLiveTrip,
  findShipmentRows,
  liveHolderToClose,
  LIVE_SHIPMENT_STATUSES,
  lockWaybillForUpdate,
  observeLiveTrips,
  pickCurrentShipment,
  pickLiveShipment,
  ShipmentCustodyRow,
} from '../shipments/shipment-custody';

/**
 * The driver fields a waybill view returns. The Driver row also holds the PIN hash, the live session
 * id, login and lockout state and compliance notes. A waybill response must not carry them: a driver
 * who opens a waybill they were reattempted on would otherwise receive the earlier driver's row.
 */
/**
 * The statuses a parcel holds while a driver has it: assignment moves a parcel to IN_TRANSIT, and
 * a trip is OUT_FOR_DELIVERY, or back at the hub, or FAILED_DELIVERY before a reattempt. A proof
 * can complete only a parcel in one of these. RETURNED, CANCELLED and DELIVERED are not.
 */
const DRIVER_HELD_WAYBILL_STATUSES = ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'AT_DESTINATION_HUB', 'FAILED_DELIVERY'];

const SHIPMENT_DRIVER_VIEW_SELECT = {
  id: true, name: true, phone: true, email: true, vehicleType: true, vehicleReg: true, status: true, isActive: true,
} as const;

/**
 * Fields a tenant may change through PATCH /waybills/:id.
 *
 * Everything else on Waybill is server-owned: identifiers and tenancy
 * (id, companyId, createdAt), lifecycle bookkeeping (codCollected,
 * codCollectedAt, codDiscrepancy — written by the COD reconciliation flow),
 * the customer's own rating (customerRating, customerRatingNote), and the
 * single-use rating token. Accepting any of those from a request body lets a
 * caller forge a cash collection, forge a customer rating, or move the row
 * into another tenant.
 */
const WAYBILL_PATCHABLE_FIELDS = [
  'status',
  'senderName', 'senderPhone', 'senderEmail', 'senderAddress',
  'senderLat', 'senderLng',
  'recipientName', 'recipientPhone', 'recipientEmail', 'recipientAddress',
  'recipientLat', 'recipientLng',
  'weight', 'dimensions', 'description',
  'totalAmount', 'codAmount',
  'riskLevel', 'riskScore', 'riskNotes',
  'podSignatureUrl', 'podImageUrl', 'podRecipient', 'podDeliveredAt',
] as const;

@Injectable()
export class WaybillsService {
  private readonly logger = new Logger(WaybillsService.name);

  constructor(
    private prisma: PrismaService,
    private storage: StorageService,
    private notifications: NotificationsService,
    private ecommerce: EcommerceService,
    private billing: BillingService,
    private gateway: EventsGateway,
    private compliance: DriverComplianceService,
    private audit: AuditService,
  ) {}

  /** Realtime emits are best-effort — they must never break a write. */
  private safeEmit(fn: () => void): void {
    try { fn(); } catch (err: any) { this.logger.warn(`Waybill realtime emit failed: ${err?.message ?? err}`); }
  }

  // ── CRUD ──────────────────────────────────────────────────────────────

  /**
   * Return the active deliveries for the authenticated user's linked Driver.
   * Only returns waybills that are assigned (via a Shipment) to that specific
   * driver — so a DRIVER-role user sees only their own jobs.
   * Falls back to all in-transit waybills for the company if no driver link exists.
   */
  async findMyDeliveries(userId: string, companyId: string) {
    // Find the driver linked to this user
    const driver = await this.prisma.withTenant(companyId, (tx) =>
      tx.driver.findFirst({ where: { userId, companyId, isActive: true } }));

    const ACTIVE_STATUSES: WaybillStatus[] = [
      WaybillStatus.PENDING, WaybillStatus.COLLECTED,
      WaybillStatus.IN_TRANSIT, WaybillStatus.OUT_FOR_DELIVERY,
    ];

    if (driver) {
      // Scoped: only this driver's shipments
      // Shipment ids and the waybills behind them are read in one tenant
      // context so the two views agree, and so RLS backs the companyId filter
      // on the second query — which filters on id alone, deriving its tenancy
      // entirely from the ids read on the line above.
      const rows = await this.prisma.withTenant(companyId, async (tx) => {
        // LIVE trips only. A failed trip is history: after a reattempt the same waybill is with
        // another driver, and history must not put it on this driver's list.
        const shipments = await tx.shipment.findMany({
          where: { driverId: driver.id, companyId, status: { in: [...LIVE_SHIPMENT_STATUSES] } },
          select: { waybillId: true },
        });
        const waybillIds = shipments.map((s) => s.waybillId);
        if (waybillIds.length === 0) return [];
        return tx.waybill.findMany({
          where: { id: { in: waybillIds }, companyId, status: { in: ACTIVE_STATUSES } },
          orderBy: { updatedAt: 'desc' },
          take: 20,
        });
      });
      return rows.map(withoutCapabilityTokens);
    }

    // Fallback (no driver link yet): return company's active waybills
    const rows = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findMany({
        where: { companyId, status: { in: ACTIVE_STATUSES } },
        orderBy: { updatedAt: 'desc' },
        take: 20,
      }));
    return rows.map(withoutCapabilityTokens);
  }

  // ── CRUD ──────────────────────────────────────────────────────────────

  async findAll(companyId: string, query?: any) {
    const page = Number(query?.page) || 1;
    const limit = Number(query?.limit) || 50;
    const where: any = { companyId };
    if (query?.status) where.status = query.status;
    if (query?.search) {
      where.OR = [
        { trackingNumber: { contains: query.search, mode: 'insensitive' } },
        { recipientName: { contains: query.search, mode: 'insensitive' } },
        { senderName: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    // One tenant context per read, so the page and its total keep separate
    // connections and still run concurrently.
    const [items, total] = await Promise.all([
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.findMany({
          where, skip: (page - 1) * limit, take: limit,
          include: { shipments: { select: { status: true, driverId: true }, take: 5 } },
          orderBy: { createdAt: 'desc' },
        })),
      this.prisma.withTenant(companyId, (tx) => tx.waybill.count({ where })),
    ]);
    return { data: items.map(withoutCapabilityTokens), total, page, limit };
  }

  async findRecent(companyId: string) {
    const rows = await this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.findMany({
          where: { companyId },
          orderBy: { updatedAt: 'desc' },
          take: 20,
        }));
    // Served to API-key holders as GET /public/v1/waybills, i.e. to code
    // outside this repository - the last place a rating token should land.
    return rows.map(withoutCapabilityTokens);
  }

  /**
   * Delivery quality — the post-delivery scorecard the platform collected but
   * never surfaced: customer CSAT (delivery ratings), delivery success rate,
   * and COD cash still uncollected. Tenant-scoped, read-only.
   */
  async deliveryQuality(companyId: string) {
    const [byStatus, ratingAgg, byRating, requestedCount, codAgg] = await Promise.all([
      // Five independent reads, each in its own tenant context so they keep
      // separate connections and stay parallel. A scorecard is polled; the
      // five figures are point-in-time and need not agree on a single instant.
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.groupBy({
          by: ['status'],
          where: { companyId },
          _count: { _all: true },
        })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.aggregate({
          where: { companyId, customerRating: { not: null } },
          _avg: { customerRating: true },
          _count: { _all: true },
        })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.groupBy({
          by: ['customerRating'],
          where: { companyId, customerRating: { not: null } },
          _count: { _all: true },
        })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.count({ where: { companyId, ratingRequestedAt: { not: null } } })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.aggregate({
          where: { companyId, codAmount: { gt: 0 }, codCollected: false },
          _sum: { codAmount: true },
          _count: { _all: true },
        })),
    ]);

    const sc: Record<string, number> = {};
    for (const r of byStatus) sc[r.status] = r._count._all;
    const delivered = sc.DELIVERED ?? 0;
    const failed = (sc.FAILED_DELIVERY ?? 0) + (sc.RETURNED ?? 0);
    const decided = delivered + failed;

    const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } as Record<number, number>;
    for (const r of byRating) {
      const star = r.customerRating as number | null;
      if (star && star >= 1 && star <= 5) distribution[star] = r._count._all;
    }

    const ratedCount = ratingAgg._count._all;
    const avgRating = ratingAgg._avg.customerRating ?? null;

    return {
      statusCounts: sc,
      delivered,
      deliverySuccessRatePct: decided ? Math.round((delivered / decided) * 1000) / 10 : 0,
      csat: avgRating != null ? Math.round(avgRating * 100) / 100 : null,
      ratedCount,
      ratingRequested: requestedCount,
      ratingResponseRatePct: requestedCount ? Math.round((ratedCount / requestedCount) * 1000) / 10 : null,
      distribution,
      codOutstanding: Math.round(codAgg._sum.codAmount ?? 0),
      codOutstandingCount: codAgg._count._all,
      note:
        'CSAT is the average of customer delivery ratings (1\u20135). Response rate is ratings received vs requested. COD outstanding is cash on delivered parcels the driver has not yet settled.',
    };
  }

  async findOne(
    id: string,
    companyId: string,
    actor?: { userId?: string; role?: string },
  ) {
    const w = await this.prisma.withTenant(companyId, async (tx) => {
      const waybill = await tx.waybill.findFirst({
        where: { id, companyId },
        include: {
          // Same order as findLiveShipment: the holder is the first live row in this list.
          shipments: {
            include: { driver: { select: SHIPMENT_DRIVER_VIEW_SELECT } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          },
          inboxItem: true,
        },
      });
      if (!waybill) return null;

      let callerDriverId: string | null = null;
      const isDriverActor = !!actor?.role && String(actor.role).toUpperCase() === 'DRIVER';
      if (isDriverActor) {
        if (!actor?.userId) {
          throw new ForbiddenException('This waybill is not assigned to you');
        }
        const driver = await tx.driver.findFirst({
          where: { userId: actor.userId, companyId, isActive: true },
          select: { id: true },
        });
        callerDriverId = driver?.id ?? null;
        const assigned = driver
          ? (waybill.shipments ?? []).some(
              (s: any) => s.driverId === driver.id || s.driver?.id === driver.id,
            )
          : false;
        if (!assigned) {
          throw new ForbiddenException('This waybill is not assigned to you');
        }
      }

      // The trip that currently holds the parcel, by the same rule the write path uses. A client
      // that captures proof on a trip must name this one, not guess from the list.
      // Only a single LIVE trip names the holder. With two, no trip is offered for a proof: the
      // proof write refuses both, so a capture naming either would only fail later.
      // A driver is shown the holder only when it is that driver's trip. A failed attempt that
      // the driver once held still matches the list, and the reattempt's trip ID would be
      // offered for a proof the server refuses (403).
      const liveTrips = (waybill.shipments ?? []).filter((s) => isLiveShipment(s.status));
      const holder = liveTrips.length === 1 ? liveTrips[0] : null;
      const offered = isDriverActor && (!callerDriverId || holder?.driverId !== callerDriverId) ? null : holder?.id ?? null;
      return { ...waybill, currentShipmentId: offered };
    });
    if (!w) throw new NotFoundException('Waybill not found');
    return withoutCapabilityTokens(w);
  }

  async create(companyId: string, dto: any) {
    await this.billing.assertCanCreate(companyId, 'waybill');
    const trackingNumber = await this.generateTrackingNumber(companyId);
    const waybill = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.create({ data: { ...dto, trackingNumber, companyId } }));

    // ── BOOKING CONFIRMATION — notify recipient their parcel is on the way ──
    void this.notifications.notifyWaybillStatus(waybill);

    return withoutCapabilityTokens(waybill);
  }

  async update(id: string, companyId: string, dto: any) {
    const existing = await this.findOne(id, companyId);
    // Guard the lifecycle transition. Strict by default: an illegal jump is
    // refused BEFORE any write and the refusal is audited, so a scrambled
    // lifecycle is a recorded event rather than a surprise for the customer.
    if (dto.status && dto.status !== existing.status) {
      guardTransition(existing.status, dto.status, {
        waybillId: id, trackingNumber: existing.trackingNumber, actor: 'waybills.update',
      }, (msg) => {
        void this.audit.record({
          action: 'waybill.transition_rejected',
          actorType: 'tenant',
          targetType: 'waybill',
          targetId: id,
          targetName: existing.trackingNumber,
          metadata: { from: existing.status, attempted: dto.status, reason: 'illegal_transition', source: 'waybills.update' },
        });
        throw new BadRequestException(msg);
      });
    }
    // Build the write from an explicit allowlist.
    //
    // The controller accepts `@Body() body: any`, which means the global
    // ValidationPipe has no DTO class to whitelist against and passes the raw
    // JSON through untouched — `whitelist: true` cannot help here. The body
    // was then spread straight into the Prisma update, so a tenant could set
    // fields they do not own: `companyId` (moving the waybill into another
    // tenant), `id`, `createdAt`, `codCollected`, `customerRating`,
    // `ratingToken`. Reading through findOne() scoped the lookup but not the
    // write, so the row was reachable and then arbitrarily writable.
    //
    // Anything not named here is silently ignored rather than written.
    const data: any = {};
    for (const k of WAYBILL_PATCHABLE_FIELDS) {
      if (dto[k] !== undefined) data[k] = dto[k];
    }

    // Compare-and-set on status transitions. guardTransition above proved the
    // jump is legal FROM THE STATUS WE READ; it says nothing about whether
    // that status is still current. Two operators updating the same parcel at
    // once (a warehouse scan and a driver app delivery landing together) would
    // both pass, and the later write would silently win — leaving a waybill in
    // a state nobody chose, a second customer notification already sent, and
    // the Shipment below synced to the wrong status.
    //
    // Pinning the expected current status in the WHERE clause makes the loser
    // fail instead. This is the same pattern assignDriver already uses.
    const isTransition = !!dto.status && dto.status !== existing.status;
    // An unchanged status is not written. A write of the value the PATCH read would restore it
    // over a concurrent transition, because this branch has no status guard.
    if (!isTransition) delete data.status;

    // The claim, the re-read and the Shipment sync are ONE transaction.
    //
    // They used to be three separate steps, with the Shipment update last and
    // outside the transaction that moved the waybill. A failure between them
    // left a waybill marked DELIVERED whose linked shipment still said
    // IN_TRANSIT — two records of the same parcel disagreeing, a customer
    // notification already sent, and a driver's run still counting the stop as
    // open. Keeping them together also means the Shipment write, which filters
    // on waybillId and companyId, runs under RLS like everything else here.
    const updated: any = await this.prisma.withTenant(companyId, async (tx) => {
      // A failure closes the LIVE trip that this PATCH observed, and only that trip. The holder is
      // read under the waybill lock and must be the trip findOne returned. If the parcel moved to a
      // new trip since, this failure is about a trip that has gone, and it is refused.
      let failedHolder: ShipmentCustodyRow | null = null;
      if (isTransition && dto.status === 'FAILED_DELIVERY') {
        assertWaybillLocked(await lockWaybillForUpdate(tx, id, companyId));
        failedHolder = await liveHolderToClose(tx, id, companyId);
        if ((failedHolder?.id ?? null) !== (existing.currentShipmentId ?? null)) {
          throw new ConflictException(
            'This parcel moved to a new trip while the failure was being recorded. Reload and try again.',
          );
        }
      }
      // A failed parcel goes back out only with a driver holding it. Checked
      // under the waybill lock, before the status claim.
      if (isTransition && existing.status === 'FAILED_DELIVERY' && dto.status === 'OUT_FOR_DELIVERY') {
        assertWaybillLocked(await lockWaybillForUpdate(tx, id, companyId));
        await assertReattemptCustody(tx, id, companyId);
      }
      // A failure recorded here is an attempt, like one recorded by logistics-ops. The count
      // advances in the same atomic claim as the status, so a reattempt confirmed on the earlier
      // failure is refused by its expectedAttemptCount. The claim also binds the count read above.
      const claimed = isTransition
        ? await tx.waybill.updateMany({
            where: { id, companyId, status: existing.status, attemptCount: existing.attemptCount },
            data: dto.status === 'FAILED_DELIVERY' ? { ...data, attemptCount: { increment: 1 } } : data,
          })
        : // Non-status edits still must not escape the tenant.
          await tx.waybill.updateMany({
            where: { id, companyId },
            data,
          });

      if (claimed.count === 0) {
        throw isTransition
          ? new ConflictException(
              'This waybill was updated by someone else first — refresh and try again.',
            )
          : new NotFoundException('Waybill not found');
      }

      // Raw row, not findOne(): the notification and Shopify fan-out below
      // need the real columns (findOne redacts ratingToken), and only the
      // value we RETURN is redacted.
      const row = await tx.waybill.findFirst({ where: { id, companyId } });

      // ── Keep Shipment in sync with Waybill status ─────────────────────
      // The Shipment model has its own status field. When the waybill
      // transitions to DELIVERED, the linked shipment must also advance.
      // Only the LIVE shipment follows the waybill. Delivered or failed
      // shipments are history and are not rewritten by a later transition.
      if (isTransition) {
        if (dto.status === 'DELIVERED') {
          await tx.shipment.updateMany({
            where: { waybillId: id, companyId, status: { in: [...LIVE_SHIPMENT_STATUSES] } },
            data: { status: 'DELIVERED', deliveredAt: new Date() },
          });
        } else if (dto.status === 'IN_TRANSIT') {
          await tx.shipment.updateMany({
            where: { waybillId: id, companyId, status: { in: [...LIVE_SHIPMENT_STATUSES] } },
            data: { status: 'IN_TRANSIT' },
          });
        } else if (dto.status === 'FAILED_DELIVERY' && failedHolder) {
          await closeShipmentAsFailed(tx, failedHolder, companyId);
        }
      }

      return row;
    });

    // Fired AFTER the commit: a notification or Shopify outage must never
    // roll back a status change that was validly applied.
    if (isTransition) {
      void this.notifications.notifyWaybillStatus(updated);
      // Fire-and-forget: never let a Shopify push rejection become an
      // unhandledRejection that could crash the process.
      void this.ecommerce.pushStatusToShopify(updated).catch((e) =>
        this.logger.warn(`Shopify status push failed: ${e?.message}`),
      );
    }

    return withoutCapabilityTokens(updated);
  }

  /**
   * Assign a driver to a waybill.
   *
   * Waybill has no direct driverId column — the driver relationship lives on
   * the Shipment model.  This method upserts a Shipment for the waybill (or
   * updates an existing one) and advances the waybill status to COLLECTED so
   * it disappears from the "unassigned" queue and the driver can pick it up.
   */
  async assignDriver(waybillId: string, companyId: string, driverId: string) {
    // ONE tenant context / pooled connection for the waybill lookup, tenant-scoped
    // driver & fleet-maintenance checks, shared DriverComplianceService dispatch
    // gate (joining `tx`), compare-and-set waybill claim, and shipment upsert.
    // Closes the TOCTOU window where compliance status could change between the
    // read check and the shipment write, and keeps the post-commit dispatch
    // notification cleanly outside the transaction.
    const { waybill, driver, result } = await this.prisma.withTenant(companyId, async (tx) => {
      // Lock first. The shipment chosen below must not race another writer.
      assertWaybillLocked(await lockWaybillForUpdate(tx, waybillId, companyId));
      const waybill = await tx.waybill.findFirst({ where: { id: waybillId, companyId } });
      if (!waybill) throw new NotFoundException('Waybill not found');

      // Terminal/closed waybills cannot receive a driver.
      if (['DELIVERED', 'CANCELLED', 'RETURNED'].includes(waybill.status)) {
        throw new BadRequestException(
          `Waybill ${waybill.trackingNumber} is ${waybill.status} and cannot be assigned`,
        );
      }

      // Get driver details for the dispatch notification.
      // Tenant-scoped: the driver being assigned MUST belong to the same company
      // as the waybill (cannot attach another tenant's driver or leak their
      // name/phone via the dispatch notification).
      const driver = await tx.driver.findFirst({
        where: { id: driverId, companyId },
        select: {
          id: true, companyId: true, name: true, phone: true, vehicleType: true, vehicleReg: true,
          currentKm: true, nextServiceKm: true, nextServiceDate: true,
        },
      });
      if (!driver) throw new NotFoundException('Driver not found in your company');
      assertFleetDispatchAllowed(driver);

      // ── Compliance gate ────────────────────────────────────────────────────
      // Manual assignment is a dispatch decision, so it obeys the SAME policy
      // as auto-dispatch and joins this transaction via `tx`.
      await this.compliance.assertDispatchable(driverId, companyId, {}, tx);

      const newStatus: WaybillStatus = waybill.status === 'PENDING' ? 'IN_TRANSIT' : waybill.status;

      // Compare-and-set: only advance the waybill if nobody changed its status
      // concurrently. Concurrent assignment calls cannot both "succeed".
      const claimed = await tx.waybill.updateMany({
        where: { id: waybillId, companyId, status: waybill.status },
        data: { status: newStatus },
      });
      if (claimed.count === 0) {
        throw new BadRequestException(
          'Waybill status changed while assigning — refresh and try again',
        );
      }

      // Reuse the LIVE shipment: the one that is moving or waiting to move. A
      // delivered or failed shipment is history and is never revived. With no
      // live shipment, a new one is created (a new trip).
      const live = await findLiveShipment(tx, waybillId, companyId);
      const shipment = live
        ? await tx.shipment.update({
            where: { id: live.id },
            data: { driverId, status: 'IN_TRANSIT' },
          })
        : await tx.shipment.create({
            data: { waybillId, companyId, driverId, status: 'IN_TRANSIT' },
          });

      return { waybill, driver, result: { success: true, shipmentId: shipment.id } };
    });

    // ── DISPATCH NOTIFICATION — notify recipient a driver is on the way ──
    // Fired after the COMMIT, so a notification outage never rolls back a
    // valid assignment and notifications never run while `tx` pins a pool
    // connection.
    void this.notifications.notifyDriverDispatched(waybill, driver);
    return result;
  }

  /**
   * Bulk status update for warehouse batch scanning.
   * Returns per-waybill results so the scan UI can show colour-coded feedback.
   */
  async batchScan(
    companyId: string,
    trackingNumbers: string[],
    targetStatus: string,
  ) {
    const unique = [...new Set(trackingNumbers.map((t) => t.trim()).filter(Boolean))];
    // 'conflict' = the parcel moved between our read and our write, so this
    // scan lost the race and changed nothing. Reported distinctly so a
    // warehouse operator can re-scan rather than assume it applied.
    // 'refused' = a custody rule stopped this parcel (a failed parcel with no
    // driver holding it). It is reported with its reason, and the rest of the
    // batch still runs, so the response always says what happened to each parcel.
    const results: Array<{
      trackingNumber: string;
      result: 'updated' | 'notFound' | 'unchanged' | 'conflict' | 'refused';
      id?: string;
      reason?: string;
    }> = [];

    for (const tn of unique) {
      // Read, claim and re-read per parcel in one tenant context rather than
      // one transaction plus two unscoped reads: three round trips becomes
      // one, and the CAS is checked against a row read on the same connection.
      //
      // Deliberately NOT one transaction for the whole batch. A scan that
      // meets an illegal transition throws, and rolling back every parcel
      // already scanned would be a worse outcome for a warehouse operator than
      // keeping the ones that were valid — which is what happens today.
      // The LIVE trips are observed with the waybill. The status alone cannot say which trip the
      // scan is about: a failed trip and its reattempt both read OUT_FOR_DELIVERY.
      // The row and the trips are read under the waybill lock, so they are one state. Read apart
      // under READ COMMITTED, a reassignment between the two reads could pair a new trip with the
      // older status. Trips are read only when a failure or a reattempt needs them.
      const observed = await this.prisma.withTenant(companyId, async (tx) => {
        const ref = await tx.waybill.findFirst({ where: { trackingNumber: tn, companyId }, select: { id: true } });
        if (!ref) return null;
        assertWaybillLocked(await lockWaybillForUpdate(tx, ref.id, companyId));
        const row = await tx.waybill.findFirst({ where: { id: ref.id, companyId } });
        if (!row) return null;
        const needsTrips =
          targetStatus === 'FAILED_DELIVERY' ||
          (targetStatus === 'OUT_FOR_DELIVERY' && row.status === 'FAILED_DELIVERY');
        return { waybill: row, liveTrips: needsTrips ? await observeLiveTrips(tx, row.id, companyId) : null };
      });
      if (!observed) {
        results.push({ trackingNumber: tn, result: 'notFound' });
        continue;
      }
      const { waybill, liveTrips: observedTrips } = observed;
      if (waybill.status === targetStatus) {
        results.push({ trackingNumber: tn, result: 'unchanged', id: waybill.id });
        continue;
      }
      // Enforce the lifecycle even on bulk warehouse scans, so a scan cannot
      // jump a parcel to an illegal state (e.g. PENDING → DELIVERED). Refusals
      // are audited per parcel and reported in this batch's result list.
      guardTransition(waybill.status, targetStatus as WaybillStatus, {
        waybillId: waybill.id, trackingNumber: waybill.trackingNumber, actor: 'waybills.batchScan',
      }, (msg) => {
        void this.audit.record({
          action: 'waybill.transition_rejected',
          actorType: 'tenant',
          targetType: 'waybill',
          targetId: waybill.id,
          targetName: waybill.trackingNumber,
          metadata: { companyId, from: waybill.status, attempted: targetStatus, reason: 'illegal_transition', source: 'waybills.batchScan' },
        });
        throw new BadRequestException(msg);
      });
      // Compare-and-set, for the same reason as update(): guardTransition
      // validated the jump against a status we read, which a concurrent scan
      // or driver-app delivery may already have moved past. Warehouse
      // handhelds genuinely do scan the same parcel twice.
      // Every custody decision and its write happen in one transaction under the
      // waybill lock. A refusal is returned as a value, never thrown, so the
      // batch goes on: parcels already committed above must stay reported.
      const decision = await this.prisma.withTenant(companyId, async (tx) => {
        // Under the lock: the parcel must still be the one this scan read (status and failure count),
        // and the LIVE trips must still be the ones it observed. Checked before any custody refusal,
        // so a parcel cancelled after the read is a conflict, not a refusal the operator could follow.
        const stillObserved = async (): Promise<boolean> => {
          if (observedTrips === null) return false;
          const now = await tx.waybill.findFirst({
            where: { id: waybill.id, companyId },
            select: { status: true, attemptCount: true },
          });
          if (!now || now.status !== waybill.status || now.attemptCount !== waybill.attemptCount) return false;
          return (await observeLiveTrips(tx, waybill.id, companyId)) === observedTrips;
        };
        let holder: ShipmentCustodyRow | null = null;
        if (targetStatus === 'OUT_FOR_DELIVERY' && waybill.status === 'FAILED_DELIVERY') {
          // A failed parcel goes back out only with a driver holding it. The trip this scan
          // observed must still be the one holding the parcel: otherwise the scan is about a
          // trip that has since been closed, and a reattempt may now be out.
          assertWaybillLocked(await lockWaybillForUpdate(tx, waybill.id, companyId));
          if (!(await stillObserved())) return { kind: 'conflict' as const };
          try {
            await assertReattemptCustody(tx, waybill.id, companyId);
          } catch (err) {
            if (!(err instanceof ConflictException)) throw err;
            return { kind: 'refused' as const, code: 'no_driver_holds_parcel', reason: err.message };
          }
        } else if (targetStatus === 'FAILED_DELIVERY') {
          // The parcel is no longer out, so its LIVE shipment is closed with it, as
          // PATCH does. Two LIVE shipments are refused: there is no single holder to close.
          assertWaybillLocked(await lockWaybillForUpdate(tx, waybill.id, companyId));
          // Close the trip this scan observed, not whichever trip holds the parcel now.
          if (!(await stillObserved())) return { kind: 'conflict' as const };
          try {
            holder = await liveHolderToClose(tx, waybill.id, companyId);
          } catch (err) {
            if (!(err instanceof ConflictException)) throw err;
            return { kind: 'refused' as const, code: 'duplicate_live_shipment', reason: err.message };
          }
        }
        // The claim binds the failure version read above as well as the status: a status that
        // went out and back in at the same count is still a different failure.
        const claim = await tx.waybill.updateMany({
          where: { id: waybill.id, companyId, status: waybill.status, attemptCount: waybill.attemptCount },
          data: {
            status: targetStatus as any,
            // A recorded failure is an attempt. The count advances in the same atomic write as
            // the status and the trip close, so a reattempt confirmed on the earlier failure is
            // refused by its expectedAttemptCount.
            ...(targetStatus === 'FAILED_DELIVERY' ? { attemptCount: { increment: 1 } } : {}),
          },
        });
        if (claim.count === 0) return { kind: 'conflict' as const };
        if (holder) await closeShipmentAsFailed(tx, holder, companyId);
        return { kind: 'updated' as const };
      }).catch((err) => {
        // A conflict thrown while closing the shipment rolled this parcel back.
        // Report it for this parcel and keep the batch going.
        if (err instanceof ConflictException) return { kind: 'conflict' as const };
        throw err;
      });
      if (decision.kind === 'refused') {
        void this.audit.record({
          action: 'waybill.custody_refused',
          actorType: 'tenant',
          targetType: 'waybill',
          targetId: waybill.id,
          targetName: waybill.trackingNumber,
          metadata: {
            companyId,
            from: waybill.status,
            attempted: targetStatus,
            reason: decision.code,
            source: 'waybills.batchScan',
          },
        });
        results.push({ trackingNumber: tn, result: 'refused', id: waybill.id, reason: decision.reason });
        continue;
      }
      if (decision.kind === 'conflict') {
        results.push({ trackingNumber: tn, result: 'conflict', id: waybill.id });
        continue;
      }
      const updated = await this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.findFirst({ where: { id: waybill.id, companyId } }));
      void this.notifications.notifyWaybillStatus(updated);
      results.push({ trackingNumber: tn, result: 'updated', id: waybill.id });
    }

    return {
      results,
      updated:   results.filter((r) => r.result === 'updated').length,
      notFound:  results.filter((r) => r.result === 'notFound').length,
      unchanged: results.filter((r) => r.result === 'unchanged').length,
      refused:   results.filter((r) => r.result === 'refused').length,
    };
  }

  // ── Customer rating ────────────────────────────────────────────────

  /** Generates a unique token and sends the rating request to the customer. */
  async requestRating(id: string, companyId: string) {
    const waybill = await this.findOne(id, companyId);
    if (waybill.status !== 'DELIVERED') {
      throw new BadRequestException('Rating can only be requested after delivery');
    }
    const token = `${waybill.trackingNumber}-${uuid()}`;
    // Claim the request rather than just checking the status. Two clicks (or a
    // retry after a slow response) would otherwise each mint a token and each
    // send the customer a rating SMS; the first token would silently stop
    // working. The claim means one token, one message.
    const data = { ratingToken: token, ratingRequestedAt: new Date() };
    const claimed = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.updateMany({
        where: { id, companyId, status: 'DELIVERED', ratingToken: null },
        data,
      }),
    );
    if (claimed.count === 0) {
      // Either it moved out of DELIVERED, or a rating was already requested.
      // Read the raw row: findOne() strips ratingToken by design (it is the
      // bearer token for the public rating link), so it cannot answer this
      // question.
      const current = await this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.findFirst({
          where: { id, companyId },
          select: { status: true, ratingToken: true },
        }));
      if (current?.ratingToken) {
        return { success: true, token: current.ratingToken, alreadyRequested: true } as any;
      }
      throw new ConflictException(
        'This waybill changed — refresh and try again.',
      );
    }
    // Raw row: sendRatingRequest builds the customer's rating link from
    // ratingToken, so it must not receive the redacted shape.
    const updated = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({ where: { id, companyId } }));
    await this.notifications.sendRatingRequest(updated);
    return { success: true, token };
  }

  /** Dispatcher triggers a stops-ahead + ETA notification for a recipient. */
  async notifyCustomerEta(
    id: string,
    companyId: string,
    dto: { stopsAhead: number; etaMinutes?: number },
  ) {
    const waybill = await this.findOne(id, companyId);
    if (!waybill.recipientPhone && !waybill.recipientEmail) {
      throw new BadRequestException('Recipient has no contact details');
    }
    await this.notifications.sendEtaAlert(waybill, dto.stopsAhead, dto.etaMinutes);
    return { success: true };
  }

  // ── POD delivery recording ─────────────────────────────────────────

  async recordDelivery(
    id: string,
    companyId: string,
    dto: { recipient: string; signatureBase64?: string; scannedCodes?: string | string[]; capturedAt?: string; shipmentId?: string },
    file?: Express.Multer.File,
    actor?: { userId?: string; role?: string },
  ) {
    await this.findOne(id, companyId, actor); // existence and tenancy (404)
    if (!dto || typeof dto.recipient !== 'string' || !dto.recipient.trim() || dto.recipient.length > 200) {
      throw new BadRequestException('A recipient name of 1–200 characters is required');
    }
    const isDriverCaller = String(actor?.role ?? '').toUpperCase() === 'DRIVER';
    // When the proof was captured on the device. Offline captures are sent later, so
    // the upload time is not the capture time. A driver must say when it was taken.
    let capturedAt: Date | null = null;
    if (dto.capturedAt != null && dto.capturedAt !== '') {
      capturedAt = new Date(String(dto.capturedAt));
      if (Number.isNaN(capturedAt.getTime()) || capturedAt.getTime() > Date.now() + 5 * 60_000) {
        throw new BadRequestException('capturedAt must be the time the proof was captured (ISO 8601, not in the future)');
      }
    } else if (isDriverCaller) {
      throw new BadRequestException('capturedAt is required when a driver records a delivery');
    }
    // The trip the proof was captured on. The server checks it against the LIVE shipment
    // under the lock. A device clock cannot be trusted for this, so identity is the check.
    const shipmentId = typeof dto.shipmentId === 'string' && dto.shipmentId.trim() ? dto.shipmentId.trim() : null;
    if (isDriverCaller && !shipmentId) {
      throw new BadRequestException('shipmentId is required when a driver records a delivery: name the trip the proof was captured on');
    }
    if (file) FileUploadValidator.validate(file, { category: 'image', maxSize: 10 * 1024 * 1024 });

    // scannedCodes arrives as a JSON string from multipart form-data.
    let scannedCodes: string[] = [];
    if (dto.scannedCodes !== undefined && dto.scannedCodes !== null && dto.scannedCodes !== '') {
      if (Array.isArray(dto.scannedCodes)) {
        scannedCodes = dto.scannedCodes;
      } else if (typeof dto.scannedCodes === 'string' && dto.scannedCodes.length <= 64 * 1024) {
        try {
          const parsed = JSON.parse(dto.scannedCodes);
          if (!Array.isArray(parsed)) throw new Error('expected an array');
          scannedCodes = parsed;
        } catch {
          throw new BadRequestException('scannedCodes must be a JSON array of strings');
        }
      } else {
        throw new BadRequestException('scannedCodes exceeds the 64 KiB field limit');
      }
      if (scannedCodes.length > 1000 || scannedCodes.some((code) => typeof code !== 'string' || code.length > 256)) {
        throw new BadRequestException('scannedCodes may contain up to 1,000 strings of 256 characters');
      }
    }

    // Validate the signature fully BEFORE anything is uploaded. Nothing below
    // reaches the bucket for a request that will be refused.
    if (dto.signatureBase64 !== undefined && dto.signatureBase64 !== null && typeof dto.signatureBase64 !== 'string') {
      throw new BadRequestException('Signature must be a PNG base64 string');
    }
    let signatureBuf: Buffer | null = null;
    if (dto.signatureBase64) {
      const signature = dto.signatureBase64;
      if (signature.length > 1_400_000 || (signature.startsWith('data:') && !signature.startsWith('data:image/png;base64,'))) {
        throw new BadRequestException('Signature must be a PNG image under 1 MiB');
      }
      const encoded = signature.replace(/^data:image\/png;base64,/, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
        throw new BadRequestException('Signature data is invalid');
      }
      const buf = Buffer.from(encoded, 'base64');
      if (buf.length > 1024 * 1024) throw new BadRequestException('Signature must be under 1 MiB');
      FileUploadValidator.validateBuffer(buf, 'image/png', 'image');
      signatureBuf = buf;
    }

    // Proof of delivery is the record a dispute is settled with. Refuse the
    // capture BEFORE uploading anything rather than after: a thrown 500 once the
    // signature is in the bucket leaves an orphaned object and tells the driver
    // nothing, and silently storing the bare object key in a column named
    // `podSignatureUrl` produces a link that 404s weeks later.
    const needsPublicProof = dto.signatureBase64 != null || file != null;
    if (needsPublicProof && !this.storage.hasPublicBase()) {
      throw new ServiceUnavailableException(
        'Proof of delivery capture is unavailable on this deployment: ' +
          'CLOUDFLARE_R2_PUBLIC_URL is not configured, so the signature and photo ' +
          'could not be served back. Contact the operator — no delivery was recorded.',
      );
    }

    // 1. Custody, BEFORE the upload. A driver is judged on the LIVE shipment only.
    //    This is a read, not a decision that holds: it is repeated under the lock
    //    below, which is what the write relies on. It exists so that a refused
    //    caller never causes an upload.
    const caller = { isDriverCaller, userId: actor?.userId, recipient: dto.recipient, capturedAt, shipmentId };
    const pre = await this.prisma.withTenant(companyId, (tx) =>
      this.decideDeliveryCustody(tx, id, companyId, caller));
    if (pre.kind === 'replay') {
      return withoutCapabilityTokens(await this.prisma.withTenant(companyId, (tx) =>
        tx.waybill.findFirst({ where: { id, companyId } })));
    }
    // A legacy duplicate LIVE trip is refused before any upload, not closed by this write.
    await this.prisma.withTenant(companyId, (tx) => assertSingleLiveTrip(tx, id, companyId));

    // 2. Upload to keys that are unique to this capture. A stale or refused
    //    capture must never overwrite the object that accepted proof points to.
    //    Every upload is recorded. They are removed only on a definite rollback:
    //    if the write throws, nothing committed. Once it has returned, a later
    //    failure is in the commit, which may have recorded the delivery against
    //    these objects, so they are kept for reconciliation.
    const uploaded: string[] = [];
    let writeReturned = false;
    let delivered: any;
    try {
      let podSignatureUrl: string | undefined;
      let podImageUrl: string | undefined;

      // A key is recorded BEFORE its upload starts. An upload that throws after the object
      // is written must still be cleaned up; the key is unique to this capture, so that is safe.
      if (signatureBuf) {
        const key = `pod/signatures/${companyId}/${id}-${uuid()}.png`;
        uploaded.push(key);
        await this.storage.upload(key, signatureBuf, 'image/png');
        podSignatureUrl = this.storage.publicFileUrl(key);
      }

      if (file) {
        const extensionByMime: Record<string, string> = {
          'image/jpeg': 'jpg',
          'image/png': 'png',
          'image/gif': 'gif',
          'image/webp': 'webp',
        };
        const safeMime = file.mimetype.toLowerCase().split(';', 1)[0].trim();
        const key = `pod/photos/${companyId}/${id}-${uuid()}.${extensionByMime[safeMime]}`;
        uploaded.push(key);
        await this.storage.upload(key, file.buffer, safeMime);
        podImageUrl = this.storage.publicFileUrl(key);
      }

      // 3. Decide again under the waybill lock, then write. The lock serialises
      //    this with every custody change, so the holder checked here is the
      //    holder at the moment of the write.
      const outcome = await this.prisma.withTenant(companyId, async (tx) => {
        assertWaybillLocked(await lockWaybillForUpdate(tx, id, companyId));
        const now = await this.decideDeliveryCustody(tx, id, companyId, caller);
        if (now.kind === 'replay') {
          return { kind: 'replayed' as const };
        }
        await assertSingleLiveTrip(tx, id, companyId);
        // Identity, not only the driver: a reattempt can give the parcel to the same
        // driver on a new shipment. Proof captured against the old trip must not land on the new one.
        if (now.kind === 'holder' && pre.kind === 'holder' && now.shipmentId !== pre.shipmentId) {
          throw new ConflictException(
            'The parcel was reassigned while this proof of delivery was being captured. Reload and capture again.',
          );
        }
        if (
          now.kind === 'ops' &&
          pre.kind === 'ops' &&
          (now.liveId !== pre.liveId || now.liveDriverId !== pre.liveDriverId)
        ) {
          throw new ConflictException(
            'The parcel was reassigned while this proof of delivery was being captured. Reload and capture again.',
          );
        }
        const current = await tx.waybill.findFirst({ where: { id, companyId }, select: { status: true } });
        if (current?.status === 'DELIVERED') {
          // Proof is evidence. Once a parcel is delivered its proof is not replaced.
          throw new ConflictException('This parcel is already delivered; its proof of delivery cannot be replaced.');
        }
        // A parcel returned or cancelled while the proof was uploading is not with the driver any more.
        // The status is read under the lock, so this is the status the write lands on.
        if (!current || !DRIVER_HELD_WAYBILL_STATUSES.includes(current.status)) {
          throw new ConflictException(
            'This parcel is no longer with a driver for delivery. Reload and check its status. Nothing was recorded.',
          );
        }

        await tx.waybill.updateMany({
          where: { id, companyId },
          data: {
            status: 'DELIVERED',
            podRecipient: dto.recipient,
            podDeliveredAt: new Date(),
            ...(podSignatureUrl && { podSignatureUrl }),
            ...(podImageUrl && { podImageUrl }),
            ...(scannedCodes.length && { podScannedCodes: scannedCodes }),
          },
        });
        // The live shipment follows the waybill, as in PATCH and ePOD. Left IN_TRANSIT,
        // it would still name a driver as holder of a parcel that is already delivered.
        await tx.shipment.updateMany({
          where: { waybillId: id, companyId, status: { in: [...LIVE_SHIPMENT_STATUSES] } },
          data: { status: 'DELIVERED', deliveredAt: new Date() },
        });
        const row = await tx.waybill.findFirst({ where: { id, companyId } });
        writeReturned = true;
        return { kind: 'written' as const, row };
      });

      if (outcome.kind === 'replayed') {
        // The delivery was already recorded by an earlier request. Nothing is
        // attached, so the objects uploaded for this request are removed below.
        await this.removeUploads(uploaded);
        return withoutCapabilityTokens(await this.prisma.withTenant(companyId, (tx) =>
          tx.waybill.findFirst({ where: { id, companyId } })));
      }
      delivered = outcome.row;
    } catch (err) {
      if (writeReturned) {
        this.logger.error(
          `POD commit outcome unknown for waybill ${id}; kept uploads for reconciliation: ${uploaded.join(', ')}`,
        );
      } else {
        await this.removeUploads(uploaded);
      }
      throw err;
    }

    // Notify the customer their parcel was delivered + request rating.
    void this.notifications.notifyWaybillStatus(delivered);
    // Fire-and-forget: never let a Shopify push rejection become an
    // unhandledRejection that could crash the process.
    void this.ecommerce.pushStatusToShopify(delivered).catch((e) =>
      this.logger.warn(`Shopify status push failed: ${e?.message}`),
    );
    // The notification fan-out above gets the raw row (it needs the token to
    // build the rating link); only the response is redacted.
    return withoutCapabilityTokens(delivered);
  }

  /**
   * Who may record this delivery, decided from the rows as they are when called.
   * Call it inside a transaction; under the waybill lock the answer is stable.
   *
   * - 'holder': a driver who holds the LIVE shipment. `shipmentId` names it.
   * - 'replay': a driver whose delivery already committed and whose response was
   *   lost. The same driver delivered the newest trip to the same recipient, so the
   *   request is answered from the record and nothing is written or uploaded.
   * - 'ops': an operations caller, with no custody rule of its own.
   *
   * A driver who holds nothing gets 403. A history-only shipment never grants custody.
   */
  private async decideDeliveryCustody(
    tx: Prisma.TransactionClient,
    id: string,
    companyId: string,
    caller: { isDriverCaller: boolean; userId?: string; recipient: string; capturedAt: Date | null; shipmentId: string | null },
  ): Promise<
    | { kind: 'holder'; shipmentId: string }
    | { kind: 'replay' }
    | { kind: 'ops'; liveId: string | null; liveDriverId: string | null }
  > {
    if (!caller.isDriverCaller) {
      // An operations caller may name the trip it records for. If that is no longer the LIVE trip,
      // the proof belongs to a trip that has gone and must not complete the current one.
      // The LIVE trip seen here (or its absence) is returned, so the locked write can compare it:
      // a caller that named no trip must not complete a trip assigned while its proof uploaded.
      // The driver is returned too. assignDriver can change the driver of the same trip (same id),
      // which an id-only comparison would miss, and the proof would then complete the new driver's trip.
      const liveNow = pickLiveShipment(await findShipmentRows(tx, id, companyId));
      // A proof is captured against a LIVE trip. With none, there is nothing to attribute it to, and
      // a trip assigned later (between the form loading and submission) must not take the proof.
      // Same rule as the ePOD capture.
      if (!liveNow) {
        const current = await tx.waybill.findFirst({ where: { id, companyId }, select: { status: true } });
        if (current?.status === 'DELIVERED') {
          throw new ConflictException('This parcel is already delivered; its proof of delivery cannot be replaced.');
        }
        throw new ConflictException(
          'This parcel has no live trip. Assign a driver or reattempt it first, then capture the proof on that trip.',
        );
      }
      if (caller.shipmentId !== null && liveNow.id !== caller.shipmentId) {
        throw new ConflictException(
          'This parcel moved to a new trip while this proof was being captured. Reload and capture again.',
        );
      }
      return { kind: 'ops', liveId: liveNow?.id ?? null, liveDriverId: liveNow?.driverId ?? null };
    }
    const driver = caller.userId
      ? await tx.driver.findFirst({ where: { userId: caller.userId, companyId, isActive: true }, select: { id: true } })
      : null;
    const rows = await findShipmentRows(tx, id, companyId);
    const live = pickLiveShipment(rows);
    if (driver && live && live.driverId === driver.id) {
      // The proof must name the trip that holds the parcel now. A reattempt can hand
      // the parcel back to the same driver on a new shipment; a proof from the old one is refused.
      if (caller.shipmentId !== live.id) {
        throw new ConflictException(
          'This parcel moved to a new trip while this proof was being captured. Reload and capture again.',
        );
      }
      // No clock comparison here. A device clock behind the server would refuse a correct
      // proof for the live trip. An earlier attempt's queued proof names that attempt's
      // shipment, which is refused by the identity check above.
      return { kind: 'holder', shipmentId: live.id };
    }
    const waybill = await tx.waybill.findFirst({
      where: { id, companyId },
      select: { status: true, podRecipient: true },
    });
    const newest = pickCurrentShipment(rows);
    if (
      driver &&
      waybill?.status === 'DELIVERED' &&
      waybill.podRecipient === caller.recipient &&
      newest?.status === 'DELIVERED' &&
      newest.driverId === driver.id &&
      newest.id === caller.shipmentId
    ) {
      return { kind: 'replay' };
    }
    throw new ForbiddenException('This waybill is not assigned to you');
  }

  /** Removes objects uploaded for a capture that did not commit. Best effort. */
  private async removeUploads(keys: string[]): Promise<void> {
    await Promise.all(
      keys.map((key) =>
        this.storage.delete(key).catch((e) =>
          this.logger.warn(`Could not remove uncommitted POD object ${key}: ${e?.message}`),
        ),
      ),
    );
  }

  async getReceipt(id: string, companyId: string) {
    const waybill = await this.findOne(id, companyId);
    const company = await this.prisma.withTenant(companyId, (tx) =>
      tx.company.findUnique({
        where: { id: companyId },
        select: { name: true, brandName: true, phone: true, email: true, address: true, city: true, country: true },
      }));

    const PDFDocument = (await import('pdfkit')).default;
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve, reject) => {
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    const M = 48; const W = 595;
    const brand = (company as any)?.brandName || company?.name || 'FlowOps';

    // Header
    doc.font('Helvetica-Bold').fontSize(20).fillColor('#0b1530').text('WAYBILL RECEIPT', M, M);
    doc.font('Helvetica').fontSize(10).fillColor('#555')
      .text(brand, M, M + 26)
      .text([company?.address, company?.city, company?.country].filter(Boolean).join(', ') || '', M, M + 40)
      .text([company?.phone, company?.email].filter(Boolean).join(' · ') || '', M, M + 54);
    doc.moveTo(M, M + 72).lineTo(W - M, M + 72).strokeColor('#ddd').stroke();
    doc.y = M + 84;

    // Tracking
    doc.font('Helvetica-Bold').fontSize(14).fillColor('#0b1530')
      .text(`Tracking #: ${waybill.trackingNumber}`, M, doc.y);
    doc.moveDown(0.3);
    doc.font('Helvetica').fontSize(10).fillColor('#333')
      .text(`Status: ${waybill.status.replace(/_/g, ' ')}    Created: ${new Date(waybill.createdAt).toLocaleDateString('en-ZA')}`);
    doc.moveDown(0.8);

    // Sender
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0b1530').text('FROM (Sender)');
    doc.font('Helvetica').fontSize(9).fillColor('#333')
      .text(waybill.senderName).text(`${waybill.senderPhone}${waybill.senderEmail ? ' · ' + waybill.senderEmail : ''}`).text(waybill.senderAddress);
    doc.moveDown(0.6);

    // Receiver
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0b1530').text('TO (Recipient)');
    doc.font('Helvetica').fontSize(9).fillColor('#333')
      .text(waybill.recipientName).text(`${waybill.recipientPhone}${waybill.recipientEmail ? ' · ' + waybill.recipientEmail : ''}`).text(waybill.recipientAddress);
    doc.moveDown(0.8);

    // Parcel
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0b1530').text('PARCEL DETAILS');
    doc.font('Helvetica').fontSize(9).fillColor('#333');
    if (waybill.description) doc.text(`Description: ${waybill.description}`);
    if (waybill.weight) doc.text(`Weight: ${waybill.weight} kg`);
    if (waybill.dimensions) doc.text(`Dimensions: ${waybill.dimensions}`);
    if (waybill.totalAmount) doc.text(`Declared value: ZAR ${waybill.totalAmount.toFixed(2)}`);
    if (waybill.codAmount) doc.text(`COD amount: ZAR ${waybill.codAmount.toFixed(2)}`);
    doc.moveDown(0.8);

    // POD
    if (waybill.podDeliveredAt || waybill.podRecipient) {
      doc.font('Helvetica-Bold').fontSize(11).fillColor('#0b1530').text('PROOF OF DELIVERY');
      doc.font('Helvetica').fontSize(9).fillColor('#333');
      if (waybill.podRecipient) doc.text(`Received by: ${waybill.podRecipient}`);
      if (waybill.podDeliveredAt) doc.text(`Delivered: ${new Date(waybill.podDeliveredAt).toLocaleString('en-ZA')}`);
      doc.moveDown(0.8);
    }

    // Footer
    doc.font('Helvetica').fontSize(8).fillColor('#999')
      .text(`Generated by ${brand} · ${new Date().toLocaleDateString('en-ZA')}`, M, 750)
      .text('System-generated receipt. For queries contact the operator above.', M, 762);

    doc.end();
    const buffer = await done;
    return { buffer, filename: `receipt-${waybill.trackingNumber}.pdf`, contentType: 'application/pdf' };
  }

  // ── AI POD quality review ─────────────────────────────────────────

  async getAssist(id: string, companyId: string) {
    const waybill = await this.findOne(id, companyId);
    const issues: string[] = [];
    const warnings: string[] = [];

    if (!waybill.podSignatureUrl) issues.push('Missing POD signature');
    if (!waybill.podRecipient) issues.push('Missing recipient name on POD');
    if (!waybill.podImageUrl) warnings.push('No parcel photo attached');
    if (!waybill.podDeliveredAt) issues.push('Delivery timestamp not recorded');

    const completenessScore = 1 - issues.length * 0.25 - warnings.length * 0.1;

    return {
      waybillId: id,
      completenessScore: Math.max(0, completenessScore),
      podReady: issues.length === 0,
      blockingIssues: issues,
      warnings,
      suggestions: warnings.length > 0
        ? ['Add parcel photo for better POD completeness']
        : ['POD is complete'],
    };
  }

  // ── Inbox (AI extraction) ─────────────────────────────────────────

  async getInbox(companyId: string, query?: any) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.waybillInboxItem.findMany({
        where: { companyId, status: { not: 'COMMITTED' } },
        orderBy: { createdAt: 'desc' },
        take: Number(query?.limit) || 50,
      }));
  }

  async getInboxStats(companyId: string) {
    const [pending, ready, failed, total] = await Promise.all([
      // Four independent counts, each in its own tenant context so they keep
      // separate connections and stay concurrent.
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybillInboxItem.count({ where: { companyId, status: 'PENDING' } })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybillInboxItem.count({ where: { companyId, status: 'READY' } })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybillInboxItem.count({ where: { companyId, status: 'FAILED' } })),
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybillInboxItem.count({ where: { companyId } })),
    ]);
    return { pending, ready, failed, total };
  }

  async uploadInbox(companyId: string, file: Express.Multer.File) {
    FileUploadValidator.validate(file, { category: 'document', maxSize: 10 * 1024 * 1024 });
    const safeMime = file.mimetype.toLowerCase().split(';', 1)[0].trim();
    const extensionByMime: Record<string, string> = {
      'application/pdf': 'pdf',
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/tiff': 'tiff',
    };
    // Same ordering rule as `recordDelivery`: refuse before uploading.
    //
    // The inbox scan is what a waybill is later extracted from, and `fileUrl` is
    // handed to `aiExtract` and stored on the row. Uploading first and then
    // failing on the URL would leave the scan in the bucket with no row pointing
    // at it — an orphan nobody can find and nobody can delete — while the
    // operator sees only a 500.
    if (!this.storage.hasPublicBase()) {
      throw new ServiceUnavailableException(
        'Waybill inbox upload is unavailable on this deployment: ' +
          'CLOUDFLARE_R2_PUBLIC_URL is not configured, so the scan could not be ' +
          'read back for extraction. No item was created.',
      );
    }
    const key = `waybills/inbox/${companyId}/${uuid()}.${extensionByMime[safeMime]}`;

    await this.storage.upload(key, file.buffer, safeMime);
    const fileUrl = this.storage.publicFileUrl(key);

    // Create inbox item in EXTRACTING state
    const item = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybillInboxItem.create({
        data: { companyId, fileUrl, fileKey: key, mimeType: file.mimetype, status: 'EXTRACTING' },
      }));

    // AI extraction — uses Groq Vision (llama-3.2-90b-vision) to extract waybill fields
    await this.aiExtract(companyId, item.id, fileUrl);

    // The item was created in this method for this company, but re-read it WITH the
    // companyId: the row has been through aiExtract since, and a by-id re-read is
    // exactly the shape that lets one tenant's id resolve another tenant's row.
    const ready = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybillInboxItem.findFirst({ where: { id: item.id, companyId } }));

    // Live-refresh the Waybill Inbox UI (frontend listens for these).
    this.safeEmit(() => this.gateway.emitWaybillInboxChanged(companyId, ready));
    this.safeEmit(() => this.gateway.emitInboxItemStatus(companyId, item.id, ready?.status ?? 'READY'));

    return ready;
  }

  /**
   * `companyId` is required because every write in here used to address the row
   * by id alone. That is the shape the rest of this module has been closing:
   * an id-only write resolves whatever row has that id, tenant or not, and RLS
   * cannot help because the statement names no company. Taking the tenant and
   * passing it into the WHERE clause makes the write correct on its own, not
   * only under RLS.
   *
   * No transaction is held across the Groq call. A connection held open for
   * the duration of an HTTP request to a third party is a connection every
   * other request in the pool is waiting on.
   */
  private async aiExtract(companyId: string, itemId: string, fileUrl?: string) {
    const apiKey = process.env.GROQ_API_KEY;

    // updateMany with the tenant in the WHERE, so the row this method was
    // handed cannot be a row from another company.
    const mark = (data: any) =>
      this.prisma.withTenant(companyId, (tx) =>
        tx.waybillInboxItem.updateMany({ where: { id: itemId, companyId }, data }));

    if (!apiKey || !fileUrl) {
      // Fallback: mark as READY with empty fields so operator can fill manually
      await mark({
        status: 'READY', aiConfidence: 0, extractedData: { _note: 'AI extraction unavailable — fill fields manually', senderName: '', senderPhone: '', senderAddress: '', recipientName: '', recipientPhone: '', recipientAddress: '' },
      });
      return;
    }

    try {
      const prompt = `You are an AI that extracts waybill/shipping document data from images. Extract these fields from the document image:
- senderName, senderPhone, senderAddress, senderEmail
- recipientName, recipientPhone, recipientAddress, recipientEmail
- weight (kg), dimensions, description, totalAmount, codAmount
- trackingNumber/reference (if visible)

Return ONLY valid JSON: { senderName, senderPhone, senderAddress, senderEmail, recipientName, recipientPhone, recipientAddress, recipientEmail, weight, dimensions, description, totalAmount, codAmount, reference, confidence }
Set confidence 0.0-1.0 based on how clearly you could read the document. Use null for fields you cannot determine.`;

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: 'llama-3.2-90b-vision-preview',
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              { type: 'image_url', image_url: { url: fileUrl } },
            ],
          }],
          temperature: 0.1,
          max_tokens: 800,
          response_format: { type: 'json_object' },
        }),
      });

      if (!res.ok) {
        this.logger.warn(`Groq Vision API error ${res.status} — falling back to manual entry`);
        await mark({
          status: 'READY', aiConfidence: 0, aiError: `API error: ${res.status}`, extractedData: { _note: 'AI extraction failed — fill fields manually', senderName: '', senderPhone: '', senderAddress: '', recipientName: '', recipientPhone: '', recipientAddress: '' },
        });
        return;
      }

      const data: any = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      const extracted = content ? JSON.parse(content) : null;

      if (!extracted) {
        await mark({
          status: 'READY', aiConfidence: 0, extractedData: { _note: 'AI returned no data', senderName: '', senderPhone: '', senderAddress: '', recipientName: '', recipientPhone: '', recipientAddress: '' },
        });
        return;
      }

      const confidence = typeof extracted.confidence === 'number' ? extracted.confidence : 0.75;

      await mark({
        status: 'READY',
        aiConfidence: confidence,
        extractedData: { ...extracted, confidence },
      });

      this.logger.log(`AI extracted waybill fields (confidence: ${confidence}) for item ${itemId}`);
    } catch (err: any) {
      this.logger.warn(`AI extraction failed: ${err?.message} — falling back to manual`);
      await mark({
        status: 'READY', aiConfidence: 0, aiError: err?.message, extractedData: { _note: 'AI extraction error — fill fields manually', senderName: '', senderPhone: '', senderAddress: '', recipientName: '', recipientPhone: '', recipientAddress: '' },
      });
    }
  }

  /** @deprecated — replaced by aiExtract */
  private async stubExtract(companyId: string, itemId: string) {
    await this.aiExtract(companyId, itemId);
  }

  async commitInboxItem(itemId: string, companyId: string, overrides?: any) {
    const item = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybillInboxItem.findFirst({ where: { id: itemId, companyId } }));
    if (!item) throw new NotFoundException('Inbox item not found');
    if (item.status !== 'READY') {
      throw new BadRequestException(`Cannot commit item with status: ${item.status}`);
    }

    const extracted: any = item.extractedData || {};
    const waybillData = { ...extracted, ...overrides };

    // Claim the item BEFORE creating the waybill, not after.
    //
    // The old order read READY, created the waybill, then wrote COMMITTED.
    // Two people committing the same scanned document would both pass the
    // read and both create — one invoiceable waybill each, from one piece of
    // paper. The pre-check cannot see that; the WHERE clause can.
    //
    // Claiming first means a failure in create() would leave the item stuck
    // COMMITTED with nothing behind it, so that is rolled back rather than
    // left as a hole in the queue.
    await claimTransition(
      () =>
        this.prisma.withTenant(companyId, (tx) =>
          tx.waybillInboxItem.updateMany({
            where: { id: itemId, companyId, status: 'READY' },
            data: { status: 'COMMITTED' },
          }),
        ),
      'This inbox item was already committed by someone else.',
    );

    let waybill: any;
    try {
      waybill = await this.create(companyId, waybillData);
    } catch (e) {
      // Put the item back so the queue is not silently missing it. The caller
      // sees the original error, not this rollback.
      await this.prisma
        .withTenant(companyId, (tx) =>
          tx.waybillInboxItem.updateMany({
            where: { id: itemId, companyId, status: 'COMMITTED' },
            data: { status: 'READY' },
          }))
        .catch(() => undefined);
      throw e;
    }

    await this.prisma.withTenant(companyId, (tx) =>
      tx.waybillInboxItem.updateMany({
        where: { id: itemId, companyId },
        data: { waybillId: waybill.id },
      }));

    // Live-refresh the inbox: item leaves the queue, new waybill appears.
    this.safeEmit(() => this.gateway.emitInboxItemStatus(companyId, itemId, 'COMMITTED'));
    this.safeEmit(() => this.gateway.emitWaybillInboxChanged(companyId, { id: itemId, status: 'COMMITTED', waybillId: waybill.id }));

    return waybill;
  }

  async deleteInboxItem(itemId: string, companyId: string) {
    const item = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybillInboxItem.findFirst({ where: { id: itemId, companyId } }));
    if (!item) throw new NotFoundException('Inbox item not found');
    if (item.fileKey) await this.storage.delete(item.fileKey);
    return this.prisma.withTenant(companyId, (tx) =>
      tx.waybillInboxItem.deleteMany({ where: { id: itemId, companyId } }));
  }

  // ── Helpers ───────────────────────────────────────────────────────

  /**
   * The number is "highest count so far + 1", so two waybills created at the
   * same moment both count the same rows and both derive the same number.
   * Tracking numbers are the customer-facing identifier — a collision would
   * put two parcels behind one tracking page.
   *
   * There is no unique index to catch this (the column allows duplicates), so
   * it cannot be retried on a constraint violation the way claim or version
   * numbers are. What it can do is allocate inside a tenant context — which is
   * required for RLS anyway — and say plainly that the number is not
   * collision-proof. Closing that properly needs a per-tenant sequence, which
   * is why skuSequences exists for SKUs; doing the same here is a change to
   * how tracking numbers are minted and belongs in its own piece of work.
   */
  private async generateTrackingNumber(companyId: string): Promise<string> {
    const year = new Date().getFullYear().toString().slice(-2);
    const count = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.count({ where: { companyId } }));
    const seq = String(count + 1).padStart(6, '0');
    return `FO${year}${seq}`;
  }

  /**
   * Bulk import waybills from a CSV file.
   * Expected columns: senderName, senderPhone, senderAddress, recipientName,
   * recipientPhone, recipientAddress, recipientEmail, weight, description,
   * codAmount, totalAmount
   */
  async bulkImportCsv(companyId: string, file: Express.Multer.File) {
    FileUploadValidator.validate(file, { category: 'csv', maxSize: 5 * 1024 * 1024 });

    const content = file.buffer.toString('utf-8');
    const lines = content.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length > 20_001) {
      throw new BadRequestException('CSV exceeds the 20,000-row import limit');
    }
    if (lines.some((line) => line.length > 64 * 1024)) {
      throw new BadRequestException('CSV contains a row that exceeds the 64 KiB limit');
    }
    if (lines.length < 2) {
      throw new BadRequestException('CSV must have a header row and at least one data row');
    }

    const headers = this.parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase().replace(/\s+/g, ''));
    const results: Array<{
      row: number;
      status: 'created' | 'failed' | 'duplicate';
      trackingNumber?: string;
      error?: string;
      recipientName?: string;
    }> = [];

    // Map common header variations
    const colMap = this.buildColumnMap(headers);

    for (let i = 1; i < lines.length; i++) {
      const values = this.parseCsvLine(lines[i]);
      if (values.every((v) => !v.trim())) continue; // skip empty rows

      try {
        const dto = this.mapRowToWaybill(values, colMap);

        // Validate required fields
        if (!dto.senderName || !dto.senderPhone || !dto.senderAddress) {
          results.push({ row: i + 1, status: 'failed', error: 'Missing sender details (name, phone, address)', recipientName: dto.recipientName });
          continue;
        }
        if (!dto.recipientName || !dto.recipientPhone || !dto.recipientAddress) {
          results.push({ row: i + 1, status: 'failed', error: 'Missing recipient details (name, phone, address)', recipientName: dto.recipientName });
          continue;
        }

        // Check plan limits
        await this.billing.assertCanCreate(companyId, 'waybill');

        const trackingNumber = await this.generateTrackingNumber(companyId);
        await this.prisma.withTenant(companyId, (tx) =>
          tx.waybill.create({ data: { ...dto, trackingNumber, companyId } }));

        results.push({ row: i + 1, status: 'created', trackingNumber, recipientName: dto.recipientName });
      } catch (err: any) {
        const msg = err?.message || 'Unknown error';
        if (msg.includes('Unique constraint') || msg.includes('already exists')) {
          results.push({ row: i + 1, status: 'duplicate', error: 'Duplicate entry', recipientName: values[colMap.recipientname ?? 0] });
        } else {
          results.push({ row: i + 1, status: 'failed', error: msg, recipientName: values[colMap.recipientname ?? 0] });
        }
      }
    }

    return {
      totalRows: lines.length - 1,
      created: results.filter((r) => r.status === 'created').length,
      failed: results.filter((r) => r.status === 'failed').length,
      duplicates: results.filter((r) => r.status === 'duplicate').length,
      results,
    };
  }

  private parseCsvLine(line: string): string[] {
    const result: string[] = [];
    let current = '';
    let inQuotes = false;
    for (const char of line) {
      if (char === '"') { inQuotes = !inQuotes; continue; }
      if (char === ',' && !inQuotes) { result.push(current.trim()); current = ''; continue; }
      current += char;
    }
    result.push(current.trim());
    return result;
  }

  private buildColumnMap(headers: string[]): Record<string, number> {
    const map: Record<string, number> = {};
    const aliases: Record<string, string[]> = {
      sendername: ['sendername', 'sender', 'from', 'fromname', 'sender_name'],
      senderphone: ['senderphone', 'sendertel', 'sender_phone', 'fromphone'],
      senderaddress: ['senderaddress', 'sender_address', 'fromaddress', 'pickup', 'pickupaddress'],
      recipientname: ['recipientname', 'recipient', 'to', 'toname', 'receiver', 'recipient_name'],
      recipientphone: ['recipientphone', 'recipienttel', 'recipient_phone', 'tophone', 'receiverphone'],
      recipientaddress: ['recipientaddress', 'recipient_address', 'toaddress', 'delivery', 'deliveryaddress', 'dropoff'],
      recipientemail: ['recipientemail', 'recipient_email', 'toemail', 'email'],
      weight: ['weight', 'kg', 'weightkg', 'mass'],
      description: ['description', 'desc', 'contents', 'items', 'parcel'],
      codamount: ['codamount', 'cod', 'cashondelivery', 'cod_amount', 'codvalue'],
      totalamount: ['totalamount', 'total', 'amount', 'value', 'total_amount'],
      dimensions: ['dimensions', 'dims', 'size'],
    };

    for (const [field, names] of Object.entries(aliases)) {
      const idx = headers.findIndex((h) => names.includes(h));
      if (idx !== -1) map[field] = idx;
    }
    return map;
  }

  private mapRowToWaybill(values: string[], colMap: Record<string, number>): any {
    const get = (key: string) => {
      const idx = colMap[key];
      return idx !== undefined && idx < values.length ? values[idx] || undefined : undefined;
    };
    const num = (key: string) => {
      const v = get(key);
      return v ? parseFloat(v) || undefined : undefined;
    };

    return {
      senderName: get('sendername') || '',
      senderPhone: get('senderphone') || '',
      senderAddress: get('senderaddress') || '',
      recipientName: get('recipientname') || '',
      recipientPhone: get('recipientphone') || '',
      recipientAddress: get('recipientaddress') || '',
      recipientEmail: get('recipientemail'),
      weight: num('weight'),
      description: get('description'),
      codAmount: num('codamount'),
      totalAmount: num('totalamount'),
      dimensions: get('dimensions'),
    };
  }
}
