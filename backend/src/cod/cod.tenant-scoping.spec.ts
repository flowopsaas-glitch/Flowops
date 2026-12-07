import { CodService } from './cod.service';
import { CodSettlementService } from './cod-settlement.service';
import { CodGuardianService } from './cod-guardian.service';

/**
 * COD — tenant-context scoping.
 *
 * The doubles already in this directory resolve `tx.<model>` and
 * `prisma.<model>` to the SAME jest.fn, by design: `delegatingTxClient` exists
 * so that per-test overrides keep working after a service is converted. That
 * is the right call for those specs and it means none of them can tell a
 * scoped read from an unscoped one — a regression back to `this.prisma.*`
 * passes every test in this directory.
 *
 * So this file uses two views and one recorder. `finished` collects, per
 * context, the statements that ran inside it; `leaked` catches a client call
 * made while a context is open; `unscoped` catches a client call with none
 * open. All three are asserted, because a recorder that missed the last case
 * logs nothing for a service with no scoping at all and stays green.
 *
 * What is being protected is not style. Under RLS Phase 2 the guard's second
 * branch is false, so an unscoped read returns NO rows: these methods would
 * quietly start reporting zero cash, zero risk and zero discrepancies rather
 * than failing.
 */

const COMPANY = 'co-1';

type Impl = (...args: any[]) => any;

function makeTwoView(over: { impls?: Record<string, Record<string, Impl>> } = {}) {
  const finished: string[][] = [];
  const unscoped: string[] = [];
  const leaked: string[] = [];
  let current: string[] | null = null;

  const defaults: Record<string, Record<string, Impl>> = {
    waybill: {
      aggregate: async () => ({ _sum: { codAmount: 0 }, _count: { id: 0 } }),
      findMany: async () => [],
      findFirst: async () => null,
      updateMany: async () => ({ count: 0 }),
    },
    codTransaction: {
      aggregate: async () => ({ _sum: { amount: 0 }, _count: { _all: 0 } }),
      count: async () => 0,
      findMany: async () => [],
      findFirst: async () => null,
      groupBy: async () => [],
      create: async () => ({ id: 'ct-1' }),
    },
    driverWallet: {
      count: async () => 0,
      findMany: async () => [],
      findUnique: async () => null,
      updateMany: async () => ({ count: 0 }),
    },
    shipment: { findMany: async () => [] },
    driver: { findFirst: async () => null },
    // `company` is the tenant itself, not a tenant table — RLS does not apply
    // to it and it is read before there is anything to scope against. It is
    // here so the double answers it; it is deliberately NOT asserted on.
    company: { findUnique: async () => ({ name: 'Acme', brandName: 'Acme' }) },
  };

  const impls: Record<string, Record<string, Impl>> = {};
  for (const model of new Set([...Object.keys(defaults), ...Object.keys(over.impls ?? {})])) {
    impls[model] = { ...defaults[model], ...(over.impls?.[model] ?? {}) };
  }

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
    // Required by the double-parity guard, and required for the reason it
    // exists: a service that adopts `scoped` must not hit "not a function".
    scoped: jest.fn(async (companyId: string, existing: any, fn: any) => {
      if (existing) return fn(existing);
      return prisma.withTenant(companyId, fn);
    }),
    $transaction: jest.fn(async (fn: any) => fn(tx)),
    __finished: finished,
    __unscoped: unscoped,
    __leaked: leaked,
  };
  return prisma;
}

const expectFullyScoped = (prisma: any) => {
  expect(prisma.__leaked).toEqual([]);
  expect(prisma.__unscoped).toEqual([]);
  expect(prisma.__finished.length).toBeGreaterThan(0);
};

const buildCod = (prisma: any) =>
  new CodService(
    prisma,
    { notifyWaybillStatus: jest.fn() } as any,
    { emitShipmentUpdate: jest.fn() } as any,
    new CodSettlementService(prisma),
  );

