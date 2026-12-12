import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { LogisticsOpsService } from './logistics-ops.service';
import { tenantAware, txWithFallback } from '../testing/tenant-double';
import { fakeWaybillLock } from '../testing/where-matcher';

/**
 * Logistics-ops transition tests.
 *
 * This module owns the parcel's physical journey between hubs, so the rules
 * pinned here are procedural, not cosmetic:
 *  - only hub states may be requested (a "scan" cannot force DELIVERED);
 *  - an illegal transition is rejected AND audited, never applied;
 *  - every state write is a compare-and-set, so two concurrent scans cannot
 *    both win and the timeline can never run backwards;
 *  - the public tracking feed exposes the journey, never the personal data.
 */

type Row = Record<string, any>;

const DRIVER = { id: 'drv-1', companyId: 'co-1', currentKm: 0, nextServiceKm: null, nextServiceDate: null };

function makeHarness(waybillOverrides: Row = {}) {
  const db: { waybill: Row; events: Row[] } = {
    waybill: {
      id: 'wb-1',
      companyId: 'co-1',
      trackingNumber: 'FO-0001',
      status: 'COLLECTED',
      senderName: 'Acme (Pty) Ltd',
      attemptCount: 0,
      maxAttempts: 3,
      pocCollectedAt: null,
      ...waybillOverrides,
    },
    events: [],
  };

  const tx: any = {
    $queryRaw: fakeWaybillLock(() => [db.waybill]),
    waybill: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        // CAS: only matches while the status is the one that was validated.
        if (typeof where.status === 'string' && db.waybill.status !== where.status) return { count: 0 };
        if (where.status?.notIn?.includes(db.waybill.status)) return { count: 0 };
        if (where.attemptCount !== undefined && db.waybill.attemptCount !== where.attemptCount) {
          return { count: 0 };
        }
        Object.assign(db.waybill, data);
        return { count: 1 };
      }),
      findFirstOrThrow: jest.fn(async () => ({ ...db.waybill })),
    },
    trackingEvent: {
      create: jest.fn(async ({ data }: any) => {
        db.events.push(data);
        return { id: `evt-${db.events.length}`, ...data };
      }),
    },
    notification: { create: jest.fn(async ({ data }: any) => ({ id: 'ntf-1', ...data })) },
    shipment: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async ({ data }: any) => ({ id: 'shp-1', ...data })),
      update: jest.fn(async ({ data }: any) => ({ id: 'shp-1', ...data })),
    },
    driver: { findFirst: jest.fn(async () => ({ ...DRIVER })) },
    addressBookEntry: {},
  };

  const base = {
    waybill: {
      findFirst: jest.fn(async () => ({ ...db.waybill })),
      findMany: jest.fn(async () => [{ ...db.waybill }]),
    },
    trackingEvent: {
      findMany: jest.fn(async () => db.events),
      create: jest.fn(async ({ data }: any) => {
        db.events.push(data);
        return { id: `evt-${db.events.length}`, ...data };
      }),
    },
    addressBookEntry: {
      findMany: jest.fn(async () => []),
      create: jest.fn(async ({ data }: any) => ({ id: 'addr-1', ...data })),
      updateMany: jest.fn(async ({ where }: any) =>
        where.id === 'addr-1' && where.companyId === 'co-1' ? { count: 1 } : { count: 0 },
      ),
      findFirstOrThrow: jest.fn(async () => ({ id: 'addr-1', companyId: 'co-1' })),
    },
    notification: { create: jest.fn() },
    driver: { findMany: jest.fn(async () => []) },
    shipment: { findFirst: jest.fn(async () => null), create: jest.fn(), update: jest.fn() },
  };
  // tx models only what the write paths touch, so reads that now run in the
  // tenant context fall back to the base double.
  const prisma = tenantAware(base, txWithFallback(tx, base));
  // Wrapped in a jest.fn so tests can observe (and temporarily replace) the
  // tenant contexts it opens. tenantAware deliberately installs a plain
  // function: it lives in src/, where reaching for jest would be wrong.
  prisma.withTenant = jest.fn(prisma.withTenant);

  const notifications = { notifyWaybillStatus: jest.fn(async () => undefined) };
  const compliance = {
    filterDispatchable: jest.fn((rows: any[]) => rows.map((snapshot) => ({ snapshot, compliance: {} }))),
    assertDispatchable: jest.fn(async () => ({})),
  };

  const svc = new LogisticsOpsService(prisma as any, notifications as any, compliance as any);
  return { svc, prisma, tx, db, notifications, compliance };
}

