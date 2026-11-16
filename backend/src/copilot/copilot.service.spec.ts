import { CopilotService } from './copilot.service';

/**
 * COPILOT — natural-language analytics over live tenant data.
 *
 * Tenant scoping is correct: every query the trend builder issues carries
 * companyId, and the parsed intent only ever selects an aggregate.
 *
 * The defect was in WHICH window those aggregates covered. The bucket loop
 * walked forward from the start of the requested range under a 31-iteration
 * cap, so a question about a period longer than a month was answered from the
 * OLDEST slice of it — while the sentence claimed the whole period.
 */

const COMPANY = 'co-1';
const VICTIM = 'co-2';
const DAY = 86_400_000;

/**
 * The double records, for every query, whether it ran inside a tenant context
 * and which companyId it carried.
 *
 * That is the property the coverage scanner checks statically and that no
 * behavioural test can see: a query that filters on companyId and one that is
 * additionally scoped to it return the SAME rows. The difference only shows up
 * when the filter is removed — so the double has to record the context rather
 * than infer it from the result.
 */
function makeHarness() {
  const waybills: any[] = [];
  const invoices: any[] = [];
  const tenants: string[] = [];
  const ops: { model: string; op: string; companyId: string | null; inTenant: boolean }[] = [];
  let activeTenant: string | null = null;

  const record = (model: string, op: string, where: any) => {
    ops.push({ model, op, companyId: where?.companyId ?? null, inTenant: activeTenant !== null });
  };

  const inWindow = (row: any, where: any) =>
    row.companyId === where.companyId &&
    (!where.createdAt?.gte || row.createdAt >= where.createdAt.gte) &&
    (!where.createdAt?.lte || row.createdAt <= where.createdAt.lte);

  const statusMatches = (row: any, where: any) => {
    if (!where.status) return true;
    const wanted: string[] = typeof where.status === 'string' ? [where.status] : where.status.in ?? [];
    if (where.status.not) return row.status !== where.status.not;
    return wanted.includes(row.status);
  };

  const countOf = (rows: any[], model: string) => async ({ where }: any) => {
    // Prisma takes an ARGS object, not a bare where — `count({ where })`. A
    // double that accepts `where` straight gets `undefined` and silently
    // matches nothing, which reads as "the tenant has no data" rather than
    // "the fake is wrong".
    record(model, 'count', where);
    return rows.filter((r) => inWindow(r, where) && statusMatches(r, where)).length;
  };

  const sumOf = (rows: any[], field: string, model: string) => async (args: any) => {
    const { where } = args;
    record(model, 'aggregate', where);
    const matched = rows.filter(
      (r) =>
        r.companyId === where.companyId &&
        statusMatches(r, where) &&
        (!where.createdAt?.gte || r.createdAt >= where.createdAt.gte) &&
        (!where.createdAt?.lte || r.createdAt <= where.createdAt.lte) &&
        (!where.paidAt?.gte || r.paidAt >= where.paidAt.gte) &&
        (!where.deliveredAt?.gte || r.deliveredAt >= where.deliveredAt.gte),
    );
    // `_count` is read by the revenue/collected/cod answer text; a fake that
    // omits it throws, and ask()'s try/catch turns that into a friendly null
    // answer instead of a failure you can see.
    return { _sum: { [field]: matched.reduce((t, r) => t + (r[field] ?? 0), 0) }, _count: { _all: matched.length } };
  };

  const api: any = {
    waybill: { count: countOf(waybills, 'waybill'), aggregate: sumOf(waybills, 'codAmount', 'waybill') },
    invoice: {
      aggregate: sumOf(invoices, 'total', 'invoice'),
      groupBy: jest.fn(async (args: any) => {
        record('invoice', 'groupBy', args.where);
        const byClient = new Map<string, number>();
        for (const r of invoices) {
          if (r.companyId !== args.where.companyId) continue;
          if (!statusMatches(r, args.where)) continue;
          byClient.set(r.clientName, (byClient.get(r.clientName) ?? 0) + r.total);
        }
        return [...byClient.entries()]
          .map(([clientName, total]) => ({ clientName, _sum: { total } }))
          .sort((a, b) => b._sum.total - a._sum.total)
          .slice(0, args.take ?? 5);
      }),
    },
    payment: { aggregate: sumOf([], 'amount', 'payment') },
    collection: { count: countOf([], 'collection') },
    shipment: {
      count: countOf([], 'shipment'),
      // Returns a row so the ranking path continues into the driver-name
      // lookup below it. A double that returns [] short-circuits before the
      // second query, and the interesting property — that BOTH queries share
      // one tenant context — goes untested.
      groupBy: jest.fn(async (args: any) => {
        record('shipment', 'groupBy', args.where);
        return [{ driverId: 'drv-1', _count: { _all: 7 } }];
      }),
    },
    driver: {
      count: countOf([], 'driver'),
      findMany: jest.fn(async (args: any) => {
        record('driver', 'findMany', args.where);
        return [{ id: 'drv-1', name: 'Thabo Mokoena' }];
      }),
      groupBy: jest.fn(async (args: any) => {
        record('driver', 'groupBy', args.where);
        return [];
      }),
    },
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      // Mirrors PrismaService: an empty tenant is a programming error, not a
      // tenant that matches everything.
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      tenants.push(companyId);
      const previous = activeTenant;
      activeTenant = companyId;
      try {
        return await fn(api);
      } finally {
        activeTenant = previous;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('scoped requires a non-empty companyId');
      }
      if (txArg) return fn(txArg);
      return api.withTenant(companyId, fn);
    }),
    __waybills: waybills,
    __invoices: invoices,
    __tenants: tenants,
    __ops: ops,
  };

  return { prisma: api, svc: new CopilotService(api as any) };
}

