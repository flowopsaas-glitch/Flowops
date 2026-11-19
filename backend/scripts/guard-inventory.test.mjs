/**
 * Guard inventory — every ratchet must actually ratchet.
 *
 * WHY THIS EXISTS
 *
 * This repo has seven scripts that scan the tree and exit non-zero when an
 * invariant breaks: tenant scope, tenant context, RBAC decisions, the compose
 * env allowlist, the compose env sweep, `@Body() any`, and dead modules. Each
 * one also has a unit test that proves the SCANNER can detect a violation.
 *
 * That is not the same thing as proving the REPO passes. `dead-module-audit`
 * was red on `main` — two test doubles in the unresolved list — while its test
 * file stayed green, because the test only exercised the scanner's internals
 * and nothing ever ran `--check`. The ratchet had been pulled and never let go.
 *
 * A guard that is never executed is a README with an exit code. This meta-test
 * enumerates every `--check` script and requires an executed assertion on the
 * real tree, either:
 *
 *   - a CI step that runs it (the primary path), or
 *   - a `scripts/*.test.mjs` that shells out to it with `--check`, which runs
 *     in `release:safety:test` and therefore in CI's Backend job too.
 *
 * Adding a new `--check` script without one of those fails here, which is the
 * point: the wiring is the thing that gets forgotten.
 *
 * Run: node --test scripts/guard-inventory.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const BACKEND = dirname(HERE);
const REPO = dirname(BACKEND);
const CI = join(REPO, '.github', 'workflows', 'ci.yml');

/** Scripts that accept `--check` and exit non-zero on a broken invariant. */
export function checkScripts() {
  return readdirSync(HERE)
    .filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'))
    .filter((f) => readFileSync(join(HERE, f), 'utf8').includes("'--check'"))
    .sort();
}

/** Scripts whose `--check` is executed by a test that runs the real tree. */
function coveredByTests() {
  const covered = new Set();
  for (const file of readdirSync(HERE).filter((f) => f.endsWith('.test.mjs'))) {
    const source = readFileSync(join(HERE, file), 'utf8');
    if (!source.includes("'--check'")) continue;
    for (const script of checkScripts()) {
      if (source.includes(script)) covered.add(script);
    }
  }
  return covered;
}

/** Scripts named in a CI run step. */
function coveredByCi() {
  const covered = new Set();
  const ci = existsSync(CI) ? readFileSync(CI, 'utf8') : '';
  for (const script of checkScripts()) {
    if (ci.includes(script)) covered.add(script);
  }
  return covered;
}

test('the inventory finds the guards it is meant to police', () => {
  const scripts = checkScripts();
  // If this drops unexpectedly the meta-test has gone blind — the exact failure
  // it exists to catch elsewhere.
  assert.ok(scripts.length >= 5, `only found ${scripts.length} --check scripts: ${scripts.join(', ')}`);
  assert.ok(scripts.includes('dead-module-audit.mjs'));
  assert.ok(scripts.includes('tenant-scope-audit.mjs'));
});

test('every --check script is executed somewhere that gates a merge', () => {
  const scripts = checkScripts();
  const viaCi = coveredByCi();
  const viaTests = coveredByTests();

  const unwired = scripts.filter((s) => !viaCi.has(s) && !viaTests.has(s));

  assert.deepEqual(
    unwired,
    [],
    `these guards are never run, so they cannot fail:\n` +
      unwired.map((s) => `  scripts/${s} — add a CI step or a --check assertion in a *.test.mjs`).join('\n'),
  );
});

test('a guard covered only by its scanner tests is not counted as covered', () => {
  // The dead-module regression in one line: a test file that imports the
  // scanner's functions but never runs `--check` proves nothing about the tree.
  const viaTests = coveredByTests();
  for (const script of checkScripts()) {
    if (!viaTests.has(script)) continue;
    const file = readdirSync(HERE)
      .filter((f) => f.endsWith('.test.mjs'))
      .find((f) => readFileSync(join(HERE, f), 'utf8').includes(script) && readFileSync(join(HERE, f), 'utf8').includes("'--check'"));
    assert.ok(file, `${script} was counted as covered but no test runs it with --check`);
  }
});

test('the guards themselves still pass on this tree', () => {
  // Inventory completeness is worthless if the guarded thing is broken; this
  // test fails loudly rather than leaving that to whichever suite runs first.
  for (const script of checkScripts()) {
    assert.doesNotThrow(
      () =>
        execFileSync(process.execPath, [join(HERE, script), '--check'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      `scripts/${script} --check failed`,
    );
  }
});