describe('LogisticsOpsService.transitionToHub', () => {
  it('moves a COLLECTED parcel into the origin hub and records a tracking event', async () => {
    const { svc, db, prisma } = makeHarness();
    const result = await svc.transitionToHub('wb-1', 'co-1', 'AT_ORIGIN_HUB', 'JHB Depot');
    expect(result).toMatchObject({ success: true, status: 'AT_ORIGIN_HUB' });
    expect(db.waybill.status).toBe('AT_ORIGIN_HUB');
    expect(db.events[0]).toMatchObject({ event: 'SCANNED_IN', status: 'AT_ORIGIN_HUB' });
    // The status change and its tracking event are written together — a scan
    // that recorded an event without moving the parcel (or the reverse) is a
    // timeline that disagrees with itself. The read that decides them runs in
    // its own short context rather than holding a connection across the
    // decision, which is why this is asserted on the resulting state.
    expect(prisma.withTenant).toHaveBeenCalled();
  });

  it('refuses a target that is not a hub state (a scan cannot force DELIVERED)', async () => {
    const { svc, db } = makeHarness();
    await expect(svc.transitionToHub('wb-1', 'co-1', 'DELIVERED')).rejects.toThrow(
      BadRequestException,
    );
    expect(db.waybill.status).toBe('COLLECTED');
  });

  it('REGRESSION: an illegal transition is rejected, audited, and never applied', async () => {
    const { svc, db } = makeHarness({ status: 'DELIVERED' });

    await expect(svc.transitionToHub('wb-1', 'co-1', 'AT_ORIGIN_HUB')).rejects.toThrow(
      /Illegal waybill transition DELIVERED → AT_ORIGIN_HUB/,
    );

    // The parcel did not move…
    expect(db.waybill.status).toBe('DELIVERED');
    // …and the refusal is on the record, with both states named.
    expect(db.events).toHaveLength(1);
    expect(db.events[0]).toMatchObject({
      event: 'TRANSITION_REJECTED',
      status: 'DELIVERED',
      metadata: { from: 'DELIVERED', attempted: 'AT_ORIGIN_HUB', reason: 'illegal_transition' },
    });
  });

  it('REGRESSION: a concurrent scan that moved the parcel first makes this one a conflict', async () => {
    const { svc, tx } = makeHarness();
    // Another scan wins the race between read and write.
    tx.waybill.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(svc.transitionToHub('wb-1', 'co-1', 'AT_ORIGIN_HUB')).rejects.toThrow(
      ConflictException,
    );
    expect(tx.trackingEvent.create).not.toHaveBeenCalled();
  });

  it("is tenant-scoped: another tenant's waybill is a 404", async () => {
    const { svc, prisma } = makeHarness();
    (prisma.waybill.findFirst as jest.Mock).mockResolvedValue(null);
    await expect(svc.transitionToHub('wb-1', 'co-2', 'AT_ORIGIN_HUB')).rejects.toThrow(
      NotFoundException,
    );
  });
});

describe('LogisticsOpsService.receiveAtHub', () => {
  it('reports received / already / notFound / rejected per parcel', async () => {
    const harness = makeHarness();
    // Lookup by id or tracking number, tenant-scoped.
    (harness.prisma.waybill.findFirst as jest.Mock).mockImplementation(async ({ where }: any) => {
      if (where.OR?.some((w: any) => w.trackingNumber === 'UNKNOWN')) return null;
      if (where.OR?.some((w: any) => w.trackingNumber === 'FO-IN')) {
        return { id: 'wb-in', trackingNumber: 'FO-IN', status: 'AT_ORIGIN_HUB' };
      }
      return { id: 'wb-1', trackingNumber: 'FO-0001', status: 'COLLECTED' };
    });
    harness.db.waybill.id = 'wb-1';

    const result = await harness.svc.receiveAtHub(
      'co-1',
      ['FO-0001', 'FO-IN', 'UNKNOWN'],
      'JHB Depot',
      { id: 'u-1', name: 'Clerk', role: 'WAREHOUSE' },
    );

    expect(result.receivedCount).toBe(1);
    expect(result.received).toEqual(['FO-0001']);
    expect(result.already).toEqual(['FO-IN']);
    expect(result.notFound).toEqual(['UNKNOWN']);
  });
});

