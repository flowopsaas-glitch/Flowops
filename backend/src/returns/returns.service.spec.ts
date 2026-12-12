import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ReturnsService } from './returns.service';

/**
 * RETURNS — 924 lines, no tests.
 *
 * An RMA ends in a refund, so its lifecycle is a money path: approve, collect,
 * inspect, resolve. Three things were wrong with it, all of the same family as
 * bugs fixed elsewhere on the platform and not applied here.
 */

const COMPANY = 'co-1';
const OTHER = 'co-2';

function makePrisma() {
  const rows: any[] = [];
  const tenants: string[] = [];
  const lockChains = new Map<string, Promise<void>>();

  const match = (row: any, where: any) =>
    Object.entries(where ?? {}).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if ('not' in v) return (row as any)[k] !== v.not;
        if ('in' in v) return (v.in as any[]).includes((row as any)[k]);
        // `Object.entries` widens the value to `unknown`; the `in` check proves
        // it is an object, but not the member's type. The fake only ever sees
        // numbers here, so state that rather than leaving it `unknown`.
        if ('gte' in v) return (row as any)[k] >= (v as { gte: number }).gte;
        if ('startsWith' in v) return String((row as any)[k] ?? '').startsWith((v as { startsWith: string }).startsWith);
      }
      return (row as any)[k] === v;
    });

  const model = {
    count: jest.fn(async ({ where }: any) => rows.filter((r) => match(r, where)).length),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `ret-${rows.length + 1}`, createdAt: new Date(), status: 'REQUESTED', ...data };
      rows.push(row);
      return { ...row };
    }),
    findFirst: jest.fn(async ({ where }: any) => rows.find((r) => match(r, where)) ?? null),
    findMany: jest.fn(async ({ where }: any) => rows.filter((r) => match(r, where))),
    update: jest.fn(async ({ where, data }: any) => {
      const row = rows.find((r) => r.id === where.id);
      if (!row) throw new Error('not found');
      Object.assign(row, data);
      return { ...row };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      let n = 0;
      for (const r of rows) {
        if (match(r, where)) {
          Object.assign(r, data);
          n += 1;
        }
      }
      return { count: n };
    }),
    delete: jest.fn(async ({ where }: any) => {
      const i = rows.findIndex((r) => r.id === where.id);
      if (i < 0) throw new Error('not found');
      return rows.splice(i, 1)[0];
    }),
    aggregate: jest.fn(async ({ where }: any) => {
      const hit = rows.filter((r) => match(r, where));
      const sum = (k: string) => hit.reduce((a, r) => a + (Number(r[k]) || 0), 0);
      return { _sum: { refundAmount: sum('refundAmount'), restockFee: sum('restockFee') } };
    }),
  };

  const prisma: any = {
    return: model,
    waybill: { findFirst: jest.fn(async () => null) },
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      tenants.push(companyId);
      const released: Array<() => void> = [];
      const tx: any = {
        return: {
          count: model.count,
          create: model.create,
          updateMany: model.updateMany,
          findFirst: model.findFirst,
          findMany: model.findMany,
          update: model.update,
          delete: model.delete,
        },
        $executeRaw: jest.fn(async (strings: any, ...values: any[]) => {
          const sql = String(strings?.sql ?? strings?.raw?.[0] ?? strings ?? '');
          if (!/pg_advisory_xact_lock/.test(sql)) return [];
          const key = String(values[0] ?? 'default');
          const prev = lockChains.get(key) ?? Promise.resolve();
          let release!: () => void;
          const held = new Promise<void>((r) => {
            release = r;
          });
          lockChains.set(key, prev.then(() => held));
          await prev;
          released.push(release);
          return [];
        }),
      };
      try {
        return await fn(tx);
      } finally {
        released.forEach((r) => r());
      }
    }),
    __rows: rows,
    __tenants: tenants,
  };
  return prisma;
}

const notifications = () => ({ notifyReturnStatus: jest.fn() }) as any;

const build = (prisma: any, notif = notifications()) => new ReturnsService(prisma, notif);

