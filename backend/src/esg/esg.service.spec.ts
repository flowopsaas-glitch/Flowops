import { cronLockStub } from '../testing/cron-lock-double';
import { BadRequestException } from '@nestjs/common';
import { EsgService } from './esg.service';

/**
 * ESG — carbon reporting.
 *
 * Covers emission-factor math, zero-tailpipe EV fleets, period validation,
 * and single-context tenant isolation (`withTenant` / `scoped`) across
 * `carbon_reports`, `waybills`, and `drivers` (all FORCE ROW LEVEL SECURITY).
 */

const COMPANY = 'co-1';
const VICTIM = 'co-2';

function makeHarness() {
  const drivers: any[] = [];
  const waybills: any[] = [];
  const reports: any[] = [];
  const opened: string[] = [];
  const txLog: string[][] = [];
  const bareOps: string[] = [];

  const models = {
    company: { findMany: jest.fn(async () => [{ id: COMPANY }, { id: VICTIM }]) },

    waybill: {
      count: jest.fn(async ({ where }: any) =>
        waybills.filter(
          (w) =>
            w.companyId === where.companyId &&
            w.status === where.status &&
            w.updatedAt >= where.updatedAt.gte &&
            w.updatedAt < where.updatedAt.lt,
        ).length,
      ),
    },

    driver: {
      groupBy: jest.fn(async ({ by, where }: any) => {
        const rows = drivers.filter((d) => d.companyId === where.companyId && d.isActive);
        const groups = new Map<string, number>();
        for (const d of rows) {
          const k = String(d[by[0]] ?? '');
          groups.set(k, (groups.get(k) ?? 0) + 1);
        }
        return [...groups.entries()].map(([k, n]) => ({ [by[0]]: k, _count: { _all: n } }));
      }),
    },

    carbonReport: {
      findUnique: jest.fn(async ({ where }: any) => {
        const w = where.companyId_period;
        return reports.find((r) => r.companyId === w.companyId && r.period === w.period) ?? null;
      }),
      findMany: jest.fn(async ({ where }: any) =>
        reports.filter((r) => r.companyId === where.companyId && where.period.in.includes(r.period)),
      ),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const w = where.companyId_period;
        const i = reports.findIndex((r) => r.companyId === w.companyId && r.period === w.period);
        if (i >= 0) {
          reports[i] = { ...reports[i], ...update };
          return { ...reports[i] };
        }
        const row = { id: `cr-${reports.length + 1}`, ...create };
        reports.push(row);
        return { ...row };
      }),
    },
  };

  /** Distinct bare vs scoped clients over the same arrays so bare queries cannot impersonate tx calls. */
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
      return fn(client(ops));
    }),
    scoped: jest.fn(async (companyId: string, tx: any, fn: any) =>
      tx ? fn(tx) : prisma.withTenant(companyId, fn),
    ),
    __drivers: drivers,
    __waybills: waybills,
    __reports: reports,
    __opened: opened,
    __txLog: txLog,
    __bareOps: bareOps,
  };

  return { prisma, svc: new EsgService(prisma, cronLockStub(), prisma as any) };
}

const seedDriver = (h: any, vehicleType: string, over: any = {}) =>
  h.prisma.__drivers.push({ id: `d-${h.prisma.__drivers.length + 1}`, companyId: COMPANY, vehicleType, isActive: true, ...over });

/**
 * Deliveries must land INSIDE the period the test queries.
 *
 * FAILED BEFORE: this seeded `updatedAt: new Date()` — i.e. whenever the suite
 * happened to run — while every assertion queried the hardcoded period
 * '2026-11'. The service filters `updatedAt: { gte: start, lt: end }` for that
 * period, so from 1 December 2026 onward the seeded rows fell outside the
 * window, every count came back 0, and six assertions failed. The suite was
 * green only because it had never been run in a month other than the one
 * hardcoded in the test.
 *
 * Seeding from the period under test makes the data and the query agree by
 * construction, so the clock cannot move them apart again.
 */