describe('LogisticsOpsService.recordFailedAttempt', () => {
  it('schedules a retry while attempts remain', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY' });
    const result = await svc.recordFailedAttempt('wb-1', 'co-1', {
      reason: 'Nobody home',
      reasonCode: 'CUSTOMER_NOT_HOME',
    });
    expect(result).toMatchObject({ attemptCount: 1, status: 'FAILED_DELIVERY', exhausted: false });
    expect(db.waybill.nextAttemptAt).toBeInstanceOf(Date);
  });

  it('returns to sender on the final attempt', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 2, maxAttempts: 3 });
    const result = await svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Refused' });
    expect(result).toMatchObject({ status: 'RETURNED', exhausted: true });
    expect(db.waybill.nextAttemptAt).toBeNull();
  });

  it('refuses a failed attempt on a parcel that is not being delivered', async () => {
    const { svc } = makeHarness({ status: 'AT_ORIGIN_HUB', attemptCount: 0 });
    // AT_ORIGIN_HUB is attemptable per policy; use a truly terminal state.
    const { svc: svc2 } = makeHarness({ status: 'DELIVERED' });
    await expect(svc2.recordFailedAttempt('wb-1', 'co-1', { reason: 'x' })).rejects.toThrow(
      BadRequestException,
    );
    expect(svc).toBeTruthy();
  });

  it('requires a reason', async () => {
    const { svc } = makeHarness({ status: 'OUT_FOR_DELIVERY' });
    await expect(svc.recordFailedAttempt('wb-1', 'co-1', { reason: '' })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('an unknown reason code degrades to OTHER instead of failing the record', async () => {
    const { svc } = makeHarness({ status: 'OUT_FOR_DELIVERY' });
    const result = await svc.recordFailedAttempt('wb-1', 'co-1', {
      reason: 'Something odd',
      reasonCode: 'NOT_A_REAL_CODE',
    });
    expect(result.reasonCode).toBe('OTHER');
  });

  it('REGRESSION: a failure read against one trip is refused when a later trip holds the parcel at lock time', async () => {
    // The status and count read before the lock are unchanged: the first trip closed and a
    // reattempt reopened the parcel at the same count. The failure was about the first trip.
    const { svc, db, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    const first = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date(1000) };
    const later = { id: 'shp-2', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'IN_TRANSIT', createdAt: new Date(2000) };
    let holder: any = first;
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not !== undefined ? null : holder));
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));
    const realLock = tx.$queryRaw;
    let swapped = false;
    tx.$queryRaw = async (...args: any[]) => {
      if (!swapped) {
        swapped = true;
        holder = later;
      }
      return realLock(...args);
    };

    await expect(svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home' })).rejects.toBeInstanceOf(ConflictException);

    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(tx.trackingEvent.create).not.toHaveBeenCalled();
    expect(db.waybill.attemptCount).toBe(0);
  });

  it('when the same trip still holds the parcel, the failed attempt closes that trip', async () => {
    const { svc, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    const holder = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date(1000) };
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not !== undefined ? null : holder));
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));

    await svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home' });

    expect(tx.shipment.updateMany).toHaveBeenCalledWith({ where: { id: 'shp-1', companyId: 'co-1', status: 'IN_TRANSIT' }, data: { status: 'FAILED' } });
  });

  it('REGRESSION: a retry of a failure already recorded is refused (409) and closes nothing', async () => {
    // The first report recorded attempt 1 and closed its trip. A reattempt is now out (count still 1).
    // The lost first report is retried naming the count it saw (0). It must not record attempt 2.
    const { svc, db, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 1 });
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));
    await expect(
      svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', expectedAttemptCount: 0 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(tx.trackingEvent.create).not.toHaveBeenCalled();
    expect(db.waybill.attemptCount).toBe(1);
  });

  it('REGRESSION: a failure reported for a driver other than the current holder is refused, and writes nothing', async () => {
    // The trip kept its id when the parcel was reassigned to drv-2. The report concerns drv-1.
    const { svc, db, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    const holder = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'IN_TRANSIT', createdAt: new Date(1000) };
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not !== undefined ? null : holder));
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));
    await expect(
      svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', expectedDriverId: 'drv-1' }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(db.waybill.attemptCount).toBe(0);
  });

  it('REGRESSION: a driver reassigned on the same trip id between the read and the lock is refused', async () => {
    // assignDriver keeps the trip id and changes its driver. The id-only lock check would pass.
    const { svc, db, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    const first = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date(1000) };
    let holder: any = first;
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not !== undefined ? null : holder));
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));
    const realLock = tx.$queryRaw;
    let swapped = false;
    tx.$queryRaw = async (...args: any[]) => {
      if (!swapped) {
        swapped = true;
        holder = { ...first, driverId: 'drv-2' };
      }
      return realLock(...args);
    };
    await expect(svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home' })).rejects.toBeInstanceOf(ConflictException);
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(tx.trackingEvent.create).not.toHaveBeenCalled();
    expect(db.waybill.attemptCount).toBe(0);
  });

  it('REGRESSION: a failure that names no live trip is refused while the parcel has a live holder', async () => {
    const { svc, db, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    const holder = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date(1000) };
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not !== undefined ? null : holder));
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));
    await expect(
      svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', expectedDriverId: null }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(db.waybill.attemptCount).toBe(0);
  });

  it('a failure naming the current holder driver is recorded', async () => {
    const { svc, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    const holder = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date(1000) };
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not !== undefined ? null : holder));
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));
    const result = await svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', expectedDriverId: 'drv-1' });
    expect(result).toMatchObject({ attemptCount: 1 });
  });

  it('a report that names the current attempt count is recorded', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 1 });
    const result = await svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', expectedAttemptCount: 1 });
    expect(result).toMatchObject({ attemptCount: 2 });
    expect(db.waybill.attemptCount).toBe(2);
  });

  it('refuses a malformed expectedAttemptCount', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    await expect(
      svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'x', expectedAttemptCount: -1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(db.waybill.attemptCount).toBe(0);
  });

  it('REGRESSION: two concurrent failed attempts cannot both increment the count', async () => {
    const { svc, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 1 });
    tx.waybill.updateMany.mockResolvedValueOnce({ count: 0 }); // the other attempt won

    await expect(svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'x' })).rejects.toThrow(
      ConflictException,
    );
    expect(tx.trackingEvent.create).not.toHaveBeenCalled();
  });
});

