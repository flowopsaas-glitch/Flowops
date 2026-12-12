/**
 * Tests for scripts/truck-share-token-hash-backfill.mjs. The database-facing pieces run against a fake
 * client here. The SQL hash itself is checked against real Postgres in the integration run.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  DEFAULTS,
  backfill,
  buildBatchSql,
  isHashedValue,
  parseArgs,
  roleCanSeeAllRows,
} from './truck-share-token-hash-backfill.mjs';

test('defaults to a dry run: no argument writes', () => {
  assert.equal(parseArgs([]).apply, false);
  assert.equal(parseArgs(['--apply']).apply, true);
});

test('refuses a malformed or unknown option instead of falling back to a default that writes', () => {
  assert.throws(() => parseArgs(['--aply']), /unknown argument/);
  assert.throws(() => parseArgs(['--batch=0']), /positive integer/);
  assert.throws(() => parseArgs(['--batch=1e3']), /positive integer/);
  assert.throws(() => parseArgs(['--sleep-ms=-1']), /non-negative/);
  assert.throws(() => parseArgs(['--nope=1']), /unknown option/);
  assert.equal(parseArgs(['--batch=250', '--sleep-ms=0']).batch, 250);
  assert.equal(parseArgs(['--sleep-ms=0']).sleepMs, 0);
});

test('only a role that bypasses RLS, or a superuser, may run it', () => {
  assert.equal(roleCanSeeAllRows({ role: 'owner', bypass: true, super: false }), true);
  assert.equal(roleCanSeeAllRows({ role: 'admin', bypass: false, super: true }), true);
  assert.equal(roleCanSeeAllRows({ role: 'app', bypass: false, super: false }), false);
  assert.equal(roleCanSeeAllRows(undefined), false);
});

test('a SHA-256 hex digest is recognised as hashed; a generated token is not', () => {
  const token = randomBytes(24).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  assert.equal(isHashedValue(hash), true);
  assert.equal(isHashedValue(token), false, 'a 32-character base64url token must not look hashed');
  assert.equal(isHashedValue(hash.toUpperCase()), false, 'the stored form is lower-case hex only');
  assert.equal(isHashedValue(`${hash}0`), false);
});

test('the batch SQL hashes with sha256 over UTF-8 and skips rows that are already hashed', () => {
  const sql = buildBatchSql();
  assert.match(sql, /encode\(sha256\(convert_to\(t\."shareToken", 'UTF8'\)\), 'hex'\)/);
  assert.match(sql, /"shareToken" !~ '\^\[0-9a-f\]\{64\}\$'/);
  assert.match(sql, /"shareToken" IS NOT NULL/);
  // Only the share-token column is written.
  assert.equal((sql.match(/SET\s/g) ?? []).length, 1);
  assert.doesNotMatch(sql, /DELETE|INSERT/);
});

/** A fake client over a list of rows. Statements other than the batch are accepted and ignored. */
function fakeClient(rows, { failAt = null } = {}) {
  let batchNo = 0;
  return {
    async query(sql, params) {
      if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql.trim()) || sql.trim().startsWith("SET LOCAL")) {
        return { rows: [] };
      }
      batchNo += 1;
      if (failAt === batchNo) throw Object.assign(new Error('boom'), { code: 'XX000' });
      const [afterId, size] = params;
      const batch = rows.filter((r) => r.id > afterId).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, size);
      let updated = 0;
      for (const r of batch) {
        if (r.token !== null && !isHashedValue(r.token)) {
          r.token = createHash('sha256').update(r.token).digest('hex');
          updated += 1;
        }
      }
      return {
        rows: [{
          last_id: batch.length ? batch[batch.length - 1].id : null,
          scanned: batch.length,
          updated,
        }],
      };
    },
  };
}

const noSleep = { sleep: async () => {}, log: () => {} };

test('walks every batch, hashes each plain-text token once, and leaves nulls alone', async () => {
  const rows = [
    { id: 'a', token: randomBytes(24).toString('base64url') },
    { id: 'b', token: null },
    { id: 'c', token: randomBytes(24).toString('base64url') },
    { id: 'd', token: randomBytes(24).toString('base64url') },
  ];
  const plain = rows.filter((r) => r.token).map((r) => r.token);
  const result = await backfill(fakeClient(rows), { ...DEFAULTS, batch: 2, sleepMs: 0 }, noSleep);
  assert.equal(result.status, 'complete');
  assert.equal(result.updated, 3);
  assert.equal(rows[1].token, null, 'a null token is never written');
  for (const token of plain) {
    assert.ok(rows.some((r) => r.token === createHash('sha256').update(token).digest('hex')));
  }
  assert.ok(rows.every((r) => r.token === null || isHashedValue(r.token)));
});

test('re-running changes nothing, so an interrupted run can be repeated', async () => {
  const rows = [{ id: 'a', token: randomBytes(24).toString('base64url') }];
  await backfill(fakeClient(rows), { ...DEFAULTS, batch: 10, sleepMs: 0 }, noSleep);
  const first = rows[0].token;
  const again = await backfill(fakeClient(rows), { ...DEFAULTS, batch: 10, sleepMs: 0 }, noSleep);
  assert.equal(rows[0].token, first, 'a hashed row must not be hashed twice');
  assert.equal(again.updated, 0);
});

test('a failed batch stops the run and reports failure, never completion', async () => {
  const rows = [
    { id: 'a', token: randomBytes(24).toString('base64url') },
    { id: 'b', token: randomBytes(24).toString('base64url') },
  ];
  const result = await backfill(fakeClient(rows, { failAt: 2 }), { ...DEFAULTS, batch: 1, sleepMs: 0 }, noSleep);
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'boom');
  assert.equal(result.checkpoint, 'a', 'the checkpoint does not move past a failed batch');
});
