/**
 * Tests for the tenant-context coverage scanner.
 *
 * Same hazard as the tenant-scope audit: the dangerous failure is not a false
 * positive, it is going blind. A scanner that reported everything as
 * contextualised would keep --check green while coverage was actually zero —
 * and then someone would flip app.rls_strict = 'on' on the strength of it and
 * take production down.
 *
 * So these pin both directions: real patterns are recognised as protected,
 * and genuine gaps are still counted as bare.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const SCRIPT = new URL('./tenant-context-coverage.mjs', import.meta.url).pathname;
const REPO_ROOT = new URL('..', import.meta.url).pathname;
const BASELINE = join(REPO_ROOT, 'scripts', 'tenant-context-baseline.json');

function run(args, opts = {}) {
  return execFileSync('node', [SCRIPT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  });
}

/** Audit a synthetic source string in a throwaway tree. */
function scan(source, name = 'sample.service.ts') {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-ctx-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', name), source);
  try {
    return JSON.parse(run(['--root', join(dir, 'src'), '--format', 'json']));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const classesOf = (result) => result.findings.map((f) => f.class);

// ── Recognition ────────────────────────────────────────────────────────────

test('an operation inside a withTenant callback is contextualised', () => {
  const r = scan(`
    async get(companyId: string) {
      return this.prisma.withTenant(companyId, async (tx) => {
        return tx.driver.findMany({ where: { companyId } });
      });
    }
  `);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].class, 'contextualised');
  assert.equal(r.summary.contextualised, 1);
  assert.equal(r.summary.bare, 0);
});

test('an operation inside a scoped() callback is contextualised', () => {
  // THE BLIND SPOT, part 1. `scoped(companyId, tx, fn)` is the tenant-scoping
  // primitive for a helper that may or may not be handed a transaction: pass a
  // tx and the query joins it, omit one and withTenant is opened. Either way
  // app.company_id is set — that is the helper's contract, stated in its own
  // doc comment. Counting only `withTenant` reported these as bare, which both
  // understated coverage and punished the correct pattern: after the
  // warehouse-management conversion, five properly-scoped operations showed up
  // as unprotected, and drivers/accounting read 95%/96% when they were at 100%.
  const r = scan(`
    async get(companyId: string) {
      return this.prisma.scoped(companyId, undefined, async (db) => {
        return db.driver.findMany({ where: { companyId } });
      });
    }
  `);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].class, 'contextualised',
    `a scoped() body must count as tenant context; got ${JSON.stringify(r.findings)}`);
  assert.equal(r.summary.bare, 0);
});

test('an operation through a Prisma.TransactionClient parameter is contextualised', () => {
  // THE BLIND SPOT, part 2. A helper that takes its client as a parameter is
  // scoped by contract, not by anything visible at the call site: a
  // Prisma.TransactionClient is only ever obtained from withTenant, so the
  // context is real even though the establishing span lives in the caller.
  // warehouse-management's recordMovement looked bare after all six callers
  // were converted, purely because it receives its client instead of opening one.
  const r = scan(`
    async recordMovement(companyId: string, db: Prisma.TransactionClient) {
      return db.stockMovement.create({ data: { companyId } });
    }
  `);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].class, 'contextualised',
    `a TransactionClient parameter must count as tenant context; got ${JSON.stringify(r.findings)}`);
  assert.equal(r.summary.bare, 0);
});

test('a bare prisma call is still bare — the two rules above do not widen', () => {
  // The risk of recognising `scoped` and typed tx params by contract is that
  // either could start matching unrelated code. This pins the base case: an
  // unscoped call on the plain service client is still reported.
  const r = scan(`
    async get(companyId: string) {
      return this.prisma.driver.findMany({ where: { companyId } });
    }
  `);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].class, 'bare');
  assert.equal(r.summary.bare, 1);
});

test('an operation outside any withTenant callback is bare', () => {
  const r = scan(`
    async get(companyId: string) {
      return this.prisma.driver.findMany({ where: { companyId } });
    }
  `);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].class, 'bare');
  assert.equal(r.summary.bare, 1);
});

test('a read before the callback stays bare even if the write is protected', () => {
  // The real shape this catches: a scoped read feeding a scoped write, where
  // only the write is inside the transaction. Under Phase 2 the read is refused.
  const r = scan(`
    async end(companyId: string) {
      const active = await this.prisma.driverDuty.findFirst({ where: { driverId } });
      return this.prisma.withTenant(companyId, async (tx) => {
        return tx.driverDuty.update({ where: { id: active.id }, data: {} });
      });
    }
  `);
  assert.deepEqual(classesOf(r), ['bare', 'contextualised']);
});

