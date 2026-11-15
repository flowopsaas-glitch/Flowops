import { TripTruthService } from './trip-truth.service';
import { tenantAware } from '../testing/tenant-double';

const CFG = {
  fuelCostPerKm: 2.5,
  vehicleCostPerKm: 1.8,
  driverHourlyCost: 45,
  avgDeliveryMinutes: 25,
  overheadPerDelivery: 15,
  avgKmPerDelivery: 12,
};

const waybill = (over: Record<string, unknown>) => ({
  id: 'w1',
  trackingNumber: 'WB-1',
  totalAmount: 1000,
  senderName: 'Client A',
  senderAddress: 'Origin St',
  recipientAddress: 'Dest Ave',
  senderLat: null,
  senderLng: null,
  recipientLat: null,
  recipientLng: null,
  weight: null,
  podDeliveredAt: new Date('2026-10-05T10:00:00Z'),
  updatedAt: new Date('2026-10-05T10:00:00Z'),
  manifestWaybills: [{ manifest: { driverId: 'd1' } }],
  ...over,
});

const makeService = (opts: {
  delivered: any[];
  entries: any[];
  manifestLinks?: any[];
}) => {
  const upserts = new Map<string, any>();
  const exceptionUpdates: { waybillId: string; data: any }[] = [];
  const base: any = {
    waybill: {
      findMany: jest.fn().mockResolvedValue(opts.delivered),
      findFirst: jest.fn(),
    },
    tripCostEntry: { findMany: jest.fn().mockResolvedValue(opts.entries) },
    manifestWaybill: { findMany: jest.fn().mockResolvedValue(opts.manifestLinks ?? []) },
    deliveryCostAllocation: {
      upsert: jest.fn(({ where, create }: any) => {
        upserts.set(where.waybillId, create);
        return Promise.resolve(create);
      }),
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn(),
      update: jest.fn(({ where, data }: any) => {
        exceptionUpdates.push({ waybillId: where.waybillId, data });
        return Promise.resolve({ waybillId: where.waybillId, ...data });
      }),
      updateMany: jest.fn(({ where, data }: any) => {
        exceptionUpdates.push({ waybillId: where.waybillId, data });
        return Promise.resolve({ count: 1 });
      }),
    },
  };
  // The service now runs every query inside withTenant/scoped. The double is
  // its own transaction client, so the mocks asserted on below are the same
  // objects the service reaches - and the empty-companyId guard still applies.
  const prisma: any = tenantAware(base, base);
  const commercial: any = { getConfig: jest.fn().mockResolvedValue(CFG) };
  const notifications: any = { broadcast: jest.fn().mockResolvedValue({}) };
  return { svc: new TripTruthService(prisma, commercial, notifications), prisma, upserts, notifications, exceptionUpdates };
};

