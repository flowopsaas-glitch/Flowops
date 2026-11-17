/**
 * Train manifest lifecycle.
 *
 * Every manifest transition in the service funnels through one private
 * `transition` helper, so that helper is the single place the guarantee has to
 * hold: a manifest only moves from the status the caller read, and a caller
 * that loses the race publishes nothing. The train manifest is the document
 * that travels with the consist — a status published twice, or out of order,
 * is a real operational problem downstream.
 *
 * WHY THE SIMULATED RLS
 *
 * Postgres denies every row to a connection with no `app.company_id` set.
 * Modelling that is what makes a tenant boundary OBSERVABLE here at all: every
 * read in this service already carries `companyId` in its where clause, so
 * without the simulation the clause does all the work and a service that opens
 * no context at all passes this suite as happily as a correctly scoped one.
 *
 * `railTrainManifestWagon` is deliberately NOT guarded. It carries no
 * companyId and holds no RLS policy — it is reached only through its parent
 * and inherits the parent's isolation. Guarding it would break the code being
 * proved correct, and worse, would hide the fact that adding a policy to that
 * table without adding the column would empty every manifest's wagon list.
 *
 * Only the transition guarantee and the tenant boundaries are covered here;
 * the pure rules live in `rail-manifest.rules.spec.ts`.
 */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { FakeTable, snapshot } from '../../test/support/in-memory-db';
import { guardTables } from '../../test/support/tenant-guard';
import { RailTrainManifestService } from './rail-manifest.service';
import { RailActor } from './rail-audit';

const MANAGER: RailActor = {
  id: 'u-mgr', email: 'mia@toc.co.za', name: 'Mia Manager', role: 'MANAGER' as any,
};

function make(opts: { entitled?: boolean } = {}) {
  // The unique index the manifest number depends on: (companyId,
  // manifestNumber, revision). Without it the P2002 retry in `create` cannot
  // be exercised, and the retry is the mechanism that makes concurrent
  // numbering safe.
  const manifests = new FakeTable('mf', { unique: [['companyId', 'manifestNumber', 'revision']] });
  const wagons = new FakeTable('wag');
  const consignments = new FakeTable('con');

  const g = guardTables(
    { railTrainManifest: manifests as any, railConsignment: consignments as any, railTrainManifestWagon: wagons as any },
    // Only the two tables that carry a companyId are guarded. The wagon table
    // is passed through untouched, which is what the database does.
    ['railTrainManifest', 'railConsignment'],
  );

  // Rollback, modelled. Editing a manifest is one transaction, so the thing
  // that makes it one — a failed step leaving nothing behind — has to be
  // observable here or the claim is unfalsifiable.
  const restore = (snap: string) => {
    const [mf, con, wag] = JSON.parse(snap);
    for (const [table, rows] of [[manifests, mf], [consignments, con], [wagons, wag]] as const) {
      table.rows.length = 0;
      table.rows.push(...rows);
    }
  };
  const rollback = <A extends unknown[]>(open: (...a: A) => Promise<unknown>) => async (...args: A) => {
    const before = snapshot(manifests, consignments, wagons);
    try {
      return await open(...args);
    } catch (error) {
      restore(before);
      throw error;
    }
  };

  const prisma = {
    withTenant: rollback(g.withTenant as any),
    /** Mirrors `PrismaService.scoped`: join the caller's tx, else open one. */
    scoped: g.scoped,
    railTrainManifest: g.guarded.railTrainManifest,
    railConsignment: g.guarded.railConsignment,
    railTrainManifestWagon: g.guarded.railTrainManifestWagon,
  };
  const billing = { hasFeature: jest.fn().mockResolvedValue(opts.entitled ?? true) };
  const audit = { record: jest.fn().mockResolvedValue('audit-1') };
  const outbox = { enqueue: jest.fn().mockResolvedValue('ob1') };
  const svc = new RailTrainManifestService(prisma as any, billing as any, audit as any, outbox as any);

  const seedManifest = (over: Record<string, any> = {}) =>
    manifests.seed({
      companyId: 'A', manifestNumber: `TM-2026-${manifests.rows.length + 1}`, status: 'ISSUED',
      revision: 1, consignmentId: 'con-1', ...over,
    });

  // FakeTable does not resolve `include`, so a manifest's wagon list — and a
  // consignment's consist — is seeded straight onto the row.
  const seedConsignment = (over: Record<string, any> = {}) =>
    consignments.seed({ companyId: 'A', consignmentNumber: 'RAIL-1', serviceRef: 'SR-1', corridor: 'Ore', wagons: [], ...over });

  const manifest = (id: string) => manifests.rows.find((r: any) => r.id === id)!;
  const events = () => outbox.enqueue.mock.calls.map(([, , e]) => e);

  return { svc, prisma, manifests, wagons, consignments, billing, audit, outbox, seedManifest, seedConsignment, manifest, events,
    tenants: g.tenants, ops: g.ops };
}

