import { KpiConsistencyService } from './kpi-consistency.service';

/**
 * Tenant isolation and Phase 2 (app.rls_strict = 'on') regression tests for
 * `KpiConsistencyService` rail KPI queries (`railOnTime`, `railAvgTransitHours`,
 * `railAvgDwellHours`).
 *
 * `rail_consignments` enforces FORCE ROW LEVEL SECURITY, and `intermodal_legs`
 * filters via `consignment.companyId`. Running these methods outside a tenant
 * context either reads across operators (Phase 1) or silently returns zero
 * rows / null KPIs (Phase 2).
 */

type ConsignmentRow = {
  id: string;
  companyId: string;
  status: string;
  plannedArrival: Date | null;
  actualDeparture: Date | null;
  actualArrival: Date | null;
};

type LegRow = {
  id: string;
  consignmentId: string;
  dwellHours: number | null;
  actualEnd: Date | null;
};

const hoursAgo = (h: number, base = new Date()) => new Date(base.getTime() - h * 3_600_000);

function makeHarness(
  seed: { consignments?: ConsignmentRow[]; legs?: LegRow[] } = {},
) {
  const consignments: ConsignmentRow[] = seed.consignments ?? [];
  const legs: LegRow[] = seed.legs ?? [];

  let tenant: string | null = null;
  let rlsStrict = false;
  const bareOps: string[] = [];
  const txOps: string[] = [];

  const visibleConsignments = (activeBare: boolean) => {
    if (!activeBare && tenant !== null) {
      return consignments.filter((c) => c.companyId === tenant);
    }
    return rlsStrict ? [] : consignments;
  };

  const matchDate = (val: Date | null, cond: any) => {
    if (!cond) return true;
    if (cond.not === null && val === null) return false;
    if (!val) return false;
    if (cond.gte && val.getTime() < cond.gte.getTime()) return false;
    if (cond.lt && val.getTime() >= cond.lt.getTime()) return false;
    return true;
  };

  const makeModels = (sink: string[], activeBare: boolean) => ({
    railConsignment: {
      findMany: jest.fn(async ({ where }: any = {}) => {
        sink.push('railConsignment.findMany');
        return visibleConsignments(activeBare).filter((c) => {
          if (where?.companyId && c.companyId !== where.companyId) return false;
          if (where?.status?.notIn && where.status.notIn.includes(c.status)) return false;
          if (!matchDate(c.actualArrival, where?.actualArrival)) return false;
          if (!matchDate(c.plannedArrival, where?.plannedArrival)) return false;
          if (!matchDate(c.actualDeparture, where?.actualDeparture)) return false;
          return true;
        });
      }),
    },
    intermodalLeg: {
      findMany: jest.fn(async ({ where }: any = {}) => {
        sink.push('intermodalLeg.findMany');
        const visibleIds = new Set(visibleConsignments(activeBare).map((c) => c.id));
        return legs.filter((l) => {
          // Even though intermodal_legs has no direct companyId column, its
          // relation filter joins rail_consignments (FORCE RLS), so rows whose
          // parent consignment is invisible under strict RLS disappear too.
          if (!visibleIds.has(l.consignmentId)) return false;
          if (where?.consignment?.companyId) {
            const parent = consignments.find((c) => c.id === l.consignmentId);
            if (!parent || parent.companyId !== where.consignment.companyId) return false;
          }
          if (where?.dwellHours?.not === null && l.dwellHours == null) return false;
          if (where?.dwellHours?.lte != null && (l.dwellHours == null || l.dwellHours > where.dwellHours.lte)) {
            return false;
          }
          if (!matchDate(l.actualEnd, where?.actualEnd)) return false;
          return true;
        });
      }),
    },
  });

  const txClient = makeModels(txOps, false);
  const prisma: any = {
    ...makeModels(bareOps, true),
    withTenant: jest.fn(async (companyId: string, fn: (tx: any) => Promise<unknown>) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      const prev = tenant;
      tenant = companyId;
      try {
        return await fn(txClient);
      } finally {
        tenant = prev;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: (db: any) => Promise<unknown>) => {
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
  };

  return {
    svc: new KpiConsistencyService(prisma),
    prisma,
    tx: txClient,
    bareOps,
    txOps,
    enableRlsStrict: () => {
      rlsStrict = true;
    },
  };
}

describe('KpiConsistencyService — rail KPIs under RLS Phase 2', () => {
  const now = new Date();

  const sampleData = () => ({
    consignments: [
      // Tenant co-1: 1 on-time (4h transit), 1 late (10h transit), 1 cancelled (ignored)
      {
        id: 'rc-1',
        companyId: 'co-1',
        status: 'ARRIVED',
        actualDeparture: hoursAgo(12, now),
        actualArrival: hoursAgo(8, now),
        plannedArrival: hoursAgo(6, now), // arrived before planned => on time
      },
      {
        id: 'rc-2',
        companyId: 'co-1',
        status: 'COMPLETED',
        actualDeparture: hoursAgo(16, now),
        actualArrival: hoursAgo(6, now),
        plannedArrival: hoursAgo(10, now), // arrived after planned => late
      },
      {
        id: 'rc-cancelled',
        companyId: 'co-1',
        status: 'CANCELLED',
        actualDeparture: hoursAgo(20, now),
        actualArrival: hoursAgo(10, now),
        plannedArrival: hoursAgo(5, now),
      },
      // Bad clock skew row (negative transit ignored in railAvgTransitHours)
      {
        id: 'rc-skew',
        companyId: 'co-1',
        status: 'ARRIVED',
        actualDeparture: hoursAgo(2, now),
        actualArrival: hoursAgo(5, now),
        plannedArrival: hoursAgo(4, now), // on time vs planned, but negative transit excluded
      },
      // Tenant co-2: must never bleed into co-1 KPIs
      {
        id: 'rc-victim',
        companyId: 'co-2',
        status: 'COMPLETED',
        actualDeparture: hoursAgo(100, now),
        actualArrival: hoursAgo(1, now),
        plannedArrival: hoursAgo(90, now),
      },
    ],
    legs: [
      { id: 'leg-1', consignmentId: 'rc-1', dwellHours: 6, actualEnd: hoursAgo(9, now) },
      { id: 'leg-2', consignmentId: 'rc-2', dwellHours: 14, actualEnd: hoursAgo(7, now) },
      { id: 'leg-outlier', consignmentId: 'rc-1', dwellHours: 240, actualEnd: hoursAgo(7, now) }, // > 120h capped
      { id: 'leg-victim', consignmentId: 'rc-victim', dwellHours: 90, actualEnd: hoursAgo(2, now) },
    ],
  });

  it('computes on-time rate, transit hours, and dwell hours inside tenant contexts under Phase 2 strict RLS', async () => {
    const h = makeHarness(sampleData());
    h.enableRlsStrict();

    const onTime = await h.svc.railOnTime(90, 'co-1');
    const transit = await h.svc.railAvgTransitHours(90, 'co-1');
    const dwell = await h.svc.railAvgDwellHours(90, 'co-1');

    // rc-1 (on time), rc-2 (late), rc-skew (on time); rc-cancelled excluded -> 2/3 = 66.7%
    expect(onTime).toMatchObject({ numerator: 2, denominator: 3, percentage: 66.7, hasData: true });
    // rc-1 = 4h, rc-2 = 10h, rc-cancelled = 10h (departed & arrived), rc-skew excluded
    expect(transit).toMatchObject({ value: 8, count: 3, unit: 'hours' });
    // leg-1 = 6h, leg-2 = 14h (leg-outlier > 120h excluded, leg-victim belongs to co-2)
    expect(dwell).toMatchObject({ value: 10, count: 2, unit: 'hours' });

    expect(h.bareOps).toEqual([]);
    expect(h.prisma.withTenant).toHaveBeenCalledTimes(3);
    expect(h.prisma.withTenant.mock.calls.map(([id]: [string]) => id)).toEqual([
      'co-1',
      'co-1',
      'co-1',
    ]);
    expect(h.txOps).toEqual([
      'railConsignment.findMany',
      'railConsignment.findMany',
      'intermodalLeg.findMany',
    ]);
  });

  it('reuses a caller tx via scoped() without opening nested transactions', async () => {
    const h = makeHarness(sampleData());
    h.enableRlsStrict();

    const result = await h.prisma.withTenant('co-1', async (tx: any) => ({
      onTime: await h.svc.railOnTime(90, 'co-1', tx),
      transit: await h.svc.railAvgTransitHours(90, 'co-1', tx),
      dwell: await h.svc.railAvgDwellHours(90, 'co-1', tx),
    }));

    expect(result.onTime.percentage).toBe(66.7);
    expect(result.transit.value).toBe(8);
    expect(result.dwell.value).toBe(10);
    // Only the outer withTenant call ran — none of the 3 helpers opened a nested tx.
    expect(h.prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(h.prisma.scoped).toHaveBeenCalledTimes(3);
    expect(h.bareOps).toEqual([]);
  });

  it('returns null KPIs (never bogus 0%) when a tenant has no matching rail rows', async () => {
    const h = makeHarness(sampleData());
    h.enableRlsStrict();

    const onTime = await h.svc.railOnTime(90, 'co-empty');
    const transit = await h.svc.railAvgTransitHours(90, 'co-empty');
    const dwell = await h.svc.railAvgDwellHours(90, 'co-empty');

    expect(onTime.percentage).toBeNull();
    expect(onTime.hasData).toBe(false);
    expect(transit.value).toBeNull();
    expect(dwell.value).toBeNull();
  });

  it('fails closed when companyId is missing or empty, even when a caller tx is passed', async () => {
    const h = makeHarness(sampleData());

    for (const bad of [undefined, '', '   '] as any[]) {
      await expect(h.svc.railOnTime(90, bad)).rejects.toThrow(/non-empty companyId/i);
      await expect(h.svc.railAvgTransitHours(90, bad)).rejects.toThrow(/non-empty companyId/i);
      await expect(h.svc.railAvgDwellHours(90, bad)).rejects.toThrow(/non-empty companyId/i);

      await expect(h.svc.railOnTime(90, bad, h.tx as any)).rejects.toThrow(/non-empty companyId/i);
      await expect(h.svc.railAvgTransitHours(90, bad, h.tx as any)).rejects.toThrow(/non-empty companyId/i);
      await expect(h.svc.railAvgDwellHours(90, bad, h.tx as any)).rejects.toThrow(/non-empty companyId/i);
    }

    expect(h.bareOps).toEqual([]);
    expect(h.txOps).toEqual([]);
  });
});