const PERIOD = '2026-11';
const seedDelivered = (h: any, n: number, companyId = COMPANY, period = PERIOD) => {
  const { y, m } = { y: Number(period.slice(0, 4)), m: Number(period.slice(5, 7)) };
  // Mid-period, deliberately not the 1st or the last day: those are exactly the
  // boundaries a broken range filter would get wrong, and a test that seeds on
  // the edge cannot tell a good filter from an off-by-one.
  const updatedAt = new Date(y, m - 1, 15, 12, 0, 0);
  for (let i = 0; i < n; i++) {
    h.prisma.__waybills.push({ companyId, status: 'DELIVERED', updatedAt });
  }
};

describe('EsgService — the emission factor actually used', () => {
  it('charges a truck fleet the truck factor, not the van factor', async () => {
    // FAILED BEFORE: EMISSION_FACTORS.truck (0.29) was dead code. Trucks landed
    // in `fleet.diesel` and were then multiplied by EMISSION_FACTORS.van
    // (0.21) — understating a truck fleet's emissions by roughly 28%.
    const h = makeHarness();
    seedDriver(h, 'Truck');
    seedDelivered(h, 10);

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.co2PerKm).toBeCloseTo(0.29, 10);
    expect(out.totalCo2Kg).toBeCloseTo(10 * 15 * 0.29, 6);
  });

  it('still charges a van fleet the van factor', async () => {
    const h = makeHarness();
    seedDriver(h, 'Van');
    seedDelivered(h, 10);

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.co2PerKm).toBeCloseTo(0.21, 10);
  });

  it('weights a mixed fleet across both factors', async () => {
    const h = makeHarness();
    seedDriver(h, 'Truck');
    seedDriver(h, 'Van');
    seedDelivered(h, 10);

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.co2PerKm).toBeCloseTo((0.29 + 0.21) / 2, 10);
  });

  it('reports trucks under dieselVehicles, as before', async () => {
    // The split is internal: trucks are diesel, so the report's fleet
    // breakdown must not change shape.
    const h = makeHarness();
    seedDriver(h, 'Truck');
    seedDelivered(h, 1);

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.dieselVehicles).toEqual(1);
  });
});

describe('EsgService — the zero fallback', () => {
  it('does not override a genuine zero from an all-electric fleet', async () => {
    // FAILED BEFORE: weightedFactor is 0 for an EV fleet, and `0 || 0.18`
    // fell through to the no-fleet fallback — reporting tailpipe emissions
    // for vehicles that have none.
    const h = makeHarness();
    seedDriver(h, 'Electric');
    seedDelivered(h, 10);

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.co2PerKm).toEqual(0);
    expect(out.totalCo2Kg).toEqual(0);
  });

  it('still falls back when there is no fleet at all', async () => {
    const h = makeHarness();
    seedDelivered(h, 10);

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.co2PerKm).toEqual(0.18);
  });
});

describe('EsgService — tenant scoping', () => {
  it('counts only the caller’s deliveries', async () => {
    const h = makeHarness();
    seedDelivered(h, 3, COMPANY);
    seedDelivered(h, 50, VICTIM);

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.totalDeliveries).toEqual(3);
  });

  it('uses only the caller’s fleet for the factor', async () => {
    const h = makeHarness();
    seedDriver(h, 'Van');
    seedDriver(h, 'Truck', { companyId: VICTIM });
    seedDelivered(h, 10);

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.co2PerKm).toBeCloseTo(0.21, 10);
  });

  it('reads the previous period within the same company', async () => {
    const h = makeHarness();
    h.prisma.__reports.push({ companyId: COMPANY, period: '2026-10', totalCo2Kg: 100 });
    h.prisma.__reports.push({ companyId: VICTIM, period: '2026-10', totalCo2Kg: 1 });

    const out: any = await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(out.prevPeriodCo2Kg).toEqual(100);
  });

  it('computes on demand when a report is missing', async () => {
    const h = makeHarness();
    seedDriver(h, 'Van');
    seedDelivered(h, 2);

    const out: any = await h.svc.getReport(COMPANY, PERIOD);

    expect(out).toBeTruthy();
    expect(out.period).toEqual(PERIOD);
  });
});