describe('LogisticsOpsService address book', () => {
  it("scopes updates by id AND company (another tenant's address is a 404)", async () => {
    const { svc, prisma } = makeHarness();
    await expect(svc.updateAddress('addr-1', 'co-2', { name: 'X' })).rejects.toThrow(NotFoundException);
    expect(prisma.addressBookEntry.findFirstOrThrow).not.toHaveBeenCalled();
  });

  it('scopes deletes by id AND company', async () => {
    const { svc, prisma } = makeHarness();
    await expect(svc.deleteAddress('addr-1', 'co-2')).rejects.toThrow(NotFoundException);
    expect(prisma.addressBookEntry.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'addr-1', companyId: 'co-2' } }),
    );
  });
});

describe('LogisticsOpsService.getTrackingTimeline (public feed)', () => {
  it('refuses a tracking number that two companies share, instead of showing one of them', async () => {
    // Two companies each issued FO-0001. The public feed must not pick one.
    const { svc, db, prisma } = makeHarness();
    (prisma as any).waybill.findMany.mockResolvedValueOnce([
      { ...db.waybill, id: 'wb-a', companyId: 'co-a' },
      { ...db.waybill, id: 'wb-b', companyId: 'co-b' },
    ]);
    await expect(svc.getTrackingTimeline('FO-0001')).rejects.toThrow(/more than one company/);
  });

  it('404s on an unknown tracking number', async () => {
    const { svc, prisma } = makeHarness();
    (prisma as any).waybill.findMany.mockResolvedValueOnce([]);
    await expect(svc.getTrackingTimeline('FO-NOPE')).rejects.toThrow(/Waybill not found/);
  });

  it('returns the journey without recipient names, addresses or coordinates', async () => {
    const { svc, db } = makeHarness();
    db.events.push({ event: 'COLLECTED', status: 'COLLECTED', createdAt: new Date(), location: '12 Main Rd, Sandton' });

    const timeline = await svc.getTrackingTimeline('FO-0001');

    expect(timeline.timeline[0]).toMatchObject({ description: 'Parcel collected' });
    expect(timeline.timeline[0].location).toBeNull(); // no address leak on a public route
    expect(JSON.stringify(timeline)).not.toContain('Sandton');
    expect(timeline).not.toHaveProperty('recipientName');
  });
});

