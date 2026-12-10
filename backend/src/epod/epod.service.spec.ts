import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EpodService } from './epod.service';
import { tenantAware, txWithFallback } from '../testing/tenant-double';

/**
 * ePOD regression tests.
 *
 * The properties pinned here:
 *  - one proof of delivery per waybill: a duplicate submission (double tap,
 *    retry after a timeout, or a genuinely concurrent second request) must be
 *    refused and must NOT re-run the delivery side effects;
 *  - the capture is attributed to the driver the parcel was dispatched to —
 *    another driver cannot sign for someone else's load;
 *  - a parcel can only be delivered from a state that allows it;
 *  - the POD evidence, the waybill status, the shipment and the tracking event
 *    are written in ONE transaction.
 */

type Row = Record<string, any>;

function makeHarness(overrides: Row = {}) {
  const db: { podDelivered: boolean; pods: Row[]; shipmentStatus: string; podResolved?: boolean } = {
    podDelivered: false,
    pods: [],
    shipmentStatus: 'IN_TRANSIT',
    podResolved: false,
  };

  const waybill: Row = {
    id: 'wb-1',
    companyId: 'co-1',
    trackingNumber: 'FO-0001',
    status: 'OUT_FOR_DELIVERY',
    podDeliveredAt: null,
    shipments: [{ id: 'shp-1', driverId: 'drv-1', status: 'IN_TRANSIT' }],
    ...overrides,
  };

  const tx = {
    waybill: {
      // The claim: two concurrent captures cannot both match podDeliveredAt: null.
      updateMany: jest.fn(async () => {
        if (db.podDelivered) return { count: 0 };
        db.podDelivered = true;
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }: any) => ({ ...waybill, ...data, status: 'DELIVERED' })),
    },
    electronicPod: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `epod-${db.pods.length + 1}`, status: 'CAPTURED', ...data };
        db.pods.push(row);
        return row;
      }),
      updateMany: jest.fn(async ({ data }: any) => {
        if (db.podResolved || (data && data.disputeResolution && db.pods[0]?.status !== 'DISPUTED')) return { count: 0 };
        if (data && data.disputeResolution) db.podResolved = true;
        if (db.pods[0]) db.pods[0] = { ...db.pods[0], ...data };
        return { count: 1 };
      }),
    },
    shipment: {
      // The capture reads the waybill's shipments in the tenant context to pick
      // the CURRENT one (newest live, else newest). The fixture is that list.
      findMany: jest.fn(async ({ where }: any) => (where.waybillId === waybill.id ? waybill.shipments : [])),
      updateMany: jest.fn(async ({ data }: any) => {
        db.shipmentStatus = data.status;
        return { count: 1 };
      }),
    },
    trackingEvent: { create: jest.fn(async ({ data }: any) => ({ id: 'evt-1', ...data })) },
  };

  const base = {
    waybill: { findFirst: jest.fn(async () => (db.podDelivered ? { ...waybill, podDeliveredAt: new Date(), status: 'DELIVERED' } : waybill)) },
    electronicPod: {
      findFirst: jest.fn(async () => db.pods[0] ?? null),
      findMany: jest.fn(async () => db.pods),
      count: jest.fn(async () => db.pods.length),
    },
    driver: {
      // Default: the token's driver IS the assigned driver, in this tenant.
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 'drv-1' || where.userId === 'user-drv-1' ? { id: 'drv-1' } : null,
      ),
    },
  };
  // tx models only what the capture writes through, so reads that now run in
  // the tenant context fall back to the base double.
  const prisma = tenantAware(base, txWithFallback(tx, base));

  const audit = { record: jest.fn(async () => 'audit-1') };
  const outbox = { enqueue: jest.fn(async () => 'outbox-1') };
  const svc = new EpodService(prisma as any, audit as any, outbox as any);
  return { svc, prisma, tx, db, waybill, audit, outbox };
}

const DTO = { waybillId: 'wb-1', signatureUrl: 'https://cdn/sig.png', recipientName: 'T. Mokoena' };
// A driver capture names the trip it was captured on. The default fixture's live trip is shp-1.
const DRIVER_DTO = { ...DTO, shipmentId: 'shp-1' };

