import { Test } from '@nestjs/testing';
import { RailNetworkService } from './rail-network.service';
import { PrismaService, assertCompanyId } from '../prisma/prisma.service';

/**
 * Rail networks and their escalation ladders.
 *
 * The bug these tests exist for: the ladder was an enum whose values name
 * Transnet posts, and every tenant saw it. An operator in another country
 * watched their deviations escalate to a TRIM job title that does not exist
 * in their market, on Transnet's clock.
 *
 * So two things are pinned. First, that Transnet's ladder is reproduced
 * exactly — this refactor must not move a single existing item, and the
 * boundary tests below are the old switch statement written out. Second, that
 * a different network gets a different ladder, which is the whole point: if a
 * second network resolves to Transnet's titles, this change has accomplished
 * nothing and should not have been made.
 */

/**
 * A Prisma fake that behaves the way the database actually does.
 *
 * Both tables this service reads sit behind `app_tenant_guard_shared`:
 *
 *   companyId IS NULL OR companyId = app_tenant()
 *     OR (app_tenant() IS NULL AND NOT rls_strict)
 *
 * so a row with a NULL companyId is shared platform data — visible inside
 * every tenant and with no tenant at all — and a row owned by a tenant is
 * visible only inside that tenant's context. The fake enforces this from the
 * CONNECTION, not from the WHERE clause, because that is where the real
 * policy is applied and it is the only way a test can tell a scoped read from
 * an unscoped read that happens to carry the right id.
 *
 * It models the STRICT branch: with no context open, tenant-owned rows are
 * invisible. That is Phase 2. A fake modelling the lax branch would let a
 * test pass today and mean nothing the day `rls_strict` is switched on,
 * which is the exact gap this whole service is being hardened against.
 */
function fakePrisma(seed: { rungs?: any[]; networks?: any[] } = {}) {
  const rungs = seed.rungs ?? [];
  const networks = seed.networks ?? [];
  /** Every context opened, in order — asserted on directly. */
  const opened: string[] = [];
  let current: string | null = null;

  const shared = (row: any) => row.companyId === null || row.companyId === undefined;
  const guard = (row: any) => (current === null ? shared(row) : shared(row) || row.companyId === current);

  const matches = (row: any, where: any = {}): boolean => {
    for (const [key, val] of Object.entries(where)) {
      if (val === undefined) continue;
      if (key === 'OR') {
        if (!Array.isArray(val) || !val.some((clause: any) => matches(row, clause))) return false;
        continue;
      }
      if (row[key] !== val) return false;
    }
    return true;
  };

  const tx = {
    railEscalationRung: {
      findMany: jest.fn(async ({ where, orderBy }: any = {}) => {
        const rows = rungs.filter((r) => guard(r) && matches(r, where));
        const spec = Array.isArray(orderBy) ? orderBy[0] : orderBy;
        const [[field, dir]] = Object.entries(spec ?? { afterHours: 'asc' }) as [string, string][];
        return [...rows].sort((a, b) => (dir === 'desc' ? b[field] - a[field] : a[field] - b[field]));
      }),
    },
    railNetwork: {
      findFirst: jest.fn(async ({ where }: any = {}) => networks.find((n) => guard(n) && matches(n, where)) ?? null),
    },
  };

  const withTenant = jest.fn(async (companyId: string, fn: any) => {
    // The production guard, imported rather than reimplemented: an empty
    // tenant must refuse to run, not silently isolate nothing.
    assertCompanyId(companyId);
    opened.push(companyId);
    const previous = current;
    current = companyId;
    try {
      return await fn(tx);
    } finally {
      current = previous;
    }
  });

  return {
    ...tx,
    withTenant,
    /**
     * Sits next to `withTenant` deliberately. A double that defines one
     * without the other is a trap: a service that adopts `scoped` throws
     * "scoped is not a function", and where the call sits inside a try/catch
     * the effect simply never happens and the test reports a domain bug
     * instead of a missing stub. The repo's parity check fails the build on
     * exactly that.
     */
    scoped: async (companyId: string, tx2: any, fn: any) =>
      tx2 ? fn(tx2) : withTenant(companyId, fn),
    opened,
  } as any;
}

const rung = (over: Record<string, any>) => ({
  id: `r-${over.code}`,
  networkId: 'net-x',
  title: 'Untitled',
  role: null,
  afterHours: 0,
  ordinal: 10,
  isManualOnly: false,
  isTerminal: false,
  legacyStage: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  ...over,
});