/**
 * Two races on the operational path, both closed by claiming rather than
 * checking.
 *
 * A read takes no lock. Where the code decided on a value it had read and
 * then wrote unconditionally, two callers overlapping both passed the read
 * and both wrote — the loser silently taking the effect from the winner.
 */
/** The live shipment a reattempt needs: a driver holds the parcel. */
const FAILED_PRIOR = {
  id: 'shp-failed', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-0',
  status: 'FAILED', createdAt: new Date('2026-12-01T09:00:00Z'),
};
const DISPATCHER = { id: 'u-1', role: 'DISPATCH' };
// expectedAttemptCount: the failure the operator saw (the fixture's attemptCount is 0).
const REATTEMPT = { driverId: 'drv-1', reason: 'Customer confirmed a gate code and a Saturday window', expectedAttemptCount: 0 };
const REATTEMPT_EVENTS = (db: any) => db.events.filter((e: any) => String(e.event).includes('REATTEMPT'));

describe('LogisticsOpsService — a reattempt creates a NEW linked shipment', () => {
  it('creates a new shipment linked to the failed one, then reopens the waybill', async () => {
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY' });
    tx.shipment.findMany.mockResolvedValue([FAILED_PRIOR]);

    await svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', new Date().toISOString(), DISPATCHER, REATTEMPT);

    expect(tx.shipment.create).toHaveBeenCalledTimes(1);
    expect(tx.shipment.create.mock.calls[0][0].data).toMatchObject({
      waybillId: 'wb-1',
      companyId: 'co-1',
      driverId: 'drv-1',
      status: 'IN_TRANSIT',
      reattemptOfId: 'shp-failed',
      reattemptReason: REATTEMPT.reason,
    });
    // The failed shipment is history. It is never revived or edited.
    expect(tx.shipment.update).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(REATTEMPT_EVENTS(db)[0].metadata).toMatchObject({ reattemptOfShipmentId: 'shp-failed' });
  });

  it('the first reattempt of a waybill that never had a shipment links to nothing', async () => {
    const { svc, tx, db } = makeHarness({ status: 'FAILED_DELIVERY' });
    tx.shipment.findMany.mockResolvedValue([]);

    await svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, REATTEMPT);

    expect(tx.shipment.create.mock.calls[0][0].data.reattemptOfId).toBeNull();
    expect(db.waybill.status).toBe('OUT_FOR_DELIVERY');
  });

  it('refuses without a driver, and writes nothing', async () => {
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY' });

    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, { reason: REATTEMPT.reason }),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect(tx.shipment.create).not.toHaveBeenCalled();
    expect(tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
    expect(REATTEMPT_EVENTS(db)).toHaveLength(0);
  });

  it('refuses a reason that does not say what changed, and writes nothing', async () => {
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY' });

    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, { driverId: 'drv-1', reason: 'again' }),
    ).rejects.toThrow(/what has changed/i);

    expect(tx.shipment.create).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
  });

  it('refuses a confirmation that does not say which failure it is for, and writes nothing', async () => {
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY' });

    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, { driverId: 'drv-1', reason: REATTEMPT.reason }),
    ).rejects.toThrow(/not identified/i);

    expect(tx.shipment.create).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
  });

  it('refuses a confirmation about an earlier failure once a later one has been recorded, and writes nothing', async () => {
    // The operator confirmed the first failure (count 0). A second failure has since been
    // recorded (count 1). The reattempt must not be commissioned for the later one.
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY', attemptCount: 1 });

    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, REATTEMPT),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(tx.shipment.create).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
    expect(REATTEMPT_EVENTS(db)).toHaveLength(0);
  });

  it('refuses a driver from another tenant as not found, and writes nothing', async () => {
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY' });
    tx.driver.findFirst.mockResolvedValue(null);

    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, REATTEMPT),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(tx.driver.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'drv-1', companyId: 'co-1' } }));
    expect(tx.shipment.create).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
  });

  it('refuses when the dispatch compliance gate refuses the driver, and writes nothing', async () => {
    const { svc, db, tx, compliance } = makeHarness({ status: 'FAILED_DELIVERY' });
    compliance.assertDispatchable.mockRejectedValueOnce(new BadRequestException('Dispatch blocked: licence expired'));

    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, REATTEMPT),
    ).rejects.toThrow(/licence expired/);

    expect(tx.shipment.create).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
  });

  it('refuses while a LIVE shipment already holds the waybill (ops reassign that one)', async () => {
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY' });
    // Honours the excluded id, as the database does: a query that excludes the live
    // shipment finds nothing, so only a real second holder could be reported.
    const liveHolder = { id: 'shp-live', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-9', status: 'PENDING', createdAt: new Date(1000) };
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not === liveHolder.id ? null : liveHolder));

    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, REATTEMPT),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(tx.shipment.create).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
    expect(REATTEMPT_EVENTS(db)).toHaveLength(0);
  });

  it('a reattempt is refused when the waybill left FAILED_DELIVERY underneath us', async () => {
    // guardTransition decides against a status read BEFORE the transaction
    // opens. Two operators confirming the same failed delivery both pass it.
    // Only the claim against the live row can tell them apart, and the claim
    // runs after the shipment is created. In production the transaction then
    // rolls the shipment back, so this test pins the refusal and the timeline.
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY' });

    let claimed = false;
    const original = tx.waybill.updateMany.getMockImplementation()!;
    tx.waybill.updateMany.mockImplementation(async (args: any) => {
      if (!claimed && args.data?.status === 'OUT_FOR_DELIVERY') {
        claimed = true;
        db.waybill.status = 'OUT_FOR_DELIVERY';
      }
      return original(args);
    });

    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, DISPATCHER, REATTEMPT),
    ).rejects.toThrow(/already actioned by someone else/i);

    expect(REATTEMPT_EVENTS(db)).toHaveLength(0);
  });
});