describe('EpodService.capture — custody and state', () => {
  it('refuses a waybill from another tenant (not found, not a leak)', async () => {
    const { svc, prisma } = makeHarness();
    (prisma.waybill.findFirst as jest.Mock).mockResolvedValue(null);
    await expect(svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' })).rejects.toThrow(NotFoundException);
  });

  it('refuses a driver who is not the driver the parcel is assigned to', async () => {
    const { svc, prisma } = makeHarness();
    // The caller's driver record resolves to drv-2, but the parcel is drv-1's.
    (prisma.driver.findFirst as jest.Mock).mockResolvedValue({ id: 'drv-2' });
    await expect(svc.capture('co-1', DTO, { driverId: 'drv-2' })).rejects.toThrow(ForbiddenException);
  });

  it('refuses when the caller has no driver identity at all', async () => {
    const { svc } = makeHarness();
    await expect(svc.capture('co-1', DTO, { userId: 'someone' })).rejects.toThrow(ForbiddenException);
  });

  it('REGRESSION: a reassignment between the custody read and the write refuses the capture (409), writes nothing', async () => {
    // Authorization sees drv-1 holding the parcel. Before the write, the parcel
    // is reassigned to drv-2 (the in-transaction read returns drv-2). The POD
    // must not be recorded against the driver who no longer holds it.
    const { svc, tx, db } = makeHarness() as any;
    (tx.shipment.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'shp-2', driverId: 'drv-2', status: 'PENDING', createdAt: new Date('2026-11-08T09:00:00Z') },
      { id: 'shp-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date('2026-11-08T08:00:00Z') },
    ]);

    await expect(svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' })).rejects.toBeInstanceOf(ConflictException);
    expect(tx.electronicPod.create).not.toHaveBeenCalled();
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(db.pods).toHaveLength(0);
  });

  it('REGRESSION: a same-driver reattempt between the read and the write refuses the capture (409)', async () => {
    // The failed trip (shp-1) and its reattempt (shp-3) both belong to drv-1. The
    // driver is unchanged, so a driver-only check passes, and the POD would land
    // on the new trip with evidence from the failed one. Identity must match.
    const { svc, tx, db } = makeHarness() as any;
    (tx.shipment.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'shp-3', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date('2026-11-08T09:00:00Z') },
      { id: 'shp-1', driverId: 'drv-1', status: 'FAILED', createdAt: new Date('2026-11-08T08:00:00Z') },
    ]);

    await expect(svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' })).rejects.toBeInstanceOf(ConflictException);
    expect(tx.electronicPod.create).not.toHaveBeenCalled();
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(db.pods).toHaveLength(0);
  });

  it('REGRESSION: a parcel with two LIVE trips is refused (409) even when the proof names the holder, and writes nothing', async () => {
    // The newer trip holds the parcel and the proof names it, so the holder and identity checks pass.
    // The status write would complete both trips, leaving the older one LIVE on a delivered parcel.
    const { svc, db, tx } = makeHarness({
      shipments: [
        { id: 'shp-2', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date('2026-11-08T09:00:00Z') },
        { id: 'shp-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date('2026-11-08T08:00:00Z') },
      ],
    });
    await expect(svc.capture('co-1', { ...DTO, shipmentId: 'shp-2' }, { driverId: 'drv-1' })).rejects.toBeInstanceOf(ConflictException);
    expect(tx.electronicPod.create).not.toHaveBeenCalled();
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(db.pods).toHaveLength(0);
  });

  it('a driver capture that names no trip is refused, and writes nothing', async () => {
    const { svc, db, tx } = makeHarness();
    await expect(svc.capture('co-1', DTO, { driverId: 'drv-1' })).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.electronicPod.create).not.toHaveBeenCalled();
    expect(db.pods).toHaveLength(0);
  });

  it('a proof captured on an earlier trip of the same driver is refused (409), and writes nothing', async () => {
    // The driver's device still names the shipment that was reattempted to them.
    const { svc, db, tx } = makeHarness({
      shipments: [
        { id: 'shp-new', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date('2026-11-08T09:00:00Z') },
        { id: 'shp-old', driverId: 'drv-1', status: 'FAILED', createdAt: new Date('2026-11-08T08:00:00Z') },
      ],
    });
    await expect(svc.capture('co-1', { ...DTO, shipmentId: 'shp-old' }, { driverId: 'drv-1' })).rejects.toBeInstanceOf(ConflictException);
    expect(tx.electronicPod.create).not.toHaveBeenCalled();
    expect(db.pods).toHaveLength(0);
  });

  it('refuses to deliver a parcel that is not out for delivery', async () => {
    const { svc } = makeHarness({ status: 'PENDING' });
    await expect(svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' })).rejects.toThrow(BadRequestException);
  });

  it('refuses — and AUDITS — a capture of a parcel that never went out for delivery', async () => {
    // AT_DESTINATION_HUB is capturable per CAPTURABLE_WAYBILL_STATUSES, but the
    // state machine does not allow AT_DESTINATION_HUB → DELIVERED. Without the
    // audit row this refusal would leave no trace at all.
    const { svc, audit, tx } = makeHarness({ status: 'AT_DESTINATION_HUB' });

    await expect(svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' })).rejects.toThrow(BadRequestException);

    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'waybill.transition_rejected',
        targetType: 'waybill',
        targetId: 'wb-1',
        metadata: expect.objectContaining({
          from: 'AT_DESTINATION_HUB',
          attempted: 'DELIVERED',
          reason: 'illegal_transition',
          source: 'epod.capture',
        }),
      }),
    );
    // A refused state must not have moved the parcel or the POD.
    expect(tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(tx.electronicPod.create).not.toHaveBeenCalled();
  });

  it('a parcel that failed its first attempt can be delivered on the retry visit', async () => {
    const { svc, audit, tx } = makeHarness({ status: 'FAILED_DELIVERY' });

    const pod = await svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' });

    expect(pod.status).toBe('CAPTURED');
    expect(tx.waybill.updateMany).toHaveBeenCalled();
    // A legal transition is not a rejection — nothing on the audit rail.
    expect(audit.record).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: 'waybill.transition_rejected' }),
    );
  });

  it('REGRESSION: a driver whose only shipment is a failed trip holds nothing, and is refused', async () => {
    // After a failed attempt the parcel has no holder until it is reattempted.
    // The driver on that FAILED trip must not be able to capture a proof.
    const { svc, tx } = makeHarness({
      status: 'FAILED_DELIVERY',
      shipments: [{ id: 'shp-1', driverId: 'drv-1', status: 'FAILED' }],
    });
    await expect(svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
  });

  it('REGRESSION: an operations capture on a parcel with no live holder does not rewrite the failed trip', async () => {
    const { svc, tx } = makeHarness({
      status: 'FAILED_DELIVERY',
      shipments: [{ id: 'shp-1', driverId: 'drv-1', status: 'FAILED' }],
    });
    const pod = await svc.capture('co-1', DTO, { userId: 'u-dispatch', role: 'DISPATCH' });
    expect(pod.status).toBe('CAPTURED');
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
  });

  it('lets an operations role capture on behalf of the assigned driver', async () => {
    const { svc, tx } = makeHarness();
    const pod = await svc.capture('co-1', DTO, { userId: 'u-dispatch', role: 'DISPATCH' });
    expect(pod.status).toBe('CAPTURED');
    expect(tx.electronicPod.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ driverId: 'drv-1' }) }),
    );
  });

  it('REGRESSION: an ops capture naming a trip that is not the LIVE holder is refused (409), and writes nothing', async () => {
    // Ops may omit the trip, but a named trip that is not the holder must not take the proof.
    const { svc, db, tx } = makeHarness();
    await expect(
      svc.capture('co-1', { ...DTO, shipmentId: 'shp-old' }, { userId: 'u-dispatch', role: 'DISPATCH' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.electronicPod.create).not.toHaveBeenCalled();
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(db.pods).toHaveLength(0);
  });

  it('an ops capture naming the LIVE holder trip is accepted', async () => {
    const { svc } = makeHarness();
    const pod = await svc.capture('co-1', { ...DTO, shipmentId: 'shp-1' }, { userId: 'u-dispatch', role: 'DISPATCH' });
    expect(pod.status).toBe('CAPTURED');
  });

  it('REGRESSION: an ops capture with no holder is refused if a reattempt by another driver starts and fails before the claim', async () => {
    // Attribution at read: the newest trip, S1 (drv-1, FAILED). No LIVE holder.
    // Before the claim, a reattempt by drv-2 starts and fails: S2 is newest, still no LIVE holder.
    // The holder check passes, so only the attribution re-read can refuse the stale driver.
    const { svc, tx, db } = makeHarness({
      shipments: [{ id: 'shp-1', driverId: 'drv-1', status: 'FAILED', createdAt: new Date('2026-11-08T08:00:00Z') }],
    });
    (tx.shipment.findMany as jest.Mock).mockResolvedValueOnce([
      { id: 'shp-2', driverId: 'drv-2', status: 'FAILED', createdAt: new Date('2026-11-08T09:00:00Z') },
      { id: 'shp-1', driverId: 'drv-1', status: 'FAILED', createdAt: new Date('2026-11-08T08:00:00Z') },
    ]);
    await expect(svc.capture('co-1', DTO, { userId: 'u-dispatch', role: 'DISPATCH' })).rejects.toBeInstanceOf(ConflictException);
    expect(tx.electronicPod.create).not.toHaveBeenCalled();
    expect(db.pods).toHaveLength(0);
  });

  it('refuses an ops capture naming a driver from another company', async () => {
    const { svc, prisma } = makeHarness();
    (prisma.driver.findFirst as jest.Mock).mockResolvedValue(null);
    await expect(
      svc.capture('co-1', { ...DTO, driverId: 'drv-other' }, { userId: 'u-disp', role: 'DISPATCH' }),
    ).rejects.toThrow(BadRequestException);
  });
});