async function build(rungs: any[] = [], networks: any[] = []) {
  return (await buildWith(rungs, networks)).svc;
}

/** As `build`, but hands back the fake so a test can assert on which tenant
 *  contexts were opened — the mechanism, not just the outcome. */
async function buildWith(rungs: any[] = [], networks: any[] = []) {
  const prisma = fakePrisma({ rungs, networks });
  const mod = await Test.createTestingModule({
    providers: [RailNetworkService, { provide: PrismaService, useValue: prisma }],
  }).compile();
  return { svc: mod.get(RailNetworkService), prisma };
}

describe('RailNetworkService — the Transnet ladder is reproduced exactly', () => {
  // The previous implementation was:
  //   hours <= 24  -> LIAISON_MANAGER_24H
  //   hours <= 48  -> HEAD_LIAISON_48H
  //   hours <= 96  -> HEAD_NSPO_72H
  //   else         -> ROUTE_LOGISTICS_FORUM
  // Each case below is that switch, written out. Changing a threshold fails here.
  // `afterHours` is exclusive: an item at exactly 24h is still with the
  // liaison manager and moves only once 24h has been passed. These boundaries
  // are taken from the handshake suite, which was written against the ladder
  // as delivered in the source — not invented here.
  const cases: Array<[number, string]> = [
    [0, 'liaison-manager'],
    [1, 'liaison-manager'],
    [23, 'liaison-manager'],
    [24, 'liaison-manager'], // inclusive: still the liaison manager
    [24.01, 'head-access-seeker'],
    [47, 'head-access-seeker'],
    [48, 'head-access-seeker'], // inclusive
    [48.01, 'head-nspo'],
    [72, 'head-nspo'],
    [96, 'head-nspo'], // inclusive: NSP&O holds until 96h is passed
    [96.01, 'route-logistics-forum'],
    [200, 'route-logistics-forum'],
  ];

  it.each(cases)('%i hours elapsed resolves to %s', async (hours, code) => {
    const svc = await build();
    const resolved = await svc.rungForElapsedHours(null, hours);
    expect(resolved?.code).toBe(code);
  });

  it('carries the Transnet job titles, not generic ones', async () => {
    const svc = await build();
    const resolved = await svc.rungForElapsedHours(null, 30);
    expect(resolved?.role).toBe('TRIM Head of Access Seeker Service');
  });

  it('maps every legacy enum value onto a rung', async () => {
    const svc = await build();
    for (const stage of [
      'LIAISON_MANAGER_24H',
      'HEAD_LIAISON_48H',
      'HEAD_NSPO_72H',
      'ROUTE_LOGISTICS_FORUM',
      'REGULATOR_DISPUTE',
    ] as const) {
      const found = await svc.rungForLegacyStage(null, stage);
      expect(found).toBeTruthy();
      expect(found?.legacyStage).toBe(stage);
    }
  });
});

describe('RailNetworkService — another network gets another ladder', () => {
  // A UK-style operator: 12/36/72-hour ladder, its own job titles, no TRIM.
  const networkRail = [
    rung({ networkId: 'net-uk', code: 'duty-controller', title: 'Duty Access Controller', role: 'Network Rail Duty Access Controller', afterHours: 0, ordinal: 10, legacyStage: null }),
    rung({ networkId: 'net-uk', code: 'access-manager', title: 'Access Manager', role: 'Network Rail Access Manager', afterHours: 12, ordinal: 20, legacyStage: null }),
    rung({ networkId: 'net-uk', code: 'head-access', title: 'Head of Access', role: 'Network Rail Head of Access', afterHours: 36, ordinal: 30, legacyStage: null }),
    rung({ networkId: 'net-uk', code: 'orr-referral', title: 'Referral to ORR', role: 'Office of Rail and Road', afterHours: 72, ordinal: 40, isTerminal: true, legacyStage: null }),
    rung({ networkId: 'net-uk', code: 'regulator-dispute', title: 'Dispute with the Regulator', role: 'Office of Rail and Road', afterHours: 72, ordinal: 50, isManualOnly: true, isTerminal: true, legacyStage: null }),
  ];

  it('resolves on that network’s clock, not Transnet’s', async () => {
    const svc = await build(networkRail);
    // 30h is mid-ladder on Transnet (Head of Access Seeker Service, 24h)
    // but only the second rung here.
    expect((await svc.rungForElapsedHours('net-uk', 30))?.code).toBe('access-manager');
    expect((await svc.rungForElapsedHours('net-uk', 40))?.code).toBe('head-access');
    expect((await svc.rungForElapsedHours('net-uk', 100))?.code).toBe('orr-referral');
  });

  it('names that network’s people, never Transnet’s', async () => {
    const svc = await build(networkRail);
    const ladder = await svc.ladderFor('net-uk');
    const allText = ladder.map((r) => `${r.title} ${r.role ?? ''}`).join(' ');
    expect(allText).not.toMatch(/TRIM|Transnet|NSP&O|Route Logistics Forum/i);
    expect(allText).toMatch(/Network Rail|ORR|Office of Rail and Road/i);
  });

  it('does not leak one network’s ladder into another', async () => {
    const svc = await build(networkRail);
    const transnet = await svc.rungForElapsedHours('net-transnet', 30);
    // No rows seeded for net-transnet, so it falls back — but it must fall back
    // to Transnet, never to whichever ladder was loaded last.
    expect(transnet?.role).toBe('TRIM Head of Access Seeker Service');
  });
});