describe('TripTruthService.recompute', () => {
  it('combines direct entries with a weight-split driver-day pool and reports unallocated costs', async () => {
    const { svc, upserts } = makeService({
      delivered: [
        waybill({ id: 'w1', weight: 10 }),
        waybill({ id: 'w2', trackingNumber: 'WB-2', totalAmount: 500, weight: 30 }),
      ],
      entries: [
        { id: 'e1', driverId: 'd1', waybillId: 'w1', manifestId: null, type: 'FUEL', amount: 200, occurredAt: new Date('2026-10-05T08:00:00Z') },
        // Unlinked fuel by the same driver on the delivery day: split 10:30 by weight.
        { id: 'e2', driverId: 'd1', waybillId: null, manifestId: null, type: 'FUEL', amount: 300, occurredAt: new Date('2026-10-05T07:00:00Z') },
        // A toll from a driver who delivered nothing that day: unallocated, never smeared.
        { id: 'e3', driverId: 'd9', waybillId: null, manifestId: null, type: 'TOLL', amount: 999, occurredAt: new Date('2026-10-06T07:00:00Z') },
      ],
    });

    const summary = await svc.recompute('company-a', '2026-10');

    expect(summary).toMatchObject({
      trips: 2, measured: 0, allocated: 2, estimated: 0,
      recordedCost: 500, unallocatedCost: 999, unallocatedEntries: 1,
    });
    const w1 = upserts.get('w1');
    expect(w1).toMatchObject({ provenance: 'ALLOCATED', fuelCost: 275, totalCost: 275, grossMargin: 725, sourceEntryCount: 2 });
    expect(w1.allocationNote).toContain('direct entry');
    expect(w1.allocationNote).toContain('driver-day share');
    const w2 = upserts.get('w2');
    expect(w2).toMatchObject({ provenance: 'ALLOCATED', fuelCost: 225, grossMargin: 275, sourceEntryCount: 1 });
  });

  it('marks purely direct evidence as MEASURED', async () => {
    const { svc, upserts } = makeService({
      delivered: [waybill({ id: 'w1' })],
      entries: [
        { id: 'e1', driverId: 'd1', waybillId: 'w1', manifestId: null, type: 'TOLL', amount: 120, occurredAt: new Date('2026-10-05T08:00:00Z') },
      ],
    });
    const summary = await svc.recompute('company-a', '2026-10');
    expect(summary.measured).toBe(1);
    expect(upserts.get('w1')).toMatchObject({ provenance: 'MEASURED', tollsCost: 120, totalCost: 120, grossMargin: 880 });
  });

  it('splits manifest pools across the run’s delivered waybills', async () => {
    const { svc, upserts } = makeService({
      delivered: [
        waybill({ id: 'w1', weight: 10 }),
        waybill({ id: 'w2', trackingNumber: 'WB-2', weight: 10 }),
      ],
      entries: [
        { id: 'e9', driverId: 'd1', waybillId: null, manifestId: 'm1', type: 'FUEL', amount: 100, occurredAt: new Date('2026-10-05T06:00:00Z') },
      ],
      manifestLinks: [
        { manifestId: 'm1', waybillId: 'w1' },
        { manifestId: 'm1', waybillId: 'w2' },
      ],
    });
    await svc.recompute('company-a', '2026-10');
    expect(upserts.get('w1')).toMatchObject({ provenance: 'ALLOCATED', fuelCost: 50 });
    expect(upserts.get('w2')).toMatchObject({ provenance: 'ALLOCATED', fuelCost: 50 });
    expect(upserts.get('w1').allocationNote).toContain('manifest share');
  });

  it('falls back to a flagged config-rate ESTIMATE when nothing was recorded', async () => {
    const { svc, upserts } = makeService({ delivered: [waybill({ id: 'w1' })], entries: [] });
    const summary = await svc.recompute('company-a', '2026-10');
    expect(summary.estimated).toBe(1);
    // 12 km fallback: fuel 30 + vehicle 21.6 + labour 18.75 + overhead 15 = 85.35
    expect(upserts.get('w1')).toMatchObject({
      provenance: 'ESTIMATED', fuelCost: 30, vehicleCost: 21.6, labourCost: 18.75,
      overheadCost: 15, totalCost: 85.35, sourceEntryCount: 0,
    });
    expect(upserts.get('w1').allocationNote).toContain('config-rate estimate');
  });
});

describe('TripTruthService.listTrips', () => {
  it('keeps estimated trips out of the measured headline summary', async () => {
    const { svc, prisma } = makeService({ delivered: [], entries: [] });
    const rows = [
      { waybillId: 'w1', provenance: 'MEASURED', revenue: 1000, totalCost: 275, grossMargin: 725, updatedAt: new Date() },
      { waybillId: 'w2', provenance: 'ESTIMATED', revenue: 400, totalCost: 85, grossMargin: 315, updatedAt: new Date() },
    ];
    prisma.deliveryCostAllocation.findMany
      .mockResolvedValueOnce(rows) // visible page
      .mockResolvedValueOnce(rows); // period summary rows (same fixture)
    prisma.deliveryCostAllocation.count.mockResolvedValue(2);
    prisma.waybill.findMany
      .mockResolvedValueOnce([{ id: 'w1' }, { id: 'w2' }, { id: 'w3' }]) // delivered ids
      .mockResolvedValueOnce([{ id: 'w1', trackingNumber: 'WB-1' }, { id: 'w2', trackingNumber: 'WB-2' }]);

    const out = await svc.listTrips('company-a', { period: '2026-10' });
    expect(out.summary.measured).toEqual({ trips: 1, revenue: 1000, cost: 275, margin: 725 });
    expect(out.summary.estimated).toEqual({ trips: 1, revenue: 400, cost: 85, margin: 315 });
    expect(out.summary.deliveredNotComputed).toBe(1);
    expect(out.trips[0].trackingNumber).toBe('WB-1');
    expect(out.total).toBe(2);
  });
});

