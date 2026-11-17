/**
 * Weighbridge readings and the HOLD_FOR_LOAD_ADJUSTMENT hold. Prisma is an in-memory fake.
 * The corridor limits below are SYNTHETIC fixtures — no real corridor limit has been supplied, and the six catalogue corridors
 * are SOURCE_PENDING with no limit, which is exactly the default these tests start from.
 */
import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { RailDataStatus, UserRole } from '@prisma/client';
import { FakeTable, snapshot } from '../../test/support/in-memory-db';
import { guardTables } from '../../test/support/tenant-guard';
import { RailWeighbridgeService } from './rail-weighbridge.service';
import { RailNetworkService } from './rail-network.service';
import { RAIL_AUDIT_ACTION, RailActor } from './rail-audit';

const NOW = new Date('2026-10-02T10:00:00.000Z');
const MIN = 60_000;
const MANAGER: RailActor = { id: 'u-mgr', email: 'mia@toc.co.za', name: 'Mia Manager', role: UserRole.MANAGER };

const wagon = (n: string, axles: number | null = 4) => ({ id: `wag-${n}`, wagonNumber: n, axles });

function make(opts: { entitled?: boolean; verifiedCorridor?: { limit: number | null; status?: RailDataStatus } } = {}) {
  const readings = new FakeTable('wr', { defaults: () => ({ wagonId: null, weighbridge: null, axles: null, maxAxleLoadTonnes: null, limitSource: 'NONE', corridorCode: null, allowedTonnes: null, excessTonnes: null, note: null }) });
  const consignments = new FakeTable('con');
  const corridors = new FakeTable('cor');
  const networks = new FakeTable('net');
  if (opts.verifiedCorridor) {
    corridors.seed({
      code: 'COR-ORE', name: 'Ore', aliases: ['Cape 2'], workbookRoutes: ['Ore'], isActive: true, maxAxleLoadTonnes: opts.verifiedCorridor.limit, dataStatus: opts.verifiedCorridor.status ?? 'VERIFIED',
    });
  }
  // ── Simulated RLS ────────────────────────────────────────────────────────
  // Postgres denies every row to a connection with no app.company_id set.
  // Modelling that is what makes a tenant boundary OBSERVABLE here at all:
  // every read in this service already carries `companyId` in its where clause,
  // so without the simulation the clause does all the work and a service that
  // opens no context at all passes this suite as happily as a correctly scoped
  // one.
  //
  // Neither reference table is guarded: both carry no companyId, so RLS has
  // nothing to enforce on them. They are not platform data either — each
  // carries a networkId, and networks are tenant-owned — which is why
  // `corridors()` now filters by network instead of reading the table whole.
  //
  // railNetwork is guarded, under the SHARED policy: its preset rows carry a
  // NULL companyId and must stay readable from outside a tenant context,
  // which is how the corridor lookup resolves a network it does not yet have.
  const g = guardTables(
    {
      railWeighbridgeReading: readings as any,
      railConsignment: consignments as any,
      railNetwork: networks as any,
      // Present so the transaction client carries it, but NOT guarded: it has
      // no companyId for RLS to enforce. Its boundary is the network filter.
      railCorridorNode: corridors as any,
    },
    ['railWeighbridgeReading', 'railConsignment', 'railNetwork'],
    ['railNetwork'],
  );
  // Rollback, modelled. Recording a reading is now one transaction, so the
  // thing that makes it one — a failed step leaving nothing behind — has to be
  // observable here or the claim is unfalsifiable. Both tables are restored if
  // the callback rejects, the way $transaction does.
  const restore = (snap: string) => {
    const [r, c] = JSON.parse(snap);
    readings.rows.length = 0;
    readings.rows.push(...r);
    consignments.rows.length = 0;
    consignments.rows.push(...c);
  };
  const rollback = <A extends unknown[]>(open: (...a: A) => Promise<unknown>) => async (...args: A) => {
    const before = snapshot(readings, consignments);
    try {
      return await open(...args);
    } catch (error) {
      restore(before);
      throw error;
    }
  };

  // ── The advisory lock, modelled ────────────────────────────────────────────
  // `recordReading` takes `pg_advisory_xact_lock` on the consignment before it
  // reads anything. A double with no `$executeRaw` fails with a TypeError the
  // first time the service asks for one, which reads like a bug in the service
  // rather than a gap in the double; a double that HAS one and ignores it is
  // worse, because then the lock can be deleted without a test noticing.
  //
  // What is modelled here is the half a mock can model honestly: that the lock
  // is requested at all, inside the context, before any table is read, and
  // keyed on the consignment. What is NOT modelled is the BLOCKING — that needs
  // two connections and these doubles share one table — so it is proved against
  // a real PostgreSQL in `scripts/advisory-lock-semantics.test.mjs`, where
  // `pg_locks` can be read. Both halves are pinned, neither is assumed.
  const raw: { sql: string; values: unknown[] }[] = [];
  const openTenant = (companyId: string, fn: (tx: any) => Promise<unknown>) =>
    g.withTenant(companyId, (tx: any) => {
      depth += 1;
      return Promise.resolve(fn({
      ...tx,
      $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        // Recorded in `ops` alongside the table calls, because the ordering
        // between them is the whole point: a lock taken after the readings have
        // been read guards nothing.
        //
        // `inTenant` is true because this wrapper is only ever reached from
        // inside `g.withTenant` — a lock taken on the bare client instead would
        // not reach it at all, and would fail on the missing method.
        g.ops.push({ table: '$raw', op: '$executeRaw', inTenant: true, tenant: companyId });
        // Rebuilt the way the client builds it: one `$n` placeholder per bound
        // value, and the value never part of the statement text. Modelling that
        // is what makes "bound, not interpolated" assertable at all — though
        // only up to a point, because a value spliced inside quotes still
        // leaves something that looks like a placeholder behind. The statement
        // itself is pinned against a real server in
        // `scripts/advisory-lock-semantics.test.mjs`, where it is executed.
        const sql = strings.reduce((acc, part, i) => (i === 0 ? part : `${acc}$${i}${part}`), '');
        raw.push({ sql, values });
        return 1;
      },
      })).finally(() => { depth -= 1; });
    });

  // ── Second connections, modelled ─────────────────────────────────────────
  // The transaction client and the bare client are not interchangeable. A
  // query issued on `prisma` while a `withTenant` is open runs on a DIFFERENT
  // pool connection: a different snapshot, and under pool saturation a
  // deadlock waiting on a lock the transaction already holds. Neither shows up
  // in a single-threaded double, so a service can reach for the bare client
  // mid-transaction and every assertion about tenants and ordering still
  // passes — which is exactly what happened.
  //
  // What is modelled is the IDENTITY of the connection, not its failure: an
  // escape is recorded, and the read still returns rows. Asserting `escapes`
  // is empty is the test; pretending the read were denied would be claiming
  // a consequence these doubles cannot actually produce.
  let depth = 0;
  const escapes: string[] = [];
  const onBareClient = (table: any, name: string) =>
    new Proxy(table, {
      get(target: any, key) {
        const value = target[key];
        if (typeof value !== 'function') return typeof value === 'object' && value !== null ? value : value;
        return (...args: unknown[]) => {
          if (depth > 0) escapes.push(`${name}.${String(key)}`);
          return value.apply(target, args);
        };
      },
    });

  const prisma: Record<string, any> = {
    withTenant: rollback(openTenant as any),
    /** Mirrors `PrismaService.scoped`: join the caller's tx, else open one. */
    scoped: g.scoped,
    railWeighbridgeReading: g.guarded.railWeighbridgeReading,
    railConsignment: g.guarded.railConsignment,
    railCorridorNode: onBareClient(corridors, 'railCorridorNode'),
    railNetwork: onBareClient(g.guarded.railNetwork, 'railNetwork'),
  };
  const billing = { hasFeature: jest.fn().mockResolvedValue(opts.entitled ?? true) };
  const audit = { record: jest.fn().mockResolvedValue('audit-1') };
  const svc = new RailWeighbridgeService(prisma as any, billing as any, audit as any, new RailNetworkService(prisma as any));

  // `findFirst` of the fake ignores `include`, so the wagons live on the seeded row.
  const seedConsignment = (over: Record<string, any> = {}) => consignments.seed({
    companyId: 'A', consignmentNumber: 'RAIL-1', status: 'LOADING', corridor: 'Ore', holdStatus: 'NONE', holdReason: null, holdSetAt: null, holdClearedAt: null,
    wagons: [wagon('W1'), wagon('W2')], ...over,
  });
  const actions = () => audit.record.mock.calls.map(([e]) => e.action);
  const entries = () => audit.record.mock.calls.map(([e]) => e);
  const consignment = (id: string) => consignments.rows.find((r) => r.id === id)!;
  return { svc, prisma, billing, audit, readings, consignments, corridors, networks, seedConsignment, actions, entries, consignment,
    tenants: g.tenants, ops: g.ops, raw, escapes };
}
const dto = (consignmentId: string, over: Record<string, any> = {}) => ({ consignmentId, wagonNumber: 'W1', actualTonnes: 70, ...over });

