/**
 * Timetable imports and the rows they contain.
 *
 * Two populations share these tables, and the interesting behaviour is the
 * seam between them:
 *
 *   - a TENANT import carries that tenant's companyId and is theirs alone;
 *   - a SHARED import is published by the owner surface for every entitled
 *     tenant to read, and carries companyId NULL.
 *
 * Under `app_tenant_guard` — the strict clause — a NULL row matches nothing the
 * moment a tenant is set: `NULL = 'co-1'` is NULL, not TRUE. That is why these
 * reads sat outside a context at all, and why they could not simply be wrapped.
 * These tables now sit on `app_tenant_guard_shared`, and the guard below models
 * that: NULL rows stay reachable with no context, another tenant's rows never
 * are. See 20261118090000_rail_schedule_shared_rows.
 *
 * Prisma is an in-memory fake (backend/test/support) with simulated RLS.
 */
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { FakeTable } from '../../test/support/in-memory-db';
import { guardTables } from '../../test/support/tenant-guard';
import { RailTimetableService } from './rail-timetable.service';

const TENANT = 'tenant-1';
const OTHER = 'tenant-2';

const makeRow = () => [
  'BELLVILLE', '1417', '1', 'CAPE', 'BELLVILLE', '', '03:15:00', '', '',
  '', 'WOLSELEY', '03:15:00', '05:55:30', '3', 'YYYYYYY',
  'LIGHTAIRBRAKE/CONTAINER TRN', '02:40:00', '0', '0',
].join('\t');

const file = (name = 'rail.tsv') => ({
  originalname: name,
  mimetype: 'text/tab-separated-values',
  buffer: Buffer.from(makeRow(), 'utf8'),
});

