import { LogisticsAnalyticsService } from './logistics-analytics.service';

/**
 * LOGISTICS ANALYTICS — the paid KPI dashboard.
 *
 * Revenue and COD collected are Float columns holding rands. They are written
 * from SQL SUMs with no rounding, while the very next line rounds
 * costPerDelivery — so the module already knows money needs rounding and does it
 * in one place out of three.
 *
 * The AI insights block also returns whatever Groq sent, straight into a column
 * that gets rendered on the dashboard.
 */

const COMPANY = 'co-1';

function makePrisma(over: { revenueSum?: number; codSum?: number; driverCount?: number } = {}) {
  const stored: any[] = [];
  const tenants: string[] = [];
  const revenueSum = over.revenueSum ?? 0;
  const codSum = over.codSum ?? 0;

  const logisticsAnalytics = {
    findUnique: jest.fn(async ({ where }: any) => {
      const k = where?.companyId_period;
      return stored.find((s) => s.companyId === k?.companyId && s.period === k?.period) ?? null;
    }),
    findMany: jest.fn(async ({ where }: any) =>
      stored.filter((s) => s.companyId === where?.companyId && where.period.in.includes(s.period)),
    ),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const k = where.companyId_period;
      const i = stored.findIndex((s) => s.companyId === k.companyId && s.period === k.period);
      if (i >= 0) {
        stored[i] = { ...stored[i], ...update };
        return { ...stored[i] };
      }
      const row = { id: 'la-1', ...create };
      stored.push(row);
      return { ...row };
    }),
  };

  // driverCount defaults to 0, which short-circuits computeDriverUtilization.
  // A test that leaves it there never reaches that query, so a mutation in it
  // passes unnoticed — set it when the fleet KPI path is the one under test.
  const model = (sum: number, count = 0) => ({
    count: jest.fn(async () => count),
    aggregate: jest.fn(async () => ({ _sum: { total: sum, codAmount: codSum }, _avg: { customerRating: null } })),
    findMany: jest.fn(async () => []),
    groupBy: jest.fn(async () => []),
  });

  const models = {
    logisticsAnalytics,
    waybill: model(revenueSum),
    invoice: model(revenueSum),
    driver: model(revenueSum, over.driverCount ?? 0),
    shipment: model(revenueSum),
    collection: model(revenueSum),
  };

  // Two views of the same implementations: `client` is the plain PrismaService,
  // `tx` is the handle withTenant passes in. Both delegate to identical code,
  // so an assertion about arguments holds either way, but they are recorded
  // separately — and the separation is the point.
  //
  // A statement that calls `this.prisma.<model>` from inside a withTenant
  // closure is NOT in the transaction: the plain client runs on its own
  // connection. It is invisible to a single shared double, because the call
  // happens while a context is open and so looks scoped. `leaked` is what
  // catches that. `unscoped` catches the plainer mistake — no context at all.
  // Counting withTenant calls catches neither.
  //
  // Four cases, and the fourth is the one an earlier draft of this missed: a
  // call on the client with no context open is simply unscoped, and a
  // recorder that only watched the transaction view recorded nothing at all.
  // `current` is saved and restored rather than raised and lowered, because a
  // flag that is never lowered reports every later statement as scoped.
  const finished: string[][] = [];
  const unscoped: string[] = [];
  const leaked: string[] = [];
  let current: string[] | null = null;

  const view = (kind: 'client' | 'tx') => {
    const out: any = {};
    for (const [model, ops] of Object.entries(models)) {
      out[model] = {};
      for (const op of Object.keys(ops)) {
        const impl = ops[op];
        out[model][op] = jest.fn(async (...args: any[]) => {
          if (kind === 'tx') (current ?? unscoped).push(`${model}.${op}`);
          else if (current !== null) leaked.push(`${model}.${op}`);
          else unscoped.push(`${model}.${op}`);
          return impl(...args);
        });
      }
    }
    return out;
  };

  const tx = view('tx');

  const prisma: any = {
    ...view('client'),
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      tenants.push(companyId);
      const previous = current;
      const opened: string[] = [];
      current = opened;
      try {
        return await fn(tx);
      } finally {
        current = previous;
        finished.push(opened);
      }
    }),
    // Present because the service could reach for it: a double that stubs
    // withTenant but not scoped fails with "scoped is not a function", and
    // where the call sits in a try/catch that failure is invisible — the test
    // just observes the effect never happening.
    scoped: jest.fn(async (companyId: string, db: any, fn: any) =>
      db ? fn(db) : prisma.withTenant(companyId, fn),
    ),
    __stored: stored,
    __tenants: tenants,
    __finished: finished,
    __unscoped: unscoped,
    __leaked: leaked,
    __contextOpen: () => current !== null,
  };
  return prisma;
}