describe('TripTruthService below-cost exceptions (Slice 3)', () => {
  const BLEEDING = {
    delivered: [waybill({ id: 'w1', totalAmount: 1000 })],
    entries: [
      { id: 'e1', driverId: 'd1', waybillId: 'w1', manifestId: null, type: 'FUEL', amount: 1400, occurredAt: new Date('2026-10-05T08:00:00Z') },
    ],
  };

  it('opens an exception and notifies once when a measured trip lands below cost', async () => {
    const { svc, notifications, exceptionUpdates } = makeService(BLEEDING);
    const summary = await svc.recompute('company-a', '2026-10');
    expect(summary.exceptionsOpened).toBe(1);
    expect(exceptionUpdates).toEqual([
      { waybillId: 'w1', data: expect.objectContaining({ exceptionStatus: 'OPEN' }) },
    ]);
    expect(notifications.broadcast).toHaveBeenCalledTimes(1);
    expect(notifications.broadcast).toHaveBeenCalledWith(
      'company-a',
      expect.stringContaining('below cost'),
      expect.stringContaining('WB-1'),
      'warning',
      '/commercial-analytics?tab=truth',
    );
  });

  it('does not re-notify or reset an already-open exception on recompute', async () => {
    const { svc, prisma, notifications, exceptionUpdates } = makeService(BLEEDING);
    prisma.deliveryCostAllocation.findMany.mockResolvedValue([
      { waybillId: 'w1', exceptionStatus: 'OPEN' },
    ]);
    const summary = await svc.recompute('company-a', '2026-10');
    expect(summary.exceptionsOpened).toBe(0);
    expect(exceptionUpdates).toHaveLength(0);
    expect(notifications.broadcast).not.toHaveBeenCalled();
  });

  it('auto-resolves an acknowledged exception when the trip recovers', async () => {
    const { svc, prisma, exceptionUpdates } = makeService({
      delivered: [waybill({ id: 'w1', totalAmount: 1000 })],
      entries: [
        { id: 'e1', driverId: 'd1', waybillId: 'w1', manifestId: null, type: 'FUEL', amount: 400, occurredAt: new Date('2026-10-05T08:00:00Z') },
      ],
    });
    prisma.deliveryCostAllocation.findMany.mockResolvedValue([
      { waybillId: 'w1', exceptionStatus: 'ACKNOWLEDGED' },
    ]);
    await svc.recompute('company-a', '2026-10');
    expect(exceptionUpdates).toEqual([
      { waybillId: 'w1', data: expect.objectContaining({ exceptionStatus: 'RESOLVED' }) },
    ]);
  });

  it('never raises an exception from an estimate, however negative', async () => {
    const { svc, notifications, exceptionUpdates } = makeService({
      delivered: [waybill({ id: 'w1', totalAmount: 10 })], // estimate 85.35 → margin −75.35
      entries: [],
    });
    const summary = await svc.recompute('company-a', '2026-10');
    expect(summary.estimated).toBe(1);
    expect(summary.exceptionsOpened).toBe(0);
    expect(exceptionUpdates).toHaveLength(0);
    expect(notifications.broadcast).not.toHaveBeenCalled();
  });

  it('updateException records the actor and note; 404 when no exception exists', async () => {
    const { svc, prisma } = makeService(BLEEDING);
    prisma.deliveryCostAllocation.findFirst.mockResolvedValue(null);
    await expect(
      svc.updateException('company-a', 'w1', { status: 'ACKNOWLEDGED' }, 'user-7'),
    ).rejects.toThrow('No below-cost exception');

    prisma.deliveryCostAllocation.findFirst
      .mockResolvedValueOnce({ id: 'a1', exceptionStatus: 'OPEN', exceptionNote: null })
      .mockResolvedValueOnce({
        id: 'a1', exceptionStatus: 'ACKNOWLEDGED',
        exceptionNote: 'Repricing with client', exceptionBy: 'user-7',
      });
    const out = await svc.updateException(
      'company-a', 'w1', { status: 'ACKNOWLEDGED', note: 'Repricing with client' }, 'user-7',
    );
    expect(out).toMatchObject({
      exceptionStatus: 'ACKNOWLEDGED',
      exceptionNote: 'Repricing with client',
      exceptionBy: 'user-7',
    });
  });
});