describe('CodService — the cash position is read as one snapshot', () => {
  it('getSummary takes all four figures in ONE context', async () => {
    // Arithmetic, not tidiness. `collected` less `settled` is what the company
    // is owed, and `driversHolding` is how many wallets carry it. Across four
    // connections a settlement landing between the second and third aggregate
    // is counted as neither collected nor settled, and the two headings stop
    // adding up.
    const prisma = makeTwoView();
    await buildCod(prisma).getSummary(COMPANY);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toHaveLength(1);
    expect(prisma.__finished[0].sort()).toEqual(
      [
        'waybill.aggregate',
        'codTransaction.aggregate',
        'codTransaction.aggregate',
        'driverWallet.count',
      ].sort(),
    );
  });

  it('lists outstanding waybills inside the tenant context', async () => {
    const prisma = makeTwoView();
    await buildCod(prisma).getOutstandingWaybills(COMPANY);

    expectFullyScoped(prisma);
    expect(prisma.__finished).toEqual([['waybill.findMany']]);
  });

  it('checkGeofence reads candidates in ONE context and claims each parcel in its own', async () => {
    // Two different decisions in one method, and getting either wrong is a
    // real bug. The candidate list must be a single snapshot or two parcels on
    // overlapping geofences are judged against different moments. The writes
    // must NOT share that transaction: the loop sends a customer notification
    // per parcel, and one transaction held open across outbound network calls
    // is how a hot endpoint runs out of connections.
    const prisma = makeTwoView({
      impls: {
        shipment: {
          findMany: async () => [
            {
              waybill: {
                id: 'wb-1', trackingNumber: 'FO-1', status: 'IN_TRANSIT',
                companyId: COMPANY, recipientName: 'A', recipientEmail: 'a@b.co',
                recipientLat: -26.2041, recipientLng: 28.0473,
              },
            },
          ],
        },
        waybill: {
          updateMany: async () => ({ count: 1 }),
        },
      },
    });

    const res = await buildCod(prisma).checkGeofence('drv-1', COMPANY, -26.2041, 28.0473);

    expect(res.triggered).toContain('FO-1');
    expectFullyScoped(prisma);
    // One context for the read, then one per claim.
    expect(prisma.__finished).toEqual([['shipment.findMany'], ['waybill.updateMany']]);
  });

  it('checkGeofence opens no context at all when nothing is in range', async () => {
    // Nothing to claim, nothing to write — and no transaction held for a
    // driver ping that advances nothing.
    const prisma = makeTwoView({
      impls: {
        shipment: {
          findMany: async () => [
            {
              waybill: {
                id: 'wb-1', trackingNumber: 'FO-1', status: 'IN_TRANSIT',
                companyId: COMPANY, recipientName: 'A', recipientEmail: 'a@b.co',
                recipientLat: 0, recipientLng: 0, // nowhere near Johannesburg
              },
            },
          ],
        },
      },
    });

    const res = await buildCod(prisma).checkGeofence('drv-1', COMPANY, -26.2041, 28.0473);
    expect(res.triggered).toEqual([]);
    expect(prisma.__finished).toEqual([['shipment.findMany']]);
  });
});

describe('CodSettlementService — reconciliation reads both sides in one snapshot', () => {
  it('verifyConsistency reads the waybill and its ledger rows in ONE context', async () => {
    // The whole point of this method is whether the two agree. A collection
    // landing between the reads makes a consistent waybill report as missing
    // money — and a reconciliation check that cries wolf is worse than none,
    // because it is the thing an auditor stops trusting.
    const prisma = makeTwoView({
      impls: {
        waybill: {
          findFirst: async () => ({
            id: 'wb-1', companyId: COMPANY, codCollected: true,
            codAmount: 250, codCollectedAmount: 250,
            shipments: [{ driverId: 'drv-1' }],
          }),
        },
        codTransaction: {
          findMany: async () => [{ id: 'ct-1', amount: 250 }],
        },
      },
    });

    await expect(
      new CodSettlementService(prisma).verifyConsistency('wb-1', COMPANY),
    ).resolves.toMatchObject({ consistent: true });

    expectFullyScoped(prisma);
    expect(prisma.__finished).toHaveLength(1);
    expect(prisma.__finished[0].sort()).toEqual(
      ['waybill.findFirst', 'codTransaction.findMany'].sort(),
    );
  });

  it('still reads the ledger when the waybill is not yet collected', async () => {
    // The early return happens AFTER both reads, deliberately: sharing the
    // snapshot only means something if both queries actually run. This is the
    // test that would fail if someone "optimised" the collection read back
    // behind the early return.
    const prisma = makeTwoView({
      impls: {
        waybill: {
          findFirst: async () => ({ id: 'wb-1', companyId: COMPANY, codCollected: false }),
        },
      },
    });

    await new CodSettlementService(prisma).verifyConsistency('wb-1', COMPANY);

    expectFullyScoped(prisma);
    expect(prisma.__finished[0].sort()).toEqual(
      ['waybill.findFirst', 'codTransaction.findMany'].sort(),
    );
  });
});

