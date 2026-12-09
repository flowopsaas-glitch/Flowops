import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import type { Prisma, ShipmentStatus } from '@prisma/client';

/**
 * Shipment custody: one definition of "which shipment is current" for a
 * waybill, used by every writer and every reader that depends on it.
 *
 * Why this exists. `Shipment.waybillId` is not unique. The generic shipments
 * API could attach a second shipment to a waybill, and each writer chose "the"
 * shipment with a bare `findFirst` in its own way. A driver could then be
 * shown a parcel on the dispatch board while the cost and POD checks named
 * someone else.
 *
 * Rules:
 *  - LIVE shipments are PENDING and IN_TRANSIT. DELIVERED and FAILED are history.
 *  - A waybill has at most one LIVE shipment. Creating or moving a live shipment
 *    onto a waybill that already has one is refused (409). Assignment writers
 *    reuse the live shipment instead of creating another, and never revive a
 *    delivered or failed one.
 *  - The CURRENT shipment is the newest LIVE one. If none is live, it is the
 *    newest shipment overall, so a delivered parcel still names the driver who
 *    delivered it.
 *  - A transaction that writes a waybill's shipments, or decides who holds the
 *    waybill, first takes the waybill row lock (SELECT ... FOR UPDATE). The
 *    decision and the write it authorises are then serialised per waybill.
 *
 * A failed-delivery reattempt creates a NEW shipment linked to the one it retries
 * (createReattemptShipment). The failed shipment stays as history.
 *
 * Still open (see docs/SHIPMENT_CUSTODY.md): a database partial unique index
 * enforcing "one LIVE shipment per waybill". It is not added here because
 * existing rows may already hold duplicates, and the migration would fail on
 * them. That needs a read-only preflight first.
 */

export const LIVE_SHIPMENT_STATUSES = ['PENDING', 'IN_TRANSIT'] as const satisfies readonly ShipmentStatus[];

export type ShipmentCustodyRow = {
  id: string;
  driverId: string | null;
  status: ShipmentStatus;
  createdAt: Date | string | null;
};

const SHIPMENT_CUSTODY_SELECT = { id: true, driverId: true, status: true, createdAt: true } as const;

export function isLiveShipment(status: string | null | undefined): boolean {
  return (LIVE_SHIPMENT_STATUSES as readonly string[]).includes(String(status));
}

function timeOf(value: Date | string | null | undefined): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') return Date.parse(value) || 0;
  return 0;
}

/** Newest first; ties broken by id so the order is total and repeatable. */
function newestFirst<T extends ShipmentCustodyRow>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) => timeOf(b.createdAt) - timeOf(a.createdAt) || b.id.localeCompare(a.id),
  );
}

/** The newest LIVE shipment, or null. */
export function pickLiveShipment<T extends ShipmentCustodyRow>(rows: T[]): T | null {
  return newestFirst(rows.filter((r) => isLiveShipment(r.status)))[0] ?? null;
}

/** The current shipment: newest LIVE one, else the newest of any status. */
export function pickCurrentShipment<T extends ShipmentCustodyRow>(rows: T[]): T | null {
  return pickLiveShipment(rows) ?? newestFirst(rows)[0] ?? null;
}

/**
 * Takes the row lock on one waybill for the rest of the transaction.
 * Returns false when no such waybill exists in this tenant, so each caller can
 * answer in its own words. Only call it inside `withTenant`.
 */