function make(opts: { entitled?: boolean } = {}) {
  const imports = new FakeTable('imp');
  const rows = new FakeTable('row');

  // Both tables are on the SHARED policy, so the guard models that: with no
  // tenant context only the companyId-NULL rows are reachable, rather than
  // nothing at all.
  const g = guardTables(
    { railScheduleImport: imports as any, railScheduleRow: rows as any },
    undefined,
    ['railScheduleImport', 'railScheduleRow'],
  );

  // Rollback, modelled. The service's central claim is that an import is
  // atomic — a file that fails to parse must leave nothing behind — and a
  // double that keeps whatever was written before the throw cannot tell the
  // difference between atomic and not. Both context-opening primitives restore
  // the tables if the callback rejects, the way $transaction does.
  const snapshot = () => ({
    imp: imports.rows.map((r: any) => ({ ...r })),
    row: rows.rows.map((r: any) => ({ ...r })),
  });
  const restore = (s: ReturnType<typeof snapshot>) => {
    imports.rows.length = 0;
    imports.rows.push(...s.imp);
    rows.rows.length = 0;
    rows.rows.push(...s.row);
  };
  const transactional = <A extends unknown[]>(
    open: (...a: A) => Promise<unknown>,
  ) => async (...args: A) => {
    const before = snapshot();
    try {
      return await open(...args);
    } catch (error) {
      restore(before);
      throw error;
    }
  };

  const prisma: Record<string, any> = {
    withTenant: transactional(g.withTenant as any),
    /** Mirrors `PrismaService.scoped`: join a caller's tx, else open one. */
    scoped: g.scoped,
    /**
     * The platform path. There is no tenant to establish, so no context is
     * opened — the shared policy is what makes these rows reachable, not a
     * bypass. It is a distinct primitive from `withTenant` on purpose: a
     * service that reaches for the wrong one shows up as `tenants` staying
     * empty (or as an op the guard refuses), not as a passing test.
     */
    $transaction: jest.fn(transactional(async (fn: (db: unknown) => unknown) => fn(g.guarded)) as any),
    railScheduleImport: g.guarded.railScheduleImport,
    railScheduleRow: g.guarded.railScheduleRow,
  };

  const billing = { hasFeature: jest.fn().mockResolvedValue(opts.entitled ?? true) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const svc = new RailTimetableService(prisma as any, billing as any, audit as any);
  return { svc, imports, rows, prisma, billing, audit, tenants: g.tenants, ops: g.ops };
}

const seedImport = (imports: FakeTable, over: Record<string, unknown> = {}) =>
  imports.seed({
    id: 'import-1', companyId: TENANT, scopeKey: TENANT, sourceName: 'rail.tsv',
    sourceHash: 'hash-1', rowCount: 1, importedBy: 'user-1', importedAt: new Date('2026-01-01'),
    ...over,
  } as any);

const seedRow = (rows: FakeTable, over: Record<string, unknown> = {}) =>
  rows.seed({
    id: 'row-1', importId: 'import-1', companyId: TENANT, sourceRow: 1,
    train: '1417', origin: 'BELLVILLE', corridor: 'CAPE', station: 'BELLVILLE',
    destination: 'WOLSELEY', ...over,
  } as any);

describe('RailTimetableService tenant import', () => {
  it('imports inside the tenant context and audits the tenant actor', async () => {
    const { svc, imports, rows, tenants, audit } = make();

    const result = await svc.importFile(TENANT, 'user-1', file());

    expect(tenants).toEqual([TENANT]);
    expect(imports.rows).toHaveLength(1);
    expect(imports.rows[0]).toMatchObject({ companyId: TENANT, scopeKey: TENANT, sourceName: 'rail.tsv' });
    // Rows inherit the import's tenant, not the caller's word for it.
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ companyId: TENANT, importId: result.id });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'rail.timetable.imported',
      actorType: 'tenant',
      metadata: expect.objectContaining({ companyId: TENANT, scopeKey: TENANT }),
    }));
  });

  it('refuses a tenant with no rail entitlement', async () => {
    const { svc, tenants } = make({ entitled: false });
    await expect(svc.importFile(TENANT, 'user-1', file())).rejects.toBeInstanceOf(ForbiddenException);
    expect(tenants).toEqual([]);
  });

  it('rejects a duplicate import of the same file by the same tenant', async () => {
    const { svc, imports } = make();
    seedImport(imports, { sourceHash: 'dup-hash' });
    // The service hashes the buffer; seed the import under that hash by
    // importing once, then repeating.
    await svc.importFile(TENANT, 'user-1', file('first.tsv'));
    await expect(svc.importFile(TENANT, 'user-1', file('first.tsv')))
      .rejects.toBeInstanceOf(ConflictException);
    expect(imports.rows.filter((r: any) => r.sourceName === 'first.tsv')).toHaveLength(1);
  });

  it("is not blocked by another tenant's import of the same file", async () => {
    // companyId is part of the dedupe key, so tenant B publishing the same
    // timetable cannot stop tenant A importing it — and cannot collide with it.
    const { svc, imports } = make();
    seedImport(imports, { id: 'theirs', companyId: OTHER, scopeKey: OTHER, sourceName: 'rail.tsv' });

    await svc.importFile(TENANT, 'user-1', file());

    expect(imports.rows).toHaveLength(2);
    expect(imports.rows.filter((r: any) => r.companyId === TENANT)).toHaveLength(1);
  });

  it('writes nothing when the file fails to parse', async () => {
    const { svc, imports, rows, audit } = make();
    await expect(svc.importFile(TENANT, 'user-1', {
      originalname: 'rail.tsv', mimetype: 'text/tab-separated-values', buffer: Buffer.from('one\ttwo'),
    })).rejects.toThrow();
    expect(rows.rows).toHaveLength(0);
    expect(audit.record).not.toHaveBeenCalled();
    // The import row is created inside the transaction that then fails, so no
    // orphaned import is left behind.
    expect(imports.rows).toHaveLength(0);
  });

  it('rejects a non-text MIME type before touching the database', async () => {
    const { svc, prisma, tenants } = make();
    await expect(svc.importFile(TENANT, 'user-1', {
      originalname: 'rail.tsv', mimetype: 'application/pdf', buffer: Buffer.from(makeRow(), 'utf8'),
    })).rejects.toThrow();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tenants).toEqual([]);
  });
});

