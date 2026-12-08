import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit } from './prisma-spread-audit.mjs';

/**
 * Guard values spread into a Prisma `data:` block.
 *
 * A spread is the one way to get a wrong field name past every other guard in
 * this codebase: TypeScript does not apply excess-property checking to spreads,
 * so `data: { ...anything }` type-checks against every model, and
 * check-prisma-query-keys.mjs never sees the keys because they live in a
 * variable. That is exactly how the email-to-waybill promotion shipped five
 * nonexistent field names and threw on every run since it was written.
 *
 * Two things are held:
 *   - a RESOLVED key that is not a column is always a defect, so it must be 0;
 *   - an UNRESOLVED spread is a hole in type safety, so the set is a ratchet —
 *     it can shrink, never grow.
 */

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Spreads whose source the checker cannot resolve, each read and understood.
 *
 * They are safe for one verifiable reason: every one of these values arrives
 * through a `@Body()` parameter, and there is no untyped `@Body()` in this
 * codebase (checked), so the global ValidationPipe — `whitelist: true` — strips
 * keys the DTO does not declare before the value ever reaches the service. The
 * DTO is the allowlist; the spread cannot carry a key the DTO does not have.
 *
 * New entries are a decision, not bookkeeping: add the reason, or fix the site.
 */
/**
 * Per file, how many spreads the checker cannot resolve — each read and
 * understood.
 *
 * They are safe for one verifiable reason: every one of these values arrives
 * through a `@Body()` parameter, and there is no untyped `@Body()` in this
 * codebase, so the global ValidationPipe (`whitelist: true`) strips keys the
 * DTO does not declare before the value reaches the service. The DTO is the
 * allowlist; the spread cannot carry a key the DTO does not have.
 *
 * Counted per file rather than per line, because a line number drifts the
 * moment anyone edits the file and a ratchet that fails on an unrelated edit
 * gets ignored. A count going down is a fix — lower it.
 */
const BASELINE = {
  'src/branches/branches.service.ts': 2,
  'src/claims/claims.service.ts': 2,
  'src/driver-safety/driver-safety.service.ts': 2,
  'src/email-hub/email-hub.service.ts': 2,
  'src/logistics-ops/logistics-ops.service.ts': 1,
  'src/manifests/manifests.service.ts': 1,
  'src/notifications/notifications.service.ts': 1,
  'src/rail/rail-change.service.ts': 1,
  'src/rail/rail-manifest.service.ts': 2,
  'src/rail/rail-slot.service.ts': 2,
  'src/rail/rail-telemetry.service.ts': 1,
  'src/shipments/shipments.service.ts': 1,
  'src/warehouse-management/warehouse-management.service.ts': 3,
};
// RAISED — not because code got worse, but because the scanner got
// STRICTER. It previously matched only `this.prisma.<model>.<op>(`, so every
// write made through a transaction client (`tx.`, `db.`) was invisible to it.
// Converting warehouse-management to RLS exposed this: the file dropped out of
// the report entirely and looked like a fix, when in truth its spreads had
// merely gone unseen. `txClientNames` now resolves transaction-client bindings
// per file, which recovered 10 findings across claims, rail and warehouse that
// were always there. These entries record the gap honestly so it can be closed;
// none is a new spread, and none is the defect class (unknown-key is still 0).


