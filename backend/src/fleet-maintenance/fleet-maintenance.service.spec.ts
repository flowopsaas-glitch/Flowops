import { cronLockStub } from '../testing/cron-lock-double';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { FleetMaintenanceService } from './fleet-maintenance.service';

const COMPANY = 'company-1';
const VICTIM = 'company-victim';

function makeHarness(groqApiKey?: string) {
  const drivers: any[] = [
    {
      id: 'driver-1',
      companyId: COMPANY,
      name: 'Thabo Mokoena',
      vehicleType: 'Van',
      vehicleReg: 'GP 123 FM',
      isActive: true,
      currentKm: 1000,
      nextServiceKm: null,
      nextServiceDate: null,
      vehicleNotes: null,
    },
    {
      id: 'driver-victim',
      companyId: VICTIM,
      name: 'Other Tenant',
      vehicleType: 'Truck',
      vehicleReg: 'WC 999 XY',
      isActive: true,
      currentKm: 5000,
      nextServiceKm: null,
      nextServiceDate: null,
      vehicleNotes: null,
    },
  ];
  const rows: any[] = [];
  const opened: string[] = [];
  const txLog: string[][] = [];
  const bareOps: string[] = [];
  const events: string[] = [];
  let nextId = 1;
  let forceP2002Once = false;
  let activeTenant: string | null = null;

  const visibleDriver = (d: any) => !activeTenant || d.companyId === activeTenant;
  const driverById = (id: string) => drivers.find((d) => d.id === id);

  const models = {
    company: {
      findMany: jest.fn(async () => [{ id: COMPANY }, { id: VICTIM }]),
    },
    driver: {
      findFirst: jest.fn(async ({ where, include }: any) => {
        const hit = drivers.find(
          (d) => visibleDriver(d) && d.id === where.id && (!where.companyId || d.companyId === where.companyId),
        );
        if (!hit) return null;
        if (include?.services) {
          const svcs = rows
            .filter((r) => r.driverId === hit.id)
            .sort((a, b) => new Date(b.servicedAt).getTime() - new Date(a.servicedAt).getTime())
            .slice(0, include.services.take ?? 20);
          return { ...hit, services: svcs };
        }
        return { ...hit };
      }),
      findMany: jest.fn(async ({ where, include }: any) => {
        const hits = drivers.filter(
          (d) =>
            visibleDriver(d) &&
            (!where?.companyId || d.companyId === where.companyId) &&
            (where?.isActive === undefined || d.isActive === where.isActive),
        );
        return hits.map((d) => {
          const out: any = { ...d };
          if (include?.services || where) {
            out.services = rows
              .filter((r) => r.driverId === d.id)
              .sort((a, b) => new Date(b.servicedAt).getTime() - new Date(a.servicedAt).getTime());
          }
          return out;
        });
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const d of drivers) {
          if (!visibleDriver(d)) continue;
          if (where.id && d.id !== where.id) continue;
          if (where.companyId && d.companyId !== where.companyId) continue;
          if (where.OR && d.currentKm != null && !(d.currentKm < data.currentKm)) continue;
          Object.assign(d, data);
          count++;
        }
        return { count };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const d = drivers.find((item) => visibleDriver(item) && item.id === where.id);
        if (!d) {
          const err: any = new Error('Record to update not found');
          err.code = 'P2025';
          throw err;
        }
        Object.assign(d, data);
        return { ...d };
      }),
    },
    vehicleService: {
      findUnique: jest.fn(async ({ where }: any) => {
        if (where.id) {
          const row = rows.find((r) => r.id === where.id);
          return row && visibleDriver(driverById(row.driverId)) ? { ...row } : null;
        }
        const key = where.driverId_idempotencyKey;
        const row = rows.find((r) => r.driverId === key.driverId && r.idempotencyKey === key.idempotencyKey);
        return row && visibleDriver(driverById(row.driverId)) ? { ...row } : null;
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        const row = rows.find((r) => {
          if (where.id && r.id !== where.id) return false;
          const d = driverById(r.driverId);
          if (!d || !visibleDriver(d)) return false;
          if (where.driver?.companyId && d.companyId !== where.driver.companyId) return false;
          return true;
        });
        return row ? { ...row } : null;
      }),
      create: jest.fn(async ({ data }: any) => {
        if (forceP2002Once) {
          forceP2002Once = false;
          const dup = { id: `service-${nextId++}`, createdAt: new Date(), ...data };
          rows.push(dup);
          const err: any = new Error('Unique constraint failed');
          err.code = 'P2002';
          throw err;
        }
        const row = { id: `service-${nextId++}`, createdAt: new Date(), ...data };
        rows.push(row);
        return { ...row };
      }),
      findMany: jest.fn(async ({ where, include, orderBy }: any) => {
        const result = rows.filter((row) => {
          const d = driverById(row.driverId);
          if (!d || !visibleDriver(d)) return false;
          if (where?.driverId && row.driverId !== where.driverId) return false;
          if (where?.driver?.companyId && d.companyId !== where.driver.companyId) return false;
          if (where?.serviceType && row.serviceType !== where.serviceType) return false;
          if (where?.aiPredictedNextDate?.not === null && row.aiPredictedNextDate == null) return false;
          return true;
        });
        const sorted = [...result].sort((a, b) => {
          if (orderBy?.aiPredictedNextDate === 'asc') {
            return new Date(a.aiPredictedNextDate).getTime() - new Date(b.aiPredictedNextDate).getTime();
          }
          return new Date(b.servicedAt).getTime() - new Date(a.servicedAt).getTime();
        });
        return sorted.map((r) => (include?.driver ? { ...r, driver: driverById(r.driverId) } : { ...r }));
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = rows.find((item) => item.id === where.id);
        Object.assign(row, data);
        return { ...row };
      }),
      delete: jest.fn(async ({ where }: any) => {
        const idx = rows.findIndex((item) => item.id === where.id);
        const [removed] = rows.splice(idx, 1);
        return removed;
      }),
      aggregate: jest.fn(async ({ where }: any) => {
        const matched = rows.filter((r) => {
          const d = driverById(r.driverId);
          if (!d || !visibleDriver(d)) return false;
          if (where?.driver?.companyId && d.companyId !== where.driver.companyId) return false;
          const dt = new Date(r.servicedAt);
          if (where?.servicedAt?.gte && dt < where.servicedAt.gte) return false;
          if (where?.servicedAt?.lt && dt >= where.servicedAt.lt) return false;
          return true;
        });
        const total = matched.reduce((s, r) => s + (r.cost ?? 0), 0);
        return { _sum: { cost: matched.length ? total : null }, _count: { _all: matched.length } };
      }),
      groupBy: jest.fn(async ({ by, where }: any) => {
        const matched = rows.filter((r) => {
          const d = driverById(r.driverId);
          if (!d || !visibleDriver(d)) return false;
          if (where?.driver?.companyId && d.companyId !== where.driver.companyId) return false;
          if (where?.servicedAt?.gte && new Date(r.servicedAt) < where.servicedAt.gte) return false;
          return true;
        });
        const map = new Map<string, { cost: number; count: number }>();
        for (const r of matched) {
          const key = String(r[by[0]]);
          const cur = map.get(key) ?? { cost: 0, count: 0 };
          cur.cost += r.cost ?? 0;
          cur.count += 1;
          map.set(key, cur);
        }
        return [...map.entries()]
          .map(([k, v]) => ({ [by[0]]: k, _sum: { cost: v.cost }, _count: { _all: v.count } }))
          .sort((a, b) => b._sum.cost - a._sum.cost);
      }),
    },
  };

  /** Two distinct recording clients over the same arrays so bare vs scoped calls are distinguishable. */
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
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      opened.push(companyId);
      const ops: string[] = [];
      txLog.push(ops);
      const prev = activeTenant;
      activeTenant = companyId;
      events.push(`withTenant:enter:${companyId}`);
      try {
        return await fn(client(ops));
      } finally {
        events.push(`withTenant:exit:${companyId}`);
        activeTenant = prev;
      }
    }),
    scoped: jest.fn(async (companyId: string, tx: any, fn: any) =>
      tx ? fn(tx) : prisma.withTenant(companyId, fn),
    ),
    __drivers: drivers,
    __rows: rows,
    __opened: opened,
    __txLog: txLog,
    __bareOps: bareOps,
    __events: events,
    __setForceP2002Once: () => {
      forceP2002Once = true;
    },
  };

  const config: any = {
    get: jest.fn((key: string) => (key === 'GROQ_API_KEY' ? groqApiKey : undefined)),
  };
  const service = new FleetMaintenanceService(prisma, config, cronLockStub(), prisma as any);
  return { service, prisma, rows, drivers };
}