const build = (prisma: any, groqKey?: string) =>
  new LogisticsAnalyticsService(prisma, { get: jest.fn(() => groqKey) } as any);

describe('LogisticsAnalyticsService — money is rounded before it is stored', () => {
  it('does not store a float artefact in revenue', async () => {
    // FAILED BEFORE: `revenueAgg._sum.total || 0`, stored raw. A SQL SUM over
    // float rands comes back with binary-float noise — the same value that
    // broke digital-payments, arriving here as 3070.0000000000005.
    const prisma = makePrisma({ revenueSum: 0.1 + 0.2 });
    const out: any = await build(prisma).refreshAnalytics(COMPANY);

    expect(out.revenue).toEqual(0.3);
    expect(String(out.revenue)).not.toMatch(/\d{9,}/);
  });

  it('does not store a float artefact in COD collected', async () => {
    const prisma = makePrisma({ codSum: 0.1 + 0.2 });
    const out: any = await build(prisma).refreshAnalytics(COMPANY);

    expect(out.codCollected).toEqual(0.3);
    expect(String(out.codCollected)).not.toMatch(/\d{9,}/);
  });

  it('keeps revenue to whole cents', async () => {
    const prisma = makePrisma({ revenueSum: 1234.5678 });
    const out: any = await build(prisma).refreshAnalytics(COMPANY);
    expect(out.revenue).toEqual(1234.57);
  });

  it('rounds the sum of many small invoices rather than drifting', async () => {
    // 3 x 0.1 summed as floats is 0.30000000000000004.
    const prisma = makePrisma({ revenueSum: 0.1 + 0.1 + 0.1 });
    const out: any = await build(prisma).refreshAnalytics(COMPANY);
    expect(out.revenue).toEqual(0.3);
  });

  it('stores zero when there is no revenue in the period', async () => {
    const prisma = makePrisma({ revenueSum: 0 });
    const out: any = await build(prisma).refreshAnalytics(COMPANY);
    expect(out.revenue).toEqual(0);
  });
});

describe('LogisticsAnalyticsService — AI insights are validated', () => {
  const withGroq = (payload: any) => {
    const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
    (global as any).fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: json } }] }),
    }));
  };

  it('drops a non-object AI payload instead of storing it', async () => {
    withGroq('"just a string"');
    const prisma = makePrisma();
    const out: any = await build(prisma, 'key').refreshAnalytics(COMPANY);
    expect(out.aiInsights).toBeNull();
  });

  it('drops trends that are not an array of strings', async () => {
    // FAILED BEFORE: `return parsed` — whatever the model sent was stored and
    // rendered. An object where an array is expected blows up the dashboard.
    withGroq({ summary: 'ok', trends: { a: 1 }, recommendations: [] });
    const prisma = makePrisma();
    const out: any = await build(prisma, 'key').refreshAnalytics(COMPANY);
    expect(Array.isArray(out.aiInsights?.trends)).toBe(true);
  });

  it('keeps a well-formed payload', async () => {
    withGroq({ summary: 'On-time is up.', trends: ['Faster PODs'], recommendations: ['Add a driver'] });
    const prisma = makePrisma();
    const out: any = await build(prisma, 'key').refreshAnalytics(COMPANY);
    expect(out.aiInsights?.summary).toEqual('On-time is up.');
    expect(out.aiInsights?.trends).toEqual(['Faster PODs']);
  });

  it('does not call Groq when no key is configured', async () => {
    (global as any).fetch = jest.fn(async () => {
      throw new Error('should not be called');
    });
    const prisma = makePrisma();
    const out: any = await build(prisma, undefined).refreshAnalytics(COMPANY);
    expect(out.aiInsights).toBeNull();
  });
});