// The probe is written into a throwaway root, never into the real src tree. The
// suite runs files in parallel, and a probe left under backend/src/ is visible to
// the other audits that scan that tree (guard-inventory, tenant-context-coverage),
// which then fail on code that is not there. The audit reads prisma/schema.prisma
// from its root, so the throwaway root gets a copy of the real schema.
function withFixture(source, run) {
  const root = mkdtempSync(join(tmpdir(), 'flowops-spread-audit-'));
  try {
    mkdirSync(join(root, 'prisma'), { recursive: true });
    writeFileSync(join(root, 'prisma', 'schema.prisma'), readFileSync(join(backend, 'prisma', 'schema.prisma'), 'utf8'));
    const dir = join(root, 'src', '__spread-audit-fixture__');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'probe.ts'), source, 'utf8');
    const { findings } = audit(root);
    return run(findings.filter((f) => f.file.includes('__spread-audit-fixture__')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('prisma spread audit: no resolved key is ever a nonexistent column', () => {
  const { findings } = audit(backend);
  const broken = findings.filter((f) => f.kind === 'unknown-key');
  assert.equal(broken.length, 0,
    `a spread writes a field that is not a column — this throws at runtime:\n${
      broken.map((f) => `  ${f.file}:${f.line} ${f.detail}`).join('\n')}`);
});

test('prisma spread audit: the unresolved ratchet only tightens', () => {
  const { findings } = audit(backend);
  const unresolved = findings.filter((f) => f.kind === 'unresolved');
  const counted = new Map();
  for (const f of unresolved) counted.set(f.file, (counted.get(f.file) ?? 0) + 1);

  const unexpected = unresolved.filter((f) => !BASELINE[f.file]);
  const over = [...counted].filter(([file, n]) => BASELINE[file] && n > BASELINE[file]);

  assert.equal(unexpected.length, 0,
    `unresolved spreads in a file not in the baseline — read each one, then fix it or add the file with a reason:\n${
      unexpected.map((f) => `  ${f.file}:${f.line}  ...${f.expr}`).join('\n')}`);

  assert.equal(over.length, 0,
    `more unresolved spreads than the baseline allows — a new spread appeared:\n${
      over.map(([file, n]) => `  ${file}: ${n} found, ${BASELINE[file]} allowed`).join('\n')}`);

  // A file that drops out entirely is a fix — remove it rather than leave a
  // stale entry quietly permitting a regression.
  const stale = Object.keys(BASELINE).filter((f) => !counted.has(f));
  assert.equal(stale.length, 0,
    `baseline files no longer reporting anything — remove them:\n  ${stale.join('\n  ')}`);
});

test('prisma spread audit: reports a resolvable spread that names a bad column', () => {
  withFixture(`
@Injectable()
export class ProbeService {
  constructor(private readonly prisma: PrismaService) {}

  async broken(id: string) {
    const patch = { notARealColumn: 1, alsoBogus: 2 };
    return this.prisma.waybill.update({ where: { id }, data: { ...patch } });
  }
}
`, (findings) => {
    const bad = findings.filter((f) => f.kind === 'unknown-key');
    assert.equal(bad.length, 1, `expected the defect, got ${JSON.stringify(findings)}`);
    assert.match(bad[0].detail, /notARealColumn/);
    assert.match(bad[0].detail, /alsoBogus/);
  });
});

test('prisma spread audit: a spread into a Json column is payload, not a defect', () => {
  withFixture(`
@Injectable()
export class ProbeService {
  constructor(private readonly prisma: PrismaService) {}

  async fine(id: string) {
    const anything = { literallyWhatever: 1, nonsense: true };
    return this.prisma.aiEvent.update({ where: { id }, data: { metadata: { ...anything } } });
  }
}
`, (findings) => {
    assert.equal(findings.length, 0,
      `a Json column is free-form; got ${JSON.stringify(findings)}`);
  });
});

test('prisma spread audit: SEES a spread written through a transaction client', () => {
  // THE BLIND SPOT. A scanner that only knew `this.prisma.` reported nothing
  // for a `tx.<model>.<op>` write, so converting a module to RLS made it look
  // like its spreads had been fixed when they had only gone invisible. Files
  // are counted here, so "no findings for this file" and "this file is clean"
  // were the same signal — the worst possible failure mode for a ratchet,
  // because it fails silently and in the direction of looking better.
  withFixture(`
@Injectable()
export class ProbeService {
  constructor(private readonly prisma: PrismaService) {}

  async broken(id: string) {
    const patch = { notARealColumn: 1 };
    return this.prisma.withTenant('c-1', async (tx) =>
      tx.waybill.update({ where: { id }, data: { ...patch } }));
  }
}
`, (findings) => {
    const bad = findings.filter((f) => f.kind === 'unknown-key');
    assert.equal(bad.length, 1,
      `a bad column written through tx must still be caught; got ${JSON.stringify(findings)}`);
    assert.match(bad[0].detail, /notARealColumn/);
  });
});

test('prisma spread audit: SEES a spread through a scoped/threaded client', () => {
  // `scoped(companyId, tx, (db) => ...)` and a hand-threaded
  // `db: any = this.prisma` are the other two binding forms in use.
  withFixture(`
@Injectable()
export class ProbeService {
  constructor(private readonly prisma: PrismaService) {}

  async broken(id: string, tx: Prisma.TransactionClient) {
    const patch = { notARealColumn: 1 };
    return this.prisma.scoped('c-1', tx, async (db) =>
      db.waybill.update({ where: { id }, data: { ...patch } }));
  }
}
`, (findings) => {
    const bad = findings.filter((f) => f.kind === 'unknown-key');
    assert.equal(bad.length, 1,
      `a bad column written through a scoped db must still be caught; got ${JSON.stringify(findings)}`);
    assert.match(bad[0].detail, /notARealColumn/);
  });
});

test('prisma spread audit: does NOT treat an unrelated local as a prisma client', () => {
  // The flip side of resolving names: a variable called `tx` that is not a
  // transaction client must not widen what gets audited. Here `tx` is a
  // money amount, and the real occurrence of the name is never bound as a
  // client — so the unknown column must NOT be reported, proving the scanner
  // is not matching on the bare identifier alone.
  withFixture(`
@Injectable()
export class ProbeService {
  constructor(private readonly prisma: PrismaService) {}

  async fine(id: string) {
    const tx = { total: 10 };
    return this.prisma.waybill.update({ where: { id }, data: { notARealColumn: tx.total } });
  }
}
`, (findings) => {
    const viaTxClient = findings.filter(
      (f) => f.kind === 'unknown-key' && f.expr.includes('tx.'),
    );
    assert.equal(viaTxClient.length, 0,
      `a non-client local must not be treated as a delegate; got ${JSON.stringify(findings)}`);
  });
});

test('prisma spread audit: a conditional spread with a literal key is safe', () => {
  // The key is written in the source, so the write can only ever use that name.
  withFixture(`
@Injectable()
export class ProbeService {
  constructor(private readonly prisma: PrismaService) {}

  async fine(id: string, status: string) {
    return this.prisma.waybill.update({
      where: { id },
      data: { ...(status ? { status } : {}) },
    });
  }
}
`, (findings) => {
    assert.equal(findings.length, 0,
      `a literal key is provably safe; got ${JSON.stringify(findings)}`);
  });
});