const request = (overrides: Record<string, unknown> = {}) => ({
  idempotencyKey: '00000000-0000-4000-8000-000000000005',
  driverId: 'driver-1',
  serviceType: 'Oil Change',
  kmAtService: 1200,
  cost: 500,
  notes: 'Routine service',
  ...overrides,
});

describe('FleetMaintenanceService.logService', () => {
  it('commits ownership check, service, odometer, prediction and next-service state in ONE withTenant tx', async () => {
    const h = makeHarness();

    const result = await h.service.logService(COMPANY, request() as any);

    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__bareOps).toEqual([]);
    expect(h.prisma.__txLog[0]).toEqual([
      'driver.findFirst',
      'vehicleService.findUnique',
      'vehicleService.create',
      'driver.updateMany',
      'vehicleService.findMany',
      'vehicleService.update',
      'vehicleService.findMany',
      'driver.update',
      'vehicleService.findUnique',
    ]);
    expect(h.drivers[0].currentKm).toBe(1200);
    expect(h.drivers[0].nextServiceKm).toBe(11200);
    expect(result).toMatchObject({ idempotencyKey: request().idempotencyKey, requestFingerprint: expect.any(String) });
  });

  it('rejects a cross-tenant driver inside withTenant without inserting a row', async () => {
    const h = makeHarness();

    await expect(
      h.service.logService(COMPANY, request({ driverId: 'driver-victim' }) as any),
    ).rejects.toThrow(NotFoundException);

    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__bareOps).toEqual([]);
    expect(h.rows).toHaveLength(0);
  });

  it('never rolls back a higher odometer when logging a historical service', async () => {
    const h = makeHarness();
    h.drivers[0].currentKm = 50000;

    await h.service.logService(COMPANY, request({ kmAtService: 40000 }) as any);

    expect(h.drivers[0].currentKm).toBe(50000);
  });

  it('returns the original record on retry and does not add a second cost/service row', async () => {
    const h = makeHarness();
    const body = request() as any;

    const first = await h.service.logService(COMPANY, body);
    const replay = await h.service.logService(COMPANY, body);

    expect(replay.id).toBe(first.id);
    expect(h.rows).toHaveLength(1);
    expect(h.prisma.__opened).toEqual([COMPANY, COMPANY]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('replays a P2002 race inside withTenant rather than on the bare client', async () => {
    const h = makeHarness();
    h.prisma.__setForceP2002Once();

    const replay = await h.service.logService(COMPANY, request() as any);

    expect(replay.idempotencyKey).toBe(request().idempotencyKey);
    expect(h.prisma.__opened).toEqual([COMPANY, COMPANY]);
    expect(h.prisma.__bareOps).toEqual([]);
    expect(h.prisma.__txLog[1]).toEqual(['vehicleService.findUnique']);
  });

  it('rejects reusing a key for a different maintenance request', async () => {
    const h = makeHarness();
    await h.service.logService(COMPANY, request() as any);

    await expect(h.service.logService(COMPANY, request({ cost: 700 }) as any)).rejects.toThrow(ConflictException);
    expect(h.rows).toHaveLength(1);
  });
});

describe('FleetMaintenanceService — tenant isolation & fleet maintenance semantics', () => {
  it('getServiceHistory (driver-filtered) runs inside ONE withTenant and rejects cross-tenant drivers', async () => {
    const h = makeHarness();
    await h.service.logService(COMPANY, request() as any);
    h.prisma.__opened.length = 0;
    h.prisma.__txLog.length = 0;

    const mine = await h.service.getServiceHistory(COMPANY, 'driver-1');
    expect(mine).toHaveLength(1);
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['driver.findFirst', 'vehicleService.findMany']]);
    expect(h.prisma.__bareOps).toEqual([]);

    await expect(h.service.getServiceHistory(COMPANY, 'driver-victim')).rejects.toThrow(NotFoundException);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('getServiceHistory (fleet-wide) runs inside withTenant and excludes other companies', async () => {
    const h = makeHarness();
    await h.service.logService(COMPANY, request() as any);
    await h.service.logService(
      VICTIM,
      request({ idempotencyKey: '00000000-0000-4000-8000-000000000009', driverId: 'driver-victim' }) as any,
    );
    h.prisma.__opened.length = 0;
    h.prisma.__txLog.length = 0;

    const list = await h.service.getServiceHistory(COMPANY);
    expect(list).toHaveLength(1);
    expect(list[0].driverId).toBe('driver-1');
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['vehicleService.findMany']]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('deleteService recalculates or clears driver next-service deadlines atomically and blocks cross-tenant deletes', async () => {
    const h = makeHarness();
    const own = await h.service.logService(COMPANY, request() as any);
    const other = await h.service.logService(
      VICTIM,
      request({ idempotencyKey: '00000000-0000-4000-8000-000000000010', driverId: 'driver-victim' }) as any,
    );
    expect(h.drivers[0].nextServiceKm).toBe(11200);
    h.prisma.__opened.length = 0;
    h.prisma.__txLog.length = 0;

    await expect(h.service.deleteService(COMPANY, other.id)).rejects.toThrow(NotFoundException);
    await h.service.deleteService(COMPANY, own.id);

    expect(h.drivers[0].nextServiceKm).toBeNull();
    expect(h.drivers[0].nextServiceDate).toBeNull();
    expect(h.prisma.__opened).toEqual([COMPANY, COMPANY]);
    expect(h.prisma.__txLog[1]).toEqual([
      'vehicleService.findFirst',
      'vehicleService.delete',
      'vehicleService.findMany',
      'driver.update',
    ]);
    expect(h.prisma.__bareOps).toEqual([]);
    expect(h.rows).toHaveLength(1);
  });

  it('deleteService maps concurrent P2025 deletion races to NotFoundException instead of 500', async () => {
    const h = makeHarness();
    const own = await h.service.logService(COMPANY, request() as any);
    const origWithTenant = h.prisma.withTenant;
    h.prisma.withTenant = jest.fn(async (cid: string, fn: any) =>
      origWithTenant(cid, (tx: any) => {
        tx.vehicleService.delete = jest.fn(async () => {
          throw Object.assign(new Error('Record to delete does not exist.'), { code: 'P2025' });
        });
        return fn(tx);
      }),
    );

    await expect(h.service.deleteService(COMPANY, own.id)).rejects.toThrow(NotFoundException);
    expect(h.drivers[0].nextServiceKm).toBe(11200);
  });

  it('getFleetHealth reads active drivers + monthly spend inside ONE withTenant and classifies 0km & exact-threshold vehicles', async () => {
    const h = makeHarness();
    h.drivers[0].currentKm = 0;
    h.drivers[0].nextServiceKm = 10000;
    h.drivers.push({
      id: 'driver-2',
      companyId: COMPANY,
      name: 'Exact Threshold Driver',
      vehicleType: 'Truck',
      vehicleReg: 'GP 456 FM',
      isActive: true,
      currentKm: 12000,
      nextServiceKm: 12000,
      nextServiceDate: null,
      vehicleNotes: null,
    });
    h.rows.push(
      { id: 'svc-health-1', driverId: 'driver-1', serviceType: 'Oil Change', cost: 1200, servicedAt: new Date() },
      { id: 'svc-victim-1', driverId: 'driver-victim', serviceType: 'Oil Change', cost: 99999, servicedAt: new Date() },
    );

    const health = await h.service.getFleetHealth(COMPANY);

    expect(health.vehicles[0].kmOverdue).toBe(-10000);
    expect(health.vehicles[0].status).toBe('OK');
    expect(health.vehicles[1].status).toBe('OVERDUE');
    expect(health.summary).toMatchObject({
      total: 2,
      ok: 1,
      overdue: 1,
      totalMaintenanceCostThisMonth: 1200,
    });
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['driver.findMany', 'vehicleService.aggregate']]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('runPredictiveAnalysis runs predictForDriver in ONE withTenant and ignores backdated negative km deltas', async () => {
    const h = makeHarness();
    h.rows.push(
      { id: 's1', driverId: 'driver-1', serviceType: 'Oil Change', kmAtService: 20000, servicedAt: new Date('2026-10-01') },
      { id: 's2', driverId: 'driver-1', serviceType: 'Oil Change', kmAtService: 25000, servicedAt: new Date('2026-07-01') },
    );
    h.drivers[0].currentKm = 21000;

    const predictions = await h.service.runPredictiveAnalysis(COMPANY);

    expect(predictions).toHaveLength(1);
    // Negative delta (20000 - 25000 = -5000) is ignored so it falls back to standard 10,000km Oil Change interval
    expect(predictions[0].predictions[0]).toMatchObject({ serviceType: 'Oil Change', avgKmInterval: 10000, predictedNextKm: 30000 });
    expect(h.drivers[0].nextServiceKm).toBe(30000);
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['driver.findMany', 'vehicleService.update', 'driver.update']]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('getAiMaintenanceAdvice closes its tenant context BEFORE calling Groq over HTTP and isolates cross-tenant reads', async () => {
    const h = makeHarness('groq-secret');
    const origFetch = global.fetch;
    global.fetch = jest.fn(async () => {
      h.prisma.__events.push('fetch');
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ healthScore: 9, breakdownRisk: 'LOW' }) } }],
        }),
      } as any;
    }) as any;

    try {
      const advice = await h.service.getAiMaintenanceAdvice(COMPANY, 'driver-1');
      expect(advice).toMatchObject({ source: 'ai', healthScore: 9, driverId: 'driver-1' });
      expect(h.prisma.__events).toEqual([
        `withTenant:enter:${COMPANY}`,
        `withTenant:exit:${COMPANY}`,
        'fetch',
      ]);
      expect(h.prisma.__opened).toEqual([COMPANY]);
      expect(h.prisma.__bareOps).toEqual([]);

      await expect(h.service.getAiMaintenanceAdvice(COMPANY, 'driver-victim')).rejects.toThrow(NotFoundException);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('updateOdometer validates km and performs ownership read + update atomically in ONE withTenant', async () => {
    const h = makeHarness();

    await expect(h.service.updateOdometer(COMPANY, 'driver-1', -1)).rejects.toThrow(BadRequestException);
    await expect(h.service.updateOdometer(COMPANY, 'driver-1', 12.5)).rejects.toThrow(BadRequestException);
    await expect(h.service.updateOdometer(COMPANY, 'driver-1', undefined as any)).rejects.toThrow(BadRequestException);
    expect(h.prisma.__opened).toEqual([]);

    const updated = await h.service.updateOdometer(COMPANY, 'driver-1', 0);
    expect(updated.currentKm).toBe(0);
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['driver.findFirst', 'driver.update']]);
    expect(h.prisma.__bareOps).toEqual([]);

    await expect(h.service.updateOdometer(COMPANY, 'driver-victim', 99999)).rejects.toThrow(NotFoundException);
    expect(h.drivers[1].currentKm).toBe(5000);
  });

  it('getCostAnalytics runs all five aggregations inside ONE withTenant and excludes other companies', async () => {
    const h = makeHarness();
    const now = new Date();
    h.rows.push(
      { id: 'c1', driverId: 'driver-1', serviceType: 'Oil Change', cost: 800, servicedAt: now },
      { id: 'c2', driverId: 'driver-victim', serviceType: 'Transmission', cost: 50000, servicedAt: now },
    );

    const out = await h.service.getCostAnalytics(COMPANY);

    expect(out.thisMonth).toEqual({ cost: 800, services: 1 });
    expect(out.byServiceType).toEqual([{ type: 'Oil Change', cost: 800, count: 1 }]);
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([[
      'vehicleService.aggregate',
      'vehicleService.aggregate',
      'vehicleService.aggregate',
      'vehicleService.groupBy',
      'vehicleService.groupBy',
    ]]);
    expect(h.prisma.__bareOps).toEqual([]);
  });
});