describe('RailTimetableService shared (owner) import', () => {
  it('publishes a shared timetable without opening a tenant context', async () => {
    // The bug this pins: the owner path passed a null companyId into
    // withTenant, which rejects it, so publishing a shared timetable threw
    // before any of this ran. There is no tenant here — the row belongs to the
    // platform — so the correct behaviour is no context at all.
    const { svc, imports, tenants, audit } = make();

    const result = await svc.importSharedFile('owner-1', file('network.tsv'));

    expect(tenants).toEqual([]); // no tenant exists to open one for
    expect(imports.rows).toHaveLength(1);
    expect(imports.rows[0]).toMatchObject({ companyId: null, scopeKey: 'shared-transnet' });
    expect(result).toMatchObject({ scopeKey: 'shared-transnet' });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'rail.timetable.shared_published',
      actorType: 'owner',
      metadata: expect.objectContaining({ companyId: null, scopeKey: 'shared-transnet' }),
    }));
  });

  it('writes the schedule rows under the platform scope too', async () => {
    const { svc, rows } = make();
    await svc.importSharedFile('owner-1', file('network.tsv'));
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]).toMatchObject({ companyId: null });
  });

  it('is admitted only because the shared policy allows NULL rows — not because checks are off', async () => {
    // A test of the model the owner-path tests rest on. If the guard simply let
    // every context-free write through, those tests would pass for the wrong
    // reason and would not notice a genuine missing boundary.
    // The GUARDED model, not the raw table: the raw table has no policy.
    const { prisma } = make();
    const guarded = prisma.railScheduleImport;

    // A NULL row is what the shared policy exists to admit.
    await expect(
      guarded.create({ data: { id: 'shared-ok', companyId: null, scopeKey: 'shared-transnet' } }),
    ).resolves.toBeDefined();

    // A row carrying a tenant's id is not, even with no context.
    await expect(
      guarded.create({ data: { id: 'nope', companyId: TENANT, scopeKey: 'shared-transnet' } }),
    ).rejects.toThrow(/only touch rows whose companyId IS NULL/);
  });

  it('does not let the owner path see a tenant import', async () => {
    const { svc, imports } = make();
    seedImport(imports, { id: 'theirs', companyId: TENANT, scopeKey: TENANT });
    const listed = await svc.listSharedImports();
    // Only platform rows survive: tenant rows carry a companyId, and the shared
    // policy shows NULL rows only with no context set.
    expect(listed).toEqual([]);
  });

  it('lists the shared imports the platform has published', async () => {
    const { svc, imports } = make();
    imports.seed({ id: 'shared-1', companyId: null, scopeKey: 'shared-transnet',
      sourceName: 'network.tsv', rowCount: 5, importedBy: 'owner-1' } as any);
    imports.seed({ id: 'tenant-owned', companyId: TENANT, scopeKey: TENANT,
      sourceName: 'private.tsv', rowCount: 2, importedBy: 'user-1' } as any);

    const listed = await svc.listSharedImports();

    expect(listed.map((r: any) => r.id)).toEqual(['shared-1']);
  });
});

describe('RailTimetableService listing', () => {
  it("shows a tenant its own imports plus the platform's shared ones — and nothing else", async () => {
    const { svc, imports, tenants } = make();
    seedImport(imports, { id: 'mine', companyId: TENANT, scopeKey: TENANT });
    seedImport(imports, { id: 'shared', companyId: null, scopeKey: 'shared-transnet' });
    seedImport(imports, { id: 'theirs', companyId: OTHER, scopeKey: OTHER });

    const listed = await svc.listImports(TENANT);

    expect(tenants).toEqual([TENANT]);
    expect(listed.map((r: any) => r.id).sort()).toEqual(['mine', 'shared']);
  });

  it('refuses a tenant with no rail entitlement', async () => {
    const { svc, tenants } = make({ entitled: false });
    await expect(svc.listImports(TENANT)).rejects.toBeInstanceOf(ForbiddenException);
    expect(tenants).toEqual([]);
  });
});