afterEach(() => jest.restoreAllMocks());

// ═══════════════════════════════════════════════════════════════════════════════
describe('entitlement and isolation', () => {
  it('every public method is refused without the `rail` feature, before any data access', async () => {
    const h = make({ entitled: false });
    await expect(h.svc.list('A')).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.recordReading('A', dto('x') as any, MANAGER, NOW)).rejects.toBeInstanceOf(ForbiddenException);
    for (const t of [h.readings, h.consignments, h.corridors]) for (const fn of t.fns) expect(fn).not.toHaveBeenCalled();
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('another tenant\'s consignment is a 404 — nothing is written, held or audited', async () => {
    const h = make();
    const c = h.seedConsignment({ companyId: 'A' });
    const before = snapshot(h.readings, h.consignments);
    await expect(h.svc.recordReading('B', dto(c.id) as any, MANAGER, NOW)).rejects.toBeInstanceOf(NotFoundException);
    expect(snapshot(h.readings, h.consignments)).toBe(before);
    expect(h.audit.record).not.toHaveBeenCalled();
  });

  it('list is tenant-scoped, filterable by consignment, newest first', async () => {
    const h = make();
    h.readings.seed({ companyId: 'A', consignmentId: 'c1', wagonNumber: 'W1', actualTonnes: 1, status: 'UNVERIFIED', createdAt: new Date('2026-10-01') });
    h.readings.seed({ companyId: 'A', consignmentId: 'c1', wagonNumber: 'W1', actualTonnes: 2, status: 'UNVERIFIED', createdAt: new Date('2026-10-02') });
    h.readings.seed({ companyId: 'A', consignmentId: 'c2', wagonNumber: 'W9', actualTonnes: 3, status: 'UNVERIFIED' });
    h.readings.seed({ companyId: 'B', consignmentId: 'c1', wagonNumber: 'W1', actualTonnes: 4, status: 'UNVERIFIED' });
    expect((await h.svc.list('A')).length).toBe(3);
    expect((await h.svc.list('A', { consignmentId: 'c1' })).map((r) => r.actualTonnes)).toEqual([2, 1]);
    expect(await h.svc.list('C')).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('validation', () => {
  it('a wagon that is not on the consignment is refused (the number is trimmed first)', async () => {
    const h = make();
    const c = h.seedConsignment();
    await expect(h.svc.recordReading('A', dto(c.id, { wagonNumber: 'NOPE' }) as any, MANAGER, NOW)).rejects.toThrow(/Wagon "NOPE" is not registered on RAIL-1/);
    expect((await h.svc.recordReading('A', dto(c.id, { wagonNumber: '  W1  ' }) as any, MANAGER, NOW)).reading.wagonNumber).toBe('W1');
    expect(h.readings.rows).toHaveLength(1);
  });

  it('a cancelled consignment takes no readings', async () => {
    const h = make();
    const c = h.seedConsignment({ status: 'CANCELLED' });
    await expect(h.svc.recordReading('A', dto(c.id) as any, MANAGER, NOW)).rejects.toThrow(/cancelled consignment takes no new weighbridge readings/);
    expect(h.readings.rows).toHaveLength(0);
  });

  it('weighedAt: defaults to now, rejects garbage, rejects the future (a few minutes of clock skew are tolerated)', async () => {
    const h = make();
    const c = h.seedConsignment();
    expect((await h.svc.recordReading('A', dto(c.id) as any, MANAGER, NOW)).reading.weighedAt).toEqual(NOW);
    await expect(h.svc.recordReading('A', dto(c.id, { weighedAt: 'noonish' }) as any, MANAGER, NOW)).rejects.toThrow(/weighedAt is not a valid date/);
    await expect(h.svc.recordReading('A', dto(c.id, { weighedAt: new Date(NOW.getTime() + 10 * MIN).toISOString() }) as any, MANAGER, NOW)).rejects.toThrow(/cannot be in the future/);
    const earlier = new Date(NOW.getTime() - 90 * MIN);
    expect((await h.svc.recordReading('A', dto(c.id, { weighedAt: earlier.toISOString() }) as any, MANAGER, NOW)).reading.weighedAt).toEqual(earlier);
    expect((await h.svc.recordReading('A', dto(c.id, { weighedAt: new Date(NOW.getTime() + 4 * MIN).toISOString() }) as any, MANAGER, NOW)).reading.status).toBeDefined();
    expect(h.readings.rows).toHaveLength(3);
  });

  it('a refused reading leaves no trace', async () => {
    const h = make();
    const c = h.seedConsignment();
    const before = snapshot(h.readings, h.consignments);
    await expect(h.svc.recordReading('A', dto(c.id, { wagonNumber: 'NOPE' }) as any, MANAGER, NOW)).rejects.toBeInstanceOf(BadRequestException);
    expect(snapshot(h.readings, h.consignments)).toBe(before);
    expect(h.audit.record).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('where the limit comes from', () => {
  it('with no corridor data and no entered limit the reading is UNVERIFIED — it never passes and never holds', async () => {
    // The catalog used to supply this case for free: every corridor was SOURCE_PENDING with a
    // null axle load. Chapter 2 has since been loaded, so "no data" has to be seeded.
    const h = make({ verifiedCorridor: { limit: null, status: 'SOURCE_PENDING' } });
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 500 }) as any, MANAGER, NOW);
    expect(out.reading).toMatchObject({ status: 'UNVERIFIED', limitSource: 'NONE', maxAxleLoadTonnes: null, allowedTonnes: null, excessTonnes: null, corridorCode: 'COR-ORE' });
    expect(out.evaluation.reason).toMatch(/No maximum axle load is known for this corridor/);
    expect(out.hold.held).toBe(false);
    expect(h.consignment(c.id).holdStatus).toBe('NONE');
  });

  it('a VERIFIED corridor limit is used: 20 t × 4 axles = 80 t', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    const ok = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 80 }) as any, MANAGER, NOW); // exactly at the limit
    expect(ok.reading).toMatchObject({ status: 'WITHIN_LIMIT', limitSource: 'CORRIDOR', maxAxleLoadTonnes: 20, axles: 4, allowedTonnes: 80, excessTonnes: null, corridorCode: 'COR-ORE' });
    const over = await h.svc.recordReading('A', dto(c.id, { wagonNumber: 'W2', actualTonnes: 80.001 }) as any, MANAGER, NOW);
    expect(over.reading).toMatchObject({ status: 'OVERLOADED', excessTonnes: 0.001 });
  });

  it('a limit published on another network is not this tenant’s limit', async () => {
    // THE CROSS-TENANT READ, seen from the weighbridge.
    //
    // The corridor table carries a networkId, and networks are tenant-owned,
    // so the axle-load limits it publishes belong to a network. Reading the
    // table whole meant tenant A could be weighed against — or cleared by —
    // a limit published on tenant B's network. A weighbridge that applies the
    // wrong corridor's limit is worse than one with no limit: it certifies.
    const h = make();
    h.networks.seed({ companyId: 'A', isDefault: true, name: 'A Network' });
    h.networks.seed({ companyId: 'B', isDefault: true, name: 'B Network' });
    const netB = h.networks.rows.find((n: any) => n.companyId === 'B');
    h.corridors.seed({
      code: 'COR-ORE', name: 'Ore', aliases: [], workbookRoutes: ['Ore'], isActive: true,
      maxAxleLoadTonnes: 20, dataStatus: 'VERIFIED', networkId: netB.id,
    });

    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 500 }) as any, MANAGER, NOW);
    // 500 t would be far over a 20 t limit. B's limit must not be applied to A.
    expect(out.reading).toMatchObject({ status: 'UNVERIFIED', limitSource: 'NONE' });
  });

  it('a limit published on this tenant’s network IS applied', async () => {
    // The companion: scoping must not make the real limit disappear.
    const h = make();
    h.networks.seed({ companyId: 'A', isDefault: true, name: 'A Network' });
    const netA = h.networks.rows.find((n: any) => n.companyId === 'A');
    h.corridors.seed({
      code: 'COR-ORE', name: 'Ore', aliases: [], workbookRoutes: ['Ore'], isActive: true,
      maxAxleLoadTonnes: 20, dataStatus: 'VERIFIED', networkId: netA.id,
    });

    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 80.001 }) as any, MANAGER, NOW);
    expect(out.reading).toMatchObject({ status: 'OVERLOADED', limitSource: 'CORRIDOR', maxAxleLoadTonnes: 20 });
  });

  it("an unattributed corridor request sees no tenant-owned network's corridors", async () => {
    // The guard that made `guarded-by-read` legible in the first place.
    //
    // `corridors(companyId?)` tolerates an omitted tenant — it never asks who
    // is calling. If an omitted tenant meant "no filter at all", that would
    // be worse than the leak it was meant to close: one unattributed call
    // anywhere would list every operator's network. So an absent tenant
    // resolves to absent presets, and a tenant-OWNED network is not a preset.
    //
    // Both networks are seeded as tenant-owned; there are no presets. The
    // answer has to be empty however the method is called.
    const h = make();
    h.networks.seed({ id: 'net-a', isDefault: true, companyId: 'A' });
    h.networks.seed({ id: 'net-b', isDefault: true, companyId: 'B' });
    h.corridors.seed({ code: 'COR-A', name: 'A only', aliases: [], workbookRoutes: [], networkId: 'net-a', isActive: true, dataStatus: 'VERIFIED' as const, maxGrossTonnes: 20 });

    expect(await h.svc.corridors()).toEqual([]);
    expect(await h.svc.corridors(undefined)).toEqual([]);
  });

  it('a corridor limit that is not VERIFIED is not trusted', async () => {
    const h = make({ verifiedCorridor: { limit: 20, status: 'SOURCE_PENDING' } });
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 500 }) as any, MANAGER, NOW);
    expect(out.reading).toMatchObject({ status: 'UNVERIFIED', limitSource: 'NONE' });
    expect(out.hold.held).toBe(false);
  });

  it('a PARTIAL corridor limit IS trusted — Chapter 2 publishes the axle load, which is all this check uses', async () => {
    // A PARTIAL corridor lacks the vehicle profile, and the weighbridge never consults it.
    // Ignoring a published 20 t because a profile is missing would weigh an overloaded
    // wagon onto the line and find nothing wrong with it.
    const h = make({ verifiedCorridor: { limit: 20, status: 'PARTIAL' } });
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 100 }) as any, MANAGER, NOW);
    expect(out.reading).toMatchObject({ status: 'OVERLOADED', limitSource: 'CORRIDOR', maxAxleLoadTonnes: 20 });
    expect(out.hold.held).toBe(true);
  });

  it('a corridor whose axle load varies by section is judged on its most restrictive section', async () => {
    // North publishes 20 t generally but only 18.5 t Empangeni–Nkwalini. A weighbridge does
    // not know the route, so the 18.5 t floor is what it can safely hold to.
    const h = make({ verifiedCorridor: { limit: null, status: 'PARTIAL' } });
    h.corridors.rows[0].maxAxleLoadTonnes = 20;
    h.corridors.rows[0].envelopeExceptions = [{ kind: 'AXLE_LOAD', sections: 'Empangeni – Nkwalini', tonnes: 18.5 }];
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 76 }) as any, MANAGER, NOW); // 19 t/axle × 4
    expect(out.reading).toMatchObject({ limitSource: 'CORRIDOR', maxAxleLoadTonnes: 18.5, status: 'OVERLOADED' });
  });

  it('an entered limit alone is MANUAL and is judged', async () => {
    const h = make();
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 90, maxAxleLoadTonnes: 20 }) as any, MANAGER, NOW);
    expect(out.reading).toMatchObject({ status: 'OVERLOADED', limitSource: 'MANUAL', maxAxleLoadTonnes: 20, allowedTonnes: 80, excessTonnes: 10 });
    expect(out.hold.held).toBe(true);
  });

  it('an entered limit can TIGHTEN a verified one (a wagon rated below the corridor)…', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 75, maxAxleLoadTonnes: 18 }) as any, MANAGER, NOW); // 18 × 4 = 72
    expect(out.reading).toMatchObject({ status: 'OVERLOADED', limitSource: 'MANUAL', maxAxleLoadTonnes: 18, allowedTonnes: 72, excessTonnes: 3 });
  });

  it('…but can NEVER relax it: a higher figure is ignored and the corridor limit stands', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 90, maxAxleLoadTonnes: 30 }) as any, MANAGER, NOW);
    expect(out.reading).toMatchObject({ status: 'OVERLOADED', limitSource: 'CORRIDOR', maxAxleLoadTonnes: 20, allowedTonnes: 80, excessTonnes: 10 });
    expect(out.hold.held).toBe(true);
  });

  it('the axle count: the registered count; an entered one can only be SMALLER (stricter); with neither the reading is UNVERIFIED', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment({ wagons: [wagon('W1', 4), wagon('W2', null)] });
    expect((await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }) as any, MANAGER, NOW)).reading.axles).toBe(4);
    expect((await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70, axles: 2 }) as any, MANAGER, NOW)).reading).toMatchObject({ axles: 2, status: 'OVERLOADED', allowedTonnes: 40 });
    const none = await h.svc.recordReading('A', dto(c.id, { wagonNumber: 'W2', actualTonnes: 70 }) as any, MANAGER, NOW);
    expect(none.reading).toMatchObject({ status: 'UNVERIFIED', axles: null });
    expect(none.evaluation.reason).toMatch(/axle count/);
  });

  describe('an entered axle count can NEVER relax the check (allowed mass is limit × axles, so a bigger count would clear an overload)', () => {
    it('more axles than the wagon is registered with: the registered count is used, and the reading says so', async () => {
      const h = make({ verifiedCorridor: { limit: 20 } });
      const c = h.seedConsignment({ wagons: [wagon('W1', 4)] }); // 20 t × 4 = 80 t allowed
      const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 90, axles: 8 }) as any, MANAGER, NOW); // 8 axles would allow 160 t
      expect(out.reading).toMatchObject({ axles: 4, allowedTonnes: 80, excessTonnes: 10, status: 'OVERLOADED' });
      expect(out.hold.held).toBe(true);
      expect(out.evaluation.reason).toContain('The 8 axles entered exceed the 4 registered for W1, so the registered count was used');
      expect(out.evaluation.reason).toMatch(/correct the wagon register/);
    });

    it('typing a bigger count into a RE-WEIGH does not lift a hold that the real axle count would keep', async () => {
      const h = make({ verifiedCorridor: { limit: 20 } });
      const c = h.seedConsignment({ wagons: [wagon('W1', 4)] });
      await h.svc.recordReading('A', dto(c.id, { wagonNumber: 'W1', actualTonnes: 90 }) as any, MANAGER, NOW); // 90 t > 20 × 4 = 80 t → held
      expect(h.consignment(c.id).holdStatus).toBe('HOLD_FOR_LOAD_ADJUSTMENT');
      const later = new Date(NOW.getTime() + 60 * MIN);
      jest.useFakeTimers().setSystemTime(later);
      try {
        const out = await h.svc.recordReading('A', dto(c.id, { wagonNumber: 'W1', actualTonnes: 90, axles: 12 }) as any, MANAGER, later);
        expect(out.reading.status).toBe('OVERLOADED');
        expect(out.hold).toMatchObject({ held: true, changed: false });
      } finally {
        jest.useRealTimers();
      }
      expect(h.consignment(c.id).holdStatus).toBe('HOLD_FOR_LOAD_ADJUSTMENT');
    });

    it('the same count, or fewer, is accepted without comment (fewer only tightens)', async () => {
      const h = make({ verifiedCorridor: { limit: 20 } });
      const c = h.seedConsignment({ wagons: [wagon('W1', 4)] });
      const same = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70, axles: 4 }) as any, MANAGER, NOW);
      expect(same.reading.axles).toBe(4);
      expect(same.evaluation.reason).not.toMatch(/registered count was used/);
      const fewer = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70, axles: 3 }) as any, MANAGER, NOW);
      expect(fewer.reading).toMatchObject({ axles: 3, allowedTonnes: 60, status: 'OVERLOADED' });
      expect(fewer.evaluation.reason).not.toMatch(/registered count was used/);
    });

    it('a wagon with NO registered count is judged on the entered one (the only information there is)', async () => {
      const h = make({ verifiedCorridor: { limit: 20 } });
      const c = h.seedConsignment({ wagons: [wagon('W2', null)] });
      const out = await h.svc.recordReading('A', dto(c.id, { wagonNumber: 'W2', actualTonnes: 70, axles: 4 }) as any, MANAGER, NOW);
      expect(out.reading).toMatchObject({ axles: 4, allowedTonnes: 80, status: 'WITHIN_LIMIT' });
    });

    it('the audit entry records what was entered, what was registered and whether the entry was overridden', async () => {
      const h = make({ verifiedCorridor: { limit: 20 } });
      const c = h.seedConsignment({ wagons: [wagon('W1', 4)] });
      await h.svc.recordReading('A', dto(c.id, { actualTonnes: 90, axles: 8 }) as any, MANAGER, NOW);
      const entry = h.audit.record.mock.calls.map(([e]: any) => e).find((e: any) => e.action === RAIL_AUDIT_ACTION.WEIGHBRIDGE_READING_RECORDED);
      expect(entry.metadata).toMatchObject({ axles: 4, axlesEntered: 8, axlesRegistered: 4, axlesOverridden: true });
    });
  });

  it('the corridor is found by alias, route name or code, exactly (no fuzzy matching)', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    for (const text of ['Cape 2', 'ore', 'COR-ORE']) {
      const c = h.seedConsignment({ corridor: text, consignmentNumber: `R-${text}` });
      expect((await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }) as any, MANAGER, NOW)).reading.limitSource).toBe('CORRIDOR');
    }
    const other = h.seedConsignment({ corridor: 'Orex line', consignmentNumber: 'R-other' });
    expect((await h.svc.recordReading('A', dto(other.id, { actualTonnes: 70 }) as any, MANAGER, NOW)).reading).toMatchObject({ limitSource: 'NONE', corridorCode: null });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('the hold', () => {
  const over = (h: ReturnType<typeof make>, id: string, wagonNumber = 'W1', actualTonnes = 90) => h.svc.recordReading('A', dto(id, { wagonNumber, actualTonnes }) as any, MANAGER, NOW);

  it('an overloaded wagon puts the consignment on HOLD_FOR_LOAD_ADJUSTMENT, with a reason, once, and audits it', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    const out = await over(h, c.id);
    expect(out.hold).toMatchObject({ held: true, status: 'HOLD_FOR_LOAD_ADJUSTMENT', changed: true, totalExcessTonnes: 10, wagons: [{ wagonNumber: 'W1', excessTonnes: 10 }] });
    // 10 t over is past the §5.2.11 safety line (more than 3 t), so the reason is the safety
    // stop rather than the ordinary "reduce and re-weigh" wording. See the next test.
    expect(out.hold.safetyStop).toBe(true);
    expect(out.hold.reason).toBe('Safety stop (§5.2.11): W1 (10 t over) is more than 3 t over and shall not be allowed to proceed to its destination due to safety considerations. Remove the wagon from the train.');
    expect(h.consignment(c.id)).toMatchObject({ holdStatus: 'HOLD_FOR_LOAD_ADJUSTMENT', holdSetAt: NOW, holdClearedAt: null, holdReason: out.hold.reason });
    expect(h.actions()).toEqual([RAIL_AUDIT_ACTION.WEIGHBRIDGE_READING_RECORDED, RAIL_AUDIT_ACTION.CONSIGNMENT_HOLD_SET]);
    expect(h.entries()[1]).toMatchObject({ action: 'consignment.held_for_load_adjustment', targetType: 'rail_consignment', targetId: c.id, actorId: 'u-mgr', metadata: { totalExcessTonnes: 10 } });
  });

  it('an overload of 3 t or less is a load adjustment, not a §5.2.11 safety stop', async () => {
    // 20 t x 4 axles = 80 t allowed. 82 t is 2 t over: the wagon is overweight but the
    // Network Statement does not forbid it from proceeding, so the hold says re-weigh.
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    const out = await over(h, c.id, 'W1', 82);
    expect(out.hold).toMatchObject({ held: true, status: 'HOLD_FOR_LOAD_ADJUSTMENT', safetyStop: false });
    expect(out.hold.wagons[0]).toMatchObject({ excessTonnes: 2, mustNotProceed: false });
    expect(out.hold.reason).toBe('Overloaded: W1 (2 t over). Reduce the load and re-weigh the wagon within its limit.');
  });

  it('a wagon within its limit does not hold the consignment', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    const out = await over(h, c.id, 'W1', 70);
    expect(out.hold).toMatchObject({ held: false, status: 'NONE', changed: false, reason: null });
    expect(h.consignment(c.id).holdStatus).toBe('NONE');
    expect(h.actions()).toEqual([RAIL_AUDIT_ACTION.WEIGHBRIDGE_READING_RECORDED]); // no hold entry
  });

  it('re-weighing the wagon within its limit LIFTS the hold, and audits that', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    // Pin the clock BEFORE the first reading. FakeTable stamps createdAt from the wall clock,
    // so a real-time first reading outranks the mocked second reading once the suite runs after
    // NOW+30min — a time-bomb (green in the morning, red in the afternoon) on identical code.
    jest.useFakeTimers().setSystemTime(NOW);
    try {
      const first = await over(h, c.id);
      h.audit.record.mockClear();
      const later = new Date(NOW.getTime() + 30 * MIN);
      jest.setSystemTime(later); // the second reading is RECORDED later
      const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 78 }) as any, MANAGER, later);
      expect(out.hold).toMatchObject({ held: false, status: 'NONE', changed: true });
      expect(h.consignment(c.id)).toMatchObject({ holdStatus: 'NONE', holdReason: null, holdClearedAt: later });
      expect(h.actions()).toEqual([RAIL_AUDIT_ACTION.WEIGHBRIDGE_READING_RECORDED, RAIL_AUDIT_ACTION.CONSIGNMENT_HOLD_CLEARED]);
      expect(h.entries()[1].metadata).toMatchObject({ previousReason: first.hold.reason });
    } finally {
      jest.useRealTimers();
    }
  });

  it('a hold on two wagons needs BOTH re-weighed: fixing one leaves the hold on the other, with an updated reason and no second "set" entry', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    // Pin the clock BEFORE the first readings (see the test above: a real-time first
    // reading outranks the mocked re-weigh once the suite runs after NOW+60min).
    jest.useFakeTimers().setSystemTime(NOW);
    try {
      await over(h, c.id, 'W1', 90);
      await over(h, c.id, 'W2', 85);
      expect(h.actions().filter((a) => a === RAIL_AUDIT_ACTION.CONSIGNMENT_HOLD_SET)).toHaveLength(1);
      // Both wagons are more than 3 t over, so this is a §5.2.11 safety stop on both.
    expect(h.consignment(c.id).holdReason).toBe('Safety stop (§5.2.11): W1 (10 t over), W2 (5 t over) are more than 3 t over and shall not be allowed to proceed to their destination due to safety considerations. Remove these wagons from the train.');
      const firstHeldAt = h.consignment(c.id).holdSetAt;

      jest.setSystemTime(new Date(NOW.getTime() + 60 * MIN));
      const out = await h.svc.recordReading('A', dto(c.id, { wagonNumber: 'W1', actualTonnes: 79 }) as any, MANAGER, new Date(NOW.getTime() + 60 * MIN));
      expect(out.hold).toMatchObject({ held: true, changed: false, totalExcessTonnes: 5, wagons: [{ wagonNumber: 'W2', excessTonnes: 5 }] });
      // W1 is fixed but W2 is still 5 t over — still past the 3 t safety line.
    expect(h.consignment(c.id).holdReason).toBe('Safety stop (§5.2.11): W2 (5 t over) is more than 3 t over and shall not be allowed to proceed to its destination due to safety considerations. Remove the wagon from the train.');
      expect(h.consignment(c.id).holdSetAt).toEqual(firstHeldAt); // when the hold began does not move
      expect(h.actions().filter((a) => a === RAIL_AUDIT_ACTION.CONSIGNMENT_HOLD_SET)).toHaveLength(1);
      expect(h.actions().filter((a) => a === RAIL_AUDIT_ACTION.CONSIGNMENT_HOLD_CLEARED)).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('an UNVERIFIED reading neither sets nor clears a hold (it says nothing about the limit)', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment({ wagons: [wagon('W1', 4), wagon('W2', null)] });
    await over(h, c.id, 'W1', 90); // held
    await h.svc.recordReading('A', dto(c.id, { wagonNumber: 'W2', actualTonnes: 70 }) as any, MANAGER, NOW); // W2: no axles → UNVERIFIED
    expect(h.consignment(c.id).holdStatus).toBe('HOLD_FOR_LOAD_ADJUSTMENT');
  });

  it('a re-weigh that is STILL over the limit keeps the hold — the stricter of an entered and the verified limit applies', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    // Pin the clock BEFORE the first reading (see above: the suite must not depend on wall time).
    jest.useFakeTimers().setSystemTime(NOW);
    try {
      await over(h, c.id, 'W1', 90);
      const later = new Date(NOW.getTime() + 60 * MIN);
      jest.setSystemTime(later);
      // 70 t on ONE axle against min(20, 30) = 20 t allowed: still overloaded, so nothing is lifted.
      const out = await h.svc.recordReading('A', dto(c.id, { wagonNumber: 'W1', actualTonnes: 70, axles: 1, maxAxleLoadTonnes: 30 }) as any, MANAGER, later);
      expect(out.reading).toMatchObject({ status: 'OVERLOADED', allowedTonnes: 20, excessTonnes: 50 });
      expect(out.hold).toMatchObject({ held: true, changed: false, totalExcessTonnes: 50 });
      expect(h.consignment(c.id).holdStatus).toBe('HOLD_FOR_LOAD_ADJUSTMENT');
    } finally {
      jest.useRealTimers();
    }
  });

  it('a later overloaded reading re-imposes a hold that had been lifted', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    // Pin the clock BEFORE the first reading (see above: the suite must not depend on wall time).
    jest.useFakeTimers().setSystemTime(NOW);
    try {
      await over(h, c.id, 'W1', 90);
      jest.setSystemTime(new Date(NOW.getTime() + 60 * MIN));
      await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }) as any, MANAGER, new Date(NOW.getTime() + 60 * MIN));
      expect(h.consignment(c.id).holdStatus).toBe('NONE');
      jest.setSystemTime(new Date(NOW.getTime() + 120 * MIN));
      await h.svc.recordReading('A', dto(c.id, { actualTonnes: 95 }) as any, MANAGER, new Date(NOW.getTime() + 120 * MIN));
      expect(h.consignment(c.id)).toMatchObject({ holdStatus: 'HOLD_FOR_LOAD_ADJUSTMENT', holdClearedAt: null });
      expect(h.actions().filter((a) => a === RAIL_AUDIT_ACTION.CONSIGNMENT_HOLD_SET)).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('holds are per consignment: tenant A\'s hold is invisible to — and unaffected by — tenant B', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const a = h.seedConsignment({ companyId: 'A' });
    const b = h.seedConsignment({ companyId: 'B', consignmentNumber: 'RAIL-B' });
    await over(h, a.id, 'W1', 90);
    expect(h.consignment(a.id).holdStatus).toBe('HOLD_FOR_LOAD_ADJUSTMENT');
    expect(h.consignment(b.id).holdStatus).toBe('NONE');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('the record itself', () => {
  it('readings are append-only: recording never edits or deletes an earlier one', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    await h.svc.recordReading('A', dto(c.id, { actualTonnes: 90 }) as any, MANAGER, NOW);
    await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }) as any, MANAGER, NOW);
    expect(h.readings.rows).toHaveLength(2);
    expect(h.readings.update).not.toHaveBeenCalled();
    expect(h.readings.updateMany).not.toHaveBeenCalled();
    expect(h.readings.delete).not.toHaveBeenCalled();
  });

  it('stores who recorded it, the weighbridge name and a trimmed note', async () => {
    const h = make();
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { weighbridge: '  Hotazel WB-2 ', note: '  second pass  ' }) as any, MANAGER, NOW);
    expect(out.reading).toMatchObject({ companyId: 'A', consignmentId: c.id, wagonId: 'wag-W1', weighbridge: 'Hotazel WB-2', note: 'second pass', createdById: 'u-mgr', createdByEmail: 'mia@toc.co.za' });
    // The catalog now supplies Ore at 30 t, so this reading is judged against a real limit.
    expect(h.entries()[0]).toMatchObject({ action: 'weighbridge.reading_recorded', targetType: 'rail_weighbridge_reading', targetName: 'RAIL-1 W1', metadata: { companyId: 'A', wagonNumber: 'W1', limitSource: 'CORRIDOR' } });
  });

  it('an audit failure never loses the reading or the hold', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const h = make({ verifiedCorridor: { limit: 20 } });
    h.audit.record.mockRejectedValue(new Error('audit store down'));
    const c = h.seedConsignment();
    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 90 }) as any, MANAGER, NOW);
    expect(out.hold.held).toBe(true);
    expect(h.readings.rows).toHaveLength(1);
    expect(h.consignment(c.id).holdStatus).toBe('HOLD_FOR_LOAD_ADJUSTMENT');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Tenant isolation — the properties every boundary here must hold
