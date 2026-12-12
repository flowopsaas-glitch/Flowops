import { BadRequestException, ConflictException, Injectable, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { EventsGateway } from '../gateway/events.gateway';
import { pickAllowed } from '../common/pick-allowed.util';
import { assertFleetDispatchAllowed } from '../fleet-maintenance/fleet-compliance';
import { DriverComplianceService } from '../common/compliance/driver-compliance.service';
import { withoutCapabilityTokens } from '../common/security/waybill-redaction.util';
import { withRedactedDriver } from '../common/security/driver-redaction.util';
import {
  assertNoOtherLiveShipment,
  assertWaybillLocked,
  isLiveShipment,
  lockWaybillForUpdate,
  lockWaybillsForUpdate,
} from './shipment-custody';

/** Client-writable Shipment fields (excludes id/companyId/timestamps). */
const SHIPMENT_FIELDS = [
  'status', 'waybillId', 'driverId', 'userId',
  'currentLat', 'currentLng', 'estimatedDelivery', 'deliveredAt',
] as const;

@Injectable()
export class ShipmentsService {
  private readonly logger = new Logger(ShipmentsService.name);

  constructor(
    private prisma: PrismaService,
    private gateway: EventsGateway,
    private compliance: DriverComplianceService,
  ) {}

  /**
   * Validate the tenant-owned references a shipment write is allowed to carry.
   *
   * A shipment row links a waybill to a driver; both must belong to the caller's
   * company. Without this, `POST /shipments { waybillId: <other tenant> }`
   * silently attached this tenant's row to another tenant's parcel, and a driver
   * from any tenant could be assigned here (bypassing dispatch entirely).
   * When a driver is being (re)assigned, the shared compliance policy applies —
   * this is a dispatch decision however it is made.
   */
  private async assertReferences(
    companyId: string,
    data: any,
    assigningDriver: boolean,
    // The client to read through. Deliberately required rather than defaulted
    // to this.prisma: both callers hold a tenant context, and a default would
    // leave a live code path that validates references OUTSIDE one — the
    // check that decides whether another tenant's waybill or driver may be
    // attached to this tenant's shipment.
    client: Prisma.TransactionClient,
  ) {
    if (data.waybillId) {
      const waybill = await client.waybill.findFirst({
        where: { id: data.waybillId, companyId },
        select: { id: true },
      });
      if (!waybill) throw new BadRequestException('waybillId does not belong to this company');
    }
    if (data.driverId) {
      const driver = await client.driver.findFirst({
        where: { id: data.driverId, companyId },
        select: {
          id: true, companyId: true, currentKm: true, nextServiceKm: true, nextServiceDate: true,
        },
      });
      if (!driver) throw new BadRequestException('driverId does not belong to this company');
      if (assigningDriver) {
        assertFleetDispatchAllowed(driver);
        await this.compliance.assertDispatchable(data.driverId, companyId, {}, client);
      }
    }
  }

  private safeEmit(fn: () => void): void {
    try { fn(); } catch (err: any) { this.logger.warn(`Shipment realtime emit failed: ${err?.message ?? err}`); }
  }

  async findAll(companyId: string, query?: any) {
    const where: any = { companyId };
    if (query?.status) where.status = query.status;
    return this.prisma.withTenant(companyId, (tx) =>
      tx.shipment.findMany({
        where,
        include: {
          waybill: { select: { trackingNumber: true, recipientName: true, recipientAddress: true } },
          driver: { select: { name: true, phone: true, vehicleType: true } },
        },
        orderBy: { updatedAt: 'desc' },
        take: 200,
      }));
  }

  async findLive(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.shipment.findMany({
        where: { companyId, status: 'IN_TRANSIT' },
        include: {
          waybill: { select: { trackingNumber: true, recipientName: true, recipientAddress: true, status: true } },
          driver: { select: { id: true, name: true, phone: true, lastLat: true, lastLng: true } },
        },
      }));
  }

  /**
   * Shipment ops-health — the movement view: status funnel, in-transit risk
   * (ETA-breached + stalled with no update), and average transit time. Distinct
   * from the dashboard's on-time KPI (delivery outcome) and the ops
   * exception-SLA (failed/returned waybills) — this is about shipments still
   * moving. Tenant-scoped, read-only.
   */
  async health(companyId: string) {
    const now = Date.now();
    const STALL_HOURS = 24;
    const d30 = new Date(now - 30 * 86_400_000);

    // One context for the whole movement view. Three reads, one answer, one
    // tenant boundary — three separately established boundaries would be three
    // chances to get one wrong, and RLS only ever subtracts rows, so a mistake
    // here shows up as a number that is quietly too small.
    const [byStatus, inTransit, deliveredRecent] = await this.prisma.withTenant(
      companyId,
      (tx) =>
        Promise.all([
          tx.shipment.groupBy({
            by: ['status'],
            where: { companyId },
            _count: { _all: true },
          }),
          tx.shipment.findMany({
            where: { companyId, status: 'IN_TRANSIT' },
            select: {
              id: true, estimatedDelivery: true, updatedAt: true, createdAt: true,
              waybill: { select: { trackingNumber: true, recipientName: true, recipientAddress: true } },
              driver: { select: { name: true } },
            },
            orderBy: { updatedAt: 'asc' },
            take: 500,
          }),
          tx.shipment.findMany({
            where: { companyId, status: 'DELIVERED', deliveredAt: { gte: d30 } },
            select: { createdAt: true, deliveredAt: true },
          }),
        ]),
    );

    const statusCounts: Record<string, number> = { PENDING: 0, IN_TRANSIT: 0, DELIVERED: 0, FAILED: 0 };
    for (const r of byStatus) statusCounts[r.status] = r._count._all;

    let etaBreaches = 0;
    let stalled = 0;
    const watch: any[] = [];
    for (const s of inTransit) {
      const etaBreached = s.estimatedDelivery ? new Date(s.estimatedDelivery).getTime() < now : false;
      const stallHours = (now - new Date(s.updatedAt).getTime()) / 3_600_000;
      const isStalled = stallHours >= STALL_HOURS;
      if (etaBreached) etaBreaches += 1;
      if (isStalled) stalled += 1;
      if (etaBreached || isStalled) {
        watch.push({
          id: s.id,
          trackingNumber: s.waybill?.trackingNumber ?? '—',
          recipient: s.waybill?.recipientName ?? s.waybill?.recipientAddress ?? '—',
          driver: s.driver?.name ?? null,
          etaBreached,
          stalled: isStalled,
          stalledHours: Math.round(stallHours * 10) / 10,
          ageHours: Math.round(((now - new Date(s.createdAt).getTime()) / 3_600_000) * 10) / 10,
        });
      }
    }
    // Worst first: ETA breaches, then longest stalled.
    watch.sort((a, b) => Number(b.etaBreached) - Number(a.etaBreached) || b.stalledHours - a.stalledHours);

    let transitSum = 0;
    for (const s of deliveredRecent) {
      if (s.deliveredAt) transitSum += (new Date(s.deliveredAt).getTime() - new Date(s.createdAt).getTime()) / 3_600_000;
    }
    const avgTransitHours = deliveredRecent.length ? Math.round((transitSum / deliveredRecent.length) * 10) / 10 : null;

    const total = Object.values(statusCounts).reduce((a, b) => a + b, 0);

    return {
      statusCounts,
      total,
      inTransit: statusCounts.IN_TRANSIT,
      etaBreaches,
      stalled,
      healthyInTransit: Math.max(0, statusCounts.IN_TRANSIT - watch.length),
      avgTransitHours,
      deliveredLast30: deliveredRecent.length,
      stallHours: STALL_HOURS,
      watch: watch.slice(0, 10),
      note:
        'Status funnel covers all shipments. In-transit risk flags ETA-breached or stalled (no update in 24h) shipments; average transit is over deliveries in the last 30 days.',
    };
  }

  async findOne(id: string, companyId: string) {
    const s = await this.prisma.withTenant(companyId, (tx) =>
      tx.shipment.findFirst({
        where: { id, companyId },
        include: { waybill: true, driver: true },
      }));
    if (!s) throw new NotFoundException('Shipment not found');
    // The nested waybill is a full row: it carries the rating, live-tracking and
    // return capabilities. This route is open to USER, WAREHOUSE and AGENT too.
    // The driver is a whole row too: PIN hash, rating token and session state.
    return withRedactedDriver({ ...s, waybill: s.waybill ? withoutCapabilityTokens(s.waybill) : s.waybill });
  }

  async create(companyId: string, dto: any) {
    const data = pickAllowed(dto, SHIPMENT_FIELDS) as any;
    // Validating the references and writing the row share one context. The
    // insert decides which tenant this shipment belongs to, and the checks
    // above decide whether another tenant's waybill or driver may be attached
    // to it — one boundary for the decision and the record of it.
    return this.prisma.withTenant(companyId, async (tx) => {
      await this.assertReferences(companyId, data, Boolean(data.driverId), tx);
      // One live shipment per waybill. Lock the waybill first, so two creates
      // cannot both see "no live shipment" and both insert one.
      if (data.waybillId) {
        assertWaybillLocked(await lockWaybillForUpdate(tx, data.waybillId, companyId));
        if (isLiveShipment(data.status ?? 'PENDING')) {
          await assertNoOtherLiveShipment(tx, data.waybillId, companyId);
        }
      }
      return tx.shipment.create({ data: { ...data, companyId } as any });
    });
  }

  async update(id: string, companyId: string, dto: any) {
    const data = pickAllowed(dto, SHIPMENT_FIELDS) as any;

    // Ownership, reference validation and the write run in ONE context. They
    // are one decision: "may this tenant attach these references to this
    // shipment, and record it". Split across contexts, the write at the end
    // targets `id` alone — safe only because of what the read above returned,
    // which is an argument about this code rather than a fact about the row.
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const select = { id: true, driverId: true, status: true, waybillId: true, reattemptOfId: true, createdAt: true } as const;
      const before = await tx.shipment.findFirst({ where: { id, companyId }, select });
      if (!before) throw new NotFoundException('Shipment not found');

      // Only a change to the waybill, the status or the driver affects custody.
      // A position update (GPS) does not, so it skips the lock.
      const touchesCustody = data.waybillId !== undefined || data.status !== undefined || data.driverId !== undefined;
      if (!touchesCustody) {
        await this.assertReferences(companyId, data, false, tx);
        return tx.shipment.update({ where: { id }, data });
      }

      // Lock every waybill this write touches, then read the shipment again
      // under the lock. Otherwise a concurrent move could change waybillId
      // between the read above and the lock.
      const targetWaybillId = data.waybillId ?? before.waybillId;
      assertWaybillLocked(await lockWaybillsForUpdate(tx, [before.waybillId, targetWaybillId], companyId));
      const owned = await tx.shipment.findFirst({ where: { id, companyId }, select });
      if (!owned) throw new NotFoundException('Shipment not found');
      // The lock above covers the waybills read BEFORE the lock. If a concurrent
      // move changed this shipment's waybill in between, the lock does not cover
      // the waybill it now sits on, so the chain check below cannot be trusted.
      // Refuse rather than check against an unlocked row.
      if (owned.waybillId !== before.waybillId) {
        throw new ConflictException('This shipment was moved by someone else first — refresh and try again.');
      }

      // A driver change on this endpoint IS a dispatch: same references check and same compliance
      // policy as auto-dispatch. It is judged against the locked row, not the read above, which
      // can be stale: a concurrent write may have changed the driver since. Re-setting the driver
      // the shipment already has is a no-op, not a new dispatch.
      const assigning = Boolean(data.driverId) && data.driverId !== owned.driverId;
      await this.assertReferences(companyId, data, assigning, tx);

      // A trip that is not LIVE is history, and history stays on its waybill. Moved, a failed trip
      // could be revived on the new waybill after a newer trip on the old one had superseded it,
      // because supersession is checked only against the waybill the trip is on at the time.
      if (targetWaybillId !== owned.waybillId && !isLiveShipment(owned.status)) {
        throw new ConflictException('A failed or closed trip stays on its waybill and cannot be moved.');
      }

      // A live trip that moves off its waybill takes its supersession with it. An older FAILED trip on
      // that waybill was superseded BY this trip, so once this trip leaves, the failed trip would look
      // current, and a later revive could put it back in custody. Refuse the move that would erase that.
      if (targetWaybillId !== owned.waybillId && isLiveShipment(owned.status)) {
        const others = await tx.shipment.findMany({
          where: { waybillId: owned.waybillId, companyId, id: { not: id } },
          select: { id: true, createdAt: true, status: true },
        });
        const ownTime = owned.createdAt ? new Date(owned.createdAt).getTime() : 0;
        const erasesFailure = others.some((t) => {
          if (t.status !== 'FAILED') return false;
          const time = t.createdAt ? new Date(t.createdAt).getTime() : 0;
          return time < ownTime || (time === ownTime && t.id < id);
        });
        if (erasesFailure) {
          throw new ConflictException(
            'This trip supersedes a failed trip on its waybill. Moving it would erase that history, so it cannot move.',
          );
        }
      }

      // A reattempt chain stays on one waybill. Moving a linked shipment, or a
      // parent that has a reattempt, would split its history from its new trip.
      // Unlinked shipments move as before.
      if (targetWaybillId !== owned.waybillId) {
        const hasReattempt = owned.reattemptOfId != null
          || (await tx.shipment.findFirst({ where: { reattemptOfId: id, companyId }, select: { id: true } })) !== null;
        if (hasReattempt) {
          throw new ConflictException(
            'This shipment is part of a reattempt chain and cannot move to another waybill.',
          );
        }
      }

      const resultingStatus = data.status ?? owned.status;
      const revives = !isLiveShipment(owned.status) && isLiveShipment(resultingStatus);
      // A failed attempt that a later attempt points at is history. Making it live again would
      // put an older trip back in custody, and proof naming it would be eligible again.
      if (revives) {
        const laterAttempt = await tx.shipment.findFirst({
          where: { reattemptOfId: id, companyId },
          select: { id: true },
        });
        if (laterAttempt) {
          throw new ConflictException('This shipment has a later reattempt and cannot be made live again.');
        }
        // A trip is superseded when any newer trip exists on the waybill, linked or not. Assignment
        // opens an unlinked trip after a failure, so the reattempt link alone does not show the chain.
        // Newest first, the same order as the custody rule: createdAt, then id.
        const trips = await tx.shipment.findMany({
          where: { waybillId: owned.waybillId, companyId },
          select: { id: true, createdAt: true },
        });
        const ownTime = owned.createdAt ? new Date(owned.createdAt).getTime() : 0;
        const superseded = trips.some((t) => {
          if (t.id === id) return false;
          const time = t.createdAt ? new Date(t.createdAt).getTime() : 0;
          return time > ownTime || (time === ownTime && t.id > id);
        });
        if (superseded) {
          throw new ConflictException('This shipment has a newer trip on its waybill and cannot be made live again.');
        }
      }
      const movesOrRevives = targetWaybillId !== owned.waybillId || revives;
      if (isLiveShipment(resultingStatus) && movesOrRevives) {
        await assertNoOtherLiveShipment(tx, targetWaybillId, companyId, id);
      }
      return tx.shipment.update({ where: { id }, data });
    });

    // Emitted AFTER the transaction commits, not inside it: a socket event
    // describing a write that could still roll back would tell the dashboard
    // about a change that never happened.
    this.safeEmit(() => this.gateway.emitShipmentUpdate(companyId, {
      id: updated.id,
      waybillId: updated.waybillId,
      status: updated.status,
      driverId: updated.driverId,
    }));
    return updated;
  }

  async getRisk(waybillId: string, companyId: string) {
    const waybill = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findFirst({ where: { id: waybillId, companyId } }));
    if (!waybill) throw new NotFoundException('Waybill not found');
    return { riskLevel: waybill.riskLevel, riskScore: waybill.riskScore, riskNotes: waybill.riskNotes };
  }

  async recalculateRisk(companyId: string, dto: any) {
    // Without this, `{}` leaves `waybillId` undefined — and Prisma treats an
    // undefined filter as absent, so `findFirst({ id: undefined, companyId })`
    // silently returns the company's FIRST waybill. The "not found" guard below
    // then passes on a waybill nobody asked for, and the write at the end
    // targets whatever that row happened to be. Require it explicitly.
    const waybillId = typeof dto?.waybillId === 'string' ? dto.waybillId.trim() : '';
    if (!waybillId) throw new BadRequestException('waybillId is required');

    // The score is computed from the row and written back to it, so the read
    // and the write share one context. Written apart, the update targets `id`
    // alone and is correct only because of what the read above returned —
    // which is an argument about this method, not a fact about the row.
    //
    // (Scoping still does not make the pair atomic: withTenant sets no
    // isolation level, so another request can change the waybill between the
    // read and the write. The last writer wins, as it did before. What the
    // context adds is that neither statement can reach another tenant.)
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const waybill = await tx.waybill.findFirst({
        where: { id: waybillId, companyId },
      });
      if (!waybill) throw new NotFoundException('Waybill not found');

      // Rule-based risk scoring engine (replaces ML stub)
      let score = 0;
      const notes: string[] = [];

      // Factor 1: COD amount (high COD = higher risk of disputes/fraud)
      if (waybill.codAmount && waybill.codAmount > 5000) { score += 20; notes.push('High COD amount (>R5000)'); }
      else if (waybill.codAmount && waybill.codAmount > 2000) { score += 10; notes.push('Moderate COD amount'); }

      // Factor 2: Delivery attempts (multiple failures = escalating risk)
      if (waybill.attemptCount >= 3) { score += 35; notes.push('Max delivery attempts reached'); }
      else if (waybill.attemptCount >= 2) { score += 20; notes.push('Multiple delivery attempts'); }
      else if (waybill.attemptCount >= 1) { score += 10; notes.push('Previous failed attempt'); }

      // Factor 3: Address quality (missing geocoding = harder to deliver)
      if (!waybill.recipientLat || !waybill.recipientLng) { score += 15; notes.push('Address not geocoded'); }

      // Factor 4: Age (older undelivered waybills are higher risk)
      const ageDays = Math.floor((Date.now() - new Date(waybill.createdAt).getTime()) / 86_400_000);
      if (ageDays > 7 && waybill.status !== 'DELIVERED') { score += 20; notes.push(`Aging ${ageDays} days without delivery`); }
      else if (ageDays > 3 && waybill.status !== 'DELIVERED') { score += 10; notes.push(`${ageDays} days old`); }

      // Factor 5: Return-to-sender flagged
      if (waybill.returnToSender) { score += 30; notes.push('Marked for return-to-sender'); }

      // Normalize to 0-1 scale and assign risk level
      const riskScore = Math.min(score / 100, 1.0);
      const riskLevel = riskScore >= 0.7 ? 'CRITICAL' : riskScore >= 0.5 ? 'HIGH' : riskScore >= 0.25 ? 'MEDIUM' : 'LOW';
      const riskNotes = notes.length > 0 ? notes.join('; ') : 'No risk factors detected';

      return tx.waybill.update({
        where: { id: waybillId },
        data: { riskScore, riskLevel, riskNotes },
      });
    });

    this.safeEmit(() => this.gateway.emitRiskScoreUpdated(companyId, {
      waybillId: updated.id,
      trackingNumber: updated.trackingNumber,
      riskLevel: updated.riskLevel,
      riskScore: updated.riskScore,
    }));
    return withoutCapabilityTokens(updated);
  }
}