export async function lockWaybillForUpdate(
  tx: Prisma.TransactionClient,
  waybillId: string,
  companyId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "waybills" WHERE "id" = ${waybillId} AND "companyId" = ${companyId} FOR UPDATE`;
  return rows.length > 0;
}

/**
 * Locks several waybills in a fixed (sorted) order, so two transactions that
 * touch the same pair cannot deadlock. Returns false if any is missing.
 */
export async function lockWaybillsForUpdate(
  tx: Prisma.TransactionClient,
  waybillIds: string[],
  companyId: string,
): Promise<boolean> {
  for (const id of [...new Set(waybillIds)].sort()) {
    if (!(await lockWaybillForUpdate(tx, id, companyId))) return false;
  }
  return true;
}

/** Every shipment of a waybill in this tenant, newest first. */
export async function findShipmentRows(
  tx: Prisma.TransactionClient,
  waybillId: string,
  companyId: string,
): Promise<ShipmentCustodyRow[]> {
  return (await tx.shipment.findMany({
    where: { waybillId, companyId },
    select: SHIPMENT_CUSTODY_SELECT,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })) as ShipmentCustodyRow[];
}

/**
 * Refuses a delivery when the waybill has more than one LIVE shipment. The delivery write
 * completes every LIVE shipment of the waybill, so with a legacy duplicate it would complete a
 * sibling trip that no proof verified. Refuse, and close nothing. Caller holds the waybill lock.
 */
export async function assertSingleLiveTrip(
  tx: Prisma.TransactionClient,
  waybillId: string,
  companyId: string,
): Promise<void> {
  const live = (await findShipmentRows(tx, waybillId, companyId)).filter((row) => isLiveShipment(row.status));
  if (live.length > 1) {
    throw new ConflictException(
      'This parcel has more than one live trip. Operations must resolve the duplicate before it can be delivered. No trip was closed.',
    );
  }
}

/** The newest LIVE shipment of a waybill in this tenant, or null. */
export async function findLiveShipment(
  tx: Prisma.TransactionClient,
  waybillId: string,
  companyId: string,
): Promise<ShipmentCustodyRow | null> {
  return (await tx.shipment.findFirst({
    where: { waybillId, companyId, status: { in: [...LIVE_SHIPMENT_STATUSES] } },
    select: SHIPMENT_CUSTODY_SELECT,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })) as ShipmentCustodyRow | null;
}

/**
 * A fingerprint of which trips are LIVE on a waybill: their ids, sorted and joined. Two reads
 * return the same value only when the same trips hold the parcel. A caller that observed a
 * fingerprint before taking the lock compares it under the lock, so a trip that closed and was
 * replaced in between (same status, same count) is still seen as a change.
 */
export async function observeLiveTrips(
  tx: Prisma.TransactionClient,
  waybillId: string,
  companyId: string,
): Promise<string> {
  const live = await tx.shipment.findMany({
    where: { waybillId, companyId, status: { in: [...LIVE_SHIPMENT_STATUSES] } },
    select: { id: true },
  });
  return live.map((row) => row.id).sort().join(',');
}

/**
 * Refuses a write that would leave a second LIVE shipment on the waybill.
 * `exceptShipmentId` is the shipment being updated, which is not "another".
 * Call only after the waybill lock is held.
 */
export async function assertNoOtherLiveShipment(
  tx: Prisma.TransactionClient,
  waybillId: string,
  companyId: string,
  exceptShipmentId?: string,
): Promise<void> {
  const other = await tx.shipment.findFirst({
    where: {
      waybillId,
      companyId,
      status: { in: [...LIVE_SHIPMENT_STATUSES] },
      ...(exceptShipmentId ? { id: { not: exceptShipmentId } } : {}),
    },
    select: { id: true },
  });
  if (other) {
    throw new ConflictException(
      'This waybill already has a live shipment. Reassign that shipment instead of creating another.',
    );
  }
}

/**
 * The LIVE shipment that a waybill is taken off when its delivery fails, or null
 * when there is none. Refuses (409) when there are two LIVE shipments, because
 * then there is no single holder to close. Caller holds the waybill lock.
 */
export async function liveHolderToClose(
  tx: Prisma.TransactionClient,
  waybillId: string,
  companyId: string,
): Promise<ShipmentCustodyRow | null> {
  const holder = await findLiveShipment(tx, waybillId, companyId);
  if (!holder) return null;
  await assertNoOtherLiveShipment(tx, waybillId, companyId, holder.id);
  return holder;
}

/**
 * Closes a shipment as FAILED history, compare-and-set on the status it was read
 * with. Caller holds the waybill lock. Throws 409 if the row changed since it was read.
 */
export async function closeShipmentAsFailed(
  tx: Prisma.TransactionClient,
  holder: ShipmentCustodyRow,
  companyId: string,
): Promise<void> {
  const closed = await tx.shipment.updateMany({
    where: { id: holder.id, companyId, status: holder.status },
    data: { status: 'FAILED' },
  });
  if (closed.count === 0) {
    throw new ConflictException('The delivery changed while this failed attempt was recorded. Refresh and try again.');
  }
}

export function assertWaybillLocked(found: boolean): void {
  if (!found) throw new NotFoundException('Waybill not found');
}

/**
 * A failed waybill goes back out for delivery only when a driver holds it.
 * Reattempt and office status changes from FAILED_DELIVERY to OUT_FOR_DELIVERY
 * must have a LIVE shipment with a driver. Without this check the waybill
 * could be out for delivery with no holder, and the dispatch board, cost
 * ownership and POD would disagree. The waybill lock must be held by the
 * caller, so the check and the status write are serialised.
 *
 * Not used by auto-dispatch: it creates the live shipment in the same
 * transaction as its claim, so it satisfies the rule by construction.
 */
export async function assertReattemptCustody(
  tx: Prisma.TransactionClient,
  waybillId: string,
  companyId: string,
): Promise<void> {
  // Two LIVE trips is a duplicate, not a holder. Naming the newer one would return a parcel
  // that another live trip still claims. Refused with its own reason, so the operator knows
  // to resolve the duplicate rather than assign a driver again.
  const liveRows = (await findShipmentRows(tx, waybillId, companyId)).filter((row) => isLiveShipment(row.status));
  if (liveRows.length > 1) {
    throw new ConflictException(
      'This parcel has more than one live trip. Operations must resolve the duplicate before it goes back out. Nothing was changed.',
    );
  }
  const live = liveRows[0] ?? null;
  if (!live || !live.driverId) {
    throw new ConflictException(
      'Assign a driver to this waybill before it goes back out for delivery.',
    );
  }
}

/**
 * A reattempt has to say what changed. Delhivery's NDR guidance is that asking
 * for "another attempt" adds nothing, so the next attempt starts from the same
 * position as the first. A reason shorter than this is refused.
 */
export const REATTEMPT_REASON_MIN_LENGTH = 10;

/**
 * Creates the NEW shipment that a failed-delivery reattempt puts back on the
 * road, linked to the shipment it retries. The failed shipment is not touched.
 *
 * It is created IN_TRANSIT with the driver who confirmed it, so the waybill can
 * move to OUT_FOR_DELIVERY in the same transaction and still have a holder.
 *
 * Caller contract: the waybill lock is held, the waybill is FAILED_DELIVERY (read
 * under that lock), the driver belongs to this tenant, and the driver has passed
 * the dispatch compliance gate. This function enforces the custody rules: any LIVE
 * shipment refuses the reattempt (409) and is left as it is, and a reason is required.
 */
export async function createReattemptShipment(
  tx: Prisma.TransactionClient,
  input: { waybillId: string; companyId: string; driverId: string; reason: string },
): Promise<{ id: string; reattemptOfId: string | null }> {
  const reason = String(input.reason ?? '').trim();
  if (reason.length < REATTEMPT_REASON_MIN_LENGTH) {
    throw new BadRequestException(
      `Say what has changed for the next attempt (at least ${REATTEMPT_REASON_MIN_LENGTH} characters).`,
    );
  }

  // A LIVE shipment on the waybill is a trip someone holds: ops assigned it, or it
  // is a failed attempt that was not recorded as failed. This path never closes it,
  // because it may be a live trip that never failed. The reattempt is refused, and
  // ops reassign that shipment. Repairing legacy rows is a separate, explicit step.
  if (await findLiveShipment(tx, input.waybillId, input.companyId)) {
    throw new ConflictException(
      'This waybill already has a live shipment. Reassign that shipment instead of creating another.',
    );
  }

  // The failed attempt being retried is the CURRENT shipment, which with no live
  // shipment is the newest of any status. Null if the waybill never had one.
  const previous = pickCurrentShipment(await findShipmentRows(tx, input.waybillId, input.companyId));
  const reattemptOfId = previous?.id ?? null;

  const created = await tx.shipment.create({
    data: {
      waybillId: input.waybillId,
      companyId: input.companyId,
      driverId: input.driverId,
      status: 'IN_TRANSIT',
      reattemptOfId,
      reattemptReason: reason,
    },
    select: { id: true },
  });
  return { id: created.id, reattemptOfId };
}