//
// These do not assert on arguments; they assert on what the database would
// have done. A service can satisfy every test above by passing the right
// `companyId` into the right `where` clause and still be one refactor from a
// leak — the clause is a convention, the tenant context is the mechanism.
// ═══════════════════════════════════════════════════════════════════════════════
describe('tenant isolation', () => {
  it('leaves no tenant-table query outside a context, across every method', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    h.consignments.seed({ id: 'con-b', companyId: 'B', consignmentNumber: 'RAIL-B', status: 'LOADING', corridor: 'Ore', holdStatus: 'NONE', holdReason: null, holdSetAt: null, holdClearedAt: null, wagons: [] });

    await h.svc.list('A', {});
    await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }), MANAGER, NOW);

    expect(h.ops.length).toBeGreaterThan(0);
    // Under real RLS each of these would have matched zero rows: the operator
    // would see an empty weighbridge and no hold, which is a silent failure —
    // no error, no audit, just a wagon nobody knows is overweight.
    expect(h.ops.filter((o) => !o.inTenant)).toEqual([]);
    expect(h.tenants.length).toBeGreaterThan(0);
    expect(h.tenants.every((t) => t === 'A')).toBe(true);
    // And every one of them on the transaction's own connection. `recordReading`
    // takes an advisory lock for the consignment and then reads the corridor
    // limits it will weigh against; a corridor read on a second connection is
    // not merely a different snapshot, it is a deadlock waiting to happen —
    // the transaction holds the lock, and the pool has one fewer connection
    // to serve a query that cannot return until the transaction commits.
    expect(h.escapes).toEqual([]);
  });

  it("list returns none of another tenant's readings", async () => {
    const h = make();
    const c = h.seedConsignment();
    await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }), MANAGER, NOW);
    // A reading that carries another tenant's id straight in the row.
    h.readings.seed({ id: 'theirs', companyId: 'B', consignmentId: c.id, wagonNumber: 'W9', actualTonnes: 999, status: 'OVER', createdAt: NOW });

    const listed = await h.svc.list('A', {});

    expect(listed.map((r: any) => r.id)).not.toContain('theirs');
    expect(listed.every((r: any) => r.companyId === 'A')).toBe(true);
  });

  it("never derives a hold from another tenant's readings", async () => {
    // The hold is computed from every reading on the consignment. If a foreign
    // reading were visible, tenant B could put tenant A's consignment on hold —
    // or worse, lift it — by writing rows into the same consignment id.
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    h.readings.seed({
      id: 'theirs', companyId: 'B', consignmentId: c.id, wagonId: 'wag-W1', wagonNumber: 'W1',
      actualTonnes: 500, axles: 4, maxAxleLoadTonnes: 20, allowedTonnes: 80, excessTonnes: 420,
      status: 'OVERLOADED', limitSource: 'CORRIDOR',
      // The hold follows the LATEST reading of each wagon, so this one has to
      // postdate the reading under test or it never influences the decision —
      // and the test would pass for the wrong reason.
      createdAt: new Date(Date.now() + 86_400_000),
    });

    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }), MANAGER, NOW);

    expect(out.hold.held).toBe(false);
    expect(h.consignment(c.id).holdStatus).toBe('NONE');
  });

  it('refuses a blank tenant rather than isolating nothing', async () => {
    // A boundary that cannot establish a tenant must fail, never quietly
    // proceed with isolation switched off. `withTenant('')` sets no
    // app.company_id, which makes the RLS policy step aside and every tenant's
    // rows visible — while the coverage audit still counts the call as
    // protected.
    const h = make();
    const c = h.seedConsignment();

    await expect(h.svc.list('', {})).rejects.toThrow(/non-empty companyId/);
    await expect(h.svc.recordReading('', dto(c.id), MANAGER, NOW)).rejects.toThrow(/non-empty companyId/);
    expect(h.tenants).toEqual([]);
  });

  it('reads corridor reference data outside the tenant context, and that is correct', async () => {
    // railCorridorNode carries no companyId. It is platform data every tenant
    // sees the same copy of, so it is deliberately not guarded — guarding it
    // would make every corridor lookup return nothing.
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();

    const out = await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }), MANAGER, NOW);

    // 20 t × 4 axles = 80 t allowed: the corridor limit was found, so the
    // reference read works.
    expect(out.evaluation.allowedTonnes).toBe(80);
    // And it was not counted as a tenant-table operation.
    expect(h.ops.every((o) => o.table !== 'railCorridorNode')).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// One decision, one transaction