const seed = (prisma: any, over: any = {}) => {
  const row = {
    id: 'ret-1',
    companyId: COMPANY,
    rmaNumber: 'RMA-2611-0001',
    status: 'REQUESTED',
    resolution: 'PENDING',
    createdAt: new Date(),
    ...over,
  };
  prisma.__rows.push(row);
  return row;
};

describe('ReturnsService — the lifecycle cannot be bypassed', () => {
  it('refuses to change status through the generic update', async () => {
    // FAILED BEFORE: `update` spread `...dto`, and UpdateReturnDto declares
    // `status?: ReturnStatus`. So PATCH /returns/:id could jump REQUESTED
    // straight to COMPLETED, skipping approval, collection and inspection — and
    // setting a refund with nothing behind it. The state machine in transition()
    // was advisory: real only for callers who chose to use it.
    const prisma = makePrisma();
    seed(prisma);

    await build(prisma)
      .update('ret-1', COMPANY, { status: 'COMPLETED' } as any)
      .then(
        () => {
          throw new Error('update should not have accepted a status change');
        },
        (e) => expect(e).toBeInstanceOf(BadRequestException),
      );
  });

  it('still allows non-status fields through update', async () => {
    const prisma = makePrisma();
    seed(prisma);

    const out = await build(prisma).update('ret-1', COMPANY, { pickupAddress: '9 New Rd' } as any);
    expect(out.pickupAddress).toBe('9 New Rd');
  });
});

describe('ReturnsService — transitions are compare-and-set', () => {
  it('loses the race cleanly when two staff approve the same request', async () => {
    // FAILED BEFORE: assertFrom decided in application code, then
    // `update({ where: { id } })` wrote with no status in the WHERE. Two
    // overlapping approvals both passed and the second overwrote the first.
    const prisma = makePrisma();
    seed(prisma, { status: 'REQUESTED' });
    prisma.return.updateMany.mockResolvedValue({ count: 0 });

    await expect(build(prisma).transition('ret-1', COMPANY, 'approve', {})).rejects.toThrow(
      ConflictException,
    );
  });

  it('refuses an illegal transition outright', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'REQUESTED' });

    await expect(build(prisma).transition('ret-1', COMPANY, 'collect', {})).rejects.toThrow(
      BadRequestException,
    );
  });

  it('refuses to resolve without a concrete resolution', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'INSPECTING' });

    await expect(build(prisma).transition('ret-1', COMPANY, 'resolve', {})).rejects.toThrow(
      BadRequestException,
    );
  });

  it('approves a genuine request', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'REQUESTED' });

    const out = await build(prisma).transition('ret-1', COMPANY, 'approve', {});
    // `transition` can return null when the claim is lost; the assertion below
    // is about the status it recorded, so say so by name when it is absent
    // rather than crashing with "Cannot read properties of null".
    if (!out) throw new Error('transition(approve) returned no row; the claim was not taken.');
    expect(out.status).toBe('APPROVED');
  });

  it('rejects an unknown action', async () => {
    const prisma = makePrisma();
    seed(prisma);
    await expect(build(prisma).transition('ret-1', COMPANY, 'teleport', {})).rejects.toThrow(
      BadRequestException,
    );
  });

  it('runs the transition inside a tenant transaction', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'REQUESTED' });
    await build(prisma).transition('ret-1', COMPANY, 'approve', {});
    expect(prisma.__tenants).toContain(COMPANY);
  });
});

describe('ReturnsService — RMA numbers', () => {
  it('gives two returns created at the same time different RMA numbers', async () => {
    // FAILED BEFORE: count-then-increment with no lock, exactly as in
    // courier-management. Two returns created together both got RMA-<yymm>-0001.
    const prisma = makePrisma();
    const svc = build(prisma);

    const [a, b] = await Promise.all([
      svc.create(COMPANY, { customerName: 'A' } as any),
      svc.create(COMPANY, { customerName: 'B' } as any),
    ]);

    expect(a.rmaNumber).not.toBe(b.rmaNumber);
  });
});