/** Seed `n` waybills on the day `daysAgo` days before today. */
const seedOn = (h: any, daysAgo: number, n: number, companyId = COMPANY) => {
  const at = new Date(Date.now() - daysAgo * DAY);
  for (let i = 0; i < n; i++) h.prisma.__waybills.push({ companyId, createdAt: at });
};

const ask = (h: any, q: string) => h.svc.ask(COMPANY, q);

describe('CopilotService — a window wider than the chart must return the RECENT days', () => {
  it('answers "last 90 days" from the last 31 days, not the oldest 31', async () => {
    // FAILED BEFORE: `days` was capped at 31 but the loop still walked FORWARD
    // from gte, so a 90-day question was answered from days 90..60 ago while
    // the sentence said "in the last 90 days".
    //
    // Seeding is deliberately NON-UNIFORM: a flat series would produce the same
    // total under both windows and the bug would pass.
    const h = makeHarness();
    for (let d = 0; d < 5; d++) seedOn(h, d, 10); //  50 waybills, very recent
    seedOn(h, 89, 5); //                              5 waybills, oldest end

    const out: any = await ask(h, 'waybills per day in the last 90 days');

    expect(out.value).toEqual(50); // the recent cluster
    expect(out.value).not.toEqual(5); // the oldest cluster the bug returned
  });

  it('does not claim a 90-day window it did not measure', async () => {
    // The answer text must describe the data actually summed.
    const h = makeHarness();
    seedOn(h, 1, 3);

    const out: any = await ask(h, 'waybills per day in the last 90 days');

    expect(out.answer).toMatch(/last 31 days/i);
    expect(out.answer).not.toMatch(/last 90 days/i);
  });

  it('answers "this year" from the recent past, not from January', async () => {
    // The starkest case: gte = 1 January, so a 31-bucket forward walk summed
    // January and called it "this year".
    const h = makeHarness();
    seedOn(h, 1, 7); // recent
    const jan15 = new Date(new Date().getFullYear(), 0, 15, 12);
    for (let i = 0; i < 3; i++) {
      h.prisma.__waybills.push({ companyId: COMPANY, createdAt: jan15 });
    }

    const out: any = await ask(h, 'waybills per day this year');

    expect(out.value).toEqual(7);
  });

  it('keeps an in-range window intact', async () => {
    const h = makeHarness();
    for (let d = 0; d < 7; d++) seedOn(h, d, 2); // 14 waybills in 7 days

    const out: any = await ask(h, 'waybills per day in the last 7 days');

    expect(out.value).toEqual(14);
    expect(out.answer).toMatch(/last 7 days/i); // unclamped, so the label stands
    // 8 buckets, not 7: the parser returns calendar days from startOfDay(gte)
    // to endOfDay(lte), so "last 7 days" covers 8 calendar days inclusive of
    // today. Pre-existing semantics shared by every intent — pinned, not
    // changed, so a future refactor cannot move it silently.
    expect(out.chart.values).toHaveLength(8);
    expect(out.chart.values.reduce((s: number, v: number) => s + v, 0)).toEqual(14);
  });

  it('emits one chart bucket per day in the window', async () => {
    const h = makeHarness();
    seedOn(h, 0, 1);

    const out: any = await ask(h, 'waybills per day today');

    expect(out.chart.type).toEqual('line');
    expect(out.chart.values).toHaveLength(1);
  });
});

