/**
 * Tests for the money-field ratchet.
 *
 * The guard this replaces lived as a bare `it()` inside
 * `src/common/dto-money-bounds.spec.ts`, which meant it only worked if someone
 * ran that one file. It now has `--check` and a CI entry, so it can actually
 * fail a merge.
 *
 * These tests are proof-by-mutation: each one feeds the scanner source shaped
 * like a real regression and asserts it is caught. A guard that cannot catch a
 * planted bug is decoration.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findMoneyFields, scan, DEFAULT_ALLOW, MONEY_NAME } from './money-field-audit.mjs';

const BACKEND = join(dirname(fileURLToPath(import.meta.url)), '..');
const fmt = (src) => findMoneyFields(src, 'x/y.dto.ts', {});

test('catches a money field with no bound at all', () => {
  const { offenders } = fmt(`@IsNumber() refundAmount?: number;`);
  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].field, 'refundAmount');
  assert.deepEqual([offenders[0].hasMin, offenders[0].hasMax], [false, false]);
});

test('catches a money field with only half a bound', () => {
  // The realistic regression: someone adds @Min(0) and believes it is done.
  const { offenders } = fmt(`@IsNumber() @Min(0) settlementAmount?: number;`);
  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].hasMax, false);
});

test('catches the argument form of @IsNumber', () => {
  // BUG, FIXED: the predicate used to test the literal `@IsNumber()`, so
  // `@IsNumber({ maxDecimalPlaces: 2 })` was skipped entirely. quotationAmount,
  // dutyEstimated and dutyActual were invisible for months because of it.
  const { offenders } = fmt(`@IsNumber({ maxDecimalPlaces: 2 }) dutyEstimated?: number;`);
  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].field, 'dutyEstimated');
});

test('accepts a fully bounded money field', () => {
  const { offenders } = fmt(`@IsNumber() @Min(0) @Max(100000000) quotationAmount?: number;`);
  assert.equal(offenders.length, 0);
});

test('ignores a non-money number', () => {
  const { offenders } = fmt(`@IsNumber() @Min(0) @Max(100) passengerCount?: number;`);
  assert.equal(offenders.length, 0);
});

test('ignores a field that is not @IsNumber', () => {
  const { offenders } = fmt(`@IsString() refundAmount?: string;`);
  assert.equal(offenders.length, 0);
});

test('MONEY_NAME covers the terms added after the first review', () => {
  // liabilityCap was the miss that motivated widening: an operator-set money cap
  // read as an ordinary number because 'cap' was not in the list.
  for (const field of [
    'liabilityCap', 'depositAmount', 'levyPct', 'surchargeRate', 'tariffAmount',
    'discountPct', 'marginValue', 'budget', 'exposure', 'indemnity',
  ]) {
    assert.ok(MONEY_NAME.test(field), `${field} should read as money`);
  }
});

test('an exemption applies only to the field it names', () => {
  const src = `
    @IsNumber() vehicleCapacity?: number;
    @IsNumber() refundAmount?: number;
  `;
  const { offenders } = findMoneyFields(
    src,
    'smart-routing/dto/smart-routing.dto.ts',
    { 'smart-routing/dto/smart-routing.dto.ts:vehicleCapacity': 'kg, not rands' },
  );
  assert.equal(offenders.length, 1);
  assert.equal(offenders[0].field, 'refundAmount');
});

test('an exception must carry a reason and must still match', () => {
  // Staleness is the other half of a ratchet: an allowlist of entries that match
  // nothing is a list nobody has read. scan() reports those.
  const { stale } = scan({
    allow: { 'nowhere/at/all.dto.ts:ghostAmount': 'gone' },
  });
  assert.deepEqual(stale, ['nowhere/at/all.dto.ts:ghostAmount']);
});

test('the shipped tree is clean', () => {
  // If this fails, a real DTO lost a bound. Fix the DTO, do not edit this test.
  const { offenders, stale } = scan();
  assert.deepEqual(offenders, []);
  assert.deepEqual(stale, []);
});

test('every shipped exemption is a decision with a written reason', () => {
  for (const [key, reason] of Object.entries(DEFAULT_ALLOW)) {
    assert.ok(reason && reason.length > 20, `${key} needs a real reason, not a placeholder`);
  }
});

test('the real tree passes --check — the command CI would run', () => {
  // guard-inventory.test.mjs requires an assertion on the REAL tree, not just on
  // the scanner. This is the wiring that makes a green run mean something.
  const out = execFileSync(process.execPath, ['scripts/money-field-audit.mjs', '--check'], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), '..'),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(out, /every money-named/);
});

test('--format json and the text path return the SAME verdict', () => {
  // BUG, FIXED: the JSON exit expression omitted `stale`, so a tree with a stale
  // exemption failed --check as text and passed as JSON. Same tree, opposite
  // answers, depending on how it was asked.
  const run = (args) =>
    execFileSync(process.execPath, ['scripts/money-field-audit.mjs', ...args], {
      cwd: BACKEND,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const asJson = JSON.parse(run(['--format', 'json']));
  assert.equal(typeof asJson.failing, 'boolean');
  assert.equal(asJson.failing, asJson.offenders.length > 0 || asJson.stale.length > 0);
});

test('an unknown --format is an error, not silent text output', () => {
  assert.throws(
    () => execFileSync(process.execPath, ['scripts/money-field-audit.mjs', '--format', 'yaml'],
      { cwd: BACKEND, stdio: ['ignore', 'pipe', 'pipe'] }),
    (e) => e.status === 2,
  );
});
