import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { findBareCompanyAccess, scanTree } from './company-context-guard.mjs';

const f = 'fixture.ts';
const bare = (src) => findBareCompanyAccess(f, src);

test('a bare this.prisma.company read is reported', () => {
  const hits = bare(`class S { async g(id: string) { return this.prisma.company.findUnique({ where: { id } }); } }`);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, 'this.prisma.company.findUnique');
});

test('a read inside withTenant is allowed, including a multi-line call', () => {
  const hits = bare(`class S { async g(id: string) {
    return this.prisma.withTenant(id, (tx) =>
      tx.company.findUnique({ where: { id } }));
  } }`);
  assert.deepEqual(hits, []);
});

test('a read inside scoped or $transaction is allowed', () => {
  assert.deepEqual(bare(`class S { g() { return this.prisma.scoped(c, undefined, (tx) => tx.company.update({})); } }`), []);
  assert.deepEqual(bare(`class S { g() { return this.platform.$transaction(async (tx) => tx.company.create({})); } }`), []);
});

test('the platform client and a transaction client are not app-client reads', () => {
  assert.deepEqual(bare(`class S { g() { return this.platform.company.findMany({}); } }`), []);
  assert.deepEqual(bare(`class S { g(tx: any) { return tx.company.findFirst({}); } }`), []);
});

test('a client passed in as a parameter is the caller\u2019s to scope', () => {
  assert.deepEqual(bare(`export async function read(prisma: any, id: string) { return prisma.company.findUnique({ where: { id } }); }`), []);
});

test('a string or comment that mentions the call is not a match', () => {
  assert.deepEqual(bare(`class S { g() { const s = "this.prisma.company.findUnique"; /* this.prisma.company.update */ return s; } }`), []);
});

test('a file that vanishes mid-scan is skipped, not fatal', () => {
  // A parallel test removes its fixture under src/ while this scan runs.
  // Simulate the removal: one file reads as ENOENT, the others are still read.
  const seen = [];
  const readFile = (p) => {
    seen.push(p);
    if (p.endsWith('__race__/probe.ts')) { const e = new Error('gone'); e.code = 'ENOENT'; throw e; }
    return 'export const ok = 1;';
  };
  const hits = scanTree('src', readFile);
  assert.deepEqual(hits, []);
  assert.ok(seen.length > 1, 'the scan kept going past the vanished file');
});

test('any other read error is still fatal', () => {
  const readFile = () => { const e = new Error('denied'); e.code = 'EACCES'; throw e; };
  assert.throws(() => scanTree('src', readFile), /denied/);
});

test('a bare invoiceItem read is reported, and a read inside withTenant is not', () => {
  const bareHits = bare(`class S { async g(id: string) { return this.prisma.invoiceItem.findFirst({ where: { id } }); } }`);
  assert.equal(bareHits.length, 1);
  assert.equal(bareHits[0].text, 'this.prisma.invoiceItem.findFirst');
  assert.deepEqual(bare(`class S { g(id: string) { return this.prisma.withTenant(id, (tx) => tx.invoiceItem.findFirst({})); } }`), []);
});

test('the real backend tree has no bare companies access', () => {
  const hits = scanTree('src');
  assert.deepEqual(hits.map((h) => `${h.file}:${h.line} ${h.text}`), []);
});

test('the --check CLI passes on this tree (the gate CI relies on)', () => {
  const r = spawnSync(process.execPath, ['scripts/company-context-guard.mjs', '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
});