describe('CopilotService — tenant scoping', () => {
  it('never counts another tenant’s waybills into the answer', async () => {
    const h = makeHarness();
    seedOn(h, 1, 4, COMPANY);
    seedOn(h, 1, 400, VICTIM);

    const out: any = await ask(h, 'waybills per day in the last 7 days');

    expect(out.value).toEqual(4);
  });

  it('scopes revenue to the calling tenant', async () => {
    // "revenue" is dispatched to revenue() ahead of the trend branch, so this
    // exercises the money path a user actually reaches.
    const h = makeHarness();
    h.prisma.__invoices.push({ companyId: COMPANY, status: 'PAID', total: 100, createdAt: new Date() });
    h.prisma.__invoices.push({ companyId: VICTIM, status: 'PAID', total: 99_999, createdAt: new Date() });

    const out: any = await ask(h, 'revenue this week');

    expect(out.value).toEqual(100);
  });

  it('reports no matches for an empty question rather than throwing', async () => {
    const h = makeHarness();
    const out: any = await ask(h, '   ');
    expect(out.matched).toBe(false);
  });
});

/**
 * Scoping as a property, not as a behaviour.
 *
 * Every handler here already filtered on companyId before this conversion, so
 * the rows returned are identical with or without a tenant context — no
 * behavioural test can tell the two apart. What differs is what the DATABASE
 * enforces when the filter is edited away: nothing, versus a rejected query.
 *
 * The double therefore records the context each query ran in, and these tests
 * assert on that recording. They are the unit-level equivalent of what
 * tenant-context-coverage.mjs measures across the tree.
 */
