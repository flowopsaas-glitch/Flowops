#!/usr/bin/env node
/**
 * RLS Phase 2 readiness — of the operations with no tenant context, how much is
 * typing and how much is engineering?
 *
 * tenant-context-coverage answers "how much is protected today" (15.1%). It
 * cannot answer the question that actually decides the work: how far away is
 * Phase 2, and what kind of work is it?
 *
 * A bare operation splits three ways, and the three are not equally hard:
 *
 *   MECHANICAL    the enclosing method already has the tenant in hand — a
 *                 `companyId` parameter, or a `@CurrentUser() u` to read
 *                 `u.companyId` from. Wrapping in withTenant is close to
 *                 typing; the value is already in scope.
 *
 *   GLOBAL        runs with no tenant at all: a @Cron sweep, a drain, a seed.
 *                 Legitimately tenantless. These cannot simply be wrapped —
 *                 they iterate tenants, so they have to wrap per tenant. That
 *                 is design work, not find-and-replace.
 *
 *   UNCLASSIFIED  neither signal. Usually a lookup by an external identifier
 *                 (device serial, API key, tracking number) that must resolve
 *                 to a tenant before one exists to set. Needs reading.
 *
 * MECHANICAL is how much of Phase 2 is typing. GLOBAL is how much is design.
 *
 * Deliberately built on top of tenant-context-coverage rather than re-scanning:
 * that scanner already decides bare/contextualised/exempt by brace-tracking real
 * withTenant spans, and two scanners that disagree are worse than one. We parse
 * its findings and add only the layer it does not have — how hard each one is.
 *
 * Usage: node scripts/rls-phase2-readiness.mjs [--format json] [--sample] [--top N]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND = join(HERE, '..');
const arg = (flag, fallback) =>
  process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : fallback;

const COVERAGE = join(HERE, 'tenant-context-coverage.mjs');

// --root is passed through so tests can point the whole chain at a fixture
// tree instead of the real one.
const ROOT = arg('--root', 'src');
function loadFindings() {
  // 1657 findings with snippets comfortably exceeds execFileSync's 1 MB
  // default buffer, which truncates the JSON and fails as a parse error far
  // from the real cause.
  const out = execFileSync(process.execPath, [COVERAGE, '--format', 'json', '--root', ROOT], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out).findings;
}

/**
 * Enclosing method for a line, plus any decorators above it. Walks back to the
 * nearest method signature at class-body indentation, then collects the
 * decorator lines immediately above.
 */
