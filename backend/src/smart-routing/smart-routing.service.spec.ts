import { BadRequestException, ConflictException } from '@nestjs/common';
import { SmartRoutingService } from './smart-routing.service';

/**
 * SMART ROUTING — route plans, and the connection they are read and written on.
 *
 * Two things are pinned here.
 *
 * First, the lifecycle transitions: activate, complete and cancel all used to
 * read the status, decide in application code, then write keyed on id alone.
 * That is the shape `claimTransition` exists to prevent, and it is documented at
 * length in src/common/state-transition.ts — two callers read the same committed
 * row, both pass the check, and the second write lands as though the first never
 * happened.
 *
 * Second, the tenant context. Every route-plan query in this service used to run
 * on `this.prisma`: a connection with no app.company_id set. Today that works,
 * because rls_strict is off and the policy steps aside for a contextless
 * connection. Turn Phase 2 on and each of them matches zero rows — a planner
 * that opens to an empty list and throws 404s on the day isolation is switched
 * on.
 *
 * The double below models WHICH CONNECTION issued each operation, because that
 * is the thing under test. An assertion about the rows alone cannot tell a
 * scoped read from an unscoped one that happened to carry the right id.
 */

const COMPANY = 'co-1';
const RIVAL = 'co-2';

const OPS = ['create', 'findFirst', 'findMany', 'update', 'updateMany'] as const;

function makePrisma() {
  const plans: any[] = [];
  /** Every tenant context opened, in order. */
  const tenants: string[] = [];
  /** The operations issued inside each context, one array per context. */
  const txLog: string[][] = [];
  /** Operations issued on the bare client — the ones with no tenant on them. */
  const bareOps: string[] = [];
  /**
   * Set to force `updateMany` to answer a fixed count. This is how a lost race
   * is modelled: the row did not match, because someone else moved it first.
   * It has to live on the store rather than on a jest mock, because the
   * transition runs on the transaction client, which is built per context.
   */
  let forcedUpdateMany: any = null;

  const match = (row: any, where: any) =>
    Object.entries(where ?? {}).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if ('not' in v) return (row as any)[k] !== v.not;
        if ('in' in v) return (v.in as any[]).includes((row as any)[k]);
        if ('gte' in v || 'lt' in v) {
          const t = (row as any)[k] instanceof Date ? (row as any)[k].getTime() : (row as any)[k];
          if ('gte' in v && !(t >= (v.gte as Date).getTime())) return false;
          if ('lt' in v && !(t < (v.lt as Date).getTime())) return false;
          return true;
        }
      }
      return (row as any)[k] === v;
    });

  const store: Record<string, (args: any) => Promise<any>> = {
    create: async ({ data }: any) => {
      const created = { id: `plan-${plans.length + 1}`, createdAt: new Date(), ...data };
      plans.push(created);
      return { ...created };
    },
    findFirst: async ({ where }: any) => plans.find((p) => match(p, where)) ?? null,
    findMany: async ({ where }: any) => plans.filter((p) => match(p, where ?? {})).map((p) => ({ ...p })),
    update: async ({ where, data }: any) => {
      const found = plans.find((p) => p.id === where.id);
      if (!found) throw new Error('not found');
      Object.assign(found, data);
      return { ...found };
    },
    updateMany: async ({ where, data }: any) => {
      if (forcedUpdateMany) return forcedUpdateMany;
      let n = 0;
      for (const p of plans) {
        if (match(p, where)) {
          Object.assign(p, data);
          n += 1;
        }
      }
      return { count: n };
    },
  };

  /** A client whose every operation is recorded into `sink`. */
  const client = (sink: string[]) => {
    const routePlan: any = {};
    for (const op of OPS) {
      routePlan[op] = jest.fn(async (args: any) => {
        sink.push(op);
        return store[op](args);
      });
    }
    return { routePlan };
  };

  const prisma: any = {
    ...client(bareOps),
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      tenants.push(companyId);
      const ops: string[] = [];
      txLog.push(ops);
      return fn(client(ops));
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
    __plans: plans,
    __tenants: tenants,
    __txLog: txLog,
    __bareOps: bareOps,
    __forceUpdateMany: (r: any) => {
      forcedUpdateMany = r;
    },
  };
  return prisma;
}

const build = (prisma: any) => new SmartRoutingService(prisma, { get: jest.fn() } as any);