describe('LogisticsOpsService — claims, not checks', () => {
  it('auto-reassign does not take custody from a driver who was assigned in the meantime', async () => {
    const { svc, tx, prisma } = makeHarness({ status: 'AT_ORIGIN_HUB' });

    // A compliant driver must exist or the flow returns early.
    prisma.driver.findMany.mockResolvedValue([{ id: 'drv-1', name: 'Dan', companyId: 'co-1' }] as any);

    const shipment = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: null, status: 'PENDING' };
    tx.shipment.findFirst.mockResolvedValue(shipment as any);
    (tx.shipment as any).updateMany = jest.fn(async ({ where, data }: any) => {
      // The shipment moved between our read and our write.
      if (where.driverId !== shipment.driverId || where.status !== shipment.status) return { count: 0 };
      Object.assign(shipment, data);
      return { count: 1 };
    });

    // Someone assigns it to another driver after we read it as unassigned.
    const original = (tx.shipment as any).updateMany.getMockImplementation();
    (tx.shipment as any).updateMany.mockImplementation(async (args: any) => {
      // `shipment` was seeded with `driverId: null`, so the literal type was
      // `null` and assigning a driver ID did not compile. The fixture models a
      // row whose column changes, so it needs the column's real type.
      if ((shipment as { driverId: string | null }).driverId === null) {
        (shipment as { driverId: string | null }).driverId = 'drv-other';
        shipment.status = 'IN_TRANSIT';
      }
      return original(args);
    });

    await svc.transitionToHub('wb-1', 'co-1', 'AT_DESTINATION_HUB', ' CPT Hub ');

    // The other driver keeps custody; we did not overwrite them.
    expect(shipment.driverId).toBe('drv-other');
    expect(shipment.status).toBe('IN_TRANSIT');
  });

  it('auto-reassign does nothing when the waybill is no longer at the destination hub', async () => {
    // The hub check is a claim, not a read: a plain read would let two
    // concurrent reassignments both proceed.
    const { svc, tx, prisma, db } = makeHarness({ status: 'AT_ORIGIN_HUB' });
    prisma.driver.findMany.mockResolvedValue([{ id: 'drv-1', name: 'Dan', companyId: 'co-1' }] as any);
    (tx.shipment as any).create = jest.fn(async ({ data }: any) => ({ id: 'shp-new', ...data }));

    // Move the waybill out of the hub the moment the transition lands, so the
    // auto-reassign that follows is working from a stale read. Keyed on the
    // state rather than on a call count: the reads around the transition each
    // open their own context now, so counting calls would pin the shape of the
    // implementation instead of the behaviour being tested.
    const openContext = prisma.withTenant as unknown as jest.Mock;
    const original = openContext.getMockImplementation()!;
    openContext.mockImplementation(async (companyId: string, fn: any) => {
      const out = await original(companyId, fn);
      if (db.waybill.status === 'AT_DESTINATION_HUB') db.waybill.status = 'OUT_FOR_DELIVERY';
      return out;
    });

    await svc.transitionToHub('wb-1', 'co-1', 'AT_DESTINATION_HUB', 'CPT Hub');

    expect((tx.shipment as any).create).not.toHaveBeenCalled();
  });
});