describe('TripTruthService.getTruckPack (Slices 4–5)', () => {
  const alloc = (over: Record<string, unknown>) => ({
    waybillId: 'w1', driverId: 'd1', provenance: 'MEASURED',
    revenue: 0, totalCost: 0, grossMargin: 0, distanceKm: null,
    exceptionStatus: null, ...over,
  });

  const makePackService = (opts: {
    rows: any[]; services?: any[]; readings?: any[]; drivers: any[];
    companyDrivers?: any[];
  }) => {
    const base: any = {
      deliveryCostAllocation: { findMany: jest.fn().mockResolvedValue(opts.rows) },
      driver: {
        findMany: jest.fn(({ select }: any) =>
          Promise.resolve(select?.name ? opts.drivers : (opts.companyDrivers ?? opts.drivers)),
        ),
      },
      tripCostEntry: { findMany: jest.fn().mockResolvedValue(opts.readings ?? []) },
      vehicleService: { findMany: jest.fn().mockResolvedValue(opts.services ?? []) },
    };
    const prisma: any = tenantAware(base, base);
    const commercial: any = { getConfig: jest.fn().mockResolvedValue(CFG) };
    const notifications: any = { broadcast: jest.fn().mockResolvedValue({}) };
    return new TripTruthService(prisma, commercial, notifications);
  };

  it('rolls trips up per truck: measured-only money, service as its own line, km truth states', async () => {
    const svc = makePackService({
      rows: [
        alloc({ waybillId: 'w1', driverId: 'd1', revenue: 1000, totalCost: 1400, grossMargin: -400, distanceKm: 100, exceptionStatus: 'OPEN' }),
        alloc({ waybillId: 'w2', driverId: 'd1', provenance: 'ALLOCATED', revenue: 2000, totalCost: 900, grossMargin: 1100, distanceKm: 200 }),
        alloc({ waybillId: 'w3', driverId: 'd1', provenance: 'ESTIMATED', revenue: 500, totalCost: 85, grossMargin: 415, distanceKm: 50 }),
        alloc({ waybillId: 'w4', driverId: null, revenue: 300, totalCost: 100, grossMargin: 200, distanceKm: 40 }),
        alloc({ waybillId: 'w5', driverId: 'd2', revenue: 800, totalCost: 300, grossMargin: 500, distanceKm: null }),
      ],
      services: [
        { driverId: 'd1', cost: 250, kmAtService: 101000 },
        { driverId: 'd3', cost: 800, kmAtService: null }, // serviced, no trips
      ],
      readings: [
        { driverId: 'd1', odometerKm: 100000 },
        { driverId: 'd1', odometerKm: 100600 },
        { driverId: 'd2', odometerKm: 50000 },
      ],
      drivers: [
        { id: 'd1', name: 'Sam Driver', vehicleReg: 'CA 123' },
        { id: 'd2', name: 'Pat Ndlovu', vehicleReg: 'CA 999' },
        { id: 'd3', name: 'Idle Ivan', vehicleReg: 'CA 555' },
      ],
    });

    const pack = await svc.getTruckPack('company-a', '2026-10');

    // Worst net margin first: the idle-but-serviced truck leads.
    expect(pack.trucks.map((t) => t.driverId)).toEqual(['d3', 'd1', 'd2']);
    const idle = pack.trucks[0];
    expect(idle).toMatchObject({ trips: 0, serviceCost: 800, netMargin: -800 });

    const sam = pack.trucks[1];
    expect(sam).toMatchObject({
      driverName: 'Sam Driver', vehicleReg: 'CA 123',
      trips: 3, measuredTrips: 2, estimatedTrips: 1,
      revenue: 3000, recordedCost: 2300, tripMargin: 700, marginPct: 23.3,
      serviceCost: 250, serviceEvents: 1, netMargin: 450,
      belowCostTrips: 1, openExceptions: 1, worstTripMargin: -400,
    });
    expect(sam.costPerKm).toEqual({ value: 6.57, loadedKm: 350, tripsWithDistance: 3, trips: 3 });
    // Readings: 100000 + 100600 (fuel) + 101000 (service) → span 1000, empty 650.
    expect(sam.km).toMatchObject({ status: 'MEASURED', loadedKm: 350, odometerSpanKm: 1000, readings: 3, emptyKm: 650, emptyPct: 65 });

    const pat = pack.trucks[2];
    expect(pat.costPerKm).toBeNull();
    expect(pat.km).toMatchObject({ status: 'NOT_MEASURED', emptyKm: null, readings: 1 });

    expect(pack.unassigned).toEqual({
      trips: 1, measuredTrips: 1, estimatedTrips: 0, revenue: 300, recordedCost: 100, tripMargin: 200,
    });
    expect(pack.fleet).toMatchObject({ trucks: 3, measuredTrips: 3, revenue: 3800, recordedCost: 2600, serviceCost: 1050, netMargin: 150 });
  });

  it('refuses to show empty km when readings contradict loaded distance', async () => {
    const svc = makePackService({
      rows: [
        alloc({ waybillId: 'w1', driverId: 'd1', revenue: 1000, totalCost: 400, grossMargin: 600, distanceKm: 350 }),
      ],
      readings: [
        { driverId: 'd1', odometerKm: 100000 },
        { driverId: 'd1', odometerKm: 100100 }, // span 100 < loaded 350
      ],
      drivers: [{ id: 'd1', name: 'Sam Driver', vehicleReg: 'CA 123' }],
    });
    const pack = await svc.getTruckPack('company-a', '2026-10');
    expect(pack.trucks[0].km).toMatchObject({ status: 'PARTIAL', emptyKm: null, emptyPct: null });
    expect(pack.trucks[0].km.note).toContain('not shown rather than guessed');
  });

  it('does not bill a driver for distance between two vehicles odometers', async () => {
    // The same driver in a 120 000 km truck and a 45 000 km bakkie. Max−min
    // reported a 75 000 km span here, which turned an empty-running ratio into
    // fiction (and, with a cost-per-km metric, into an accusation).
    const svc = makePackService({
      rows: [
        alloc({ waybillId: 'w1', driverId: 'd1', revenue: 1000, totalCost: 400, grossMargin: 600, distanceKm: 300 }),
      ],
      readings: [
        { driverId: 'd1', odometerKm: 120000, occurredAt: new Date('2026-10-02T06:00:00Z') },
        { driverId: 'd1', odometerKm: 45000, occurredAt: new Date('2026-10-03T06:00:00Z') },
        { driverId: 'd1', odometerKm: 45400, occurredAt: new Date('2026-10-04T06:00:00Z') },
      ],
      drivers: [{ id: 'd1', name: 'Sam Driver', vehicleReg: 'CA 123' }],
    });
    const pack = await svc.getTruckPack('company-a', '2026-10');

    // 400 believable kilometres, not 75 000: the backwards reading is excluded
    // and said so.
    expect(pack.trucks[0].km).toMatchObject({
      status: 'MEASURED',
      odometerSpanKm: 400,
      readings: 3,
      readingsExcluded: 1,
      emptyKm: 100,
    });
    expect(pack.trucks[0].km.note).toContain('left out');
  });
});