describe('CodGuardianService — each comparison reads both of its sides together', () => {
  const buildGuardian = (prisma: any) =>
    new CodGuardianService(
      prisma,
      { get: jest.fn(() => '5000') } as any,
      { run: jest.fn() } as any,
      prisma as any,
    );

  const GUARDIAN_IMPLS = {
    driverWallet: {
      findMany: async () => [
        {
          id: 'wal-1', balance: 6000, lastSettledAt: new Date('2026-01-01T00:00:00Z'),
          driver: { id: 'drv-1', name: 'Sipho', phone: '082', status: 'ONLINE' },
        },
      ],
    },
    codTransaction: {
      aggregate: async () => ({ _sum: { amount: 100 }, _count: { _all: 2 } }),
      count: async () => 0,
      // detectDiscrepancies check 1: no transactions at all, so every
      // collected waybill is reported missing one.
      findMany: async ({ where }: any = {}) =>
        where?.type === 'SETTLEMENT'
          ? [
              { walletId: 'wal-1', createdAt: new Date('2026-11-10T12:00:00Z') },
              { walletId: 'wal-1', createdAt: new Date('2026-11-11T12:00:00Z') },
            ]
          : [],
      findFirst: async () => ({ createdAt: new Date('2026-11-09T12:00:00Z') }),
      groupBy: async () => [],
    },
    waybill: {
      findMany: async () => [{ id: 'wb-1', trackingNumber: 'FO-1', codAmount: 250, codCollectedAt: new Date() }],
    },
  };

  it('runs the whole cash report without touching the plain client', async () => {
    const prisma = makeTwoView({ impls: GUARDIAN_IMPLS });
    await buildGuardian(prisma).generateCashPosition(COMPANY);

    // Nothing leaked to the client. Under RLS Phase 2 an unscoped read returns
    // no rows, so this report would quietly start saying there is no cash, no
    // risk and nothing wrong.
    expect(prisma.__leaked).toEqual([]);

    // No read is allowed outside a context. The tenant row used to be the one
    // exception, on the reasoning that RLS does not apply to the tenant itself.
    // The company read now runs inside withTenant like every other read in this
    // report, so it is already covered when a companies policy (id = the tenant)
    // is added. Until that policy exists the row is not protected at the database.
    expect(prisma.__unscoped).toEqual([]);
  });

  it('reads the report header — wallets and both ledger movements — in ONE context', async () => {
    // cashOnRoad is summed from the wallets; cashDepositedToday is an
    // aggregate over the same ledger. A settlement committed between them is
    // counted in neither, so the cash left the driver and never arrived.
    const prisma = makeTwoView({ impls: GUARDIAN_IMPLS });
    await buildGuardian(prisma).generateCashPosition(COMPANY);

    const header = prisma.__finished.find((c: string[]) => c.includes('driverWallet.findMany'));
    expect(header).toBeDefined();
    expect(header.filter((s: string) => s === 'codTransaction.aggregate')).toHaveLength(2);
  });

  it('reads a driver’s collections and settlements in ONE context', async () => {
    // The risk factor is a statement about their relationship — "N collections
    // this week and no settlements". Read apart, a driver who settled five
    // minutes ago looks like one who has not settled all week, which is the
    // difference between a nudge and a wallet lock.
    const prisma = makeTwoView({ impls: GUARDIAN_IMPLS });
    await buildGuardian(prisma).generateCashPosition(COMPANY);

    const scoring = prisma.__finished.filter((c: string[]) => c.includes('codTransaction.count'));
    expect(scoring).toHaveLength(1); // one driver holding cash
    expect(scoring[0]).toHaveLength(2); // both counts, together
  });

  it('reads the waybills and their ledger rows in ONE context', async () => {
    // This is the MISSING_TRANSACTION check. The two must agree; a collection
    // landing between them invents a discrepancy.
    const prisma = makeTwoView({ impls: GUARDIAN_IMPLS });
    await buildGuardian(prisma).generateCashPosition(COMPANY);

    const check1 = prisma.__finished.find((c: string[]) => c.includes('waybill.findMany'));
    expect(check1).toBeDefined();
    expect(check1).toContain('codTransaction.findMany');
  });

  it('reads both wallet ledger totals in ONE context', async () => {
    // expectedBalance is collections minus settlements, compared against the
    // wallet balance — three reads that have to describe the same instant.
    const prisma = makeTwoView({ impls: GUARDIAN_IMPLS });
    await buildGuardian(prisma).generateCashPosition(COMPANY);

    const check2 = prisma.__finished.find((c: string[]) => c.includes('codTransaction.groupBy'));
    expect(check2).toBeDefined();
    expect(check2.filter((s: string) => s === 'codTransaction.groupBy')).toHaveLength(2);
  });

  it('measures cash velocity in ONE transaction, not one per settlement', async () => {
    // Each iteration asks "what was the last collection before THIS
    // settlement", which is only meaningful against the ledger as it was when
    // the list was read. It is also 1 connection instead of up to 21.
    const prisma = makeTwoView({ impls: GUARDIAN_IMPLS });
    await buildGuardian(prisma).generateCashPosition(COMPANY);

    const velocity = prisma.__finished.filter((c: string[]) =>
      c.includes('codTransaction.findMany') || c.includes('codTransaction.findFirst'),
    );
    // One context holding the list AND every per-settlement lookup.
    const combined = velocity.find(
      (c: string[]) =>
        c.includes('codTransaction.findMany') && c.includes('codTransaction.findFirst'),
    );
    expect(combined).toBeDefined();
    expect(combined.filter((s: string) => s === 'codTransaction.findFirst')).toHaveLength(2);
  });
});