describe('ReturnsService — completed returns are financial records', () => {
  it('refuses to delete a completed return that carries a refund', async () => {
    // FAILED BEFORE: remove() deleted any return in any status. A completed
    // return is the record that a refund was agreed — deleting it removes the
    // only evidence, and restock fees and refund amounts go with it.
    const prisma = makePrisma();
    seed(prisma, { status: 'COMPLETED', refundAmount: 250 });

    await expect(build(prisma).remove('ret-1', COMPANY)).rejects.toThrow(BadRequestException);
    expect(prisma.__rows).toHaveLength(1);
  });

  it('still allows deleting a return that was never resolved', async () => {
    const prisma = makePrisma();
    seed(prisma, { status: 'REQUESTED' });
    await expect(build(prisma).remove('ret-1', COMPANY)).resolves.toMatchObject({ deleted: true });
  });

  it('cannot delete another tenant’s return', async () => {
    const prisma = makePrisma();
    seed(prisma, { companyId: OTHER });
    await expect(build(prisma).remove('ret-1', COMPANY)).rejects.toThrow(NotFoundException);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tenant-context scoping
//
// The double above hands the service the SAME model object whether it calls
// `prisma.return.*` or `tx.return.*`, so it cannot tell the two apart: a
// service that ignored the transaction entirely would pass every test in this
// file. That is not a hypothetical — it is exactly the mistake this block
// exists to catch, because `this.prisma.<model>` inside a `withTenant` closure
// runs on the plain client, on its own connection, with no `app.company_id`
// set. It compiles, it returns the right rows today, and under RLS Phase 2 it
// returns nothing at all.
//
// So: two views, one recorder. `finished` collects, per context, the list of
// statements that ran inside it; `leaked` catches a client call made while a
// context is open; `unscoped` catches a client call made with none open. All
// three must be asserted — a recorder that misses the last case reports an
// empty log and a green suite for a service with no scoping whatsoever.
// ─────────────────────────────────────────────────────────────────────────────

function makeTwoView(over: { rows?: any[]; waybill?: any } = {}) {
  const rows: any[] = over.rows ?? [];
  const finished: string[][] = [];
  const unscoped: string[] = [];
  const leaked: string[] = [];
  let current: string[] | null = null;

  const match = (row: any, where: any) =>
    Object.entries(where ?? {}).every(([k, v]) => {
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if ('notIn' in v) return !(v.notIn as any[]).includes((row as any)[k]);
        if ('in' in v) return (v.in as any[]).includes((row as any)[k]);
        if ('not' in v) return (row as any)[k] !== v.not;
      }
      return (row as any)[k] === v;
    });

  const impls: Record<string, Record<string, (...a: any[]) => any>> = {
    return: {
      count: async ({ where }: any = {}) => rows.filter((r) => match(r, where)).length,
      create: async ({ data }: any) => {
        const row = { id: `ret-${rows.length + 1}`, status: 'REQUESTED', ...data };
        rows.push(row);
        return { ...row };
      },
      findFirst: async ({ where }: any = {}) => rows.find((r) => match(r, where)) ?? null,
      findMany: async ({ where }: any = {}) => rows.filter((r) => match(r, where)),
      update: async ({ where, data }: any) => {
        const row = rows.find((r) => r.id === where.id);
        if (!row) throw new Error('not found');
        return Object.assign(row, data);
      },
      updateMany: async ({ where, data }: any) => {
        let n = 0;
        for (const r of rows) if (match(r, where)) { Object.assign(r, data); n += 1; }
        return { count: n };
      },
      delete: async ({ where }: any) => {
        const i = rows.findIndex((r) => r.id === where.id);
        if (i < 0) throw new Error('not found');
        return rows.splice(i, 1)[0];
      },
      aggregate: async ({ where }: any = {}) => {
        const hit = rows.filter((r) => match(r, where));
        const sum = (k: string) => hit.reduce((a, r) => a + (Number(r[k]) || 0), 0);
        return {
          _sum: { refundAmount: sum('refundAmount'), restockFee: sum('restockFee') },
          _count: { _all: hit.length },
        };
      },
      groupBy: async ({ by, where }: any = {}) => {
        const hit = rows.filter((r) => match(r, where));
        const buckets = new Map<string, any[]>();
        for (const r of hit) {
          const key = String((by ?? []).map((k: string) => r[k]).join('|'));
          buckets.set(key, [...(buckets.get(key) ?? []), r]);
        }
        return [...buckets.values()].map((group) => {
          const head = group[0];
          const out: any = { _count: { _all: group.length } };
          for (const k of by ?? []) out[k] = head[k];
          out._sum = {
            refundAmount: group.reduce((a, r) => a + (Number(r.refundAmount) || 0), 0),
            restockFee: group.reduce((a, r) => a + (Number(r.restockFee) || 0), 0),
          };
          return out;
        });
      },
    },
    waybill: {
      // Canned rather than null: `create` throws when the linked waybill is
      // missing, and a test that dies on the throw never reaches the query
      // under test. The double has to let the method run to completion.
      findFirst: async () => over.waybill ?? null,
    },
  };

  const view = (kind: 'client' | 'tx') => {
    const out: any = {};
    for (const model of Object.keys(impls)) {
      out[model] = {};
      for (const op of Object.keys(impls[model])) {
        const impl = impls[model][op]; // bind BEFORE reassigning the slot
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
  // The advisory lock that makes RMA allocation safe. The lock's own semantics
  // are covered above by the other double; what matters here is that it is
  // taken on the transaction and not on the plain client.
  tx.$executeRaw = jest.fn(async () => {
    // Recorded as 'lock' so a test can prove the lock comes before the read it protects.
    (current ?? unscoped).push('lock');
    return [];
  });

  const prisma: any = {
    ...view('client'),
    withTenant: jest.fn(async (companyId: string, fn: any) => {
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
    $executeRaw: jest.fn(async () => []),
    // The tenant-scoping primitive a helper uses when it may or may not have
    // been handed a transaction. It is here because the parity guard requires
    // every double that defines withTenant to define scoped too, and because
    // the guard is right: withTenant without scoped means a service that
    // adopts `scoped` fails against this double with "not a function" rather
    // than being exercised.
    scoped: jest.fn(async (companyId: string, existing: any, fn: any) => {
      if (existing) return fn(existing); // join the caller's transaction
      return prisma.withTenant(companyId, fn);
    }),
    __finished: finished,
    __unscoped: unscoped,
    __leaked: leaked,
  };
  return prisma;
}

/** Nothing reached the plain client, and every context was actually opened. */
const expectFullyScoped = (prisma: any) => {
  expect(prisma.__leaked).toEqual([]);
  expect(prisma.__unscoped).toEqual([]);
  expect(prisma.__finished.length).toBeGreaterThan(0);
};

describe('ReturnsService — every tenant query runs inside a tenant context', () => {
  it('findAll lists through the transaction', async () => {
    const prisma = makeTwoView();
    await build(prisma).findAll(COMPANY);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toEqual([['return.findMany']]);
  });

  it('findOne reads through the transaction', async () => {
    const prisma = makeTwoView({ rows: [{ id: 'ret-1', companyId: COMPANY }] });
    await build(prisma).findOne('ret-1', COMPANY);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toEqual([['return.findFirst']]);
  });

  it('stats takes all four headline figures in ONE context', async () => {
    // Not tidiness: `total` is the sum of the status buckets, `completed` is
    // one of those buckets, and `refundsPaid` is a separate aggregate over the
    // same completed set. Four connections means four different instants, and
    // the page reports a completed count and a refund total that disagree.
    const prisma = makeTwoView();
    await build(prisma).stats(COMPANY);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toHaveLength(1);
    expect(prisma.__finished[0].sort()).toEqual(
      ['return.aggregate', 'return.count', 'return.groupBy', 'return.groupBy'].sort(),
    );
  });

  it('insights takes all three reads in ONE context', async () => {
    // The three feed one set of ratios: restockRatePct divides restocked rows
    // by the completed set, and openRefundExposure is the complement of that
    // same set. Split across connections one return is counted as both
    // completed and open.
    const prisma = makeTwoView();
    await build(prisma).insights(COMPANY);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toHaveLength(1);
    expect(prisma.__finished[0].sort()).toEqual(
      ['return.aggregate', 'return.findMany', 'return.groupBy'].sort(),
    );
  });

  it('transition claims and reads the result back in the SAME transaction', async () => {
    // The read-back is now inside the claim's transaction, so what the caller
    // is handed — and what the customer gets emailed about — is the row this
    // request wrote, not a row someone else has since moved on.
    const prisma = makeTwoView({
      rows: [
        { id: 'ret-1', companyId: COMPANY, status: 'REQUESTED', rmaNumber: 'RMA-2611-0001' },
      ],
    });
    await build(prisma).transition('ret-1', COMPANY, 'approve', {} as any, 'user-1');

    expectFullyScoped(prisma);
    // findOne's own context, then the claim + read-back sharing one.
    expect(prisma.__finished).toEqual([
      ['return.findFirst'],
      ['return.updateMany', 'return.findFirst'],
    ]);
  });

  it('remove reads and deletes inside tenant contexts', async () => {
    const prisma = makeTwoView({
      rows: [{ id: 'ret-1', companyId: COMPANY, status: 'REQUESTED' }],
    });
    await build(prisma).remove('ret-1', COMPANY);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toEqual([['return.findFirst'], ['return.delete']]);
  });

  it('create allocates the RMA number inside the caller’s transaction', async () => {
    // The highest existing number is read under an advisory lock, and it must share
    // the transaction with the insert, or the lock is released before the number it
    // protects is used.
    const prisma = makeTwoView();
    await build(prisma).create(COMPANY, {
      reason: 'DAMAGED',
      customerName: 'Test Customer',
    } as any);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toHaveLength(1);
    expect(prisma.__finished[0]).toContain('return.findMany');
    expect(prisma.__finished[0]).toContain('return.create');
  });

  it('create resolves a linked waybill by id inside the transaction', async () => {
    // The waybill lookup is the one read in `create` that a caller can skip by
    // not passing a waybillId — so a test that only calls the bare path leaves
    // this line unguarded and an unscoping there would pass the whole suite.
    const prisma = makeTwoView({
      waybill: { id: 'wb-1', trackingNumber: 'FO25000001', codAmount: 120 },
    });
    await build(prisma).create(COMPANY, {
      waybillId: 'wb-1',
      reason: 'DAMAGED',
      customerName: 'Test Customer',
    } as any);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toHaveLength(1);
    expect(prisma.__finished[0].sort()).toEqual(
      ['waybill.findFirst', 'lock', 'lock', 'return.findFirst', 'return.findMany', 'return.create'].sort(),
    );
  });

  it('refuses a staff create when the parcel already has an open return', async () => {
    // One open return per parcel, whichever path opened it. The public path is
    // guarded too, so a staff create must not stack a second RMA on top of it.
    const prisma = makeTwoView({
      rows: [
        { id: 'ret-0', companyId: COMPANY, waybillId: 'wb-1', status: 'APPROVED', rmaNumber: 'RMA-2611-0003' },
      ],
      waybill: { id: 'wb-1', trackingNumber: 'FO25000001', codAmount: 120 },
    });
    await expect(
      build(prisma).create(COMPANY, { waybillId: 'wb-1', reason: 'DAMAGED', customerName: 'Test Customer' } as any),
    ).rejects.toThrow(ConflictException);

    expectFullyScoped(prisma);
    expect(prisma.__finished[0]).not.toContain('return.create');
  });

  it('allows a staff create when the parcel’s earlier returns are all closed', async () => {
    // Cancelled and completed returns do not block a new one.
    const prisma = makeTwoView({
      rows: [
        { id: 'ret-0', companyId: COMPANY, waybillId: 'wb-1', status: 'CANCELLED', rmaNumber: 'RMA-2611-0001' },
        { id: 'ret-1', companyId: COMPANY, waybillId: 'wb-1', status: 'COMPLETED', rmaNumber: 'RMA-2611-0002' },
      ],
      waybill: { id: 'wb-1', trackingNumber: 'FO25000001', codAmount: 120 },
    });
    await build(prisma).create(COMPANY, { waybillId: 'wb-1', reason: 'DAMAGED', customerName: 'Test Customer' } as any);

    expect(prisma.__finished[0]).toContain('return.create');
  });

  it('takes the parcel lock before it checks for an open return', async () => {
    // The check reads a row another transaction may be about to insert. The lock
    // must be held first, or two paths can both see "no open return".
    const prisma = makeTwoView({
      waybill: { id: 'wb-1', trackingNumber: 'FO25000001', codAmount: 120 },
    });
    await build(prisma).create(COMPANY, { waybillId: 'wb-1', reason: 'DAMAGED', customerName: 'Test Customer' } as any);

    const ops = prisma.__finished[0];
    expect(ops.indexOf('lock')).toBeGreaterThanOrEqual(0);
    expect(ops.indexOf('lock')).toBeLessThan(ops.indexOf('return.findFirst'));
  });

  it('create resolves a linked waybill by tracking number inside the transaction', async () => {
    // The other branch of the same lookup, reached when the caller supplies a
    // tracking number instead of an id. Same reason it needs its own test:
    // the two branches are different statements on different lines.
    const prisma = makeTwoView({
      waybill: { id: 'wb-1', trackingNumber: 'FO25000001', totalAmount: 80 },
    });
    await build(prisma).create(COMPANY, {
      trackingNumber: 'FO25000001',
      reason: 'DAMAGED',
      customerName: 'Test Customer',
    } as any);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toHaveLength(1);
    expect(prisma.__finished[0].sort()).toEqual(
      ['waybill.findFirst', 'lock', 'lock', 'return.findFirst', 'return.findMany', 'return.create'].sort(),
    );
  });

  it('update writes inside a tenant context', async () => {
    // `update` was already scoped before this change, which is exactly why it
    // needed covering: the pre-existing tests call it through the shared
    // double, so they would still pass with `this.prisma` here. An invariant
    // only protects the statements it actually exercises.
    const prisma = makeTwoView({
      rows: [{ id: 'ret-1', companyId: COMPANY, status: 'REQUESTED' }],
    });
    await build(prisma).update('ret-1', COMPANY, { customerPhone: '0820000000' } as any);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toEqual([['return.findFirst'], ['return.update']]);
  });
});

/**
 * RETURNS — cents must survive the refund path.
 *
 * FAILED BEFORE: `nonNeg` (the guard added to stop a negative refund hiding
 * liability) used `Math.round`, which takes rands and returns a whole rand. A
 * refund of R1,499.99 was stored as R1,500 and R100.49 as R100 — so the rounding
 * introduced to make the guard "correct" silently moved money on every refund
 * that had cents. The platform already has `Money.round`, which works in integer
 * cents precisely because `Math.round` is wrong for money.
 *
 * These assert the STORED value, not the helper, because the helper is not the
 * contract — the row is.
 */
describe('ReturnsService — refunds keep their cents', () => {
  const resolve = async (refundAmount: any, restockFee?: any) => {
    const prisma = makePrisma();
    const row = seed(prisma, { status: 'INSPECTING' });
    await build(prisma).transition('ret-1', COMPANY, 'resolve', {
      resolution: 'REFUND',
      ...(refundAmount === undefined ? {} : { refundAmount }),
      ...(restockFee === undefined ? {} : { restockFee }),
    });
    return row;
  };

  it('stores R1,499.99 as 1499.99, not 1500', async () => {
    const row = await resolve(1499.99);
    expect(row.refundAmount).toBe(1499.99);
  });

  it('stores R100.49 as 100.49, not 100', async () => {
    // The obvious "round the refund" bug: 100.49 -> 100 loses 49c to the customer.
    const row = await resolve(100.49);
    expect(row.refundAmount).toBe(100.49);
  });

  it('stores a restocking fee of R50.55 as 50.55', async () => {
    const row = await resolve(1499, 50.55);
    expect(row.restockFee).toBe(50.55);
  });

  it('clamps a negative refund to zero rather than storing it', async () => {
    // The guard's actual purpose: a negative refund is a summand of
    // openRefundExposure and would hide liability.
    const row = await resolve(-100000);
    expect(row.refundAmount).toBe(0);
  });

  it('leaves the refund untouched when the caller sends none', async () => {
    const row = await resolve(undefined);
    expect(row.refundAmount).toBeUndefined();
  });

  it('still accepts a whole-rand refund unchanged', async () => {
    const row = await resolve(250);
    expect(row.refundAmount).toBe(250);
  });
});