const dto = (over: Record<string, any> = {}) => ({ consignmentId: 'con-1', ...over }) as any;

afterEach(() => jest.restoreAllMocks());

// ═══════════════════════════════════════════════════════════════════════════════
describe('entitlement', () => {
  it('refuses every mutating method without the `rail` feature, before any data access', async () => {
    // `list` and `get` are deliberately absent: they are gated by
    // `@RequireFeature('rail')` on the controller, and the check in the service
    // is defence in depth on the calls that change a document. Asserting it on
    // the reads too would be asserting something the code never promised.
    const h = make({ entitled: false });
    const m = h.seedManifest();
    h.seedConsignment();

    await expect(h.svc.create('A', dto(), MANAGER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.update('A', m.id, {} as any, MANAGER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.issue('A', m.id, { issuedBy: 'Mia' } as any, MANAGER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.amend('A', m.id, { note: 'n' } as any, MANAGER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.depart('A', m.id, {} as any, MANAGER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.arrive('A', m.id, {} as any, MANAGER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.close('A', m.id, {} as any, MANAGER)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.cancel('A', m.id, { reason: 'r' } as any, MANAGER)).rejects.toBeInstanceOf(ForbiddenException);

    for (const t of [h.manifests, h.consignments, h.wagons]) for (const fn of t.fns) expect(fn).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Tenant isolation — the properties every boundary here must hold
//
// These do not assert on arguments; they assert on what the database would
// have done. A service can satisfy every other test by passing the right
// `companyId` into the right `where` clause and still be one refactor from a
// leak — the clause is a convention, the tenant context is the mechanism.
// ═══════════════════════════════════════════════════════════════════════════════
describe('tenant isolation', () => {
  it('leaves no tenant-table query outside a context, across every method', async () => {
    const h = make();
    const consist = [{ position: 1, wagonNumber: 'W1', type: 'CONTAINER_CAR' }];
    const c = h.seedConsignment({ wagons: [{ id: 'w1', wagonNumber: 'W1', type: 'CONTAINER_CAR', axles: 4 }] });
    const draft = h.seedManifest({ status: 'DRAFT', wagons: consist });
    const inTransit = h.seedManifest({ status: 'ISSUED', wagons: consist });
    const issued = h.seedManifest({ status: 'ISSUED', wagons: [] });

    await h.svc.list('A', {});
    await h.svc.get('A', draft.id);
    await h.svc.create('A', dto({ consignmentId: c.id }), MANAGER);
    await h.svc.update('A', draft.id, { notes: 'x' } as any, MANAGER);
    await h.svc.issue('A', draft.id, { issuedBy: 'Mia' } as any, MANAGER);
    await h.svc.cancel('A', draft.id, { reason: 'r' } as any, MANAGER);
    await h.svc.depart('A', inTransit.id, {} as any, MANAGER);
    await h.svc.arrive('A', inTransit.id, {} as any, MANAGER);
    await h.svc.close('A', inTransit.id, {} as any, MANAGER);
    await h.svc.amend('A', issued.id, { note: 'n' } as any, MANAGER);

    expect(h.ops.length).toBeGreaterThan(0);
    // Under real RLS each of these would have matched zero rows: the operator's
    // board would come back empty, which reads as "no trains" rather than as
    // "you are not authorised".
    expect(h.ops.filter((o) => !o.inTenant)).toEqual([]);
    expect(h.tenants.every((t) => t === 'A')).toBe(true);
  });

  it("list returns none of another tenant's manifests", async () => {
    const h = make();
    h.seedManifest({ companyId: 'A', manifestNumber: 'TM-2026-00001' });
    h.seedManifest({ companyId: 'B', manifestNumber: 'TM-2026-00001' });
    h.seedManifest({ companyId: 'B', manifestNumber: 'TM-2026-00002' });

    const rows: any[] = await h.svc.list('A');
    expect(rows).toHaveLength(1);
    expect(rows[0].companyId).toBe('A');
    expect(await h.svc.list('C')).toEqual([]);
  });

  it("numbers each tenant's manifests from its own count", async () => {
    // Two tenants sharing a counter would hand out colliding document numbers
    // until one of them hit the unique index and failed — and a failed create
    // is a train with no manifest.
    const h = make();
    h.seedConsignment({ id: 'con-a', companyId: 'A' });
    h.seedConsignment({ id: 'con-b', companyId: 'B' });
    h.seedManifest({ companyId: 'B', manifestNumber: 'TM-2026-00001', revision: 1 });
    h.seedManifest({ companyId: 'B', manifestNumber: 'TM-2026-00002', revision: 1 });

    await h.svc.create('A', dto({ consignmentId: 'con-a' }), MANAGER);
    await h.svc.create('B', dto({ consignmentId: 'con-b' }), MANAGER);

    const numbers = h.manifests.rows.filter((r: any) => r.revision === 1 && r.status === 'DRAFT').map((r: any) => r.manifestNumber);
    expect(numbers).toContain('TM-2026-00001'); // A: nothing of its own yet
    expect(numbers).toContain('TM-2026-00003'); // B: two already issued
  });

  it("refuses another tenant's manifest, writing and emitting nothing", async () => {
    const h = make();
    const m = h.seedManifest({ companyId: 'B', status: 'ISSUED', wagons: [] });
    const before = snapshot(h.manifests, h.consignments, h.wagons);

    for (const call of [
      () => h.svc.get('A', m.id),
      () => h.svc.update('A', m.id, { notes: 'x' } as any, MANAGER),
      () => h.svc.issue('A', m.id, { issuedBy: 'Mia' } as any, MANAGER),
      () => h.svc.amend('A', m.id, { note: 'n' } as any, MANAGER),
      () => h.svc.depart('A', m.id, {} as any, MANAGER),
      () => h.svc.arrive('A', m.id, {} as any, MANAGER),
      () => h.svc.cancel('A', m.id, { reason: 'r' } as any, MANAGER),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(NotFoundException);
    }

    expect(snapshot(h.manifests, h.consignments, h.wagons)).toBe(before);
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it("will not build a manifest from another tenant's consignment", async () => {
    const h = make();
    h.seedConsignment({ id: 'con-b', companyId: 'B', wagons: [{ id: 'w1', wagonNumber: 'W1' }] });
    const before = snapshot(h.manifests, h.consignments, h.wagons);

    await expect(h.svc.create('A', dto({ consignmentId: 'con-b' }), MANAGER)).rejects.toBeInstanceOf(BadRequestException);

    expect(snapshot(h.manifests, h.consignments, h.wagons)).toBe(before);
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('reaches the wagon table through its parent, not through its own policy', async () => {
    // rail_train_manifest_wagons carries no companyId and holds no RLS policy.
    // It must therefore never be counted as a tenant-table operation: it is
    // isolated by the manifest it hangs from. Asserted because the day someone
    // adds a policy to it without adding the column, every wagon list in the
    // platform goes quietly, silently empty.
    const h = make();
    const m = h.seedManifest({ status: 'DRAFT', wagons: [] });

    await h.svc.update('A', m.id, { wagons: [{ position: 1, wagonNumber: 'W1' }] } as any, MANAGER);

    expect(h.ops.every((o) => o.table !== 'railTrainManifestWagon')).toBe(true);
    expect(h.wagons.rows.map((r: any) => r.wagonNumber)).toEqual(['W1']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('manifest transitions', () => {
  it('cancels an issued manifest', async () => {
    const { svc, manifests, seedManifest } = make();
    const m = seedManifest({ status: 'ISSUED' });

    await svc.cancel('A', m.id, { reason: 'Train cancelled' }, MANAGER);

    expect(manifests.rows.find((r: any) => r.id === m.id)!.status).toBe('CANCELLED');
  });

  it('constrains the write on the status it read, not on the id alone', async () => {
    const { svc, prisma, seedManifest } = make();
    const m = seedManifest({ status: 'ISSUED' });

    await svc.cancel('A', m.id, { reason: 'Train cancelled' }, MANAGER);

    const call = (prisma.railTrainManifest.updateMany as jest.Mock).mock.calls[0][0];
    expect(call.where).toEqual({ id: m.id, companyId: 'A', status: 'ISSUED' });
  });

  it('emits no event when another operator moved the manifest first', async () => {
    const { svc, prisma, manifests, seedManifest, outbox, audit } = make();
    const m = seedManifest({ status: 'ISSUED' });

    // Someone else cancelled it after our guard passed.
    const original = prisma.withTenant;
    jest.spyOn(prisma, 'withTenant').mockImplementation(async (c: string, fn: any) => {
      manifests.rows.find((r: any) => r.id === m.id)!.status = 'CANCELLED';
      return original(c, fn);
    });

    await expect(
      svc.cancel('A', m.id, { reason: 'Train cancelled' }, MANAGER),
    ).rejects.toThrow(ConflictException);

    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('emits exactly one event on a clean cancel', async () => {
    const { svc, seedManifest, outbox } = make();
    const m = seedManifest({ status: 'ISSUED' });

    await svc.cancel('A', m.id, { reason: 'Train cancelled' }, MANAGER);

    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(outbox.enqueue.mock.calls[0][2]).toBe('rail.manifest.cancelled');
  });

  it('runs the transition inside a tenant context', async () => {
    const { svc, prisma, seedManifest } = make();
    const m = seedManifest({ status: 'ISSUED' });
    const spy = jest.spyOn(prisma, 'withTenant');

    await svc.cancel('A', m.id, { reason: 'Train cancelled' }, MANAGER);

    expect(spy).toHaveBeenCalledWith('A', expect.any(Function));
    spy.mockRestore();
  });

  it('audits only once the work has committed', async () => {
    // An audit entry written inside the transaction would be rolled back with
    // the work it describes, leaving no trace of an attempt that reached the
    // database.
    const h = make();
    const m = h.seedManifest({ status: 'ISSUED' });
    (h.prisma.railTrainManifest.updateMany as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('status write failed');
    });

    await expect(h.svc.cancel('A', m.id, { reason: 'r' } as any, MANAGER)).rejects.toThrow('status write failed');

    expect(h.audit.record).not.toHaveBeenCalled();
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('will not cancel another tenant’s manifest', async () => {
    const { svc, seedManifest } = make();
    const m = seedManifest({ companyId: 'B', status: 'ISSUED' });

    await expect(
      svc.cancel('A', m.id, { reason: 'Train cancelled' }, MANAGER),
    ).rejects.toThrow(NotFoundException);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('amending a manifest', () => {
  it('claims the old revision before creating the next one', async () => {
    const { svc, manifests, seedManifest } = make();
    // FakeTable does not resolve `include`, so the wagon list the amend
    // copies from is seeded on the row.
    const m = seedManifest({ status: 'ISSUED', revision: 1, wagons: [] });

    await svc.amend('A', m.id, { note: 'Wagon count corrected' } as any, MANAGER);

    // The parent is superseded and exactly one new revision exists.
    expect(manifests.rows.find((r: any) => r.id === m.id)!.status).toBe('SUPERSEDED');
    const revisions = manifests.rows.filter((r: any) => r.manifestNumber === m.manifestNumber);
    expect(revisions).toHaveLength(2);
    expect(revisions.filter((r: any) => r.revision === 2)).toHaveLength(1);
  });

  it('creates no revision when another operator amended first', async () => {
    const { svc, prisma, manifests, seedManifest, outbox } = make();
    const m = seedManifest({ status: 'ISSUED', revision: 1, wagons: [] });

    const original = prisma.withTenant;
    jest.spyOn(prisma, 'withTenant').mockImplementation(async (c: string, fn: any) => {
      manifests.rows.find((r: any) => r.id === m.id)!.status = 'CLOSED';
      return original(c, fn);
    });

    await expect(
      svc.amend('A', m.id, { note: 'Wagon count corrected' } as any, MANAGER),
    ).rejects.toThrow(ConflictException);

    // Two concurrent amends used to produce two manifests both claiming to
    // be revision 2 of the same parent, with nothing to say which was real.
    const revisions = manifests.rows.filter((r: any) => r.manifestNumber === m.manifestNumber);
    expect(revisions).toHaveLength(1);
    expect(outbox.enqueue).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Editing a DRAFT — the one write that was not compare-and-set
//
// Every other transition funnels through `transition`, which constrains the
// write to the status the caller read. `update` did not, so a manifest issued
// between its read and its write was edited anyway: the document that travels
// with the train no longer matched the document that was signed.
// ═══════════════════════════════════════════════════════════════════════════════
describe('editing a draft manifest', () => {
  it('refuses to edit a manifest that is no longer editable', async () => {
    const h = make();
    const m = h.seedManifest({ status: 'ISSUED' });

    await expect(h.svc.update('A', m.id, { notes: 'changed after issue' } as any, MANAGER))
      .rejects.toBeInstanceOf(BadRequestException);

    expect(h.manifest(m.id).notes).toBeUndefined();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('constrains the write to the status it read — in the same transaction', async () => {
    const h = make();
    const m = h.seedManifest({ status: 'DRAFT' });

    await h.svc.update('A', m.id, { notes: 'corrected' } as any, MANAGER);

    const call = (h.prisma.railTrainManifest.updateMany as jest.Mock).mock.calls[0][0];
    expect(call.where).toEqual({ id: m.id, companyId: 'A', status: 'DRAFT' });
    expect(h.manifest(m.id).notes).toBe('corrected');
  });

  it('writes nothing when another operator issued it in between', async () => {
    // The race this closes. The caller read DRAFT and is entitled to edit;
    // another operator pressed ISSUE; without the status constraint the header
    // update lands on a frozen document and the signed copy stops matching the
    // copy on the train.
    const h = make();
    const m = h.seedManifest({ status: 'DRAFT' });

    // The read returns DRAFT, and only THEN does another operator issue it —
    // which is the window that matters. Flipping the status before the read
    // would only exercise the pre-existing immutability guard, not the race.
    const findFirst = h.prisma.railTrainManifest.findFirst as jest.Mock;
    const read = findFirst.getMockImplementation()!;
    findFirst.mockImplementationOnce(async (args: any) => {
      const seen = await read(args);
      h.manifest(m.id).status = 'ISSUED';
      return seen;
    });

    // Observed AT THE MOMENT OF THE WRITE rather than after the failure. The
    // rollback model here restores every row to its pre-transaction state, so
    // it would undo the other operator's ISSUE along with our own work — and an
    // assertion made afterwards could not tell a write that was refused from a
    // write that happened and was then rolled back.
    const updateMany = h.prisma.railTrainManifest.updateMany as jest.Mock;
    const write = updateMany.getMockImplementation()!;
    let statusAtWrite: string | undefined;
    let whereAtWrite: any;
    updateMany.mockImplementationOnce(async (args: any) => {
      statusAtWrite = h.manifest(m.id).status;
      whereAtWrite = args.where;
      return write(args);
    });

    await expect(h.svc.update('A', m.id, { notes: 'x' } as any, MANAGER)).rejects.toBeInstanceOf(ConflictException);

    // The constraint is what stopped it: the row was ISSUED, and the write was
    // addressed to the DRAFT this caller had read.
    expect(statusAtWrite).toBe('ISSUED');
    expect(whereAtWrite).toEqual({ id: m.id, companyId: 'A', status: 'DRAFT' });
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('decides and writes in one transaction, not two', async () => {
    // Counted at the moment the audit fires, which is after the transaction and
    // before the re-read that builds the response. A read that ran outside the
    // write would need two contexts for one decision — two connections, two
    // snapshots, and under pool saturation a deadlock waiting for the second
    // connection the first is still holding.
    const h = make();
    const m = h.seedManifest({ status: 'DRAFT' });
    let contextsAtAudit = -1;
    (h.audit.record as jest.Mock).mockImplementationOnce(async () => {
      contextsAtAudit = h.tenants.length;
      return 'audit-1';
    });

    await h.svc.update('A', m.id, { notes: 'x' } as any, MANAGER);

    expect(contextsAtAudit).toBe(1);
  });

  it('carries updatedAt itself, because updateMany will not', async () => {
    // Asserted on the ARGUMENTS, not on the row: the in-memory table stamps
    // `updatedAt` on every write the way `update` does, so reading it back
    // would pass even if the service omitted it. Prisma maintains `@updatedAt`
    // on `update` but NOT on `updateMany`, so omitting it here would silently
    // stop recording when a manifest was last edited.
    const h = make();
    const m = h.seedManifest({ status: 'DRAFT' });

    await h.svc.update('A', m.id, { notes: 'x' } as any, MANAGER);

    const call = (h.prisma.railTrainManifest.updateMany as jest.Mock).mock.calls[0][0];
    expect(call.data.updatedAt).toBeInstanceOf(Date);
  });

  it('replaces the wagon list and the header in one transaction', async () => {
    const h = make();
    const m = h.seedManifest({ status: 'DRAFT', wagons: [] });
    h.wagons.seed({ id: 'w-old', manifestId: m.id, position: 1, wagonNumber: 'OLD' });

    await h.svc.update('A', m.id, { notes: 'x', wagons: [{ position: 1, wagonNumber: 'NEW' }] } as any, MANAGER);

    expect(h.wagons.rows.map((r: any) => r.wagonNumber)).toEqual(['NEW']);
    expect(h.manifest(m.id).notes).toBe('x');
  });

  it('leaves no half-edited manifest when the wagon replace fails', async () => {
    // The header and the consist are one document: a manifest whose notes were
    // updated but whose wagon list was not is worse than one that was not
    // edited at all, because it looks intact.
    const h = make();
    const m = h.seedManifest({ status: 'DRAFT', wagons: [] });
    h.wagons.seed({ id: 'w-old', manifestId: m.id, position: 1, wagonNumber: 'OLD' });
    const before = snapshot(h.manifests, h.consignments, h.wagons);
    (h.wagons.createMany as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('wagon write failed');
    });

    await expect(
      h.svc.update('A', m.id, { notes: 'x', wagons: [{ position: 1, wagonNumber: 'NEW' }] } as any, MANAGER),
    ).rejects.toThrow('wagon write failed');

    expect(snapshot(h.manifests, h.consignments, h.wagons)).toBe(before);
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});
