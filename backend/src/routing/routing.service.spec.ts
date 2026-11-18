import { RoutingService, Stop } from './routing.service';

/**
 * Unit tests for the route-optimization engine. optimize() is pure (it never
 * touches Prisma), so we instantiate the service with a null dependency.
 */
describe('RoutingService.optimize', () => {
  const svc = new RoutingService(null as any, null as any);

  it('returns an empty route for no stops', async () => {
    const r = await svc.optimize([]);
    expect(r.order).toEqual([]);
    expect(r.stops).toEqual([]);
    expect(r.totalKm).toBe(0);
  });

  it('filters out stops with non-finite coordinates', async () => {
    const stops: Stop[] = [
      { id: 'good', lat: 0, lng: 0 },
      { id: 'bad', lat: NaN, lng: 10 },
    ];
    const r = await svc.optimize(stops);
    expect(r.order).toEqual(['good']);
  });

  it('includes every valid stop exactly once in the order', async () => {
    const stops: Stop[] = [
      { id: 'a', lat: 0, lng: 0 },
      { id: 'b', lat: 0, lng: 2 },
      { id: 'c', lat: 0, lng: 1 },
      { id: 'd', lat: 0, lng: 3 },
    ];
    const r = await svc.optimize(stops);
    expect([...r.order].sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('sequences co-linear stops in nearest order when given a start point', async () => {
    // Points along the equator at lng 3,1,2 — optimal from origin is 1,2,3.
    const stops: Stop[] = [
      { id: 's3', lat: 0, lng: 3 },
      { id: 's1', lat: 0, lng: 1 },
      { id: 's2', lat: 0, lng: 2 },
    ];
    const r = await svc.optimize(stops, { lat: 0, lng: 0 });
    expect(r.order).toEqual(['s1', 's2', 's3']);
  });

  it('totalKm equals the sum of per-leg distances', async () => {
    const stops: Stop[] = [
      { id: 'a', lat: 0, lng: 0 },
      { id: 'b', lat: 0, lng: 1 },
      { id: 'c', lat: 0, lng: 2 },
    ];
    const r = await svc.optimize(stops, { lat: 0, lng: 0 });
    const sumLegs = Math.round(r.stops.reduce((s, st) => s + st.legKm, 0) * 100) / 100;
    expect(r.totalKm).toBe(sumLegs);
  });

  it('assigns the first stop a zero leg when no start point is provided', async () => {
    const stops: Stop[] = [
      { id: 'a', lat: 0, lng: 0 },
      { id: 'b', lat: 0, lng: 1 },
    ];
    const r = await svc.optimize(stops);
    expect(r.startedFrom).toBeNull();
    expect(r.stops[0].legKm).toBe(0);
  });

  it('produces a route no longer than the naive input order (2-opt never regresses)', async () => {
    // A deliberately zig-zag set; optimized length should be <= input-order length.
    const stops: Stop[] = [
      { id: 'a', lat: 0, lng: 0 },
      { id: 'b', lat: 0, lng: 3 },
      { id: 'c', lat: 0, lng: 1 },
      { id: 'd', lat: 0, lng: 2 },
    ];
    const start = { lat: 0, lng: 0 };
    // Naive length following input order a,b,c,d
    const naive = naiveLength([start, ...stops.map((s) => ({ lat: s.lat, lng: s.lng }))]);
    const r = await svc.optimize(stops, start);
    expect(r.totalKm).toBeLessThanOrEqual(naive + 1e-6);
  });
});

// Simple sequential path length using the same haversine the service uses.
function naiveLength(points: Array<{ lat: number; lng: number }>): number {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { GeocodingService } = require('../geocoding/geocoding.service');
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += GeocodingService.haversineKm(
      points[i - 1].lat,
      points[i - 1].lng,
      points[i].lat,
      points[i].lng,
    );
  }
  return Math.round(total * 100) / 100;
}

// ══════════════════════════════════════════════════════════════════════════════
// The driver check that gates a dispatch decision
//
// `assertDriverUsable` decides whether a driver may be put on a run. It read
// `drivers` — a FORCE ROW LEVEL SECURITY table — on a connection with no
// app.company_id set. Today that works; under Phase 2 it matches nothing, so
// every driver-scoped optimisation would answer "driver not found" and a fleet
// would stop being routed the day isolation is switched on.
// ══════════════════════════════════════════════════════════════════════════════
describe('RoutingService — the dispatch gate reads on the tenant’s connection', () => {
  const COMPANY = 'co-1';

  function makePrisma(drivers: any[]) {
    const tenants: string[] = [];
    /** Operations issued on the bare client, and inside a context. Distinct
     *  clients over one row set — handing the same object back as the
     *  transaction client makes the two indistinguishable, and a mutant that
     *  moves an operation outside the context then survives. */
    const bareOps: string[] = [];
    const txOps: string[] = [];

    const models = {
      driver: {
        findFirst: async ({ where }: any) =>
          drivers.find((d) => d.id === where.id && d.companyId === where.companyId) ?? null,
      },
      collection: { findMany: async () => [] },
      waybill: { findMany: async () => [] },
    };

    const client = (sink: string[]) => {
      const out: any = {};
      for (const [model, ops] of Object.entries(models)) {
        out[model] = {};
        for (const [op, impl] of Object.entries(ops)) {
          out[model][op] = jest.fn(async (...args: any[]) => {
            sink.push(`${model}.${op}`);
            return (impl as any)(...args);
          });
        }
      }
      return out;
    };

    const prisma: any = {
      ...client(bareOps),
      withTenant: jest.fn(async (companyId: string, fn: any) => {
        tenants.push(companyId);
        const tx = client(txOps);
        prisma.__lastTx = tx;
        return fn(tx);
      }),
      scoped: jest.fn(async (companyId: string, tx: any, fn: any) => {
        if (tx) return fn(tx);
        tenants.push(companyId);
        const created = client(txOps);
        prisma.__lastTx = created;
        return fn(created);
      }),
      __tenants: tenants,
      __bareOps: bareOps,
      __txOps: txOps,
      __lastTx: null as any,
    };
    return prisma;
  }

  /** No compliance service: this is the branch that reads the driver itself. */
  const build = (prisma: any) => new RoutingService(prisma, { get: () => undefined } as any);

  it('opens a tenant context to check the driver', async () => {
    const prisma = makePrisma([{ id: 'd-1', companyId: COMPANY }]);

    const out = await build(prisma).optimizeCollections(COMPANY, { driverId: 'd-1' });

    expect(prisma.__tenants).toEqual([COMPANY]);
    // Every read this decision needs ran inside that single tenant context:
    // the driver ownership check, the collections read, and the start-position read.
    expect(prisma.__txOps).toContain('driver.findFirst');
    expect(prisma.__txOps).toContain('collection.findMany');
    expect(prisma.__bareOps).toEqual([]);
    expect(out.order).toEqual([]);
  });

  it('refuses a driver belonging to another tenant', async () => {
    // The id in the request is not enough. Knowing it must not be enough.
    const prisma = makePrisma([{ id: 'd-1', companyId: 'co-2' }]);

    await expect(build(prisma).optimizeCollections(COMPANY, { driverId: 'd-1' })).rejects.toThrow(
      /not found/i,
    );
    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('passes the active tx into DriverComplianceService.assertDispatchable inside ONE withTenant context', async () => {
    const events: string[] = [];
    const prisma = makePrisma([{ id: 'd-1', companyId: COMPANY }]);
    const origWithTenant = prisma.withTenant;
    prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
      events.push('withTenant:enter');
      try {
        return await origWithTenant(companyId, fn);
      } finally {
        events.push('withTenant:exit');
      }
    });
    const compliance = {
      assertDispatchable: jest.fn(async () => {
        events.push('assertDispatchable');
        return { compliant: true };
      }),
    };
    const svc = new RoutingService(prisma, { get: () => undefined } as any, compliance as any);

    await svc.optimizeCollections(COMPANY, { driverId: 'd-1' });
    expect(events).toEqual(['withTenant:enter', 'assertDispatchable', 'withTenant:exit']);
    expect(compliance.assertDispatchable).toHaveBeenCalledWith('d-1', COMPANY, {}, prisma.__lastTx);
    expect(prisma.__bareOps).toEqual([]);

    events.length = 0;
    compliance.assertDispatchable.mockClear();
    await svc.optimizeDeliveries(COMPANY, { driverId: 'd-1' });
    expect(events).toEqual(['withTenant:enter', 'assertDispatchable', 'withTenant:exit']);
    expect(compliance.assertDispatchable).toHaveBeenCalledWith('d-1', COMPANY, {}, prisma.__lastTx);
    expect(prisma.__bareOps).toEqual([]);
  });

  it('aborts inside withTenant before reading collections or waybills when compliance rejects the driver', async () => {
    const prisma = makePrisma([{ id: 'd-1', companyId: COMPANY }]);
    const compliance = {
      assertDispatchable: jest.fn(async () => {
        throw new Error('Driver hold');
      }),
    };
    const svc = new RoutingService(prisma, { get: () => undefined } as any, compliance as any);

    await expect(svc.optimizeCollections(COMPANY, { driverId: 'd-1' })).rejects.toThrow('Driver hold');
    await expect(svc.optimizeDeliveries(COMPANY, { driverId: 'd-1' })).rejects.toThrow('Driver hold');
    expect(prisma.__txOps).toEqual([]);
    expect(prisma.__bareOps).toEqual([]);
  });

  it('optimizeDeliveries opens ONE context for the gate and the waybills it plans from', async () => {
    // Same decision, same connection: the compliance gate clears a driver and
    // the run is planned from the shipments read beside it. Split across two
    // connections, the gate clears a driver against a snapshot the run is not
    // planned from.
    const prisma = makePrisma([{ id: 'd-1', companyId: COMPANY }]);

    const out = await build(prisma).optimizeDeliveries(COMPANY, { driverId: 'd-1' });

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(prisma.__txOps).toContain('driver.findFirst');
    expect(prisma.__txOps).toContain('waybill.findMany');
    expect(prisma.__bareOps).toEqual([]);
    expect(out.deliveryCount).toBe(0);
  });

  it('optimizeDeliveries refuses a driver belonging to another tenant', async () => {
    const prisma = makePrisma([{ id: 'd-1', companyId: 'co-2' }]);

    await expect(build(prisma).optimizeDeliveries(COMPANY, { driverId: 'd-1' })).rejects.toThrow(
      /not found/i,
    );
    expect(prisma.__tenants).toEqual([COMPANY]);
  });
});