describe('RailTimetableService rows', () => {
  it('reads a tenant import inside the tenant context', async () => {
    const { svc, imports, rows, tenants } = make();
    seedImport(imports);
    seedRow(rows);

    const out = await svc.listRows(TENANT, 'import-1', {});

    expect(tenants).toEqual([TENANT]);
    expect(out.total).toBe(1);
    expect(out.data).toHaveLength(1);
  });

  it("refuses an import that is not the tenant's and is not shared", async () => {
    const { svc, imports, rows } = make();
    seedImport(imports, { id: 'import-1', companyId: OTHER, scopeKey: OTHER });
    seedRow(rows, { companyId: OTHER });

    await expect(svc.listRows(TENANT, 'import-1', {})).rejects.toBeInstanceOf(NotFoundException);
  });

  it('reads a shared import, whose rows carry companyId null', async () => {
    // The case the strict guard made impossible: a shared import's rows have
    // companyId NULL, and with a tenant set the strict clause matched none of
    // them. Under the shared policy they are readable.
    const { svc, imports, rows } = make();
    seedImport(imports, { id: 'shared-1', companyId: null, scopeKey: 'shared-transnet' });
    seedRow(rows, { id: 'row-1', importId: 'shared-1', companyId: null });

    const out = await svc.listRows(TENANT, 'shared-1', {});

    expect(out.total).toBe(1);
    expect(out.data[0]).toMatchObject({ companyId: null });
  });

  it("never returns another tenant's rows through a shared import", async () => {
    const { svc, imports, rows } = make();
    seedImport(imports, { id: 'shared-1', companyId: null, scopeKey: 'shared-transnet' });
    seedRow(rows, { id: 'row-1', importId: 'shared-1', companyId: null });
    seedRow(rows, { id: 'row-2', importId: 'shared-1', companyId: OTHER });

    const out = await svc.listRows(TENANT, 'shared-1', {});

    // Rows are filtered by the import's companyId, so a foreign row smuggled
    // into a shared import is not returned.
    expect(out.data.map((r: any) => r.id)).toEqual(['row-1']);
  });

  it('refuses a blank tenant rather than reading the shared dataset', async () => {
    // An empty companyId would otherwise sail through
    // `OR: [{ companyId: '' }, { companyId: null }]` and read the platform's
    // timetables. Fail closed.
    const { svc, imports, tenants } = make();
    seedImport(imports, { id: 'shared-1', companyId: null, scopeKey: 'shared-transnet' });

    await expect(svc.listRows('', 'shared-1', {})).rejects.toBeInstanceOf(ForbiddenException);
    expect(tenants).toEqual([]);
  });

  it('paginates and filters without leaking the tenant scope', async () => {
    const { svc, imports, rows } = make();
    seedImport(imports);
    seedRow(rows, { id: 'r1', sourceRow: 1, train: '1417' });
    seedRow(rows, { id: 'r2', sourceRow: 2, train: '9999' });

    const out = await svc.listRows(TENANT, 'import-1', { train: '1417', page: '1', limit: '1' });

    expect(out.data.map((r: any) => r.id)).toEqual(['r1']);
    expect(out.total).toBe(1);
    expect(out.page).toBe(1);
    expect(out.limit).toBe(1);
  });

  it('rejects a limit above the ceiling before opening a context', async () => {
    const { svc, tenants } = make();
    await expect(svc.listRows(TENANT, 'import-1', { limit: '501' })).rejects.toThrow(/cannot exceed 500/);
    expect(tenants).toEqual([]);
  });
});

describe('RailTimetableService tenant isolation', () => {
  it('leaves no tenant-table query outside a context on the tenant paths', async () => {
    const { svc, imports, rows, ops, tenants } = make();
    seedImport(imports);
    seedRow(rows);

    await svc.importFile(TENANT, 'user-1', file('a.tsv'));
    await svc.listImports(TENANT);
    await svc.listRows(TENANT, 'import-1', {});

    expect(ops.length).toBeGreaterThan(0);
    // Under real RLS each of these would have matched zero rows: the tenant
    // would see an empty timetable rather than an error, which is a silent
    // failure.
    expect(ops.filter((o) => !o.inTenant)).toEqual([]);
    expect(tenants.every((t) => t === TENANT)).toBe(true);
  });

  it("sees none of another tenant's imports or rows", async () => {
    const { svc, imports, rows } = make();
    seedImport(imports, { id: 'theirs', companyId: OTHER, scopeKey: OTHER });
    seedRow(rows, { id: 'their-row', importId: 'theirs', companyId: OTHER });

    const listed = await svc.listImports(TENANT);
    expect(listed).toEqual([]);
    await expect(svc.listRows(TENANT, 'theirs', {})).rejects.toBeInstanceOf(NotFoundException);
  });
});