// ═══════════════════════════════════════════════════════════════════════════════
describe('recording a reading is one atomic decision', () => {
  it('leaves no reading behind when the hold cannot be written', async () => {
    // The reason the four steps share a transaction. Split across separate
    // statements the reading commits and the hold does not, leaving a
    // consignment whose recorded weight contradicts the hold it carries — and a
    // train may depart on the strength of it.
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    const before = snapshot(h.readings, h.consignments);
    (h.prisma.railConsignment.update as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('hold write failed');
    });

    await expect(
      h.svc.recordReading('A', dto(c.id, { actualTonnes: 90 }), MANAGER, NOW),
    ).rejects.toThrow('hold write failed');

    expect(snapshot(h.readings, h.consignments)).toBe(before);
    expect(h.readings.rows).toHaveLength(0);
    expect(h.consignment(c.id).holdStatus).toBe('NONE');
  });

  it('names the tenant on the hold updates, not merely the consignment id', async () => {
    // Both writes are inside the tenant context, so RLS would scope them
    // anyway — but a where clause that is redundant today is the one a future
    // edit relies on when the context is gone. Named, so it can be asserted.
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();

    // Over the limit: sets a hold.
    await h.svc.recordReading('A', dto(c.id, { actualTonnes: 90 }), MANAGER, NOW);
    // Back within it: lifts the hold.
    await h.svc.recordReading('A', dto(c.id, { actualTonnes: 70 }), MANAGER, NOW);

    const calls = (h.prisma.railConsignment.update as jest.Mock).mock.calls;
    expect(calls.length).toBe(2);
    for (const [args] of calls) {
      expect(args.where).toEqual({ id: c.id, companyId: 'A' });
    }
  });

  it('writes the reading and the hold in ONE context', async () => {
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();

    await h.svc.recordReading('A', dto(c.id, { actualTonnes: 90 }), MANAGER, NOW);

    // One context for the whole decision — not one per step.
    expect(h.tenants).toEqual(['A']);
  });

  it('audits only once the work has committed', async () => {
    // An audit entry written inside the transaction would be rolled back with
    // the work it describes; one written between the reading and the hold could
    // describe a hold that was never set.
    const h = make({ verifiedCorridor: { limit: 20 } });
    const c = h.seedConsignment();
    (h.prisma.railConsignment.update as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('hold write failed');
    });

    await expect(
      h.svc.recordReading('A', dto(c.id, { actualTonnes: 90 }), MANAGER, NOW),
    ).rejects.toThrow('hold write failed');

    expect(h.actions()).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Serialising the decision
//
// One transaction keeps the four steps together, but READ COMMITTED still lets
// two operators weighing two wagons of the same consignment each derive a hold
// from a set that excludes the other's. The second then blocks on the first's
// row lock and, when released, overwrites the hold with its own stale decision:
// a wagon found 5 t over the limit is cleared by a clean reading of a different
// wagon that never saw it. The hold is what tells a train it may depart.
//
// What these tests pin is the CALL SITE — that the lock is taken, first, on the
// right key, in the transaction-scoped form. The blocking itself is a property
// of PostgreSQL and is proved where it can be observed, against a real server
// in `scripts/advisory-lock-semantics.test.mjs`.
// ═══════════════════════════════════════════════════════════════════════════════
describe('the hold decision is serialised per consignment', () => {
  it('takes a transaction-scoped advisory lock before it reads anything', async () => {
    const h = make();
    const c = h.seedConsignment();

    await h.svc.recordReading('A', dto(c.id), MANAGER, NOW);

    expect(h.raw).toHaveLength(1);
    const { sql } = h.raw[0];
    // `_xact_`, not the session form. `pg_advisory_lock` survives the commit,
    // so it would stay on the pooled connection and serialise unrelated
    // requests for the life of the process. (The session form is not a
    // substring of the xact form, so this negative assertion bites.)
    expect(sql).toContain('pg_advisory_xact_lock');
    expect(sql).not.toContain('pg_advisory_lock');

    // Before every table read, not merely before the hold write: a lock taken
    // after the readings have been read guards a snapshot that is already
    // stale, which is the exact race it exists to close.
    expect(h.ops[0]).toMatchObject({ table: '$raw', op: '$executeRaw', inTenant: true, tenant: 'A' });
    expect(h.ops.filter((o) => o.table === '$raw')).toHaveLength(1);
  });

  it('keys the lock on the consignment, so two consignments never wait on each other', async () => {
    const h = make();
    const c1 = h.seedConsignment({ consignmentNumber: 'RAIL-1' });
    const c2 = h.seedConsignment({ consignmentNumber: 'RAIL-2', wagons: [wagon('W1')] });

    await h.svc.recordReading('A', dto(c1.id), MANAGER, NOW);
    await h.svc.recordReading('A', dto(c2.id), MANAGER, NOW);

    expect(h.raw).toHaveLength(2);
    for (const { sql, values } of h.raw) {
      expect(values).toHaveLength(2);
      expect(values[0]).toBe('rail-weighbridge-hold-decision:');
      // Bound, not interpolated: two placeholders, and neither value appears in
      // the statement text — so a consignment id containing a quote cannot
      // alter the SQL.
      expect(sql).toContain('$1');
      expect(sql).toContain('$2');
      expect(sql).not.toContain(values[1] as string);
      // A placeholder wrapped in quotes is not a placeholder — it is a literal
      // `$2`, and the value is being spliced in as text. `expect(sql).toContain`
      // alone cannot tell the two apart, so the quotes are ruled out directly.
      expect(sql).not.toMatch(/'\s*\$\d+\s*'/);
    }
    expect(h.raw[0].values).toContain(c1.id);
    expect(h.raw[1].values).toContain(c2.id);
    // The key differs per consignment — and the namespace is bound too, so the
    // hash does not land in the bare 64-bit space every other advisory-lock
    // user in the database shares.
    expect(h.raw[0].values).not.toEqual(h.raw[1].values);
  });

  it('takes no lock when there is no decision to serialise', async () => {
    // `list` reads, and reads alone need no lock: two readers cannot disagree.
    // Taking one anyway would serialise the weighbridge screen behind every
    // weighing, for no correctness gained.
    const h = make();
    await h.svc.list('A');
    expect(h.raw).toEqual([]);
    expect(h.ops.filter((o) => o.table === '$raw')).toEqual([]);
  });
});