describe('EsgService — period arithmetic', () => {
  it('steps back across a year boundary', async () => {
    // January's previous period is the December before it. `new Date(y, -1, 1)`
    // rolls back correctly, but it is the kind of thing worth pinning.
    const h = makeHarness();
    h.prisma.__reports.push({ companyId: COMPANY, period: '2025-12', totalCo2Kg: 200 });

    const out: any = await h.svc.computeForCompany(COMPANY, '2026-01');

    expect(out.prevPeriodCo2Kg).toEqual(200);
  });

  it('returns six periods regardless of stored data', async () => {
    const h = makeHarness();
    const out: any = await h.svc.getTrends(COMPANY);
    expect(out).toHaveLength(6);
    expect(out.every((p: any) => typeof p.period === 'string')).toBe(true);
  });

  it('rejects malformed period query values with BadRequestException instead of Invalid Date', async () => {
    const h = makeHarness();
    await expect(h.svc.getReport(COMPANY, '2026-13')).rejects.toThrow(BadRequestException);
    await expect(h.svc.computeForCompany(COMPANY, 'not-a-period')).rejects.toThrow(BadRequestException);
    expect(h.prisma.__opened).toEqual([]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('falls back to the current period when period query param is an empty string', async () => {
    const h = makeHarness();
    const out: any = await h.svc.getReport(COMPANY, '');
    expect(out.period).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
    expect(h.prisma.__opened).toEqual([COMPANY]);
  });
});

describe('EsgService — tenant-context isolation', () => {
  it('computeForCompany runs all four tenant queries inside ONE context', async () => {
    const h = makeHarness();
    seedDriver(h, 'Van');
    seedDelivered(h, 2);

    await h.svc.computeForCompany(COMPANY, PERIOD);

    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([
      ['waybill.count', 'driver.groupBy', 'carbonReport.findUnique', 'carbonReport.upsert'],
    ]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('computeForCompany reuses a caller tx instead of opening a nested context', async () => {
    const h = makeHarness();
    seedDriver(h, 'Van');
    seedDelivered(h, 2);

    await h.prisma.withTenant(COMPANY, (tx: any) => h.svc.computeForCompany(COMPANY, PERIOD, tx));

    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toHaveLength(1);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('getReport reads cached reports inside ONE tenant context', async () => {
    const h = makeHarness();
    h.prisma.__reports.push({ companyId: COMPANY, period: PERIOD, totalCo2Kg: 42 });

    const out: any = await h.svc.getReport(COMPANY, PERIOD);

    expect(out.totalCo2Kg).toBe(42);
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['carbonReport.findUnique']]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('getReport shares ONE context across miss lookup and on-demand computation', async () => {
    const h = makeHarness();
    seedDriver(h, 'Van');
    seedDelivered(h, 2);

    await h.svc.getReport(COMPANY, PERIOD);

    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([
      [
        'carbonReport.findUnique',
        'waybill.count',
        'driver.groupBy',
        'carbonReport.findUnique',
        'carbonReport.upsert',
      ],
    ]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('getTrends reads carbon reports inside withTenant and isolates other companies', async () => {
    const h = makeHarness();
    const now = new Date();
    const current = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    h.prisma.__reports.push({ companyId: VICTIM, period: current, totalCo2Kg: 999, totalDeliveries: 50, co2PerDelivery: 20 });
    h.prisma.__reports.push({ companyId: COMPANY, period: current, totalCo2Kg: 12, totalDeliveries: 1, co2PerDelivery: 12 });

    const out: any = await h.svc.getTrends(COMPANY);

    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['carbonReport.findMany']]);
    expect(h.prisma.__bareOps).toEqual([]);
    expect(out[out.length - 1].totalCo2Kg).toBe(12);
  });
});
