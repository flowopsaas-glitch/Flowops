/**
 * Tests for the tenant-scope audit.
 *
 * The dangerous failure mode for a scanner like this is not a false positive —
 * it is going blind. If the classifier starts accepting everything, --check
 * stays green while real leaks walk in. So these tests pin both directions:
 * the real tree passes, and synthetic code with a genuine hole is caught.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PLATFORM_SCOPE, METHOD_SCOPE } from './tenant-scope-policy.mjs';

const SCRIPT = new URL('./tenant-scope-audit.mjs', import.meta.url).pathname;
const REPO_ROOT = new URL('..', import.meta.url).pathname;

/** Run the scanner against a directory and return parsed JSON. */
function audit(root, args = []) {
  const out = execFileSync('node', [SCRIPT, '--root', root, '--format', 'json', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out);
}

/** Write a throwaway service file and audit the directory containing it. */
function auditSnippet(source, name = 'sample.service.ts') {
  const dir = mkdtempSync(join(tmpdir(), 'tenant-scope-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', name), source);
  try {
    return audit(join(dir, 'src'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the real service tree has no unexplained id-only operations', () => {
  assert.doesNotThrow(() => {
    execFileSync('node', [SCRIPT, '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }, 'tenant-scope-audit --check failed; see the UNREVIEWED lines above');
});

test('a genuinely unscoped write is still caught', () => {
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, data: any) {
    return this.prisma.thing.update({ where: { id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'expected the unscoped update to be reported');
  assert.equal(finding.class, 'unscoped');
});

test('a scoped read feeding a write is accepted, not flagged', () => {
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, companyId: string, data: any) {
    const row = await this.prisma.thing.findFirst({ where: { id, companyId } });
    return this.prisma.thing.update({ where: { id: row.id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.op === 'update');
  assert.ok(finding, 'expected the update to be reported and classified');
  assert.equal(finding.class, 'guarded-by-read');
});

test('a scoped read on its own line still protects the write that follows', () => {
  // The original scanner missed this shape because the `where` spans lines,
  // putting companyId on a different line from the identifier.
  const result = auditSnippet(`
export class SampleService {
  async batchScan(trackingNumber: string, companyId: string) {
    const waybill = await this.prisma.waybill.findFirst({
      where: { trackingNumber, companyId },
    });
    return this.prisma.waybill.update({
      where: { id: waybill.id },
      data: { status: 'DELIVERED' },
    });
  }
}
  `);

  const finding = result.findings.find((f) => f.op === 'update');
  assert.ok(finding, 'expected the update to be reported and classified');
  assert.equal(finding.class, 'guarded-by-read');
});

test('a guard in a DIFFERENT method does not excuse the write', () => {
  const result = auditSnippet(`
export class SampleService {
  async readThing(id: string, companyId: string) {
    return this.prisma.thing.findFirst({ where: { id, companyId } });
  }
  async updateThing(id: string, data: any) {
    return this.prisma.thing.update({ where: { id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.op === 'update');
  assert.ok(finding, 'expected the update to be reported');
  assert.equal(finding.class, 'unscoped');
});

test('every policy exemption carries a reason', () => {
  for (const entry of [...PLATFORM_SCOPE, ...METHOD_SCOPE]) {
    assert.ok(
      entry.reason && entry.reason.trim().length > 20,
      `policy entry ${entry.file}${entry.method ? `#${entry.method}` : ''} needs a real reason`,
    );
  }
});

test('policy entries are unique', () => {
  const keys = [
    ...PLATFORM_SCOPE.map((p) => `file:${p.file}`),
    ...METHOD_SCOPE.map((p) => `method:${p.file}#${p.method}`),
  ];
  assert.equal(new Set(keys).size, keys.length, 'duplicate policy entries');
});

// ── Blind-spot regression tests ──────────────────────────────────────────────
// These pin the failure found in the real tree: `guardedByRead` accepted ANY
// earlier statement that merely MENTIONED companyId alongside an identifier —
// including the method signature itself and parameter destructuring. Neither
// performs a read, so neither can protect a write. 182 of 226 "guarded-by-read"
// classifications in the real tree were justified that way.

test('declaring companyId as a parameter does not excuse an unscoped write', () => {
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, companyId: string, data: any) {
    return this.prisma.thing.update({ where: { id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'expected the update to be reported');
  // 'tenant-in-method' is the honest answer: companyId IS in scope, but nothing ties
  // it to the query. Critically it is NOT 'guarded-by-read' — a parameter list names
  // companyId and reads nothing, so it cannot guard anything.
  assert.equal(
    finding.class,
    'tenant-in-method',
    'a parameter list names companyId but reads nothing — it cannot guard the write',
  );
});

test('destructuring a dto alongside companyId does not excuse an unscoped write', () => {
  const result = auditSnippet(`
export class SampleService {
  async updateThing(companyId: string, dto: any) {
    const { id, ...data } = dto;
    return this.prisma.thing.update({ where: { id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'expected the update to be reported');
  assert.equal(finding.class, 'tenant-in-method');
});

test('a comment mentioning companyId does not excuse an unscoped write', () => {
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, data: any) {
    // Re-fetch with companyId before trusting this row.
    return this.prisma.thing.update({ where: { id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'expected the update to be reported');
  assert.equal(finding.class, 'unscoped');
});

test('a tenant-scoped helper call still counts as a guard', () => {
  // Not every read is inline: many services re-fetch through a private helper.
  // That must remain accepted, or the fix would just trade one blind spot for a
  // wall of false positives.
  const result = auditSnippet(`
export class SampleService {
  private async getThing(id: string, companyId: string) {
    return this.prisma.thing.findFirst({ where: { id, companyId } });
  }
  async updateThing(id: string, companyId: string, data: any) {
    const row = await this.getThing(id, companyId);
    return this.prisma.thing.update({ where: { id: row.id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.op === 'update');
  assert.ok(finding, 'expected the update to be reported and classified');
  assert.equal(finding.class, 'guarded-by-read');
});

test('an operation inside withTenant is classified as RLS-protected', () => {
  // withTenant sets app.company_id, so Postgres enforces the boundary even when
  // the where clause omits companyId. That is strictly stronger than an
  // application filter, and the scanner must say so rather than falling through
  // to the weaker (and now tighter) guarded-by-read rule.
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, companyId: string, data: any) {
    return this.prisma.withTenant(companyId, async (tx) => {
      return tx.thing.update({ where: { id }, data });
    });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'expected the update to be reported');
  assert.equal(finding.class, 'rls-protected');
});

test('an operation inside scoped() is classified as RLS-protected', () => {
  // `scoped` is the tenant primitive for a helper that may or may not already
  // be inside a transaction: it joins the caller's tx when there is one and
  // opens a withTenant when there is not. Either way app.company_id is set.
  //
  // The defect this catches is quieter than a misclassification. Before
  // `scoped` was recognised, these operations were not flagged — an explicit
  // companyId in the where clause sent them down the "already scoped: nothing
  // to decide" short-circuit, so they were skipped before any rule ran. The
  // audit stayed green and the operations went uncounted, which is the worst
  // possible outcome for a scanner whose job is to have an opinion.
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, companyId: string, data: any) {
    return this.prisma.scoped(companyId, undefined, async (db) => {
      return db.thing.update({ where: { id }, data });
    });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'expected the update to be reported, not silently skipped');
  assert.equal(finding.class, 'rls-protected');
});

test('a scoped() block that reuses a caller transaction is still a tenant context', () => {
  // The tx form: no new transaction is opened, but the body runs inside the
  // caller's, where app.company_id is already set.
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, companyId: string, data: any, tx: any) {
    return this.prisma.scoped(companyId, tx, async (db) => {
      return db.thing.update({ where: { id }, data });
    });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'expected the update to be reported');
  assert.equal(finding.class, 'rls-protected');
});

// ══════════════════════════════════════════════════════════════════════════════
// A. Declaration keywords are not identifiers
// ══════════════════════════════════════════════════════════════════════════════
//
// A shorthand where resolves to its whole assignment, `const` included. So the
// identifier set picked up the keyword, and some statement in nearly every
// method declares a const — which meant guarded-by-read matched on a keyword
// and reported a read-then-write chain that did not exist.
//
// The guard below is a real read into `total`, but `total` is deliberately NOT
// referenced in the where. The only identifier left in the resolved where is
// the keyword, so the classification has to fall through.
const KEYWORD_ONLY = `
export class SampleService {
  private async rows(companyId?: string) {
    const total = await this.prisma.other.count({ where: { companyId } });
    const where = { isActive: true };
    return this.prisma.thing.updateMany({ where, data: { note: 'x' } });
  }
}
`;

test('a declaration keyword is not the identifier that guards a write', () => {
  const finding = auditSnippet(KEYWORD_ONLY).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the write was not found at all');
  assert.notEqual(finding.class, 'guarded-by-read');
});

test('a real identifier in the same shape still guards the write', () => {
  // The control. Change only the where so it references the value that came
  // out of the scoped read; now there IS a chain, and it must be accepted.
  const finding = auditSnippet(KEYWORD_ONLY.replace(
    'const where = { isActive: true };',
    'const where = { isActive: total > 0 };',
  )).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the write was not found at all');
  assert.equal(finding.class, 'guarded-by-read');
});

// ══════════════════════════════════════════════════════════════════════════════
// B. A helper only inherits the caller's tenant if it can receive it
// ══════════════════════════════════════════════════════════════════════════════
//
// This is the rule that reported an unfiltered read of every operator's
// corridors as "inside withTenant; Postgres RLS scopes it".
const HELPER_NO_TX = `
export class SampleService {
  async update(id: string, companyId: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      return this.helper(id);
    });
  }

  private async helper(id: string) {
    return this.prisma.thing.update({ where: { id }, data: {} });
  }
}
`;

test('a helper that takes no transaction does not inherit the tenant', () => {
  // It is CALLED from inside withTenant, but it ignores the transaction and
  // goes back to this.prisma, which has no app.company_id set.
  const finding = auditSnippet(HELPER_NO_TX).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the write was not found at all');
  assert.notEqual(finding.class, 'rls-protected');
});

test('a helper handed the transaction does inherit the tenant', () => {
  // The control: the same helper, now taking the client it is given.
  const finding = auditSnippet(HELPER_NO_TX.replace(
    'return this.helper(id);',
    'return this.helper(tx, id);',
  ).replace(
    'private async helper(id: string) {\n    return this.prisma.thing.update(',
    'private async helper(tx: Prisma.TransactionClient, id: string) {\n    return tx.thing.update(',
  )).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the write was not found at all');
  assert.equal(finding.class, 'rls-protected');
});

test('a transaction parameter is recognised by its type, not only by its name', () => {
  // TX_NAMES covers tx/db/client/trx. This one is called something else, so
  // only the type annotation identifies it — and the name list must not be the
  // whole rule, or renaming a parameter would silently unprotect a method.
  const finding = auditSnippet(HELPER_NO_TX.replace(
    'return this.helper(id);',
    'return this.helper(tx, id);',
  ).replace(
    'private async helper(id: string) {\n    return this.prisma.thing.update(',
    'private async helper(unitOfWork: Prisma.TransactionClient, id: string) {\n    return unitOfWork.thing.update(',
  )).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the write was not found at all');
  assert.equal(finding.class, 'rls-protected');
});

// ══════════════════════════════════════════════════════════════════════════════
// C. A deferred write runs on the caller's transaction client
// ══════════════════════════════════════════════════════════════════════════════
//
// An arrow taking a transaction client, pushed onto an array, drained later
// inside withTenant. The call site names no model and the callback contains no
// query, so a scanner that only looks lexically inside the block reports the
// write as unprotected. It is the most protected write in the file.
const DEFERRED = `
export class SampleService {
  async recompute(companyId: string, rows: any[]) {
    const writes: ((db: Prisma.TransactionClient) => Promise<unknown>)[] = [];
    for (const r of rows) {
      writes.push((db: Prisma.TransactionClient) =>
        db.thing.upsert({ where: { id: r.id }, create: { companyId, id: r.id }, update: {} }));
    }
    for (const chunk of [writes]) {
      await this.prisma.withTenant(companyId, (tx) => Promise.all(chunk.map((w) => w(tx))));
    }
  }
}
`;

test('a deferred write running on the caller transaction is protected', () => {
  const finding = auditSnippet(DEFERRED).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the deferred upsert was not found at all');
  assert.equal(finding.class, 'rls-protected');
});

test('a deferred write is not protected when the method opens no tenant context', () => {
  // The same shape, minus the context that makes it true. If the rule only
  // looked at the type of the receiver, this would be reported as protected
  // too, and the rule would be an excuse rather than a fact.
  const finding = auditSnippet(DEFERRED.replace(/withTenant/g, 'inBatches')).findings.find(
    (f) => f.model === 'thing',
  );
  assert.ok(finding, 'the deferred upsert was not found at all');
  assert.notEqual(finding.class, 'rls-protected');
});

test('$transaction disqualifies: it hands out a client with no tenant on it', () => {
  // PrismaService.withTenant is the only source of a transaction client that
  // carries app.company_id. $transaction is not, and there are real uses of
  // it, so a method that opens one could be holding either.
  const finding = auditSnippet(`
export class SampleService {
  async recompute(companyId: string) {
    await this.prisma.withTenant(companyId, async (tx) => tx.other.findMany({}));
    return this.prisma.$transaction(async (db: Prisma.TransactionClient) =>
      db.thing.upsert({ where: { id: 'x' }, create: { companyId, id: 'x' }, update: {} }));
  }
}
  `).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the upsert was not found at all');
  assert.notEqual(finding.class, 'rls-protected');
});

test('a receiver bound to the bare client as a fallback is not evidence', () => {
  // `const db = tx ?? this.prisma` — typed a transaction client, and on one of
  // its two branches nothing of the kind. rail-network#rungs is this shape and
  // its no-tenant branch is the one its policy entry exists to describe.
  const finding = auditSnippet(`
export class SampleService {
  async rungs(companyId: string | null, networkId: string) {
    const tenant = companyId && companyId.trim() !== '' ? companyId : null;
    // The annotation is the point: db IS declared a transaction client, and
    // this branch still hands it the bare one. A rule that trusted the
    // declaration alone would call this read protected on both branches.
    const db: Prisma.TransactionClient = tenant ? await this.prisma.withTenant(tenant, (t) => t) : this.prisma;
    return db.thing.findMany({ where: { networkId } });
  }
}
  `).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the read was not found at all');
  assert.notEqual(finding.class, 'rls-protected');
});

test('a helper handed the bare client is not protected by one that was not', () => {
  // The other half of the rungs shape: the client is passed as an ARGUMENT,
  // and one of the call sites passes this.prisma.
  const finding = auditSnippet(`
export class SampleService {
  async rungs(companyId: string | null, networkId: string) {
    const find = (db: Prisma.TransactionClient | PrismaService) =>
      db.thing.findMany({ where: { networkId } });
    return companyId ? this.prisma.withTenant(companyId, (tx) => find(tx)) : find(this.prisma);
  }
}
  `).findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the read was not found at all');
  assert.notEqual(finding.class, 'rls-protected');
});

test('an operation AFTER the scoped block is not excused by it', () => {
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, companyId: string, data: any) {
    await this.prisma.scoped(companyId, undefined, async (db) => {
      await db.thing.findFirst({ where: { id } });
    });
    return this.prisma.thing.update({ where: { id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing' && f.op === 'update');
  assert.ok(finding, 'expected the update to be reported');
  assert.notEqual(finding.class, 'rls-protected');
});

test('an operation AFTER the withTenant block is not excused by it', () => {
  const result = auditSnippet(`
export class SampleService {
  async updateThing(id: string, companyId: string, data: any) {
    await this.prisma.withTenant(companyId, async (tx) => {
      await tx.thing.findFirst({ where: { id } });
    });
    return this.prisma.thing.update({ where: { id }, data });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing' && f.op === 'update');
  assert.ok(finding, 'expected the update to be reported');
  // NOT 'rls-protected': the block has closed, so RLS no longer covers this update.
  // It lands on 'guarded-by-read' instead, which is the correct answer for a subtler
  // reason: the preceding statement IS the withTenant(...) call, and that statement
  // really did perform a tenant-scoped read, so the id it produced is trustworthy.
  // Asserting the exact class rather than `notEqual(..., 'rls-protected')` is what makes
  // this test worth having — the weak form would pass for a dozen wrong reasons.
  assert.equal(finding.class, 'guarded-by-read');
});

test('a method PASSED INTO withTenant is RLS-protected for its whole body', () => {
  // `withTenant(companyId, (tx) => this.ingest(tx, ...))` runs the entire method in
  // the tenant context, but the method is defined elsewhere in the file, so a purely
  // lexical range check cannot see it. Real case: rail-telemetry.service.ts.
  const result = auditSnippet(`
export class SampleService {
  async run(companyId: string, id: string) {
    return this.prisma.withTenant(companyId, (tx) => this.ingest(tx, companyId, id));
  }
  private async ingest(tx: any, companyId: string, id: string) {
    const row = await tx.device.findUnique({ where: { id } });
    await tx.device.update({ where: { id }, data: { seen: true } });
    return row;
  }
}
  `);

  for (const op of ['findUnique', 'update']) {
    const finding = result.findings.find((f) => f.model === 'device' && f.op === op);
    assert.ok(finding, `expected the ${op} to be reported`);
    assert.equal(finding.class, 'rls-protected', `${op} should inherit the tenant context`);
  }
});

test('no policy entry is called dead while the file it names still exists', () => {
  // This script scans *.service.ts only; tenant-context-coverage.mjs walks every
  // .ts file. An exemption can therefore be live in one and invisible to the
  // other, and reporting it as "dead" invites deleting an entry that is still
  // doing work — which silently turns a legitimate cross-tenant sweep back into
  // a bare operation in the other script.
  //
  // Real case: src/ai/ai.watchdog.ts is not a *.service.ts, so this scanner
  // never reads it. Its exemption was reported dead; deleting it put the
  // @Cron health probe back into coverage's bare count.
  //
  // The invariant: "dead" may only ever mean the FILE IS GONE. Anything else is
  // a claim this scanner cannot make from a narrower scan set.
  // --format json without --check: --check appends a human summary line after
  // the JSON, which breaks JSON.parse.
  const out = execFileSync('node', [SCRIPT, '--format', 'json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const result = JSON.parse(out);

  // Entries are reported as `file <path>` or `method <path>#<method>`; only the
  // path part names something that can exist on disk.
  const pathOf = (entry) => entry.replace(/^(?:file|method) /, '').split('#')[0];
  const stillPresent = result.deadEntries.filter((entry) =>
    existsSync(join(REPO_ROOT, pathOf(entry))),
  );

  assert.deepEqual(
    stillPresent,
    [],
    'a live file must never be reported as removable — the entry may still be ' +
      'used by tenant-context-coverage.mjs, which scans a wider set of files',
  );
});

// ── The blind spot this script used to have ────────────────────────────────
//
// Until 2026-11-16 the scanner only examined reads: findUnique, findFirst,
// findMany, update, updateMany, delete, deleteMany. Every create, upsert,
// count, aggregate and groupBy in the whole service tree was invisible — not
// under-reported, never looked at. Three real writes (a collection.create, a
// waybill.create, a driverPushSubscription.upsert) were running with no tenant
// context while the audit reported "all explained".
//
// A scanner that omits an operation is worse than a scanner with a bug in it,
// because the omission is silent and self-confirming. These tests pin the
// operation set itself, so a future narrowing fails loudly.

const MUTATING_OPS = [
  'create',
  'createMany',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
  'count',
  'aggregate',
  'groupBy',
];

for (const op of MUTATING_OPS) {
  test(`the scanner examines .${op}(), not just reads`, () => {
    // No withTenant, no companyId anywhere: the scanner must SEE the call and
    // report it. A snippet that is invisible produces no finding at all, which
    // is exactly the failure mode being guarded against.
    const arg =
      op === 'create' || op === 'createMany' || op === 'upsert'
        ? `{ data: { label: 'x' } }`
        : `{ where: { id } }`;
    const result = auditSnippet(`
export class SampleService {
  async doThing(id: string) {
    return this.prisma.thing.${op}(${arg});
  }
}
  `);

    const finding = result.findings.find((f) => f.model === 'thing');
    assert.ok(
      finding,
      `.${op}() produced no finding at all — the scanner is not examining it, ` +
        'which is how three real cross-tenant writes went unnoticed',
    );
    assert.equal(finding.op, op);
    assert.equal(finding.class, 'unscoped');
  });
}

test('a create outside a tenant context is caught even though it has no where clause', () => {
  // A create has no `where` clause at all: its tenant lives in `data`. The
  // scanner must classify it on that basis, never drop it for the absence of
  // the shape it was written to look for. (The blind spot itself came from OPS
  // not containing `create` — this test fails if OPS is narrowed again, as
  // mutation testing confirmed.)
  const result = auditSnippet(`
export class SampleService {
  async createThing(dto: any) {
    return this.prisma.thing.create({ data: { label: dto.label } });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'a create with no where clause must still be classified');
  assert.equal(finding.class, 'unscoped');
});

test('a create is excused by a scoped read in the same method, not skipped', () => {
  const result = auditSnippet(`
export class SampleService {
  async createChild(companyId: string, parentId: string) {
    const parent = await this.prisma.parent.findFirst({
      where: { id: parentId, companyId },
    });
    if (!parent) throw new Error('nope');
    return this.prisma.child.create({ data: { parentId: parent.id } });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'child');
  assert.ok(finding, 'the create must be seen before it can be excused');
  assert.equal(
    finding.class,
    'guarded-by-read',
    'a create proven by a scoped read is guarded-by-read, not unreported',
  );
});

test('a create inside withTenant is RLS-protected, not skipped for having no where', () => {
  const result = auditSnippet(`
export class SampleService {
  async createThing(companyId: string, dto: any) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.thing.create({ data: { companyId, label: dto.label } }),
    );
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'thing');
  assert.ok(finding, 'the create must be seen before it can be protected');
  assert.equal(finding.class, 'rls-protected');
});

test('the platform-model excuse cannot preempt a scoped-read guard', () => {
  // Precedence matters. "This table has no companyId" is a structural excuse
  // and it is true, but it is the WEAKEST explanation available. Placing it
  // above guarded-by-read discarded real evidence: two rail-handshake writes
  // prove tenancy through a scoped read on report.companyId, and were being
  // excused instead. A stronger explanation must always win.
  const result = auditSnippet(`
export class SampleService {
  async editDeviation(companyId: string, deviationId: string) {
    const report = await this.prisma.railHandshakeReport.findFirst({
      where: { id: deviationId, companyId },
    });
    if (!report) throw new Error('nope');
    return this.prisma.railHandshakeDeviation.update({
      where: { id: deviationId },
      data: { reason: 'x' },
    });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'railHandshakeDeviation');
  assert.ok(finding, 'expected the update to be classified');
  assert.equal(
    finding.class,
    'guarded-by-read',
    'a scoped read is proof; the absence of a companyId column is only an excuse',
  );
});

// ── Two hops the scanner could not make ─────────────────────────────────────
//
// Both were discovered the same way: an operation was landing on the weakest
// available explanation ("the table has no companyId column") when a stronger
// one was sitting in the source. Preferring the structural excuse over the
// proof is worse than a false positive, because the excuse is permanent — it
// covers every future query on that model, including a genuinely unguarded one.

test('a per-row query on a row of a scoped read is guarded, not unexplained', () => {
  // `reports` is read scoped; the query inside `.map()` names `r.id`. The
  // tenant evidence is real, it is just one hop away from the where clause.
  const result = auditSnippet(`
export class SampleService {
  async listReports(companyId: string) {
    const where: any = { companyId };
    const reports = await this.prisma.railHandshakeReport.findMany({
      where,
      orderBy: { reportDate: 'desc' },
    });
    return Promise.all(
      reports.map(async (r) => ({
        ...r,
        openItems: await this.prisma.railHandshakeDeviation.count({
          where: { reportId: r.id },
        }),
      })),
    );
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'railHandshakeDeviation');
  assert.ok(finding, 'expected the per-row count to be classified');
  assert.equal(
    finding.class,
    'guarded-by-read',
    'iterating a collection that was read scoped must carry the proof through',
  );
});

test('a where-object built on the previous line still scopes the read', () => {
  // `const where = { companyId }` puts the tenant two lines above the query
  // that uses it. Looking only at the query line finds no companyId and falls
  // through — which is how a scoped list became an unexplained write.
  const result = auditSnippet(`
export class SampleService {
  async editThing(companyId: string, id: string) {
    const where: any = { companyId };
    const row = await this.prisma.thing.findFirst({ where });
    if (!row) throw new Error('nope');
    return this.prisma.other.update({ where: { id: row.id }, data: { a: 1 } });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'other');
  assert.ok(finding, 'expected the update to be classified');
  assert.equal(finding.class, 'guarded-by-read');
});

test('iterating an UNSCOPED collection does not manufacture a guard', () => {
  // The alias hop is only sound if the collection it starts from was actually
  // read with companyId. Otherwise `.map((r) => …)` would excused anything.
  const result = auditSnippet(`
export class SampleService {
  async sweep(companyId: string) {
    const all = await this.prisma.thing.findMany({ where: { archived: false } });
    return Promise.all(
      all.map(async (r) =>
        this.prisma.other.update({ where: { id: r.id }, data: { a: 1 } }),
      ),
    );
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'other');
  assert.ok(finding, 'expected the update to be classified');
  assert.notEqual(
    finding.class,
    'guarded-by-read',
    'a collection read without companyId proves nothing about tenancy',
  );
});

// ── The receiver list is derived from the type, not hardcoded ──────────────
//
// Both scanners matched operations on a fixed list of receiver names
// (prisma/tx/db/trx). An operation written through a Prisma.TransactionClient
// parameter called anything else was therefore never matched at all: not
// flagged, not counted, simply absent. Three real operations were invisible
// that way — two reference checks in shipments and one in disbursements.

test('an op through a Prisma.TransactionClient parameter is seen', () => {
  // `client` is not in any receiver list. Visibility has to come from the
  // declared type, or it silently depends on somebody picking an approved name.
  const result = auditSnippet(`
import { Prisma, PrismaService } from '../prisma/prisma.service';

export class SampleService {
  async save(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) => this.check(tx, 'x'));
  }
  private async check(client: Prisma.TransactionClient, id: string) {
    return client.waybill.findFirst({ where: { id } });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'waybill');
  assert.ok(
    finding,
    'an op through a transaction-client parameter must be visible whatever ' +
      'the parameter is called — invisibility is not the same as safety',
  );
  assert.equal(finding.method, 'check');
});

test('the parameter name is not what makes it visible', () => {
  const result = auditSnippet(`
import { Prisma, PrismaService } from '../prisma/prisma.service';

export class SampleService {
  async save(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) => this.check(tx, 'x'));
  }
  private async check(conn: Prisma.TransactionClient, id: string) {
    return conn.waybill.findFirst({ where: { id } });
  }
}
  `);

  assert.ok(
    result.findings.find((f) => f.model === 'waybill'),
    'a client called `conn` must be matched: the type decides, not the name',
  );
});

test('a Map method is not mistaken for a Prisma op', () => {
  // The over-matching this fix caused on the way past: an empty receiver group
  // reduces the pattern to `anything.anything.delete(`, so in-memory Maps,
  // caches and storage helpers across the tree started reporting as tenant
  // operations.
  const result = auditSnippet(`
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
  assert.deepEqual(bogus, [], 'a Map is not a Prisma delegate');
});

// ── Security #592: Rule B receiver parity & tenant-model companyId early-exit ──

test('Rule B rejects a tenant-bound helper whose client defaults to this.prisma even with companyId in where', () => {
  // The exact Issue #592 acceptance mutation shape: a helper called from
  // inside withTenant whose receiver defaults to `= this.prisma` and whose
  // WHERE filters `{ id, companyId }` on a real tenant model (`disbursement`).
  // Neither Rule B nor the `where && /companyId/` early-exit may waive it.
  const result = auditSnippet(`
import { Prisma, PrismaService } from '../prisma/prisma.service';

export class SampleService {
  async settle(companyId: string, id: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      return this.refuseStaleTransition(companyId, id, tx);
    });
  }

  private async refuseStaleTransition(
    companyId: string,
    id: string,
    client: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    return client.disbursement.findFirst({ where: { id, companyId } });
  }
}
  `);

  const finding = result.findings.find(
    (f) => f.method === 'refuseStaleTransition' && f.model === 'disbursement',
  );
  assert.ok(finding, 'disbursement.findFirst on client = this.prisma must not be hidden by early-exit');
  assert.notEqual(finding.class, 'rls-protected');
  assert.equal(finding.class, 'tenant-in-method');
});

test('Rule B rejects a fallback receiver (`const db = tx ?? this.prisma`) inside a withTenant helper', () => {
  const result = auditSnippet(`
import { Prisma } from '@prisma/client';

export class SampleService {
  async run(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) => this.corridors(companyId, tx));
  }

  private async corridors(companyId?: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? this.prisma;
    return db.railCorridorNode.count({ where: { isActive: true } });
  }
}
  `);

  const finding = result.findings.find((f) => f.method === 'corridors' && f.model === 'railCorridorNode');
  assert.ok(finding, 'expected railCorridorNode.count finding');
  assert.notEqual(finding.class, 'rls-protected');
});

test('Rule B does not mark bare this.prisma calls inside a tx-accepting helper as rls-protected', () => {
  const result = auditSnippet(`
import { Prisma } from '@prisma/client';

export class SampleService {
  async calculate(companyId: string, dto: any) {
    return this.prisma.withTenant(companyId, (tx) => this.build(companyId, dto, tx));
  }

  private async build(companyId: string, dto: any, db: Prisma.TransactionClient) {
    await db.railConsignment.findFirst({ where: { id: dto.id, companyId } });
    return this.prisma.railTariffSchedule.findMany({ where: { isActive: true } });
  }
}
  `);

  const bareSchedule = result.findings.find((f) => f.model === 'railTariffSchedule');
  assert.ok(bareSchedule, 'expected bare this.prisma.railTariffSchedule.findMany to be reported');
  assert.notEqual(bareSchedule.class, 'rls-protected');

  const boundConsignment = result.findings.find((f) => f.model === 'railConsignment');
  assert.ok(boundConsignment, 'expected db.railConsignment.findFirst to be reported');
  assert.equal(boundConsignment.class, 'rls-protected');
});

test('Rule B disqualifies a helper when another caller in the file passes this.prisma', () => {
  const result = auditSnippet(`
import { Prisma, PrismaService } from '../prisma/prisma.service';

export class SampleService {
  async safe(companyId: string, id: string) {
    return this.prisma.withTenant(companyId, (tx) => this.helper(companyId, id, tx));
  }
  async unsafe(companyId: string, id: string) {
    return this.helper(companyId, id, this.prisma);
  }
  private async helper(companyId: string, id: string, db: Prisma.TransactionClient | PrismaService) {
    return db.disbursement.findFirst({ where: { id, companyId } });
  }
}
  `);

  const finding = result.findings.find((f) => f.method === 'helper' && f.model === 'disbursement');
  assert.ok(finding, 'expected disbursement.findFirst finding');
  assert.notEqual(finding.class, 'rls-protected');
  assert.equal(finding.class, 'tenant-in-method');
});

test('comments with unmatched closing parentheses do not terminate a withTenant span early', () => {
  const result = auditSnippet(`
export class SampleService {
  async create(companyId: string, id: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      // Half-open interval: [start, end) has an unmatched closing paren in a comment
      return tx.waybill.update({ where: { id }, data: { status: 'SENT' } });
    });
  }
}
  `);

  const finding = result.findings.find((f) => f.model === 'waybill');
  assert.ok(finding, 'expected waybill.update finding');
  assert.equal(finding.class, 'rls-protected');
});