test('an expression-body callback is contextualised, not just a block body', () => {
  // withTenant(id, (tx) => tx.driver.findMany()) has no braces; span detection
  // keys off the call's own parens so both shapes are covered.
  const r = scan(`
    async get(companyId: string) {
      return this.prisma.withTenant(companyId, (tx) => tx.driver.findMany({}));
    }
  `);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].class, 'contextualised');
});

test('nested calls inside a callback are all contextualised', () => {
  const r = scan(`
    async get(companyId: string) {
      return this.prisma.withTenant(companyId, async (tx) => {
        const a = await tx.driver.findMany({});
        const b = await tx.waybill.count({});
        return { a, b };
      });
    }
  `);
  assert.deepEqual(classesOf(r), ['contextualised', 'contextualised']);
});

test('operations on non-tenant tables are not counted', () => {
  // company has no companyId column of its own, so RLS does not apply to it.
  const r = scan(`
    async get() {
      return this.prisma.company.findMany({});
    }
  `);
  assert.equal(r.findings.length, 0);
});

test('prisma.$transaction without withTenant leaves operations bare', () => {
  // A plain transaction sets no app.company_id. Counting these as protected
  // would be the single most dangerous false positive this scanner could make.
  const r = scan(`
    async get(companyId: string) {
      return this.prisma.$transaction(async (tx) => {
        return tx.driver.findMany({});
      });
    }
  `);
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0].class, 'bare');
});

test('reads are counted, not just writes', () => {
  // count/aggregate/groupBy leak too, and are the easiest to forget.
  const r = scan(`
    async get() {
      await this.prisma.driver.count({});
      await this.prisma.waybill.aggregate({ _sum: { totalAmount: true } });
      await this.prisma.invoice.groupBy({ by: ['status'], _count: true });
      return null;
    }
  `);
  assert.equal(r.findings.length, 3);
  assert.equal(r.summary.bare, 3);
});

// ── The real tree ──────────────────────────────────────────────────────────

test('the real tree: tenant tables come from the schema, and the scan is sane', () => {
  const r = JSON.parse(run(['--format', 'json'], { cwd: REPO_ROOT }));
  // Derived from schema.prisma, so this only moves when the schema does. It is
  // the anchor: if it collapses, the scanner stopped seeing tenant tables.
  // 135 -> 137 on 2026-11-10: the General Average migration added two tenant
  // models (GeneralAverageEvent, GeneralAverageContributor).
  // 137 -> 138 on 2026-11-10: the rail network migration added one tenant model
  // (RailNetwork). Raise this only when models were genuinely added; a DROP
  // here means detection broke.
  // 138 -> 140 on 2026-11-14: the field-records migration added two tenant
  // models (SafetyIncident, TripDocument).
  // 140 -> 141 on 2026-11-15: booking_requests gained a companyId column
  // (migration 20261115090000) and so became a tenant model. It had shipped
  // carrying only linkId, which is why the 20261012210000 RLS sweep could not
  // cover it and why any lookup by id would have resolved for every company.
  // 141 -> 145 on 2026-11-20: inland waterways & multimodal switching
  // (migration 20261120090000) added four tenant models (WaterwayTerminal,
  // FuelPriceIndex, StandbyModalSlot, ModalSwitchOrder).
  // 145 -> 146 on 2026-11-21: multimodal live FX parity
  // (migration 20261121090000) added one tenant model (FxRateSnapshot).
  // 146 -> 148 on 2026-11-23: AfCFTA compliance & power-outage resilience
  // (migration 20261123090000) added AfcftaComplianceRecord & PowerOutageEvent.
  // 148 -> 149 on 2026-12-07: audit_logs gained a companyId column (migration 20261207092000),
  // so AuditLog is a tenant model. Its owner rows keep companyId NULL and are read on the platform client.
  assert.equal(r.summary.tenantTables, 149);
  assert.ok(r.summary.operations > 1000, `expected a large tree, got ${r.summary.operations}`);
  assert.equal(
    r.summary.contextualised + r.summary.bare + r.summary.exempt + r.summary.identity,
    r.summary.operations,
    'every operation must land in exactly one class',
  );
  // The two scanners must describe the same system. An identity lookup is
  // explained by the isolation scanner, so if the coverage scanner called it
  // bare the two numbers would disagree and the ratchet would chase a finding
  // the other scanner says does not exist.
  assert.ok(
    r.summary.identity > 0,
    'share-link and token lookups exist in this tree; zero identity ops means '
      + 'detection broke and they are being counted bare',
  );
  assert.ok(
    r.summary.contextualised > 0,
    'withTenant is in use; finding zero contextualised ops means detection broke',
  );
});

