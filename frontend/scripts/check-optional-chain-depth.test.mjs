#!/usr/bin/env node
/**
 * Tests for scripts/check-optional-chain-depth.mjs.
 *
 * The guard exists because a single unguarded access past an optional chain
 * threw during render on 2026-11-24 and replaced the entire application with the
 * ErrorBoundary. A guard that cannot fail would reproduce that: green CI, and one
 * missing field away from a blank platform.
 *
 * So each case below asserts what the guard MUST catch and what it MUST NOT,
 * because the second half matters just as much — a guard that cries wolf gets
 * deleted, and `b?.serial` where `b` is `{serial} | null` is perfectly safe
 * (the non-null arm has no optional members).
 *
 * Run: node --test scripts/check-optional-chain-depth.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const SCRIPT = new URL('./check-optional-chain-depth.mjs', import.meta.url).pathname;

/** Run the guard over a single synthetic source file. */
function scan(source, filename = 'Sample.tsx') {
  const dir = mkdtempSync(join(tmpdir(), 'chain-guard-'));
  try {
    const srcDir = join(dir, 'src');
    mkdirSync(srcDir);
    writeFileSync(join(srcDir, filename), source);
    try {
      const out = execFileSync(process.execPath, [SCRIPT, 'src'], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, out };
    } catch (e) {
      return { status: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── must catch ──────────────────────────────────────────────────────────────

test('catches a property read past an optional chain — the 2026-11-24 crash', () => {
  // The exact line from SlotCompliancePanel that took the page down.
  const r = scan('const att = overview?.applications.needingAttention.length ?? 0;\n');
  assert.equal(r.status, 1, 'should have failed');
  assert.match(r.out, /applications.*is optional/s);
  assert.match(r.out, /needingAttention/);
});

test('catches a method call past an optional chain', () => {
  const r = scan('const seq = route?.stops.find((s) => s.id === c.id);\n');
  assert.equal(r.status, 1);
  assert.match(r.out, /stops.*is optional/s);
});

test('catches a numeric index past an optional chain', () => {
  const r = scan('const first = payload?.rows[0];\n');
  assert.equal(r.status, 1);
  assert.match(r.out, /rows.*is optional/s);
});

test('catches it inside a template literal', () => {
  const r = scan('const s = `${summary?.counts.open} open`;\n');
  assert.equal(r.status, 1);
  assert.match(r.out, /counts.*is optional/s);
});

test('catches a duplicate chain on one line only once per site', () => {
  const r = scan(
    'const s = `a ${latency?.byRecipientType.HAULIER.n} b ${latency?.byRecipientType.HAULIER.n}`;\n',
  );
  assert.equal(r.status, 1);
  const sites = r.out.match(/Sample\.tsx:1/g) ?? [];
  assert.equal(sites.length, 2, 'both occurrences are reported');
});

test('catches it with a this-prefixed receiver', () => {
  const r = scan('const v = this.props?.config.timeout;\n');
  assert.equal(r.status, 1);
  assert.match(r.out, /config.*is optional/s);
});

// ── must NOT catch ──────────────────────────────────────────────────────────

test('accepts a fully guarded chain', () => {
  const r = scan('const att = overview?.applications?.needingAttention?.length ?? 0;\n');
  assert.equal(r.status, 0, r.out);
});

test('flags `b?.c.d` too, even when the type makes it safe — and says why', () => {
  // AN HONEST TRADE-OFF, not an oversight.
  //
  // RailKpis has `baseline: { serial; hhmmss; hours } | null`, so
  // `b?.serial.slice(0, 8)` cannot actually throw: when `b` exists, `serial`
  // exists. Same for `route?.stops.find(...)` and `data?.summary.measured`.
  //
  // Deciding that from source would need the type checker, which is not
  // available to a lint script — and last time this pattern was judged "fine by
  // the types", the type was a claim about the server and the wire said
  // otherwise (SlotCompliancePanel). So the guard reports the SHAPE and the
  // human decides; the cost of a false positive is one `?`, the cost of a false
  // negative is a blank platform.
  //
  // These sites were fixed anyway, to keep the check able to fail. If that ever
  // becomes too strict, the right response is to teach the guard the type — not
  // to weaken the assertion below.
  const r = scan('const s = row.b?.serial.slice(0, 8);\n');
  assert.equal(r.status, 1, 'the guard reports the shape; it cannot prove safety');
  assert.match(r.out, /serial.*is optional/s);
});

test('accepts a non-optional receiver with an optional member', () => {
  const r = scan('const v = data.summary?.measured;\n');
  assert.equal(r.status, 0, r.out);
});

test('ignores the pattern inside comments', () => {
  const r = scan('// overview?.applications.x is the old bug\nconst a = 1;\n');
  assert.equal(r.status, 0, r.out);
});

test('ignores the pattern inside a block comment', () => {
  const r = scan('/* a?.b.c used to crash here */\nconst a = 1;\n');
  assert.equal(r.status, 0, r.out);
});

test('ignores the pattern inside a string literal', () => {
  const r = scan('const msg = "overview?.applications.needingAttention threw";\n');
  assert.equal(r.status, 0, r.out);
});

test('skips test files, which build malformed payloads on purpose', () => {
  const r = scan('const att = overview?.applications.needingAttention.length;\n', 'Sample.test.tsx');
  assert.equal(r.status, 0, r.out);
});

test('reports the file and line so the fix is findable', () => {
  const r = scan('const a = 1;\nconst b = 2;\nconst att = overview?.applications.needingAttention.length;\n');
  assert.equal(r.status, 1);
  assert.match(r.out, /Sample\.tsx:3/);
});

test('the suggested fix is valid syntax — no `?..`', () => {
  // The message is meant to be pasted. An earlier version suggested
  // `overview?.applications?..needingAttention`, which is a syntax error.
  const r = scan('const att = overview?.applications.needingAttention.length ?? 0;\n');
  assert.equal(r.status, 1);
  const line = (r.out.match(/suggested: (.*)/) ?? [])[1] ?? '';
  assert.ok(line.includes('overview?.applications?.needingAttention'), line);
  assert.ok(!line.includes('?..'), `suggestion is not valid syntax: ${line}`);
});