describe('EpodService.capture — atomicity and duplicates', () => {
  it('writes evidence, waybill, shipment and tracking event in ONE transaction', async () => {
    const { svc, tx } = makeHarness();

    const pod = await svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' });

    // The capture itself is one transaction: every write went through the same
    // client, and the delivery claim was attempted exactly once. (The reads
    // before it each open their own short context, which is the point — a
    // connection is not held open while custody is being decided.)
    expect(tx.waybill.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.waybill.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'wb-1', companyId: 'co-1', podDeliveredAt: null }),
        data: expect.objectContaining({ status: 'DELIVERED' }),
      }),
    );
    expect(tx.electronicPod.create).toHaveBeenCalled();
    // The CURRENT shipment is delivered (shp-1, the only one here). Older
    // shipments would be history and are not rewritten.
    expect(tx.shipment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'shp-1', companyId: 'co-1', status: { in: ['PENDING', 'IN_TRANSIT'] } },
      }),
    );
    expect(tx.trackingEvent.create).toHaveBeenCalled();
    expect(pod).toMatchObject({ waybillId: 'wb-1', driverId: 'drv-1', status: 'CAPTURED' });
  });

  it('REGRESSION: a second ePOD for the same waybill is refused', async () => {
    const { svc } = makeHarness();
    await svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' });

    await expect(svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' })).rejects.toThrow(ConflictException);
  });

  it('REGRESSION: two concurrent captures — exactly one wins, the other gets a 409', async () => {
    const { svc, db, tx } = makeHarness();

    const results = await Promise.allSettled([
      svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' }),
      svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' }),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(ConflictException);
    // Only one POD row exists: the loser never created evidence.
    expect(db.pods).toHaveLength(1);
    expect(tx.electronicPod.create).toHaveBeenCalledTimes(1);
  });

  it('refuses an existing ePOD row even if the waybill status was rolled back', async () => {
    const { svc, prisma, db } = makeHarness();
    db.pods.push({ id: 'epod-9', waybillId: 'wb-1', companyId: 'co-1', status: 'CAPTURED' });
    expect((prisma.electronicPod.findFirst as jest.Mock).getMockImplementation()).toBeTruthy();
    await expect(svc.capture('co-1', DRIVER_DTO, { driverId: 'drv-1' })).rejects.toThrow(
      /already exists for this waybill/,
    );
  });
});

describe('EpodService.verify / dispute', () => {
  it('only verifies a CAPTURED pod, via a compare-and-set', async () => {
    const { svc, prisma, tx, db } = makeHarness();
    db.pods.push({ id: 'epod-1', waybillId: 'wb-1', companyId: 'co-1', status: 'CAPTURED' });
    const updateMany = jest.fn(async () => ({ count: 1 }));
    (tx as any).electronicPod.updateMany = updateMany; // CAS now runs inside the tx
    (prisma as any).electronicPod.findFirst = jest.fn(async () => db.pods[0]);

    const result = await svc.verify('epod-1', 'co-1', { verifiedBy: 'ops@co.za' });
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'epod-1', companyId: 'co-1', status: 'CAPTURED' } }),
    );
    expect(result).toBeTruthy();
  });

  it('refuses to verify a pod that is not captured', async () => {
    const { svc, prisma, tx, db } = makeHarness();
    db.pods.push({ id: 'epod-1', waybillId: 'wb-1', companyId: 'co-1', status: 'DISPUTED' });
    (tx as any).electronicPod.updateMany = jest.fn(async () => ({ count: 0 }));
    (prisma as any).electronicPod.findFirst = jest.fn(async () => db.pods[0]);
    await expect(svc.verify('epod-1', 'co-1', {})).rejects.toThrow(ConflictException);
  });

  it('a dispute needs a reason', async () => {
    const { svc, prisma, db } = makeHarness();
    db.pods.push({ id: 'epod-1', waybillId: 'wb-1', companyId: 'co-1', status: 'CAPTURED' });
    (prisma as any).electronicPod.findFirst = jest.fn(async () => db.pods[0]);
    await expect(svc.dispute('epod-1', 'co-1', { reason: '   ' })).rejects.toThrow(BadRequestException);
  });
});