test('the real tree passes the ratchet against the committed baseline', () => {
  assert.doesNotThrow(
    () => run(['--check'], { cwd: REPO_ROOT }),
    'bare tenant operations increased; see the BARE lines above',
  );
});

test('the committed baseline records a total that matches the tree', () => {
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  const r = JSON.parse(run(['--format', 'json'], { cwd: REPO_ROOT }));
  // Not equal — better is fine. But it must never be understated: a baseline
  // below the real number would let regressions through silently.
  assert.ok(
    baseline.total >= r.summary.bare,
    `baseline total ${baseline.total} is below the current ${r.summary.bare}; ` +
      'the baseline must never understate the gap',
  );
  assert.ok(baseline._why, 'baseline must carry its own explanation');
  assert.ok(baseline.byModule, 'baseline must be per-module so regressions are attributable');
});

// ── The ratchet ────────────────────────────────────────────────────────────

test('the ratchet rejects a newly added bare operation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-ctx-ratchet-'));
  const src = join(dir, 'src');
  mkdirSync(src, { recursive: true });
  const base = join(dir, 'baseline.json');
  try {
    writeFileSync(
      join(src, 'a.service.ts'),
      `async f(id: string) { return this.prisma.driver.findMany({}); }`,
    );
    run(['--root', src, '--update-baseline', '--baseline', base]);

    // Adding a SECOND bare query must fail: the gap may not widen.
    writeFileSync(
      join(src, 'b.service.ts'),
      `async g(id: string) { return this.prisma.waybill.findMany({}); }`,
    );
    assert.throws(
      () => run(['--root', src, '--check', '--baseline', base]),
      /bare tenant operations rose/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the ratchet accepts wrapping an existing bare operation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-ctx-improve-'));
  const src = join(dir, 'src');
  mkdirSync(src, { recursive: true });
  const base = join(dir, 'baseline.json');
  try {
    writeFileSync(
      join(src, 'a.service.ts'),
      `async f(id: string) { return this.prisma.driver.findMany({}); }`,
    );
    run(['--root', src, '--update-baseline', '--baseline', base]);

    // Wrapping it does NOT lower the bare count below baseline, so the gate
    // stays green — and re-recording banks the improvement.
    writeFileSync(
      join(src, 'a.service.ts'),
      `async f(id: string) {
         return this.prisma.withTenant(id, (tx) => tx.driver.findMany({}));
       }`,
    );
    assert.doesNotThrow(() => run(['--root', src, '--check', '--baseline', base]));
    run(['--root', src, '--update-baseline', '--baseline', base]);
    const after = JSON.parse(readFileSync(base, 'utf8'));
    assert.equal(after.total, 0, 'improvement should be banked at zero');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing baseline fails loudly rather than passing vacuously', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-ctx-nobase-'));
  const src = join(dir, 'src');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'a.service.ts'), `async f() { return this.prisma.driver.findMany({}); }`);
  try {
    assert.throws(
      () => run(['--root', src, '--check', '--baseline', join(dir, 'nope.json')]),
      /No baseline/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Blind-spot regressions found during the 2026-11-11 audit ────────────────

test('a code example inside a comment is not counted as an operation', () => {
  // src/waybills/waybill-status.machine.ts documents the anti-pattern the module
  // exists to prevent — "* `prisma.waybill.update({ data: { status }})` jumps." —
  // and that line was reported as a genuine unguarded status write. Phantom
  // findings inflate the counts and move the ratchet when someone edits prose.
  const documented = scan(`
/**
 * The codebase stops doing arbitrary
 * \`prisma.waybill.update({ data: { status }})\` jumps.
 */
export class SampleService {
  async ok(id: string, companyId: string) {
    return this.prisma.waybill.findFirst({ where: { id, companyId } });
  }
}
`);
  const withCode = scan(`
export class SampleService {
  async ok(id: string, companyId: string) {
    return this.prisma.waybill.findFirst({ where: { id, companyId } });
  }
}
`);

  assert.equal(
    documented.findings.length,
    withCode.findings.length,
    'the commented-out example was counted as a real database operation',
  );
  assert.ok(!documented.findings.some((f) => f.op === 'update'), 'phantom update found');
});

test('the ratchet fails on a per-module regression even with headroom in the baseline', () => {
  // The original gate only failed when the TOTAL rose above the baseline. Because
  // the baseline is a historical high-water mark and coverage improves over time,
  // that left slack — 19 operations at the time this was fixed — so a new
  // unwrapped tenant query was invisible, and every improvement silently banked
  // MORE room for future regressions. Plant a baseline with deliberate headroom
  // and prove a single new bare operation is still caught.
  const dir = mkdtempSync(join(tmpdir(), 'tenant-ctx-ratchet-'));
  mkdirSync(join(dir, 'src', 'alpha'), { recursive: true });
  writeFileSync(
    join(dir, 'src', 'alpha', 'alpha.service.ts'),
    `export class A { async f(id: string, companyId: string) {
       return this.prisma.waybill.findFirst({ where: { id, companyId } });
     } }`,
  );
  const baselinePath = join(dir, 'baseline.json');
  try {
    // Record a baseline for the EXISTING tree, then artificially lower the module
    // count to manufacture headroom: 3 bare ops recorded, real count is 1.
    run(['--root', join(dir, 'src'), '--baseline', baselinePath, '--update-baseline']);
    const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
    const realTotal = baseline.total;
    baseline.total = realTotal + 10; // headroom, as the stale baseline had
    writeFileSync(baselinePath, JSON.stringify(baseline, null, 2));

    // Add one more bare operation. Total is still well under the padded baseline.
    writeFileSync(
      join(dir, 'src', 'alpha', 'beta.service.ts'),
      `export class B { async g(id: string) {
         return this.prisma.waybill.findFirst({ where: { id } });
       } }`,
    );

    let failed = false;
    try {
      run(['--root', join(dir, 'src'), '--baseline', baselinePath, '--check']);
    } catch {
      failed = true;
    }
    assert.ok(
      failed,
      'the ratchet passed despite a new bare tenant operation — headroom is being ' +
        'absorbed instead of failing',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the committed baseline leaves no headroom', () => {
  // Recorded 2026-11-09 at 1348 while the real count was 1329: 19 unprotected
  // queries could be added before CI noticed. Re-recording is legitimate when
  // coverage genuinely improves, but the baseline must be re-recorded to the
  // CURRENT number, not a padded one.
  const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
  const current = JSON.parse(run(['--format', 'json']));
  assert.ok(
    current.summary.bare <= baseline.total,
    `bare operations (${current.summary.bare}) exceed the baseline (${baseline.total})`,
  );
  assert.equal(
    baseline.total,
    current.summary.bare,
    `baseline total ${baseline.total} is padded above the real count ${current.summary.bare}; ` +
      'that gap is silent headroom for regressions. Re-record with --update-baseline.',
  );
});

// ── Receivers are derived from the type, not from a name list ───────────────
//
// This script already treated an op written through a Prisma.TransactionClient
// parameter as scoped by contract. What it could not do was SEE one: the
// receiver list was hardcoded to prisma/tx/trx/db, so a parameter called
// anything else was never matched at all — not reported bare, simply absent
// from the count. Three real operations were invisible that way.
//
// The fix derives the receiver names from the type annotation. These tests pin
// that, and pin the over-matching that the first attempt at it produced: an
// empty receiver group matches `this.cache.delete(key)`, which is a Map.

test('an op through a Prisma.TransactionClient parameter is counted', () => {
  // The helper is called from inside withTenant, so the context is established
  // by the caller rather than by anything at the call site.
  const result = scan(`
export class SampleService {
  async save(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) => this.write(tx, 'x'));
  }
  private async write(client: Prisma.TransactionClient, id: string) {
    return client.waybill.findFirst({ where: { id } });
  }
}
  `);
  const ops = result.findings.filter((f) => f.model === 'waybill');
  assert.equal(
    ops.length,
    1,
    'an op written through a transaction-client parameter must be visible, ' +
      'however the parameter is named',
  );
  assert.notEqual(ops[0].class, 'bare');
});

test('the parameter ALONE scopes it, with no visible caller in the file', () => {
  // Nothing here calls write(). The only evidence the tenant is real is the
  // type annotation, which is exactly the contract being relied on: in this
  // codebase a Prisma.TransactionClient is only ever obtained from withTenant.
  const result = scan(`
export class SampleService {
  private async write(client: Prisma.TransactionClient, id: string) {
    return client.waybill.findFirst({ where: { id } });
  }
}
  `);
  const ops = result.findings.filter((f) => f.model === 'waybill');
  assert.equal(ops.length, 1);
  assert.equal(ops[0].class, 'contextualised');
  assert.match(ops[0].detail, /TransactionClient/);
});

test('the parameter name does not have to be one the scanner recognises', () => {
  // `conn` is not in any receiver list. Visibility must come from the declared
  // type, so a name chosen for readability cannot make an op disappear.
  const result = scan(`
export class SampleService {
  async save(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) => this.write(tx, 'x'));
  }
  private async write(conn: Prisma.TransactionClient, id: string) {
    return conn.waybill.findFirst({ where: { id } });
  }
}
  `);
  assert.equal(
    result.findings.filter((f) => f.model === 'waybill').length,
    1,
    'a transaction client called `conn` must be matched: the type decides, not the name',
  );
});

test('a method on a non-Prisma object is not mistaken for a query', () => {
  // The over-matching regression: an empty receiver group turns the pattern
  // into `anything.anything.delete(`, so Maps, caches and storage helpers all
  // started reporting as tenant operations.
  const result = scan(`
export class SampleService {
  private readonly cache = new Map<string, number>();
  async geocode(key: string) {
    if (this.cache.has(key)) this.cache.delete(key);
    return this.localRunning.delete(key);
  }
}
  `);
  const bogus = result.findings.filter(
    (f) => f.model === 'cache' || f.model === 'localRunning',
  );
  assert.deepEqual(
    bogus,
    [],
    'a Map or a Set is not a Prisma delegate; matching it inflates the ' +
      'operation count and invents findings',
  );
});

test('an OPTIONAL transaction-client parameter is recognised too', () => {
  // `tx?: Prisma.TransactionClient` — the `?` sits between the name and the
  // colon, which a pattern anchored on `name:` walks straight past. A helper
  // that takes its client optionally is exactly the shape used when a method
  // is readable both standalone and inside a caller's transaction.
  const result = scan(`
export class SampleService {
  async findOne(id: string, companyId: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? this.prisma;
    return db.waybill.findFirst({ where: { id, companyId } });
  }
}
  `);
  assert.ok(
    result.findings.some((f) => f.model === 'waybill'),
    'an optional tx parameter must still be recognised as a tenant-carrying client',
  );
});

test('a lookup keyed by a secret, before any tenant is known, is not bare', () => {
  // A share link resolved by its token. There is no companyId to set until
  // this read returns one, so wrapping it in withTenant would assert a tenant
  // the code does not have. The isolation scanner already calls this an
  // identity lookup; the coverage scanner must say the same thing or the two
  // disagree and the number carries a permanent false positive.
  const result = scan(`
export class ShareService {
  async sharedView(token: string) {
    const appt = await this.prisma.terminalTruckAppointment.findFirst({ where: { shareToken: token } });
    return this.prisma.withTenant(appt.companyId, (tx) =>
      tx.terminalTruckAppointment.findMany({ where: { companyId: appt.companyId } }));
  }
}
`, 'share.service.ts');

  const byToken = result.findings.find((f) => /shareToken/.test(f.snippet ?? ''));
  assert.equal(byToken.class, 'identity', 'a token lookup has no tenant to set');
  assert.match(byToken.detail, /no companyId to set/);
  assert.equal(result.summary.bare, 0, 'nothing here is bare');
});

test('naming companyId removes the identity excuse', () => {
  // The reason the identity class exists is that no tenant is known. As soon
  // as the query names one, it can be scoped and must be.
  const result = scan(`
export class ShareService {
  async find(companyId: string, token: string) {
    return this.prisma.terminalTruckAppointment.findFirst({ where: { shareToken: token, companyId } });
  }
}
`, 'share.service.ts');

  const row = result.findings.find((f) => /shareToken/.test(f.snippet ?? ''));
  assert.equal(row.class, 'bare', 'a tenant IS known here: the read must be scoped');
});

test('a secret in a select clause does not excuse a query the tenant filters', () => {
  // The scanner's worst failure is going blind: reporting a companyId-filtered
  // query as an identity lookup removes it from `bare`, so a real gap becomes
  // invisible and the ratchet banks it as covered.
  //
  // Reading the FIRST brace pair in the call gets this wrong — it sees
  // `shareToken` in the select and never reaches the `where`.
  const result = scan(`
export class ShareService {
  async find(companyId: string, token: string) {
    return this.prisma.terminalTruckAppointment.findFirst({
      select: { id: true, shareToken: true },
      where: { companyId, id: token },
    });
  }
}
`, 'select-first.service.ts');

  // `snippet` only carries the call prefix, so there is exactly one finding
  // per query here and the assertion is on that one.
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].class, 'bare', 'the filter names companyId: it must be scoped');
  assert.equal(result.summary.bare, 1);
});

test('a query with no where clause is never excused as an identity lookup', () => {
  // "Cannot tell" must fall through to `bare`, the visible class, rather than
  // to `identity`, which silently excuses it.
  const result = scan(`
export class ShareService {
  async find(token: string) {
    return this.prisma.terminalTruckAppointment.findFirst({ select: { shareToken: true } });
  }
}
`, 'no-where.service.ts');

  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].class, 'bare');
});