describe('CopilotService — every query runs inside a tenant context', () => {
  /** Every intent the router can reach, and the question that reaches it. */
  // `intent` is the handler the question is expected to reach. Asserting it is
  // what makes the rest of this list mean anything: two of these questions
  // used to fall through to a different handler entirely, so the test named
  // for one intent was silently proving another one's scoping.
  const INTENTS: { name: string; question: string; intent: string }[] = [
    { name: 'count: waybills', question: 'how many waybills', intent: 'count:waybill' },
    { name: 'count: collections', question: 'how many collections', intent: 'count:collection' },
    { name: 'count: shipments', question: 'how many shipments', intent: 'count:shipment' },
    { name: 'driver_status: active', question: 'how many active drivers', intent: 'driver_status' },
    { name: 'revenue', question: 'revenue this week', intent: 'revenue' },
    { name: 'collected', question: 'how much did we collect', intent: 'collected' },
    { name: 'cod', question: 'cod outstanding', intent: 'cod' },
    { name: 'outstanding', question: 'outstanding receivables', intent: 'outstanding' },
    { name: 'success_rate', question: 'delivery success rate', intent: 'success_rate' },
    { name: 'driver_status', question: 'how many drivers are available', intent: 'driver_status' },
    { name: 'top_drivers', question: 'top drivers by deliveries', intent: 'top_drivers' },
    { name: 'top_clients', question: 'top clients by revenue', intent: 'top_clients' },
    { name: 'trend', question: 'waybills per day this week', intent: 'trend' },
  ];

  for (const { name, question, intent } of INTENTS) {
    it(`${name} — opens a tenant context for the calling company`, async () => {
      const h = makeHarness();
      const answer = await ask(h, question);

      // Reached the handler this test is named for. Without this, a question
      // that routes elsewhere still passes every assertion below, and the
      // handler it was supposed to cover has no test at all.
      expect(answer.intent).toBe(intent);

      expect(h.prisma.__tenants).toContain(COMPANY);
      // Not merely opened: every company it was opened for is this one.
      expect(h.prisma.__tenants.every((t: string) => t === COMPANY)).toBe(true);
    });
  }

  it('leaves no query outside a context, across every intent at once', async () => {
    // The aggregate assertion. One intent can be scoped by accident; all
    // thirteen cannot.
    const h = makeHarness();
    for (const { question } of INTENTS) await ask(h, question);

    expect(h.prisma.__ops.length).toBeGreaterThan(0);
    const unscoped = h.prisma.__ops.filter((o: any) => !o.inTenant);
    expect(unscoped).toEqual([]);
  });

  it('never names another tenant in a filter', async () => {
    // Two shapes are legitimate: a filter on this tenant's companyId, or an
    // id-only lookup whose ids came from a scoped groupBy inside the same
    // context — the driver-name read. Asserting that EVERY query carries
    // companyId would be false, and a test that is false for a good reason
    // gets deleted the first time somebody trips over it.
    //
    // What is never legitimate, under any shape, is a filter naming somebody
    // else's company. Seeded with a second tenant so the assertion has teeth.
    const h = makeHarness();
    seedOn(h, 1, 4, COMPANY);
    seedOn(h, 1, 400, VICTIM);
    h.prisma.__invoices.push(
      { companyId: COMPANY, status: 'PAID', total: 100, createdAt: new Date(), clientName: 'Us' },
      { companyId: VICTIM, status: 'PAID', total: 99_999, createdAt: new Date(), clientName: 'Them' },
    );
    for (const { question } of INTENTS) await ask(h, question);

    // The length guard matters: filtering an empty log yields [], so without
    // it an assertion about "no foreign filters" would hold against a service
    // that issued no queries at all.
    expect(h.prisma.__ops.length).toBeGreaterThan(0);
    const foreign = h.prisma.__ops.filter((o: any) => o.companyId !== null && o.companyId !== COMPANY);
    expect(foreign).toEqual([]);
  });

  it('opens ONE context for a trend, not one per day', async () => {
    // A trend walks up to 31 buckets. 31 contexts would each be individually
    // correct and collectively wasteful, and it is the shape a future edit
    // reverts to if the loop is refactored without this pinned.
    const h = makeHarness();
    seedOn(h, 0, 2);
    await ask(h, 'waybills per day in the last 30 days');

    expect(h.prisma.__tenants.length).toEqual(1);
  });

  it('takes both halves of the success ratio in the same context', async () => {
    // Delivered and failed are counted separately, then divided. Two contexts
    // would be two independent tenant checks for a single answer.
    const h = makeHarness();
    await ask(h, 'delivery success rate');

    const counts = h.prisma.__ops.filter((o: any) => o.model === 'waybill' && o.op === 'count');
    expect(counts.length).toEqual(2);
    expect(h.prisma.__tenants.length).toEqual(1);
  });

  it('reads the driver names in the same context that ranked them', async () => {
    // The groupBy yields driver ids and the findMany turns them into names.
    // Split across contexts, the second query is only safe because of what the
    // first happened to return — an argument about this code, not a fact about
    // the data. One context makes the ids unresolvable to another tenant's
    // drivers rather than merely unlikely to be.
    const h = makeHarness();
    const out: any = await ask(h, 'top drivers by deliveries');

    const models = h.prisma.__ops.map((o: any) => `${o.model}.${o.op}`);
    expect(models).toContain('shipment.groupBy');
    expect(models).toContain('driver.findMany');
    // Both in one context — and the answer is only correct because of it.
    expect(h.prisma.__tenants.length).toEqual(1);
    expect(out.answer).toMatch(/Thabo Mokoena/);
  });

  it('refuses an empty tenant rather than treating it as "match everything"', async () => {
    // Pin the double's contract first: an empty companyId is a programming
    // error, not a tenant that matches every row. This mirrors PrismaService,
    // which rejects '' rather than silently setting no tenant at all.
    const h = makeHarness();
    await expect(h.prisma.withTenant('', async () => 'x')).rejects.toThrow(/non-empty companyId/);
  });

  it('contains a blank tenant instead of answering from every company', async () => {
    // ask() wraps its handlers in a try/catch and turns any throw into a
    // friendly chat message, so the rejection above never reaches the caller.
    // That is deliberate UX for a chatbot — but it means a blank companyId
    // could silently return a cross-tenant answer if the double did not throw.
    //
    // What must hold is that no query is ever ISSUED with a blank tenant: the
    // failure happens at the boundary, before any data is read.
    const h = makeHarness();
    seedOn(h, 1, 4, COMPANY);
    seedOn(h, 1, 400, VICTIM);

    const out: any = await h.svc.ask('', 'how many waybills');

    expect(out.matched).toBe(false);
    // Not a number, and specifically not 404: the answer degrades, it does not
    // widen.
    expect(out.value).toBeNull();
    expect(h.prisma.__ops.some((o: any) => !o.companyId)).toBe(false);
  });
});