describe('RailNetworkService — the rules the enum carried in prose', () => {
  it('the clock never files a regulator dispute', async () => {
    const svc = await build();
    for (const hours of [0, 24, 96, 1000, 100_000]) {
      const resolved = await svc.rungForElapsedHours(null, hours);
      expect(resolved?.isManualOnly).toBe(false);
      expect(resolved?.code).not.toBe('regulator-dispute');
    }
  });

  it('the manual-only rung still exists for a human to choose', async () => {
    const svc = await build();
    const ladder = await svc.ladderFor(null);
    expect(ladder.some((r) => r.code === 'regulator-dispute' && r.isManualOnly)).toBe(true);
  });

  it('an unknown network falls back rather than silently stopping escalation', async () => {
    const svc = await build([]);
    const resolved = await svc.rungForElapsedHours('net-does-not-exist', 200);
    // A null here would mean items stop escalating with no error — the failure
    // mode nobody notices until a dispute is time-barred.
    expect(resolved).toBeTruthy();
    expect(resolved?.code).toBe('route-logistics-forum');
  });
});

describe('RailNetworkService — the default network is tenant-scoped', () => {
  /**
   * The tenant-scope audit caught this, and it is worth a test of its own
   * because the failure is silent: an unscoped `findFirst({ isDefault: true })`
   * returns whichever row the planner reaches first, so a tenant with their
   * own default network can be escalated on another tenant's ladder, or on
   * the platform preset, with nothing logged and nothing thrown.
   *
   * The rule being pinned: a tenant's own default network wins, then the
   * shared platform preset, and never another tenant's.
   */
  function svcWith(networks: Array<Record<string, unknown>>) {
    return new RailNetworkService(fakePrisma({ networks }));
  }

  const preset = { id: 'net-transnet', isDefault: true, companyId: null, code: 'transnet' };
  const tenantA = { id: 'net-a', isDefault: true, companyId: 'A', code: 'a-rail' };
  const tenantB = { id: 'net-b', isDefault: true, companyId: 'B', code: 'b-rail' };

  it("a tenant with their own default gets their own, not the platform's", async () => {
    const svc = svcWith([preset, tenantA]);
    expect((await svc.defaultNetwork('A'))?.id).toBe('net-a');
  });

  it('a tenant with no default of their own falls back to the platform preset', async () => {
    const svc = svcWith([preset, tenantA]);
    expect((await svc.defaultNetwork('C'))?.id).toBe('net-transnet');
  });

  it("never returns another tenant's network", async () => {
    // Row order is the trap: an unscoped findFirst over this array returns
    // tenant B's network for tenant A, silently.
    const svc = svcWith([tenantB, tenantA, preset]);
    expect((await svc.defaultNetwork('A'))?.id).toBe('net-a');
  });

  it('a null companyId reads only the platform preset', async () => {
    const svc = svcWith([tenantB, tenantA, preset]);
    expect((await svc.defaultNetwork(null))?.id).toBe('net-transnet');
  });

  it('returns null when there is no default at all, rather than any network', async () => {
    const svc = svcWith([{ id: 'net-x', isDefault: false, companyId: null, code: 'x' }]);
    expect(await svc.defaultNetwork('A')).toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('RailNetworkService — role labels are per-network, not Transnet', () => {
  /**
   * The attribution and initiator enums name ROLES -- the infrastructure
   * manager, the train operator -- but their values are Transnet's names for
   * those roles: TRIM, PRASA. The logic that decides who bears a cancellation
   * is universal; only the word shown to the operator is not.
   *
   * So this is a labelling problem, not a logic problem, and it is worth being
   * precise about that: no penalty, refund or deadline changes here. What
   * changes is that a UK operator is no longer told their cancellation was
   * caused by "TRIM", an entity with no contractual relationship to them.
   *
   * The enum values stay as they are. They are stable keys that appear in
   * persisted rows, API contracts and DTO validation; renaming them would be a
   * migration and a breaking change to buy a cosmetic improvement.
   */

  const prismaWith = (networks: Array<Record<string, unknown>>) =>
    ({
      railNetwork: {
        findFirst: jest.fn(async ({ where }: any) => {
          const ok = (n: Record<string, unknown>): boolean => {
            if (where?.id && n.id !== where.id) return false;
            if (where?.isDefault !== undefined && !!n.isDefault !== !!where.isDefault) return false;
            if (where && 'companyId' in where && n.companyId !== where.companyId) return false;
            // mirrors the resolver's OR [{ companyId }, { companyId: null }]
            if (Array.isArray(where?.OR)) {
              const allowed = where.OR.some((c: any) =>
                c.companyId === null ? n.companyId === null : n.companyId === c.companyId);
              if (!allowed) return false;
            }
            return true;
          };
          const hit = networks.find(ok);
          return hit ?? null;
        }),
      },
      railEscalationRung: { findMany: jest.fn(async () => []) },
    }) as any;

  it('a Transnet network names the infrastructure manager as Transnet does', async () => {
    const svc = new RailNetworkService(prismaWith([{ id: 'net-transnet', companyId: null, roleLabels: null }]));
    const label = await svc.roleLabel('net-transnet', 'TRIM');
    expect(label).toMatch(/Transnet/);
  });

  it('another network names its own infrastructure manager', async () => {
    const svc = new RailNetworkService(prismaWith([
      { id: 'net-uk', companyId: null, roleLabels: { TRIM: 'Network Rail', TOC: 'Train Operator' } },
    ]));
    expect(await svc.roleLabel('net-uk', 'TRIM')).toBe('Network Rail');
    expect(await svc.roleLabel('net-uk', 'TOC')).toBe('Train Operator');
  });

  it('no Transnet name leaks into another network\'s label', async () => {
    const svc = new RailNetworkService(prismaWith([
      { id: 'net-uk', companyId: null, roleLabels: { TRIM: 'Network Rail', PRASA_OTHER_IM: 'Other Infrastructure Manager' } },
    ]));
    for (const role of ['TRIM', 'PRASA_OTHER_IM']) {
      expect(await svc.roleLabel('net-uk', role)).not.toMatch(/TRIM|Transnet|PRASA/i);
    }
  });

  it('a role the network did not label falls back to the Transnet label, not to nothing', async () => {
    // Partial seeds are the realistic case: someone adds a network and labels
    // what they care about. An unlabelled role must still read as a sentence.
    const svc = new RailNetworkService(prismaWith([
      { id: 'net-uk', companyId: null, roleLabels: { TRIM: 'Network Rail' } },
    ]));
    expect(await svc.roleLabel('net-uk', 'FORCE_MAJEURE')).toBeTruthy();
    expect(await svc.roleLabel('net-uk', 'FORCE_MAJEURE')).toMatch(/force majeure/i);
  });

  it('a role with no label anywhere degrades to the key rather than inventing a name', async () => {
    const svc = new RailNetworkService(prismaWith([{ id: 'net-x', companyId: null, roleLabels: {} }]));
    expect(await svc.roleLabel('net-x', 'SOMETHING_UNHEARD_OF')).toBe('SOMETHING_UNHEARD_OF');
  });

  it('an unknown network still gets a usable Transnet label', async () => {
    const svc = new RailNetworkService(prismaWith([]));
    expect(await svc.roleLabel('net-does-not-exist', 'TRIM')).toMatch(/Transnet/);
  });

  it('every role in the attribution and initiator enums has a Transnet label', async () => {
    // If a role ships with no fallback, the UI renders a raw enum key to an
    // operator trying to work out who owes them money.
    const svc = new RailNetworkService(prismaWith([]));
    for (const role of [
      'TRIM', 'TOC', 'FORCE_MAJEURE', 'UNDETERMINED',
      'YARD_OPERATOR', 'PORT_TERMINAL_OPERATOR', 'PRASA_OTHER_IM',
    ]) {
      const label = await svc.roleLabel(null, role);
      expect(label).not.toBe(role);
      expect(label.length).toBeGreaterThan(2);
    }
  });
});

describe('RailNetworkService — reading a network by id is tenant-scoped', () => {
  /**
   * The tenant-scope audit caught roleLabel() reading by primary key with no
   * tenant in the WHERE clause. An id is not a permission: handed one from
   * anywhere, that query reads another tenant's network just as happily as
   * this tenant's.
   */
  const prismaWith = (networks: Array<Record<string, unknown>>) => fakePrisma({ networks });

  const shared = { id: 'net-preset', companyId: null, roleLabels: { TRIM: 'Transnet' } };
  const mine = { id: 'net-mine', companyId: 'A', roleLabels: { TRIM: 'My Rail' } };
  const theirs = { id: 'net-theirs', companyId: 'B', roleLabels: { TRIM: 'Their Rail' } };

  it("reads the tenant's own network", async () => {
    const svc = new RailNetworkService(prismaWith([shared, mine, theirs]));
    expect(await svc.roleLabel('net-mine', 'TRIM', 'A')).toBe('My Rail');
  });

  it("refuses another tenant's network even when the id is known", async () => {
    // The whole point: knowing the id must not be enough.
    const svc = new RailNetworkService(prismaWith([shared, mine, theirs]));
    expect(await svc.roleLabel('net-theirs', 'TRIM', 'A')).not.toBe('Their Rail');
  });

  it('reads the shared preset for any tenant', async () => {
    const svc = new RailNetworkService(prismaWith([shared, mine, theirs]));
    expect(await svc.roleLabel('net-preset', 'TRIM', 'B')).toBe('Transnet');
  });

  it('with no tenant context, matches only the shared preset — never a tenant row', async () => {
    // Fail closed: an unauthenticated read must not reach tenant-defined data.
    const svc = new RailNetworkService(prismaWith([shared, mine, theirs]));
    expect(await svc.roleLabel('net-mine', 'TRIM')).not.toBe('My Rail');
    expect(await svc.roleLabel('net-preset', 'TRIM')).toBe('Transnet');
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('RailNetworkService — reads run inside a tenant context', () => {
  /**
   * The three sites the tenant-scope audit flagged were all reading with a
   * `companyId` in the WHERE clause and no tenant on the connection. That is
   * a convention, not a boundary: it holds for as long as every caller of
   * every future change to these queries remembers to repeat it, and the
   * moment one does not, the read crosses tenants with the database's
   * blessing. The context is enforcement; the clause is documentation.
   */
  const mine = { id: 'net-mine', companyId: 'A', isDefault: true, roleLabels: { TRIM: 'My Rail' } };

  it('roleLabel opens a context when it is given a tenant', async () => {
    const { svc, prisma } = await buildWith([], [mine]);
    await svc.roleLabel('net-mine', 'TRIM', 'A');
    expect(prisma.opened).toEqual(['A']);
  });

  it('opens none when it is not — there is no tenant to assert, and no context is not the same as the wrong one', async () => {
    const { svc, prisma } = await buildWith([], [mine]);
    await svc.roleLabel('net-mine', 'TRIM');
    // Deliberate: with no tenant only the shared presets are reachable, which
    // is the fail-closed behaviour. Opening a context with an empty id would
    // be worse — it isolates nothing while the audit reports it as covered.
    expect(prisma.opened).toEqual([]);
  });

  it('defaultNetwork answers both reads in ONE context', async () => {
    const { svc, prisma } = await buildWith([], [mine]);
    await svc.defaultNetwork('A');
    // One question — which network does this tenant's report run on — asked
    // over one connection. Two contexts would let the answer to "does this
    // tenant have a default" and "then use the preset" disagree, if a row
    // appeared between them.
    expect(prisma.opened).toEqual(['A']);
  });

  it('defaultNetwork keeps ONE context across the fallback read too', async () => {
    // The case that distinguishes: with no network of their own the tenant's
    // read falls through to the shared preset, so BOTH queries run. Two
    // contexts would make that a two-transaction answer — the tenant could
    // gain a default between "do they have one" and "then use the preset",
    // and the report would resolve against a network the first read had
    // already ruled out.
    const preset = { id: 'net-preset', companyId: null, isDefault: true };
    const { svc, prisma } = await buildWith([], [preset]);
    expect((await svc.defaultNetwork('A'))?.id).toBe('net-preset');
    expect(prisma.opened).toEqual(['A']);
  });

  it('ladderFor opens a context, and only when it has a tenant to open one for', async () => {
    const { svc, prisma } = await buildWith();
    await svc.ladderFor('net-x', 'A');
    expect(prisma.opened).toEqual(['A']);

    const unthreaded = await buildWith();
    await unthreaded.svc.ladderFor('net-x');
    expect(unthreaded.prisma.opened).toEqual([]);
  });

  it('rungForElapsedHours carries the tenant through to the ladder', async () => {
    const { svc, prisma } = await buildWith();
    await svc.rungForElapsedHours('net-x', 30, 'A');
    expect(prisma.opened).toEqual(['A']);
  });

  it('rungForLegacyStage carries the tenant through to the ladder', async () => {
    const { svc, prisma } = await buildWith();
    await svc.rungForLegacyStage('net-x', 'HEAD_NSPO_72H', 'A');
    expect(prisma.opened).toEqual(['A']);
  });

  it('treats a blank tenant as no tenant, not as a tenant that matches nothing', async () => {
    // `withTenant` rejects a blank id on purpose, but a caller holding one is
    // not asserting a tenant — it is dirty data. Throwing here would turn that
    // into a 500 on a read path that used to answer correctly, so blank takes
    // the same branch as null: the shared presets only, and no context opened.
    const { svc, prisma } = await buildWith([], [mine]);
    expect(await svc.roleLabel('net-mine', 'TRIM', '   ')).not.toBe('My Rail');
    await svc.defaultNetwork('   ');
    await svc.ladderFor('net-x', '   ');
    expect(prisma.opened).toEqual([]);
  });

  it('refuses an empty tenant rather than isolating nothing', async () => {
    const { prisma } = await buildWith();
    await expect(prisma.withTenant('', async () => null)).rejects.toThrow(/non-empty companyId/);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('RailNetworkService — a tenant-owned ladder is reachable only inside that tenant', () => {
  /**
   * This is the gap the coverage scanner could not see.
   *
   * `rail_escalation_rungs` has no `companyId` column, so the scanner has
   * nothing to flag: every rung read looks unscoped-but-unscopable. The rungs'
   * policy inherits visibility from the parent network instead:
   *
   *   EXISTS (SELECT 1 FROM rail_networks n
   *            WHERE n.id = "networkId" AND app_tenant_guard_shared(n."companyId"))
   *
   * Which means the ladder for a tenant-owned network is INVISIBLE to a
   * connection with no tenant on it. The query returns zero rows, `ladderFor`
   * sees `rows.length === 0`, and falls through to `TRANSNET_FALLBACK` — no
   * error, no log, no row missing from a report. Just a tenant's escalation
   * clock running on Transnet's thresholds, naming Transnet's people, in the
   * one feature that exists to stop exactly that.
   *
   * It is latent in Phase 1, where `NOT rls_strict` lets a tenant-less
   * connection see everything. It becomes a silent wrong answer the day
   * Phase 2 flips.
   */
  const ukRungs = [
    rung({ networkId: 'net-uk', companyId: 'A', code: 'duty-controller', title: 'Duty Access Controller', role: 'Network Rail Duty Access Controller', afterHours: 0, ordinal: 10 }),
    rung({ networkId: 'net-uk', companyId: 'A', code: 'access-manager', title: 'Access Manager', role: 'Network Rail Access Manager', afterHours: 12, ordinal: 20 }),
    rung({ networkId: 'net-uk', companyId: 'A', code: 'head-access', title: 'Head of Access', role: 'Network Rail Head of Access', afterHours: 36, ordinal: 30 }),
    rung({ networkId: 'net-uk', companyId: 'A', code: 'orr-referral', title: 'Referral to ORR', role: 'Office of Rail and Road', afterHours: 72, ordinal: 40, isTerminal: true }),
    rung({ networkId: 'net-uk', companyId: 'A', code: 'regulator-dispute', title: 'Dispute with the Regulator', role: 'Office of Rail and Road', afterHours: 72, ordinal: 50, isManualOnly: true, isTerminal: true }),
  ];
  const ukNetwork = { id: 'net-uk', companyId: 'A', isDefault: true, code: 'network-rail' };

  it("resolves the tenant's own ladder when the tenant is threaded", async () => {
    const { svc } = await buildWith(ukRungs, [ukNetwork]);
    const ladder = await svc.ladderFor('net-uk', 'A');
    expect(ladder.map((r) => r.code)).toEqual([
      'duty-controller', 'access-manager', 'head-access', 'orr-referral', 'regulator-dispute',
    ]);
  });

  it('without the tenant it would silently fall back to Transnet — the bug threading prevents', async () => {
    // Pinned as the reason the argument exists, not as desired behaviour.
    // With no companyId there is no other input that could reach these rows:
    // the fallback is the only thing left. Callers must thread the tenant.
    const { svc } = await buildWith(ukRungs, [ukNetwork]);
    const ladder = await svc.ladderFor('net-uk');
    expect(ladder.some((r) => r.code === 'orr-referral')).toBe(false);
    expect(ladder.some((r) => r.code === 'route-logistics-forum')).toBe(true);
  });

  it('climbs on the tenant’s clock, not Transnet’s', async () => {
    const { svc } = await buildWith(ukRungs, [ukNetwork]);
    // 20h: second rung here (12h threshold passed), still the FIRST on
    // Transnet, whose first threshold is 24h. A UK item escalates a day early
    // if the wrong ladder is used — and a day early on a 72h clock is the
    // difference between a resolved item and a referred one.
    expect((await svc.rungForElapsedHours('net-uk', 20, 'A'))?.code).toBe('access-manager');
    expect((await svc.rungForElapsedHours('net-uk', 40, 'A'))?.code).toBe('head-access');
    expect((await svc.rungForElapsedHours('net-uk', 100, 'A'))?.code).toBe('orr-referral');
  });

  it('keeps the exclusive threshold on a tenant ladder too', async () => {
    const { svc } = await buildWith(ukRungs, [ukNetwork]);
    // A rung is reached once its threshold has been PASSED. An item at exactly
    // 36h is still with the access manager and moves only after it.
    expect((await svc.rungForElapsedHours('net-uk', 36, 'A'))?.code).toBe('access-manager');
    expect((await svc.rungForElapsedHours('net-uk', 36.01, 'A'))?.code).toBe('head-access');
  });

  it('never promotes the tenant’s manual-only rung on the clock', async () => {
    const { svc } = await buildWith(ukRungs, [ukNetwork]);
    for (const hours of [72, 100, 100_000]) {
      expect((await svc.rungForElapsedHours('net-uk', hours, 'A'))?.code).not.toBe('regulator-dispute');
    }
  });

  it("another tenant does not get this tenant's ladder", async () => {
    // The inheritance cuts both ways: the rungs of A's network are as
    // invisible to B as they are to nobody. B gets the fallback, which is
    // wrong for them but is at least not A's data.
    const { svc } = await buildWith(ukRungs, [ukNetwork]);
    const ladder = await svc.ladderFor('net-uk', 'B');
    expect(ladder.some((r) => r.code === 'orr-referral')).toBe(false);
  });

  it('a shared preset ladder is still readable inside any tenant', async () => {
    // The guard admits NULL-companyId rows from everywhere, so threading a
    // tenant must not make Transnet's own ladder vanish. This is the property
    // that makes the whole change safe to ship: presets are shared, by design,
    // in Phase 1 and Phase 2 alike.
    const presetRungs = [
      rung({ networkId: 'net-transnet', companyId: null, code: 'liaison-manager', afterHours: 0, ordinal: 10 }),
    ];
    const { svc } = await buildWith(presetRungs, [{ id: 'net-transnet', companyId: null, isDefault: true }]);
    expect((await svc.ladderFor('net-transnet', 'A')).map((r) => r.code)).toEqual(['liaison-manager']);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
describe('RailNetworkService — scopeFor confines a reference-table read to one network', () => {
  /**
   * `scopeFor` builds the WHERE fragment that every rail reference read is
   * filtered by: corridors, cancellation codes, the ancillary catalogue. Those
   * tables carry a `networkId` and no `companyId`, so nothing about the query
   * itself looks tenant-scoped — which is exactly why four services each grew
   * a private `corridors()` that filtered on `{ isActive: true }` alone and
   * handed every operator every operator's network, limits included.
   *
   * Two directions are pinned here, and the second is the one that matters:
   *
   *  - with a tenant: that tenant's default network plus the unattributed
   *    rows, and never another tenant's network;
   *  - with no tenant: the shared presets, and NOTHING ELSE.
   *
   * The second is a fail-closed rule about an argument every production caller
   * currently supplies, which is precisely why it needs a test of its own: the
   * argument is optional, so the branch is one deleted `companyId` away from
   * being taken. An omitted tenant that resolved to "no filter" would be worse
   * than the leak it replaced — one unattributed call anywhere would list
   * every operator's corridors.
   */
  const preset = { id: 'net-preset', companyId: null, isDefault: true };
  const mine = { id: 'net-mine', companyId: 'A', isDefault: true };
  const theirs = { id: 'net-theirs', companyId: 'B', isDefault: true };

  /** What the returned fragment actually selects, over a row carrying only a networkId. */
  const selects = (where: any, row: { networkId: string | null }): boolean => {
    if ('networkId' in where) return row.networkId === where.networkId;
    if (Array.isArray(where.OR)) return where.OR.some((clause: any) => selects(clause, row));
    return false;
  };

  it("a tenant's scope is their own default network plus the unattributed rows", async () => {
    const { svc } = await buildWith([], [preset, mine, theirs]);
    expect(await svc.scopeFor('A', { isActive: true })).toEqual({
      isActive: true,
      OR: [{ networkId: 'net-mine' }, { networkId: null }],
    });
  });

  it("never names another tenant's network", async () => {
    // The leak, written down: B's network id inside A's scope lets A read every
    // corridor B has published, with the gauge and axle-load limits in them.
    const { svc } = await buildWith([], [preset, mine, theirs]);
    const where: any = await svc.scopeFor('A');
    expect(JSON.stringify(where)).not.toContain('net-theirs');
    expect(selects(where, { networkId: 'net-theirs' })).toBe(false);
    expect(selects(where, { networkId: 'net-mine' })).toBe(true);
  });

  it('with no tenant the scope is the presets only — never every network', async () => {
    // THE FAIL-CLOSED RULE. Both networks are tenant-owned and there are no
    // presets, so an absent tenant must select nothing at all rather than
    // everything. This is the branch that was previously tested from
    // rail-weighbridge by reaching past `private`; it belongs to the method
    // that owns the decision, which is public.
    const { svc } = await buildWith([], [mine, theirs]);
    const where: any = await svc.scopeFor(undefined, { isActive: true });
    expect(where).toEqual({ isActive: true, networkId: null });
    expect(selects(where, { networkId: 'net-mine' })).toBe(false);
    expect(selects(where, { networkId: 'net-theirs' })).toBe(false);
    expect(selects(where, { networkId: null })).toBe(true);
  });

  it('a blank tenant takes the same branch as no tenant', async () => {
    const { svc } = await buildWith([], [mine]);
    expect(await svc.scopeFor('   ', {})).toEqual({ networkId: null });
  });

  it('a tenant with no network of their own is scoped to the shared preset, not to nothing', async () => {
    // The OR is not decoration. Rows seeded before networks existed carry a
    // NULL network; treating NULL as "not mine" would empty the catalogue for
    // every tenant the day this shipped.
    const { svc } = await buildWith([], [preset, theirs]);
    const where: any = await svc.scopeFor('A');
    expect(selects(where, { networkId: 'net-preset' })).toBe(true);
    expect(selects(where, { networkId: 'net-theirs' })).toBe(false);
  });

  it('reads through the caller’s transaction when given one, and opens no second context', async () => {
    // The weighbridge issues this read while holding an advisory lock on the
    // consignment. A second connection here is not merely a second snapshot —
    // it is a lock held while another transaction waits on the rows it wants.
    const { svc, prisma } = await buildWith([], [mine]);
    const txFake = {
      railNetwork: {
        findFirst: jest.fn(async ({ where }: any) => (where.companyId === 'A' ? mine : null)),
      },
    };
    const where = await svc.scopeFor('A', { isActive: true }, txFake as any);
    expect(where).toEqual({ isActive: true, OR: [{ networkId: 'net-mine' }, { networkId: null }] });
    expect(txFake.railNetwork.findFirst).toHaveBeenCalled();
    // The bare client and the harness transaction share one mock, so this is
    // the assertion that the read did NOT go back to the pool.
    expect(prisma.railNetwork.findFirst).not.toHaveBeenCalled();
    expect(prisma.opened).toEqual([]);
  });

  it('the extra filters a caller passes survive the scoping', async () => {
    const { svc } = await buildWith([], [mine]);
    expect(await svc.scopeFor('A', { isActive: true, dataStatus: 'VERIFIED' })).toEqual({
      isActive: true,
      dataStatus: 'VERIFIED',
      OR: [{ networkId: 'net-mine' }, { networkId: null }],
    });
  });
});