const seed = (prisma: any, over: any = {}) => {
  const row = {
    id: 'plan-1',
    companyId: COMPANY,
    name: 'Morning run',
    status: 'DRAFT',
    startTime: null,
    createdAt: new Date(),
    ...over,
  };
  prisma.__plans.push(row);
  return row;
};

/** Every operation that ran inside a tenant context, flattened. */
const inContext = (prisma: any) => prisma.__txLog.flat();

// ══════════════════════════════════════════════════════════════════════════════
// Every route-plan query runs on a connection that has the tenant set
// ══════════════════════════════════════════════════════════════════════════════
describe('SmartRoutingService — the plan list is read inside the tenant context', () => {
  it('createPlan writes on a connection with the tenant on it', async () => {
    const prisma = makePrisma();
    const out = await build(prisma).createPlan(COMPANY, { stops: [{ lat: 0, lng: 0 }] } as any);

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(prisma.__bareOps).toEqual([]);
    expect(prisma.__txLog).toEqual([['create']]);
    expect(out.companyId).toBe(COMPANY);
  });

  it('findAll reads inside the context, and returns only this tenant’s plans', async () => {
    const prisma = makePrisma();
    seed(prisma, { id: 'plan-1', companyId: COMPANY });
    seed(prisma, { id: 'plan-2', companyId: RIVAL });

    const list = await build(prisma).findAll(COMPANY);

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(prisma.__bareOps).toEqual([]);
    expect(list.map((p: any) => p.id)).toEqual(['plan-1']);
  });

  it('findAll still applies its filters inside the context', async () => {
    const prisma = makePrisma();
    seed(prisma, { id: 'plan-1', status: 'DRAFT' });
    seed(prisma, { id: 'plan-2', status: 'ACTIVE' });

    const list = await build(prisma).findAll(COMPANY, { status: 'ACTIVE' });

    expect(list.map((p: any) => p.id)).toEqual(['plan-2']);
    expect(prisma.__bareOps).toEqual([]);
  });

  it('findOne reads inside the context when it is given no transaction', async () => {
    const prisma = makePrisma();
    seed(prisma);

    await build(prisma).findOne('plan-1', COMPANY);

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(prisma.__txLog).toEqual([['findFirst']]);
    expect(prisma.__bareOps).toEqual([]);
  });

  it('findOne reuses the caller transaction without opening a second context', async () => {
    const prisma = makePrisma();
    seed(prisma);

    await prisma.withTenant(COMPANY, async (tx: any) => {
      const plan = await build(prisma).findOne('plan-1', COMPANY, tx);
      expect(plan.id).toBe('plan-1');
    });

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(prisma.__txLog).toEqual([['findFirst']]);
    expect(prisma.__bareOps).toEqual([]);
  });

  it('getSchedule reads inside the context, and only for the day asked for', async () => {
    const prisma = makePrisma();
    const day = new Date('2026-03-04T09:00:00Z');
    seed(prisma, { id: 'plan-1', scheduledDate: day });
    seed(prisma, { id: 'plan-2', scheduledDate: new Date('2026-03-05T09:00:00Z') });
    seed(prisma, { id: 'plan-3', companyId: RIVAL, scheduledDate: day });

    const list = await build(prisma).getSchedule(COMPANY, '2026-03-04');

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(prisma.__bareOps).toEqual([]);
    expect((list as any[]).map((p) => p.id)).toEqual(['plan-1']);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// One context per request, not one per query
//
// `update` used to prove ownership on one connection and write on another. Folding
// them together is what closes the window between the check and the write — and it
// halves the connections a request holds.
// ══════════════════════════════════════════════════════════════════════════════
describe('SmartRoutingService — one context per request', () => {
  it('update reads and writes inside the SAME context', async () => {
    const prisma = makePrisma();
    seed(prisma);

    await build(prisma).update('plan-1', COMPANY, { name: 'Afternoon run' } as any);

    // One context, not two: the read is handed the transaction the write uses.
    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(prisma.__txLog).toEqual([['findFirst', 'update']]);
    expect(prisma.__bareOps).toEqual([]);
    expect(prisma.__plans[0].name).toBe('Afternoon run');
  });

  it('update writes the stops it recomputed, inside that context', async () => {
    const prisma = makePrisma();
    seed(prisma);
    const stops = [
      { lat: -26.2, lng: 28.04 },
      { lat: -25.75, lng: 28.19 },
      { lat: -26.0, lng: 28.3 },
    ];

    await build(prisma).update('plan-1', COMPANY, { stops } as any);

    expect(prisma.__txLog).toEqual([['findFirst', 'update']]);
    expect(prisma.__plans[0].totalStops).toBe(3);
    expect(prisma.__bareOps).toEqual([]);
  });

  it('refuses an edit to a plan belonging to another tenant, and writes nothing', async () => {
    const prisma = makePrisma();
    seed(prisma, { companyId: RIVAL });

    await expect(build(prisma).update('plan-1', COMPANY, { name: 'x' } as any)).rejects.toThrow(/not found/i);
    // The claim is not "no context was opened" — it is that no write was issued.
    expect(inContext(prisma)).not.toContain('update');
    expect(prisma.__bareOps).toEqual([]);
  });

  it.each([
    ['activatePlan', 'DRAFT'],
    ['completePlan', 'ACTIVE'],
    ['cancelPlan', 'DRAFT'],
  ])('%s opens exactly one context for read, decision and write', async (method, status) => {
    const prisma = makePrisma();
    seed(prisma, { status, startTime: new Date() });

    await (build(prisma) as any)[method]('plan-1', COMPANY);

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(prisma.__bareOps).toEqual([]);
    // The read and the compare-and-set, on one connection.
    expect(prisma.__txLog).toHaveLength(1);
    expect(prisma.__txLog[0]).toContain('findFirst');
    expect(prisma.__txLog[0]).toContain('updateMany');
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Transitions are compare-and-set
// ══════════════════════════════════════════════════════════════════════════════
describe('SmartRoutingService — transitions are compare-and-set', () => {
  it('loses the race cleanly when two callers activate the same draft', async () => {
    // FAILED BEFORE: both read DRAFT, both passed the check, and the second
    // update simply overwrote the first. Nothing threw.
    const prisma = makePrisma();
    seed(prisma, { status: 'DRAFT' });
    prisma.__forceUpdateMany({ count: 0 });

    await expect(build(prisma).activatePlan('plan-1', COMPANY)).rejects.toThrow(
      ConflictException,
    );
  });

  it('refuses to complete a plan that is not active', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'DRAFT' });
    await expect(build(prisma).completePlan('plan-1', COMPANY)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('refuses to cancel a completed plan', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'COMPLETED' });
    await expect(build(prisma).cancelPlan('plan-1', COMPANY)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('loses the race cleanly when two callers complete the same active plan', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'ACTIVE', startTime: new Date() });
    prisma.__forceUpdateMany({ count: 0 });

    await expect(build(prisma).completePlan('plan-1', COMPANY)).rejects.toThrow(
      ConflictException,
    );
  });

  it('performs the transition inside a tenant transaction', async () => {
    // FAILED BEFORE: bare this.prisma.routePlan.update, no RLS, no atomicity.
    const prisma = makePrisma();
    seed(prisma, { status: 'DRAFT' });

    await build(prisma).activatePlan('plan-1', COMPANY);

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(inContext(prisma)).toContain('updateMany');
  });

  it('still activates a genuine draft', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'DRAFT' });

    const out = await build(prisma).activatePlan('plan-1', COMPANY);
    expect(out.status).toBe('ACTIVE');
    expect(out.startTime).toBeInstanceOf(Date);
  });

  it('records how long the run actually took when completing', async () => {
    const prisma = makePrisma();
    const started = new Date(Date.now() - 60 * 60 * 1000); // one hour ago
    seed(prisma, { status: 'ACTIVE', startTime: started });

    const out = await build(prisma).completePlan('plan-1', COMPANY);
    expect(out.status).toBe('COMPLETED');
    expect(out.actualTime).toBeCloseTo(60, 0);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
describe('SmartRoutingService — tenant isolation', () => {
  it('cannot activate or complete another tenant’s plan', async () => {
    const prisma = makePrisma();
    seed(prisma, { id: 'plan-1', companyId: RIVAL, status: 'DRAFT' });

    await expect(build(prisma).activatePlan('plan-1', COMPANY)).rejects.toThrow(
      /not found/i,
    );
    await expect(build(prisma).completePlan('plan-1', COMPANY)).rejects.toThrow(/not found/i);
  });

  it('findOne cannot reach another tenant’s plan even by id', async () => {
    const prisma = makePrisma();
    seed(prisma, { companyId: RIVAL });

    await expect(build(prisma).findOne('plan-1', COMPANY)).rejects.toThrow(/not found/i);
    expect(prisma.__tenants).toEqual([COMPANY]);
  });
});