test('ES6 shorthand `{ token }` in where counts as identity, while `{ id: token }` value does not', () => {
  const shorthand = scan(`
export class LinkResolver {
  async resolveByToken(token: string) {
    return this.prisma.bookingPortalLink.findUnique({ where: { token } });
  }
}
`, 'shorthand.resolver.ts');
  assert.equal(shorthand.findings.length, 1);
  assert.equal(shorthand.findings[0].class, 'identity');
  assert.equal(shorthand.summary.bare, 0);

  const valueOnly = scan(`
export class BadLookup {
  async byId(token: string) {
    return this.prisma.bookingPortalLink.findUnique({ where: { id: token } });
  }
}
`, 'value-only.resolver.ts');
  assert.equal(valueOnly.findings.length, 1);
  assert.equal(valueOnly.findings[0].class, 'bare');
  assert.equal(valueOnly.summary.bare, 1);
});

test('Phase 2 role split: --check rejects strict-RLS identity ops on this.prisma and accepts this.platform', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-role-split-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  const baselinePath = join(dir, 'baseline.json');
  writeFileSync(
    baselinePath,
    JSON.stringify({ recorded: '2026-10-28', total: 0, byModule: {} }),
  );
  try {
    writeFileSync(
      join(dir, 'src', 'bad.resolver.ts'),
      `export class BadResolver {
        async resolve(token: string) {
          return this.prisma.bookingPortalLink.findUnique({ where: { token } });
        }
      }`,
    );
    assert.throws(
      () => run(['--root', join(dir, 'src'), '--baseline', baselinePath, '--check']),
      /PlatformPrismaService/,
    );

    writeFileSync(
      join(dir, 'src', 'bad.resolver.ts'),
      `export class GoodResolver {
        async resolve(token: string) {
          return this.platform.bookingPortalLink.findUnique({ where: { token } });
        }
        async consume(token: string) {
          return this.platform.$transaction(async (tx) => {
            return tx.bookingPortalLink.update({ where: { token }, data: { usedAt: new Date() } });
          });
        }
      }`,
    );
    const out = run(['--root', join(dir, 'src'), '--baseline', baselinePath, '--check']);
    assert.match(out, /0 bare/);

    // Same tx callback on this.prisma.$transaction (flowops_app) must still fail --check
    writeFileSync(
      join(dir, 'src', 'bad.resolver.ts'),
      `export class AppTxResolver {
        async consume(token: string) {
          return this.prisma.$transaction(async (tx) => {
            return tx.bookingPortalLink.update({ where: { token }, data: { usedAt: new Date() } });
          });
        }
      }`,
    );
    assert.throws(
      () => run(['--root', join(dir, 'src'), '--baseline', baselinePath, '--check']),
      /PlatformPrismaService/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2 role split: --check rejects this.platform used inside a withTenant context', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-role-leak-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  const baselinePath = join(dir, 'baseline.json');
  writeFileSync(
    baselinePath,
    JSON.stringify({ recorded: '2026-10-28', total: 0, byModule: {} }),
  );
  try {
    writeFileSync(
      join(dir, 'src', 'leak.service.ts'),
      `export class LeakService {
        async read(companyId: string) {
          return this.prisma.withTenant(companyId, () =>
            this.platform.waybill.findMany({ where: { companyId } }),
          );
        }
      }`,
    );
    assert.throws(
      () => run(['--root', join(dir, 'src'), '--baseline', baselinePath, '--check']),
      /inside a withTenant\/scoped context/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