describe('LogisticsAnalyticsService — tenant scoping', () => {
  it('reads only its own tenant’s snapshot', async () => {
    const prisma = makePrisma();
    prisma.__stored.push({ id: 'la-1', companyId: 'co-2', period: '2026-10', totalDeliveries: 99 });

    const out: any = await build(prisma).getAnalytics(COMPANY, '2026-10');

    expect(out.companyId).toEqual(COMPANY);
  });

  it('writes the snapshot under its own tenant', async () => {
    const prisma = makePrisma();
    await build(prisma).refreshAnalytics(COMPANY);
    expect(prisma.__stored.every((s: any) => s.companyId === COMPANY)).toBe(true);
  });

  it('reuses an existing snapshot instead of recomputing', async () => {
    const prisma = makePrisma();
    prisma.__stored.push({ id: 'la-1', companyId: COMPANY, period: '2026-10', totalDeliveries: 7 });

    const out: any = await build(prisma).getAnalytics(COMPANY, '2026-10');

    expect(out.totalDeliveries).toEqual(7);
    expect(prisma.logisticsAnalytics.upsert).not.toHaveBeenCalled();
  });
});

describe('LogisticsAnalyticsService — every statement is scoped', () => {
  const payload = { summary: 'ok', trends: [], recommendations: [] };
  const withGroq = (prisma?: any) => {
    (global as any).fetch = jest.fn(async () => {
      if (prisma) (prisma as any).__duringFetch.push(prisma.__contextOpen());
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(payload) } }] }) };
    });
  };

  it('leaves no statement outside a tenant context', async () => {
    withGroq();
    // driverCount > 0 so the fleet-utilisation query is actually reached.
    const prisma = makePrisma({ driverCount: 3 });
    const svc = build(prisma, 'key');

    await svc.getAnalytics(COMPANY, '2026-10');
    await svc.getTrends(COMPANY);
    await svc.refreshAnalytics(COMPANY);

    // One assertion over every entry point: a statement reverted to a bare
    // `this.prisma.<model>` is named here rather than left for a reader to
    // notice.
    expect(prisma.__unscoped).toEqual([]);
    expect(prisma.__leaked).toEqual([]);
  });

  it('takes every KPI for a snapshot at one moment', async () => {
    withGroq();
    const prisma = makePrisma({ driverCount: 3 });
    await build(prisma, 'key').refreshAnalytics(COMPANY);

    // Two contexts: every KPI read, then the derived figures together with
    // the write that stores them. The reads are not independent —
    // onTimePercentage divides one count by another, and costPerDelivery
    // divides revenue by totalDeliveries — so counts taken a moment apart can
    // put a ratio above 100%.
    const contexts = prisma.__finished as string[][];
    expect(contexts.length).toBe(2);
    const kpis = contexts[0];
    expect(kpis).toContain('waybill.count');
    expect(kpis).toContain('collection.count');
    expect(kpis).toContain('waybill.aggregate');
    expect(kpis).toContain('invoice.aggregate');
    expect(kpis).toContain('driver.count');
    expect(contexts[1]).toContain('logisticsAnalytics.upsert');
    expect(contexts[1]).toContain('shipment.groupBy');
  });

  it('does not hold a tenant context open across the Groq call', async () => {
    const prisma: any = makePrisma();
    prisma.__duringFetch = [];
    withGroq(prisma);

    await build(prisma, 'key').refreshAnalytics(COMPANY);

    // The AI round trip is why there are two contexts and not one: a
    // transaction held open across a network call pins a connection for as
    // long as the model takes to answer.
    expect(prisma.__duringFetch).toEqual([false]);
  });
});
