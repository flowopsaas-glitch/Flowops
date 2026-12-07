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

// Added with the audit_logs policy and the relation-include rule.
test('a bare $transaction on the app client is NOT tenant context: its company read is reported', () => {
  const hits = bare(`class S { g() { return this.prisma.$transaction(async (tx) => tx.company.create({})); } }`);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, 'tx.company.create');
});

test('a $transaction on the platform client, with a company read inside, is allowed', () => {
  assert.deepEqual(bare(`class S { g() { return this.platform.$transaction(async (tx) => tx.company.findMany({})); } }`), []);
});

test('a relation include of company on a bare app-client query is reported', () => {
  const hits = bare(`class S { g(id: string) { return this.prisma.user.findFirst({ where: { id }, include: { company: { select: { name: true } } } }); } }`);
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /include\.company/);
});

test('a relation include of company inside withTenant (tx) is allowed, including nested under another include', () => {
  assert.deepEqual(bare(`class S { g(id: string) { return this.prisma.withTenant(id, (tx) => tx.refreshToken.findUnique({ where: { token: \x27t\x27 }, include: { user: { include: { company: true } } } })); } }`), []);
});

test('a relation include of company on the platform client is allowed', () => {
  assert.deepEqual(bare(`class S { g(id: string) { return this.platform.user.findFirst({ where: { id }, include: { company: true } }); } }`), []);
});

test('a relation include of company inside a bare app $transaction is reported', () => {
  const hits = bare(`class S { g(id: string) { return this.prisma.$transaction(async (tx) => tx.user.findFirst({ where: { id }, include: { company: true } })); } }`);
  assert.equal(hits.length, 1);
});

test('an auditLog read on the app client outside a tenant context is reported; inside withTenant it is not', () => {
  assert.equal(bare(`class S { g() { return this.prisma.auditLog.findFirst({ where: { action: \x27a\x27 } }); } }`).length, 1);
  assert.deepEqual(bare(`class S { g(id: string) { return this.prisma.withTenant(id, (tx) => tx.auditLog.findFirst({ where: { companyId: id } })); } }`), []);
  assert.deepEqual(bare(`class S { g() { return this.platform.auditLog.findMany({}); } }`), []);
});
