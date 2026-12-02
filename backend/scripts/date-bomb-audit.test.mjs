/**
 * Tests for the date-bomb ratchet.
 *
 * The scanner has already been wrong twice, in ways that would have made it
 * either useless (613 findings, ignored within a month) or actively misleading
 * (reporting `2026-13-45` as a fixture 74 days out). Both are pinned below.
 *
 * Every assertion here passes an explicit `today`, so the test suite itself is
 * not a time bomb — which would be an embarrassing way to ship a lint about
 * time bombs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { findDateBombs, readsWallClock, loadExemptions, HORIZON_DAYS } from './date-bomb-audit.mjs';

const TODAY = Date.UTC(2026, 11, 2); // 2026-12-02, the day Backend went red
const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..');

test('reports a date inside the horizon', () => {
  const found = findDateBombs(`const d = '2027-01-01';`, TODAY);
  assert.equal(found.length, 1);
  assert.equal(found[0].date, '2027-01-01');
  assert.equal(found[0].daysAway, 30);
});

test('does not report a date far enough ahead to be a real fixture', () => {
  // 2099 is the recommended fix, so it must never be reported.
  assert.equal(findDateBombs(`'2099-01-01'`, TODAY).length, 0);
});

test('does not report a past date — frozen fixtures are legitimate', () => {
  // There are 579 of these in the tree. Reporting them is what made the first
  // version produce 613 findings and get ignored.
  assert.equal(findDateBombs(`'2026-01-01'`, TODAY).length, 0);
});

test('rejects a date that only looks like one', () => {
  // BUG, FIXED: Date.UTC normalises month 13 and day 45 into a real timestamp,
  // so `2026-13-45` was reported as 74 days out. A date that does not survive
  // a round-trip was never a date.
  assert.equal(findDateBombs(`'2026-13-45'`, TODAY).length, 0);
  assert.equal(findDateBombs(`'2026-02-31'`, TODAY).length, 0);
});

test('finds the numeric-constructor form too', () => {
  const found = findDateBombs(`const d = new Date(2027, 0, 15);`, TODAY);
  assert.equal(found.length, 1);
  assert.equal(found[0].date, '2027-01-01'); // month 0 -> 01, day pinned to 01
});

test('a spec that reads the wall clock is a live risk', () => {
  const spec = `
    const now = new Date();
    const row = { expiresAt: new Date('2027-01-01') };
  `;
  assert.equal(readsWallClock(spec), true);
});

test('a spec that installs fake timers is not a live risk', () => {
  // BUG, FIXED: `maintenance.service.spec.ts` freezes the clock with
  // useFakeTimers().setSystemTime() around its 2027 fixtures — the correct fix
  // for this bug class — and a first detector flagged it anyway because it also
  // contained `new Date()`.
  const spec = `
    jest.useFakeTimers().setSystemTime(new Date('2028-01-15T00:00:00.000Z'));
    const row = { expiresAt: new Date('2027-01-01') };
  `;
  assert.equal(readsWallClock(spec), false);
});

test('a comment mentioning new Date() is not a clock read', () => {
  const spec = `
    // This used to call new Date() but no longer does.
    const row = { expiresAt: new Date('2027-01-01') };
  `;
  assert.equal(readsWallClock(spec), false);
});

test('the horizon is wide enough to catch a fixture written a year ahead', () => {
  // 2027-11-01 is 334 days out; it must still be inside the net, or someone
  // writing "obviously in the future" gets a year of false confidence.
  assert.ok(HORIZON_DAYS >= 334);
  assert.equal(findDateBombs(`'2027-11-01'`, TODAY).length, 1);
});

test('the real regressions this lint was written for would all have been caught', () => {
  // The four fixtures that put Backend red on 1 December 2026, verbatim in shape.
  const esg = `updatedAt: new Date()`;
  const compliance = `nextServiceDate: new Date('2026-12-01')`;
  const forecast = `expiresAt: new Date('2026-12-01T00:00:00Z')`;
  const clients = `contractEnd: new Date('2027-01-01')`;

  // ESG is a wall-clock read with a hardcoded QUERY period, which this lint
  // cannot see (it does not follow query strings — a stated blind spot). It is
  // caught by the other three being catchable, and by review.
  assert.equal(readsWallClock(esg), true);

  for (const where of [compliance, forecast, clients]) {
    const found = findDateBombs(where, Date.UTC(2026, 10, 15)); // mid-November
    assert.equal(found.length, 1, `${where} should have been flagged before 1 Dec`);
  }
});

test('the real tree passes --check — the command CI would run', () => {
  // guard-inventory.test.mjs requires this: a scanner test proves the DETECTOR
  // works, not that the REPO passes. dead-module-audit sat red on main for
  // exactly that reason while its own tests stayed green.
  const out = execFileSync(process.execPath, ['scripts/date-bomb-audit.mjs', '--check'], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), '..'),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(typeof out, 'string');
});

test('_comment keys in the exemptions file are prose, not stale entries', () => {
  // BUG, FIXED: JSON has no comments, so the exemptions file documents itself
  // with a `_comment` array. loadExemptions returned it as an exemption, and the
  // stale check duly reported thirteen findings — all of them the file explaining
  // itself — failing the run on a file that was doing nothing wrong.
  const tmp = join(mkdtempSync(join(tmpdir(), 'dbx-')), 'ex.json');
  writeFileSync(tmp, JSON.stringify({ _comment: ['a', 'b'], 'x.spec.ts::2099-01-01': 'why' }));
  const loaded = loadExemptions(tmp);
  assert.deepEqual(Object.keys(loaded), ['x.spec.ts::2099-01-01']);
});

test('--format json --check does not crash and agrees with the text path', () => {
  // BUG, FIXED (P0): the JSON branch read `live` before its `const` declaration
  // further down, so this exact flag combination threw
  // "Cannot access 'live' before initialization". It exited 1 by accident — an
  // uncaught throw — which a reader would have taken as a failing guard rather
  // than a broken one. Every earlier check used the TEXT path, so nothing caught
  // it until review did.
  const run = (args) =>
    execFileSync(process.execPath, ['scripts/date-bomb-audit.mjs', ...args], {
      cwd: BACKEND,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const asJson = JSON.parse(run(['--format', 'json', '--today', '2026-12-02']));
  assert.equal(typeof asJson.live, 'number');
  assert.equal(typeof asJson.latent, 'number');
  assert.equal(asJson.live + asJson.latent, asJson.bombs.length);
});

test('an unknown --format is an error, not silent text output', () => {
  // `--format yaml` used to fall through to text, which reads as success to any
  // caller expecting machine output.
  assert.throws(
    () => execFileSync(process.execPath, ['scripts/date-bomb-audit.mjs', '--format', 'yaml'],
      { cwd: BACKEND, stdio: ['ignore', 'pipe', 'pipe'] }),
    (e) => e.status === 2,
  );
});

test('a `now:` key does not suppress a spec that reads the clock', () => {
  // The removed CLOCK_PIN branch sat behind the same `!clock` guard, so it could
  // only ever turn a real finding into a silent skip — and because it matched
  // `now:` in almost every fixture file, it was hiding 27 of 33 findings. This
  // asserts the rule is the clock read and nothing else.
  const spec = `const base = { now: new Date() };`;
  assert.equal(readsWallClock(spec), true);
});