describe('EpodService.getStats', () => {
  it('reports verificationRate as null (not 0%) when nothing has been captured', async () => {
    const { svc } = makeHarness();
    const stats = await svc.getStats('co-1');
    expect(stats).toMatchObject({ total: 0, verificationRate: null });
  });
});

describe('EpodService.resolveDispute — the money gate', () => {
  it('CLEARED restores the POD to VERIFIED and billing may flow', async () => {
    const { svc, db, outbox } = makeHarness();
    db.pods = [{ id: 'epod-1', status: 'DISPUTED', waybillId: 'wb-1' }];
    const res = await svc.resolveDispute('epod-1', 'co-1', {
      resolution: 'CLEARED', resolvedBy: 'ops@client.co.za', note: 'wrong POD attached',
    });
    expect(res.status).toBe('VERIFIED');
    expect(outbox.enqueue).toHaveBeenCalledWith(expect.anything(), 'co-1', 'epod.dispute_resolved', expect.objectContaining({ resolution: 'CLEARED' }));
  });

  it('UPHELD keeps the POD DISPUTED — the hold stands', async () => {
    const { svc, db } = makeHarness();
    db.pods = [{ id: 'epod-1', status: 'DISPUTED', waybillId: 'wb-1' }];
    const res = await svc.resolveDispute('epod-1', 'co-1', {
      resolution: 'UPHELD', resolvedBy: 'ops@client.co.za', note: 'goods damaged',
    });
    expect(res.status).toBe('DISPUTED');
    expect(res.disputeResolution).toBe('UPHELD');
  });

  it('refuses to resolve something that is not disputed', async () => {
    const { svc, db } = makeHarness();
    db.pods = [{ id: 'epod-1', status: 'VERIFIED', waybillId: 'wb-1' }];
    await expect(
      svc.resolveDispute('epod-1', 'co-1', { resolution: 'CLEARED', resolvedBy: 'ops@client.co.za' }),
    ).rejects.toThrow('Only a disputed ePOD can be resolved');
  });

  it('refuses a second resolution of the same dispute (CAS)', async () => {
    const { svc, db } = makeHarness();
    db.pods = [{ id: 'epod-1', status: 'DISPUTED', waybillId: 'wb-1' }];
    // UPHELD keeps status DISPUTED — a second attempt passes the status guard
    // and must die on the CAS (`disputeResolvedAt: null`).
    await svc.resolveDispute('epod-1', 'co-1', { resolution: 'UPHELD', resolvedBy: 'a' });
    await expect(
      svc.resolveDispute('epod-1', 'co-1', { resolution: 'CLEARED', resolvedBy: 'b' }),
    ).rejects.toThrow('already resolved');
  });
});