/**
 * Regression for the sequence the earlier tests never ran: a driver's delivery
 * fails, then ops reattempt it. The earlier reattempt tests seeded the failed
 * shipment as already FAILED, so they passed while the real failure path left
 * the shipment IN_TRANSIT and every reattempt was refused as a second live
 * shipment. This test uses a shipment store that the failed attempt really writes.
 */
describe('LogisticsOpsService — failed attempt closes the shipment that was out', () => {
  type ShipRow = Row & { id: string; status: string; waybillId: string; companyId: string; driverId: string | null };

  function shipmentStore(harness: ReturnType<typeof makeHarness>, rows: ShipRow[]) {
    const { tx } = harness;
    const matches = (s: ShipRow, where: Row) =>
      s.waybillId === where.waybillId && s.companyId === where.companyId &&
      (!where.status?.in || where.status.in.includes(s.status)) &&
      (!where.id?.not || where.id.not !== s.id);
    tx.shipment.findMany.mockImplementation(async ({ where }: any) =>
      rows.filter((s) => s.waybillId === where.waybillId && s.companyId === where.companyId));
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) =>
      rows.find((s) => matches(s, where)) ?? null);
    tx.shipment.updateMany = jest.fn(async ({ where, data }: any) => {
      const row = rows.find((s) => s.id === where.id && s.companyId === where.companyId &&
        (where.status === undefined || s.status === where.status));
      if (!row) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    });
    tx.shipment.create.mockImplementation(async ({ data }: any) => {
      const row = { id: `shp-new-${rows.length}`, createdAt: new Date(2000), ...data } as ShipRow;
      rows.push(row);
      return row;
    });
    return rows;
  }

  it('a failed attempt marks the live shipment FAILED, so the reattempt can open a new one', async () => {
    const harness = makeHarness({ status: 'OUT_FOR_DELIVERY' });
    const rows = shipmentStore(harness, [
      { id: 'shp-out', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', reattemptOfId: null, createdAt: new Date(1000) },
    ]);

    await harness.svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', reasonCode: 'CUSTOMER_NOT_HOME' });
    expect(rows[0]).toMatchObject({ id: 'shp-out', status: 'FAILED' });
    expect(harness.db.waybill.status).toBe('FAILED_DELIVERY');

    // The operator now sees the failure that was just recorded (count 1), so they confirm that one.
    await harness.svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', new Date().toISOString(), DISPATCHER, { ...REATTEMPT, expectedAttemptCount: 1 });

    const created = rows.find((s) => s.id !== 'shp-out');
    expect(created).toMatchObject({ status: 'IN_TRANSIT', driverId: 'drv-1', reattemptOfId: 'shp-out' });
    expect(rows[0].status).toBe('FAILED');
    expect(harness.db.waybill.status).toBe('OUT_FOR_DELIVERY');
  });

  it('a failed attempt refuses to leave a second LIVE shipment behind instead of guessing', async () => {
    const harness = makeHarness({ status: 'OUT_FOR_DELIVERY' });
    const rows = shipmentStore(harness, [
      { id: 'shp-a', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', reattemptOfId: null, createdAt: new Date(1000) },
      { id: 'shp-b', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'PENDING', reattemptOfId: null, createdAt: new Date(500) },
    ]);

    await expect(
      harness.svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home' }),
    ).rejects.toThrow(ConflictException);
    // The write is refused inside the transaction, so nothing was closed.
    expect(rows.map((r) => r.status)).toEqual(['IN_TRANSIT', 'PENDING']);
    expect(harness.tx.shipment.updateMany).not.toHaveBeenCalled();
  });

  it('REGRESSION: a reattempt that lands between the read and the lock refuses the failed attempt, and closes nothing', async () => {
    // recordFailedAttempt read the waybill as OUT_FOR_DELIVERY, then a reattempt
    // moved it on and opened a new trip, all before the lock was taken. Acting on
    // that first read would close the new trip. The state is re-read under the lock.
    const harness = makeHarness({ status: 'OUT_FOR_DELIVERY' });
    const rows = shipmentStore(harness, [
      { id: 'shp-out', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', reattemptOfId: null, createdAt: new Date(1000) },
    ]);
    const realLock = harness.tx.$queryRaw;
    harness.tx.$queryRaw = jest.fn(async (strings: any, ...values: any[]) => {
      harness.db.waybill.status = 'FAILED_DELIVERY';
      rows.push({ id: 'shp-2', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'IN_TRANSIT', reattemptOfId: 'shp-out', createdAt: new Date(3000) } as ShipRow);
      return realLock(strings, ...values);
    });

    await expect(
      harness.svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', reasonCode: 'CUSTOMER_NOT_HOME' }),
    ).rejects.toBeInstanceOf(ConflictException);

    expect(rows.find((s) => s.id === 'shp-out')!.status).toBe('IN_TRANSIT');
    expect(rows.find((s) => s.id === 'shp-2')!.status).toBe('IN_TRANSIT');
  });

  it('REGRESSION: the failed-attempt response carries no capability token, and the notification still gets the row', async () => {
    // A WAREHOUSE caller reads this response. A returnToken in it would let them start a customer return.
    const { svc, db, tx } = makeHarness({
      status: 'OUT_FOR_DELIVERY', attemptCount: 0, returnToken: 'ret-secret', liveTrackingToken: 'live-secret', ratingToken: 'rate-secret',
    });
    const holder = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date(1000) };
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not !== undefined ? null : holder));
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));
    const result: any = await svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', expectedDriverId: 'drv-1' });
    expect(result).toMatchObject({ attemptCount: 1, exhausted: false });
    expect(result).not.toHaveProperty('returnToken');
    expect(result).not.toHaveProperty('liveTrackingToken');
    expect(result).not.toHaveProperty('ratingToken');
    expect(JSON.stringify(result)).not.toContain('ret-secret');
    expect(db.waybill.returnToken).toBe('ret-secret');
  });

  it('REGRESSION: a report that names no driver is refused while a LIVE trip exists, even one with no driver', async () => {
    // expectedDriverId: null means "no LIVE trip". A trip whose driver is null is still a trip.
    const { svc, db, tx } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    const holder = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: null, status: 'IN_TRANSIT', createdAt: new Date(1000) };
    tx.shipment.findFirst.mockImplementation(async ({ where }: any) => (where?.id?.not !== undefined ? null : holder));
    tx.shipment.updateMany = jest.fn(async () => ({ count: 1 }));
    await expect(
      svc.recordFailedAttempt('wb-1', 'co-1', { reason: 'Nobody home', expectedDriverId: null }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(tx.shipment.updateMany).not.toHaveBeenCalled();
    expect(db.waybill.attemptCount).toBe(0);
  });
});

describe('LogisticsOpsService — who may send a parcel out again with a driver', () => {
  it.each([['WAREHOUSE'], ['MANAGER']])('refuses %s, and writes nothing', async (role) => {
    const { svc, db, tx } = makeHarness({ status: 'FAILED_DELIVERY' });
    tx.shipment.findMany.mockResolvedValue([FAILED_PRIOR]);
    await expect(
      svc.acknowledgeException('wb-1', 'co-1', 'REATTEMPT_CONFIRMED', 'booked again', undefined, { id: 'u-9', role }, REATTEMPT),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(tx.shipment.create).not.toHaveBeenCalled();
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
  });

  it('still lets warehouse acknowledge a failed delivery without choosing a driver', async () => {
    const { svc, tx } = makeHarness({ status: 'FAILED_DELIVERY' });
    await svc.acknowledgeException('wb-1', 'co-1', 'REVIEWED', 'seen at the depot', undefined, { id: 'u-9', role: 'WAREHOUSE' });
    expect(tx.shipment.create).not.toHaveBeenCalled();
  });
});