// ── Tenant context ────────────────────────────────────────────────────────
//
// These pin the isolation property itself, not the arithmetic: that every
// query runs with app.company_id set, that no code path nests a second
// transaction inside an open one (which would hold two pooled connections
// and deadlock under load), and that a blank companyId is refused outright
// rather than silently reading every tenant's rows.

/** Wraps withTenant to record how many contexts are open at once. */
function instrumentTenant(base: any) {
  const prisma: any = tenantAware(base, base);
  const inner = prisma.withTenant;
  let open = 0;
  let maxOpen = 0;
  prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
    open += 1;
    maxOpen = Math.max(maxOpen, open);
    try {
      return await inner(companyId, fn);
    } finally {
      open -= 1;
    }
  });
  return { prisma, contexts: () => (prisma.withTenant as jest.Mock).mock.calls.length, maxOpen: () => maxOpen };
}

describe('TripTruthService tenant context', () => {
  const build = (over: Record<string, unknown> = {}) => {
    const base: any = {
      waybill: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      tripCostEntry: { findMany: jest.fn().mockResolvedValue([]) },
      manifestWaybill: { findMany: jest.fn().mockResolvedValue([]) },
      driver: { findMany: jest.fn().mockResolvedValue([]) },
      vehicleService: { findMany: jest.fn().mockResolvedValue([]) },
      deliveryCostAllocation: {
        upsert: jest.fn(({ create }: any) => Promise.resolve(create)),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        update: jest.fn(({ data }: any) => Promise.resolve(data)),
      },
      ...over,
    };
    const { prisma, contexts, maxOpen } = instrumentTenant(base);
    const commercial: any = { getConfig: jest.fn().mockResolvedValue(CFG) };
    const notifications: any = { broadcast: jest.fn().mockResolvedValue({}) };
    return {
      svc: new TripTruthService(prisma, commercial, notifications),
      prisma, contexts, maxOpen,
    };
  };

  it('runs every recompute query inside a tenant context, never a nested one', async () => {
    const { svc, prisma, contexts, maxOpen } = build({
      waybill: { findMany: jest.fn().mockResolvedValue([waybill({ id: 'w1', weight: 10 })]) },
    });
    await svc.recompute('company-a', '2026-10');

    // findDelivered + cost entries + existing rows + the write chunk + the
    // open-exception count: all scoped, and never more than one open at once.
    expect(contexts()).toBeGreaterThan(0);
    expect(maxOpen()).toBe(1);
    expect(prisma.withTenant).toHaveBeenCalledWith('company-a', expect.any(Function));
  });

  it('listTrips hands its open transaction to findDelivered instead of nesting', async () => {
    const { svc, prisma, maxOpen } = build();
    const scoped = jest.spyOn(prisma, 'scoped');
    await svc.listTrips('company-a', {});

    // findDelivered is a shared helper: it must join the caller's transaction
    // (second argument defined) rather than opening a second one.
    expect(scoped).toHaveBeenCalledWith('company-a', expect.anything(), expect.any(Function));
    expect(maxOpen()).toBe(1);
  });

  it('updateException reads, writes and reads back in one context', async () => {
    const { svc, prisma, maxOpen } = build({
      deliveryCostAllocation: {
        findFirst: jest.fn().mockResolvedValue({ id: 'a1', exceptionStatus: 'OPEN', exceptionNote: null }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        upsert: jest.fn(), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0),
      },
    });
    await svc.updateException('company-a', 'w1', { status: 'ACKNOWLEDGED', note: '  chasing  ' }, 'u1');

    // One context, so the row the guard approved is the row the update hit.
    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(maxOpen()).toBe(1);
  });

  it('refuses a blank companyId rather than reading across every tenant', async () => {
    const { svc } = build();
    await expect(svc.listTrips('   ', {})).rejects.toThrow(/non-empty companyId/i);
    await expect(svc.getTrip('', 'w1')).rejects.toThrow(/non-empty companyId/i);
    await expect(svc.recompute('', '2026-10')).rejects.toThrow(/non-empty companyId/i);
  });
});
