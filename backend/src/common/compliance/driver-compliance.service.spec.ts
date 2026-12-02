import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { DriverComplianceService } from './driver-compliance.service';

/**
 * The compliance *service* — the Prisma-backed half.
 *
 * The pure policy has its own exhaustive suite; what is tested here is the part
 * that touches the database and the operator workflow around it:
 *  - tenancy: a driver from another company is "not found", never compliant;
 *  - the evidence endpoint validates, writes only what was sent, requires a
 *    reason for a hold, clears the reason when a hold is lifted, and audits the
 *    before/after;
 *  - the fleet report says how much of the fleet is documented, because that is
 *    the number that decides when document enforcement can be switched on.
 */

type Row = Record<string, any>;

function makeHarness(overrides: { drivers?: Row[]; companyId?: string } = {}) {
  const drivers = overrides.drivers ?? [
    {
      id: 'drv-1', name: 'Sipho', companyId: 'co-1', isActive: true, status: 'AVAILABLE',
      // Dates in the FUTURE, not "in the future as of whenever this was written".
      // FAILED BEFORE: nextServiceDate was 2026-12-01, which was in the future for
      // every run up to 30 November 2026 and overdue from 1 December — so the
      // "compliant driver" fixture started blocking itself and four assertions
      // failed, with no code change involved. A fixture that asserts compliance
      // must be date-proof, or it turns into a calendar bomb.
      licenseExpiry: new Date('2099-01-01'), insuranceExpiry: new Date('2099-01-01'),
      backgroundCheckExpiry: new Date('2099-01-01'), nextServiceDate: new Date('2099-01-01'),
      currentKm: 100_000, nextServiceKm: 130_000, complianceHold: false, complianceHoldReason: null,
    },
    {
      id: 'drv-2', name: 'Thabo', companyId: 'co-1', isActive: true, status: 'AVAILABLE',
      licenseExpiry: null, insuranceExpiry: null, backgroundCheckExpiry: null,
      nextServiceDate: null, currentKm: 200_000, nextServiceKm: 100_000,
      complianceHold: true, complianceHoldReason: 'Crash investigation',
    },
  ];

  // ── Simulated RLS, in both its phases ──────────────────────────────────────
  // `drivers` carries FORCE ROW LEVEL SECURITY in the real schema. What the
  // policy does to a connection with no app.company_id set depends on the
  // phase, and modelling ONLY one of them is how a suite like this lies:
  //
  //   rls_strict off (Phase 1, today)  -> the policy steps aside, everything
  //                                       is visible. This is why the reads in
  //                                       this service work at all.
  //   rls_strict on  (Phase 2)         -> every row is refused outright.
  //
  // A simulation that always denied would be describing a database this
  // codebase does not run against yet, and would fail tests that are
  // currently correct. A simulation that never denies proves nothing about
  // whether the service will survive the switch. So both are modelled, and
  // `rlsStrict` is what the Phase 2 test below flips.
  //
  // `tenant` is null outside a context and set inside one.
  let tenant: string | null = null;
  let rlsStrict = false;
  const bareOps: string[] = [];
  const txOps: string[] = [];

  /** The row set visible to the current connection. */
  const visible = () => {
    if (tenant !== null) return drivers.filter((d) => d.companyId === tenant);
    return rlsStrict ? [] : drivers;
  };

  // Distinct bare vs tx clients over one backing row set + jest.fn spy so
  // mutants that revert `db`/`tx` calls back to `this.prisma` leave a
  // recorded trace in `bareOps` AND fail under `enableRlsStrict()`.
  const driverFindFirst = jest.fn(async ({ where }: any) => {
    const found = visible().find((d) => d.id === where.id && d.companyId === where.companyId);
    return found ? { ...found } : null;
  });
  const driverFindMany = jest.fn(async ({ where }: any) =>
    visible()
      .filter((d) => !where.companyId || d.companyId === where.companyId)
      .map((d) => ({ ...d })),
  );
  const driverUpdate = jest.fn(async ({ where, data }: any) => {
    const row = visible().find((d) => d.id === where.id);
    // P2025 is what Prisma raises for an UPDATE that matched nothing. Under
    // RLS that covers both "no such row" and "not your row", and the
    // difference is deliberately not observable.
    if (!row) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
    Object.assign(row, data);
    return { ...row };
  });
  const safetyAlertGroupBy = jest.fn(async (_args: Row) => [] as Row[]);

  const makeDriverClient = (sink: string[], activeBare: boolean) => ({
    findFirst: jest.fn(async (args: any) => {
      sink.push('driver.findFirst');
      if (activeBare && rlsStrict) return null;
      if (activeBare && tenant !== null) {
        const prev = tenant;
        tenant = null;
        try { return await driverFindFirst(args); } finally { tenant = prev; }
      }
      return driverFindFirst(args);
    }),
    findMany: jest.fn(async (args: any) => {
      sink.push('driver.findMany');
      if (activeBare && rlsStrict) return [];
      if (activeBare && tenant !== null) {
        const prev = tenant;
        tenant = null;
        try { return await driverFindMany(args); } finally { tenant = prev; }
      }
      return driverFindMany(args);
    }),
    update: jest.fn(async (args: any) => {
      sink.push('driver.update');
      if (activeBare && rlsStrict) {
        throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
      }
      if (activeBare && tenant !== null) {
        const prev = tenant;
        tenant = null;
        try { return await driverUpdate(args); } finally { tenant = prev; }
      }
      return driverUpdate(args);
    }),
  });

  // `safety_alerts` also carries FORCE ROW LEVEL SECURITY: under Phase 2
  // (`rls_strict = 'on'`) a bare query outside a tenant context cannot see any
  // alerts (or throws/returns empty, returning a false-clean 0 if queried on
  // `this.prisma`).
  const makeSafetyAlertClient = (sink: string[], activeBare: boolean) => ({
    groupBy: jest.fn(async (args: Row) => {
      sink.push('safetyAlert.groupBy');
      if (activeBare && (tenant === null ? rlsStrict : rlsStrict)) {
        // Under Phase 2 strict RLS, bare safety_alerts reads fail closed or
        // match zero rows. Returning [] hides an active alert under bare read.
        return [];
      }
      return safetyAlertGroupBy(args);
    }),
  });

  const txClient = {
    driver: makeDriverClient(txOps, false),
    safetyAlert: makeSafetyAlertClient(txOps, false),
  };

  const prisma: any = {
    // Mirrors PrismaService.withTenant: set app.company_id, run, unset.
    withTenant: jest.fn(async (companyId: string, fn: (tx: any) => Promise<unknown>) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      const previous = tenant;
      tenant = companyId;
      try {
        return await fn(txClient);
      } finally {
        tenant = previous;
      }
    }),
    // Mirrors PrismaService.scoped: join caller's tx when given, else open withTenant.
    scoped: jest.fn(async (companyId: string, txArg: any, fn: (db: any) => Promise<unknown>) => {
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
    driver: makeDriverClient(bareOps, true),
    safetyAlert: makeSafetyAlertClient(bareOps, true),
  };

  const audit = { record: jest.fn(async () => 'audit-1') };
  const svc = new DriverComplianceService(prisma as any, audit as any);
  return {
    svc, prisma, audit, drivers, tx: txClient,
    driverUpdate, safetyAlertGroupBy,
    bareOps, txOps,
    contexts: () => prisma.withTenant.mock.calls.map(([id]: [string]) => id),
    /** What `ALTER DATABASE flowops SET app.rls_strict = 'on'` will do. */
    enableRlsStrict: () => { rlsStrict = true; },
  };
}

describe('DriverComplianceService — tenancy', () => {
  it("reports another tenant's driver as not found, never as compliant", async () => {
    const { svc } = makeHarness();
    await expect(svc.snapshot('drv-1', 'co-2')).rejects.toThrow(NotFoundException);
  });

  it('assertDispatchable refuses a non-compliant driver with the blocker codes', async () => {
    const { svc } = makeHarness();
    await expect(svc.assertDispatchable('drv-2', 'co-1')).rejects.toThrow(ForbiddenException);
    await expect(svc.assertDispatchable('drv-2', 'co-1')).rejects.toThrow(/COMPLIANCE_HOLD/);
  });

  it('assertDispatchable lets a compliant driver through', async () => {
    const { svc } = makeHarness();
    await expect(svc.assertDispatchable('drv-1', 'co-1')).resolves.toMatchObject({ compliant: true });
  });
});

describe('DriverComplianceService.fleetReport', () => {
  it('summarises blocked drivers and document coverage across the fleet', async () => {
    const { svc } = makeHarness();
    const report = await svc.fleetReport('co-1');

    expect(report.summary).toMatchObject({
      drivers: 2,
      dispatchable: 1,
      blocked: 1,
      documented: 1,
      undocumented: 1,
      documentCoveragePercentage: 50,
    });
    expect(report.drivers.find((d) => d.driverId === 'drv-2')!.blockerCodes).toEqual(
      expect.arrayContaining(['COMPLIANCE_HOLD', 'SERVICE_KM_EXCEEDED']),
    );
    expect(report.drivers.find((d) => d.driverId === 'drv-2')!.unverifiedDocuments).toEqual([
      'licenseExpiry', 'insuranceExpiry', 'backgroundCheckExpiry',
    ]);
  });

  it('reports document coverage as null — not 0% — for an empty fleet', async () => {
    const { svc } = makeHarness({ drivers: [] });
    const report = await svc.fleetReport('co-1');
    expect(report.summary.documentCoveragePercentage).toBeNull();
    expect(report.readyToRequireDocuments).toBe(false);
  });

  it('says the fleet is ready for document enforcement only when every driver is documented', async () => {
    const { svc, drivers } = makeHarness();
    drivers[1].licenseExpiry = new Date('2099-01-01');
    drivers[1].insuranceExpiry = new Date('2099-01-01');
    drivers[1].backgroundCheckExpiry = new Date('2099-01-01');
    const report = await svc.fleetReport('co-1');
    expect(report.readyToRequireDocuments).toBe(true);
  });

  it('onlyProblems returns just the blocked drivers', async () => {
    const { svc } = makeHarness();
    const report = await svc.fleetReport('co-1', { onlyProblems: true });
    expect(report.drivers.map((d) => d.driverId)).toEqual(['drv-2']);
    // The summary still describes the whole fleet — a filtered list must not
    // silently look like a healthy fleet.
    expect(report.summary.drivers).toBe(2);
  });

  it("never returns another tenant's drivers", async () => {
    const { svc } = makeHarness({
      drivers: [
        { id: 'x', name: 'Other', companyId: 'co-9', isActive: true, status: 'AVAILABLE' },
      ],
    });
    const report = await svc.fleetReport('co-1');
    expect(report.summary.drivers).toBe(0);
  });
});

// ══════════════════════════════════════════════════════════════════════════════
// Phase 2 readiness
//
// `ALTER DATABASE flowops SET app.rls_strict = 'on'` is the whole point of the
// tenant contexts: on that day, every table with FORCE ROW LEVEL SECURITY
// starts refusing rows to any connection without app.company_id set. A service
// that proves ownership with a read and then writes by id alone is correct
// today and broken then — silently, in production, on a flag flip.
//
// These tests flip the flag in the double and assert the write still lands.
// They are the ones that fail if the context is ever taken back out.
// ══════════════════════════════════════════════════════════════════════════════
describe('DriverComplianceService — under Phase 2 (app.rls_strict = on)', () => {
  it('records compliance evidence inside the tenant context, not after one', async () => {
    // What this fix actually changed. The write used to go back to
    // `this.prisma` — a connection with no app.company_id — keyed on the id
    // alone, its only protection being the equality check in `snapshot`
    // several lines earlier. Now the write itself runs on the tenant's own
    // connection, so Postgres re-checks ownership at the moment it matters.
    const h = makeHarness();

    await h.svc.recordEvidence('drv-1', 'co-1', { licenseExpiry: '2028-06-30' });

    expect(h.contexts()).toContain('co-1');
    expect(h.drivers.find((d) => d.id === 'drv-1')!.licenseExpiry).toEqual(new Date('2028-06-30'));
  });

  it('the write is what makes the difference, not the preceding read', async () => {
    // Enable strict RLS and reach the write directly, bypassing the read.
    // With the context, the tenant's own driver is updatable; without it,
    // every row is invisible and the UPDATE matches nothing.
    const h = makeHarness();
    h.enableRlsStrict();

    await expect(
      h.prisma.withTenant('co-1', (tx: any) => tx.driver.update({
        where: { id: 'drv-1' }, data: { currentKm: 42 },
      })),
    ).resolves.toMatchObject({ id: 'drv-1', currentKm: 42 });

    // The same statement on the bare client is refused outright — which is
    // exactly what the service used to do.
    await expect(
      h.prisma.driver.update({ where: { id: 'drv-1' }, data: { currentKm: 43 } }),
    ).rejects.toMatchObject({ code: 'P2025' });
  });

  it("still cannot reach another tenant's driver, and now the database says so too", async () => {
    // The belt-and-braces version. Before, the only thing stopping this was
    // the equality check in `snapshot`. With the context the UPDATE is denied
    // as well, so removing the check would not reopen it.
    const h = makeHarness({ drivers: [
      { id: 'drv-1', name: 'Sipho', companyId: 'co-1', isActive: true, status: 'AVAILABLE',
        licenseExpiry: null, insuranceExpiry: null, backgroundCheckExpiry: null, nextServiceDate: null,
        currentKm: 1, nextServiceKm: 2, complianceHold: false, complianceHoldReason: null },
    ] });
    h.enableRlsStrict();

    await expect(h.svc.recordEvidence('drv-1', 'co-2', { licenseExpiry: '2028-06-30' }))
      .rejects.toThrow(/not found/i);
  });

  it('snapshot, evaluate, assertDispatchable, and fleetReport survive Phase 2 with zero bare ops', async () => {
    const h = makeHarness();
    h.enableRlsStrict();
    h.safetyAlertGroupBy.mockImplementation(async ({ where }: any) =>
      where.driverId.in.includes('drv-1') ? [] : [],
    );

    const snap = await h.svc.snapshot('drv-1', 'co-1');
    expect(snap.driverId).toBe('drv-1');

    const evalRes = await h.svc.evaluate('drv-1', 'co-1');
    expect(evalRes.compliant).toBe(true);

    await expect(h.svc.assertDispatchable('drv-1', 'co-1')).resolves.toMatchObject({ compliant: true });

    const fleet = await h.svc.fleetReport('co-1');
    expect(fleet.summary.drivers).toBe(2);
    expect(fleet.drivers.find((d) => d.driverId === 'drv-1')!.dispatchable).toBe(true);

    // Every driver and safety-alert read ran inside the tenant context — a
    // bare safety-alert query would drop unresolved CRITICAL alerts silently
    // under Phase 2.
    expect(h.bareOps).toEqual([]);
    expect(h.txOps).toContain('driver.findFirst');
    expect(h.txOps).toContain('driver.findMany');
    expect(h.txOps).toContain('safetyAlert.groupBy');
  });

  it('snapshot, evaluate, and assertDispatchable reuse a caller tx via scoped() without nesting withTenant', async () => {
    const h = makeHarness();
    h.enableRlsStrict();
    // Simulate a driver inside an already-open caller transaction.
    const externalTx: any = {
      driver: {
        findFirst: jest.fn(async () => ({ ...h.drivers[0] })),
      },
      safetyAlert: {
        groupBy: jest.fn(async () => [{ driverId: 'drv-1', _count: { _all: 1 } }]),
      },
    };

    const snap = await h.svc.snapshot('drv-1', 'co-1', externalTx);
    expect(snap.criticalSafetyAlerts).toBe(1);

    const evaluated = await h.svc.evaluate('drv-1', 'co-1', {}, externalTx);
    expect(evaluated.compliant).toBe(false);
    expect(evaluated.blockers.map((b) => b.code)).toContain('CRITICAL_SAFETY_ALERT');

    await expect(h.svc.assertDispatchable('drv-1', 'co-1', {}, externalTx)).rejects.toThrow(
      /CRITICAL_SAFETY_ALERT/,
    );

    // No new tenant transaction opened; all queries ran against the caller tx.
    expect(h.prisma.withTenant).not.toHaveBeenCalled();
    expect(h.bareOps).toEqual([]);
    expect(externalTx.driver.findFirst).toHaveBeenCalledTimes(3);
    expect(externalTx.safetyAlert.groupBy).toHaveBeenCalledTimes(3);
  });

  it('recordEvidence reads before, updates, and re-reads after inside ONE tenant context', async () => {
    const h = makeHarness();
    h.enableRlsStrict();

    await h.svc.recordEvidence('drv-1', 'co-1', { licenseExpiry: '2028-06-30' });

    expect(h.prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(h.bareOps).toEqual([]);
    expect(h.txOps).toContain('driver.update');
  });
});

describe('DriverComplianceService.recordEvidence', () => {
  it('writes only the fields that were sent', async () => {
    const { svc, driverUpdate } = makeHarness();
    await svc.recordEvidence('drv-1', 'co-1', { licenseExpiry: '2028-06-30' });
    expect(driverUpdate).toHaveBeenCalledTimes(1);
    const data = driverUpdate.mock.calls[0][0].data;
    expect(Object.keys(data)).toEqual(['licenseExpiry']);
  });

  it('audits the change with before/after values', async () => {
    const { svc, audit } = makeHarness();
    await svc.recordEvidence(
      'drv-1', 'co-1',
      { insuranceExpiry: '2028-01-15' },
      { id: 'u-1', email: 'ops@co.za', role: 'MANAGER' },
    );
    const entry = (audit.record as jest.Mock).mock.calls[0][0];
    expect(entry).toMatchObject({
      action: 'driver.compliance_evidence_updated',
      targetType: 'driver',
      targetId: 'drv-1',
      metadata: expect.objectContaining({
        companyId: 'co-1',
        actorRole: 'MANAGER',
        changes: { insuranceExpiry: { from: expect.anything(), to: expect.any(Date) } },
      }),
    });
  });

  it('rejects an unparseable date instead of storing it', async () => {
    const { svc, driverUpdate } = makeHarness();
    await expect(
      svc.recordEvidence('drv-1', 'co-1', { licenseExpiry: 'not-a-date' }),
    ).rejects.toThrow(BadRequestException);
    expect(driverUpdate).not.toHaveBeenCalled();
  });

  it('an explicit null clears a document (and the policy then reports it unverified)', async () => {
    const { svc, driverUpdate } = makeHarness();
    const result = await svc.recordEvidence('drv-1', 'co-1', { licenseExpiry: null });
    expect(driverUpdate.mock.calls[0][0].data.licenseExpiry).toBeNull();
    expect(result.compliance.unverifiedDocuments).toContain('licenseExpiry');
  });

  it('requires a reason before placing a hold (including blank whitespace reasons)', async () => {
    const { svc, driverUpdate } = makeHarness();
    await expect(
      svc.recordEvidence('drv-1', 'co-1', { complianceHold: true }),
    ).rejects.toThrow(/requires a reason/);
    await expect(
      svc.recordEvidence('drv-1', 'co-1', { complianceHold: true, complianceHoldReason: '   ' }),
    ).rejects.toThrow(/requires a reason/);
    await expect(
      svc.recordEvidence('drv-2', 'co-1', { complianceHoldReason: '' }),
    ).rejects.toThrow(/requires a reason/);
    expect(driverUpdate).not.toHaveBeenCalled();
  });

  it('accepts a hold with a reason and surfaces the block immediately', async () => {
    const { svc } = makeHarness();
    const result = await svc.recordEvidence('drv-1', 'co-1', {
      complianceHold: true,
      complianceHoldReason: 'Unpaid COD',
    });
    expect(result.compliance.compliant).toBe(false);
    expect(result.compliance.blockers.map((b) => b.code)).toContain('COMPLIANCE_HOLD');
    expect(result.compliance.blockers[0].message).toContain('Unpaid COD');
  });

  it('lifting a hold clears the stale reason so the driver card is not misleading', async () => {
    const { svc } = makeHarness();
    const result = await svc.recordEvidence('drv-2', 'co-1', { complianceHold: false });
    expect(result.changed).toEqual(expect.arrayContaining(['complianceHold', 'complianceHoldReason']));
    expect(result.compliance.blockers.map((b) => b.code)).not.toContain('COMPLIANCE_HOLD');
  });

  it('rejects an empty patch rather than issuing a pointless write', async () => {
    const { svc, driverUpdate, prisma } = makeHarness();
    await expect(svc.recordEvidence('drv-1', 'co-1', {})).rejects.toThrow(BadRequestException);
    expect(driverUpdate).not.toHaveBeenCalled();
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('rejects a negative odometer reading', async () => {
    const { svc } = makeHarness();
    await expect(
      svc.recordEvidence('drv-1', 'co-1', { currentKm: -5 }),
    ).rejects.toThrow(BadRequestException);
  });

  it("is tenant-scoped: evidence cannot be recorded for another company's driver", async () => {
    const { svc, driverUpdate } = makeHarness();
    await expect(
      svc.recordEvidence('drv-1', 'co-2', { licenseExpiry: '2028-01-01' }),
    ).rejects.toThrow(NotFoundException);
    expect(driverUpdate).not.toHaveBeenCalled();
  });
});

describe('DriverComplianceService.policy', () => {
  it('reports the active switches so the UI can show how strict the account is', () => {
    const { svc } = makeHarness();
    expect(svc.policy()).toMatchObject({ requireDocuments: false, warningWindowDays: 14, availableStatuses: ['AVAILABLE'] });
  });

  it('reflects DRIVER_REQUIRE_DOCUMENTS when it is switched on', () => {
    const previous = process.env.DRIVER_REQUIRE_DOCUMENTS;
    process.env.DRIVER_REQUIRE_DOCUMENTS = 'true';
    try {
      const { svc } = makeHarness();
      expect(svc.policy().requireDocuments).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.DRIVER_REQUIRE_DOCUMENTS;
      else process.env.DRIVER_REQUIRE_DOCUMENTS = previous;
    }
  });
});

describe('DriverComplianceService — the safety-alert count is evidence, not a default', () => {
  /**
   * A driver with an unresolved CRITICAL alert must not be dispatched, and a
   * check that could not run must not be reported as a clean record. The old
   * code caught the error and left the count at 0 — a failed query *certified*
   * the driver.
   */
  it('blocks a driver with unresolved critical alerts', async () => {
    const { svc, safetyAlertGroupBy } = makeHarness();
    safetyAlertGroupBy.mockResolvedValueOnce([
      { driverId: 'drv-1', _count: { _all: 2 } },
    ]);

    const report = await svc.fleetReport('co-1');
    const row = report.drivers.find((d) => d.driverId === 'drv-1')!;
    expect(row.blockerCodes).toContain('CRITICAL_SAFETY_ALERT');
    expect(row.dispatchable).toBe(false);
  });

  it('counts alerts for the whole page in one query, not per driver', async () => {
    const { svc, safetyAlertGroupBy } = makeHarness();
    await svc.fleetReport('co-1');
    expect(safetyAlertGroupBy).toHaveBeenCalledTimes(1);
    expect(safetyAlertGroupBy.mock.calls[0][0].where.driverId.in).toEqual(['drv-1', 'drv-2']);
  });

  it('treats an unreadable safety check as blocking, not as a clear record', async () => {
    const { svc, safetyAlertGroupBy } = makeHarness();
    safetyAlertGroupBy.mockRejectedValueOnce(new Error('relation does not exist'));

    const report = await svc.fleetReport('co-1');
    expect(report.drivers.every((d) => d.blockerCodes.includes('SAFETY_ALERT_CHECK_UNAVAILABLE'))).toBe(true);
    expect(report.summary.dispatchable).toBe(0);
  });

  it('reports the count as unknown — not zero — on the single-driver snapshot', async () => {
    const { svc, safetyAlertGroupBy } = makeHarness();
    // Persistent: both the snapshot read and the evaluate read must fail, which
    // is the state the operator is actually in when the relation is missing.
    safetyAlertGroupBy.mockRejectedValue(new Error('timeout'));

    const snapshot = await svc.snapshot('drv-1', 'co-1');
    expect(snapshot.criticalSafetyAlerts).toBeNull();
    const compliance = await svc.evaluate('drv-1', 'co-1');
    expect(compliance.dispatchable).toBe(false);
    expect(compliance.blockers.map((b) => b.code)).toContain('SAFETY_ALERT_CHECK_UNAVAILABLE');
  });

  it('wraps criticalAlertCounts in a PostgreSQL SAVEPOINT so a SQL failure does not abort caller tx (25P02)', async () => {
    const { svc, tx, safetyAlertGroupBy, driverUpdate } = makeHarness();
    const rawSql: string[] = [];
    let aborted = false;
    (tx as any).$executeRawUnsafe = jest.fn(async (sql: string) => {
      rawSql.push(sql);
      if (sql.startsWith('ROLLBACK TO SAVEPOINT')) aborted = false;
      return 0;
    });
    // Simulate Postgres aborting the transaction if a query fails without SAVEPOINT:
    safetyAlertGroupBy
      .mockImplementationOnce(async () => {
        aborted = true;
        throw new Error('canceling statement due to statement timeout');
      })
      .mockResolvedValueOnce([{ driverId: 'drv-1', _count: { _all: 1 } }]);
    const origUpdate = tx.driver.update;
    tx.driver.update = jest.fn(async (args: any) => {
      if (aborted) throw new Error('25P02: current transaction is aborted');
      return origUpdate(args);
    });

    const out = await svc.recordEvidence('drv-1', 'co-1', { licenseExpiry: '2028-06-30' });

    expect(driverUpdate).toHaveBeenCalledTimes(1);
    expect(out.compliance.compliant).toBe(false);
    expect(out.compliance.blockers.map((b) => b.code)).toContain('CRITICAL_SAFETY_ALERT');
    expect(rawSql).toEqual([
      'SAVEPOINT flowops_compliance_alerts',
      'ROLLBACK TO SAVEPOINT flowops_compliance_alerts',
      'RELEASE SAVEPOINT flowops_compliance_alerts',
      'SAVEPOINT flowops_compliance_alerts',
      'RELEASE SAVEPOINT flowops_compliance_alerts',
    ]);
  });

  it('rejects whitespace-only driverId or companyId with NotFoundException instead of 500 assertCompanyId', async () => {
    const { svc, prisma } = makeHarness();
    await expect(svc.snapshot('drv-1', '   ')).rejects.toThrow(NotFoundException);
    await expect(svc.snapshot('   ', 'co-1')).rejects.toThrow(NotFoundException);
    await expect(svc.recordEvidence('drv-1', '   ', { licenseExpiry: '2028-06-30' })).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });
});