function enclosingMethod(lines, idx) {
  for (let i = idx; i >= 0; i--) {
    // Exactly two spaces: a class-body method in this codebase. Deliberately
    // NOT a looser range — at deeper indentation `if (q.search) {` and bare
    // calls like `claimTransition(` also match `name\s*[(<]`, and those get
    // mistaken for the enclosing method, which silently misclassifies the
    // operation. Narrow is correct here.
    if (/^\s{2}(?:private |public |protected |async |static )*[a-zA-Z_]\w*\s*[(<]/.test(lines[i])) {
      const attrs = [];
      for (let j = i - 1; j >= 0 && i - j <= 12; j--) {
        const t = lines[j].trim();
        if (t.startsWith('@')) { attrs.push(t); continue; }
        if (/^\s*(?:private|public|protected|async|static)\b/.test(lines[j])) continue;
        if (/^\s*\/\//.test(lines[j]) || t === '') continue;
        break;
      }
      return { name: lines[i].trim(), decorators: attrs.join(' ') };
    }
  }
  return { name: '(module scope)', decorators: '' };
}

const findings = loadFindings();
// The spread-audit fixture is written and deleted by a parallel test, so it is not
// production code and is not part of the readiness picture. Reading it mid-run threw
// ENOENT in CI (test 35) when the fixture was removed between scan and read.
const bare = findings.filter((f) => f.class === 'bare' && !f.file.includes('__spread-audit-fixture__'));

// Cache file contents — the same file is hit many times.
const cache = new Map();
const linesOf = (rel) => {
  if (!cache.has(rel)) {
    // A file that vanishes mid-run is no longer part of the tree: skip it, do not crash.
    let text;
    try {
      text = readFileSync(join(BACKEND, rel), 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') text = '';
      else throw error;
    }
    cache.set(rel, text.split('\n'));
  }
  return cache.get(rel);
};

const isCron = (r) => /@Cron/.test(r.decorators);
// @CurrentUser counts: u.companyId is the tenant, so a handler is no harder
// than a service method that takes companyId explicitly.
const hasTenant = (r) => /companyId/.test(r.method) || /@CurrentUser/.test(r.method);

const rows = bare.map((f) => {
  const lines = linesOf(f.file);
  const ctx = enclosingMethod(lines, f.line - 1);
  const r = { ...f, method: ctx.name, decorators: ctx.decorators };
  r.kind = isCron(r) ? 'GLOBAL' : hasTenant(r) ? 'MECHANICAL' : 'UNCLASSIFIED';
  return r;
});

const tally = { MECHANICAL: 0, GLOBAL: 0, UNCLASSIFIED: 0 };
for (const r of rows) tally[r.kind]++;

const byModule = {};
for (const r of rows) {
  byModule[r.module] ??= { MECHANICAL: 0, GLOBAL: 0, UNCLASSIFIED: 0, total: 0 };
  byModule[r.module][r.kind]++; byModule[r.module].total++;
}

if (process.argv.includes('--format') && arg('--format') === 'json') {
  const json = JSON.stringify({ bare: rows.length, tally, byModule, rows }, null, 2);
  // Write to a file when asked rather than always to stdout: piping ~650 KB
  // through console.log truncates it (a pipe write is not flushed before exit
  // the way a file write is), which surfaces far away as a JSON.parse error in
  // the caller. Callers that embed this scanner should use --out.
  const out = arg('--out', '');
  if (out) writeFileSync(out, json + '\n');
  else console.log(json);
  process.exit(0);
}

if (process.argv.includes('--sample')) {
  for (const kind of ['MECHANICAL', 'GLOBAL', 'UNCLASSIFIED']) {
    console.log(`\n── ${kind} ──`);
    for (const r of rows.filter((x) => x.kind === kind).slice(0, 6)) {
      console.log(`  ${r.file}:${r.line}  ${r.model}.${r.op}\n      ${r.method.slice(0, 110)}`);
    }
  }
  process.exit(0);
}

const top = Number(arg('--top', 12));
console.log('RLS Phase 2 readiness — what the bare operations actually are');
console.log('─'.repeat(76));
console.log(`  ${String(findings.length).padStart(5)}  operations on tenant-scoped tables`);
console.log(`  ${String(findings.filter((f) => f.class === 'contextualised').length).padStart(5)}  contextualised — RLS active today`);
console.log(`  ${String(bare.length).padStart(5)}  bare — no tenant context`);
console.log(`  ${String(findings.filter((f) => f.class === 'exempt').length).padStart(5)}  exempt — platform-scoped by design`);
console.log();
const pct = (n) => (bare.length === 0 ? '0%' : `${((n / bare.length) * 100).toFixed(0)}%`);
console.log('  Of the bare, split by the kind of work each needs:');
console.log(`  ${String(tally.MECHANICAL).padStart(5)}  MECHANICAL    tenant already in scope  (${pct(tally.MECHANICAL)})`);
console.log(`  ${String(tally.GLOBAL).padStart(5)}  GLOBAL        no tenant at all        (${pct(tally.GLOBAL)})`);
console.log(`  ${String(tally.UNCLASSIFIED).padStart(5)}  UNCLASSIFIED  needs reading          (${pct(tally.UNCLASSIFIED)})`);
console.log();
const mods = Object.entries(byModule);
if (mods.length === 0) {
  console.log('  No bare tenant operations remain.');
} else {
  console.log('  Where the mechanical work is (easiest wins first):');
  for (const [mod, v] of mods.sort((a, b) => b[1].MECHANICAL - a[1].MECHANICAL).slice(0, top)) {
    console.log(`   ${String(v.MECHANICAL).padStart(4)} mech  ${String(v.GLOBAL).padStart(3)} glob  ${String(v.UNCLASSIFIED).padStart(4)} uncl   ${String(v.total).padStart(4)} tot   ${mod}`);
  }
}
