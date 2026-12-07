/**
 * Tests for scripts/audit-company-backfill.mjs.
 *
 * Unit tests (always run): argument parsing, the batch SQL shape, the role rule, retry classification.
 *
 * Integration tests run only when BACKFILL_TEST_DATABASE_URL is set. They need a database that has
 * every migration applied (owner or BYPASSRLS role) and that may hold test rows: they insert rows
 * whose ids start with "bftest-" and assert on those rows only. Without that variable they are
 * reported as skipped, and the skip is printed, so a run without a database is never mistaken for a pass.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  DEFAULTS,
  RETRYABLE_SQLSTATES,
  applyBackfill,
  backfill,
  buildBatchSql,
  isRetryable,
  parseArgs,
  roleCanSeeAllRows,
} from './audit-company-backfill.mjs';

// ── unit ────────────────────────────────────────────────────────────────────────

test('parseArgs: defaults are dry-run with the documented batch settings', () => {
  const o = parseArgs([]);
  assert.equal(o.apply, false);
  assert.equal(o.fromId, null);
  assert.equal(o.batch, DEFAULTS.batch);
  assert.equal(o.lockTimeoutMs, 300);
});

test('parseArgs: --apply and numeric options are parsed', () => {
  const o = parseArgs(['--apply', '--batch=1000', '--sleep-ms=0', '--from-id=bftest-9', '--max-batches=3']);
  assert.equal(o.apply, true);
  assert.equal(o.batch, 1000);
  assert.equal(o.sleepMs, 0);
  assert.equal(o.fromId, 'bftest-9');
  assert.equal(o.maxBatches, 3);
});

test('parseArgs: a malformed flag throws instead of falling back to a default that writes', () => {
  for (const bad of [['--batch=0'], ['--batch=abc'], ['--batch=-5'], ['--apply=yes'], ['--aply'], ['--from-id='], ['--max-batches=-1'], ['positional']]) {
    assert.throws(() => parseArgs(bad), Error, `expected refusal for ${bad}`);
  }
});

test('batch SQL: keyset on id, updates only companyId, and only rows that still need it', () => {
  const sql = buildBatchSql();
  assert.match(sql, /WHERE id > \$1 ORDER BY id LIMIT \$2/, 'keyset batch, not OFFSET');
  assert.match(sql, /SET "companyId" = app_audit_company\(a\.metadata\)/);
  assert.match(sql, /a\."companyId" IS NULL/);
  assert.match(sql, /app_audit_company\(a\.metadata\) IS NOT NULL/);
  // Nothing else on the row may change, and nothing may be deleted.
  assert.doesNotMatch(sql, /DELETE/i);
  assert.equal((sql.match(/SET\s/gi) || []).length, 1, 'exactly one SET clause, and it is companyId');
});

test('roleCanSeeAllRows: only BYPASSRLS or superuser passes', () => {
  assert.equal(roleCanSeeAllRows({ bypass: true, super: false }), true);
  assert.equal(roleCanSeeAllRows({ bypass: false, super: true }), true);
  assert.equal(roleCanSeeAllRows({ bypass: false, super: false }), false);
  assert.equal(roleCanSeeAllRows(null), false);
});

test('isRetryable: lock timeout, deadlock and statement timeout retry; anything else does not', () => {
  assert.deepEqual([...RETRYABLE_SQLSTATES].sort(), ['40P01', '55P03', '57014']);
  assert.equal(isRetryable({ code: '55P03' }), true);
  assert.equal(isRetryable({ code: '40P01' }), true);
  assert.equal(isRetryable({ code: '42501' }), false, 'permission errors must not be retried');
  assert.equal(isRetryable(new Error('boom')), false);
});

test('backfill: a non-retryable failure stops at once and the checkpoint does not move', async () => {
  const client = {
    query: async () => {
      throw Object.assign(new Error('permission denied'), { code: '42501' });
    },
  };
  const r = await backfill(client, { ...DEFAULTS, fromId: 'bftest-1', sleepMs: 0 }, { sleep: async () => {}, log: () => {} });
  assert.equal(r.status, 'failed');
  assert.equal(r.checkpoint, 'bftest-1');
});

test('backfill: retryable failures back off, then give up without advancing the checkpoint', async () => {
  const waits = [];
  let calls = 0;
  const client = {
    query: async (sql) => {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql)) return { rows: [] };
      calls += 1;
      throw Object.assign(new Error('lock timeout'), { code: '55P03' });
    },
  };
  const r = await backfill(client, { ...DEFAULTS, fromId: 'bftest-7', maxAttempts: 3, sleepMs: 0 }, {
    sleep: async (ms) => waits.push(ms),
    log: () => {},
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.checkpoint, 'bftest-7');
  assert.equal(calls, 3);
  assert.deepEqual(waits, [250, 500], 'exponential backoff between attempts');
});

test('backfill: a short batch means the table is exhausted; checkpoint is the last id examined', async () => {
  const client = {
    query: async (sql) => {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql)) return { rows: [] };
      return { rows: [{ last_id: 'bftest-42', scanned: 3, updated: 2 }] };
    },
  };
  const r = await backfill(client, { ...DEFAULTS, batch: 5000, sleepMs: 0 }, { sleep: async () => {}, log: () => {} });
  assert.equal(r.status, 'complete');
  assert.equal(r.checkpoint, 'bftest-42');
  assert.equal(r.updated, 2);
});

test('backfill: maxBatches pauses the run with a resume point', async () => {
  const client = {
    query: async (sql) => {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql)) return { rows: [] };
      return { rows: [{ last_id: 'bftest-10', scanned: 5, updated: 5 }] };
    },
  };
  const r = await backfill(client, { ...DEFAULTS, batch: 5, maxBatches: 1, sleepMs: 0 }, { sleep: async () => {}, log: () => {} });
  assert.equal(r.status, 'paused');
  assert.equal(r.checkpoint, 'bftest-10');
});

test('applyBackfill: nothing to backfill means no batch is ever started', async () => {
  const sqls = [];
  const client = { query: async (sql) => { sqls.push(sql); return { rows: [] }; } };
  const r = await applyBackfill(client, { to_backfill: 0 }, { ...DEFAULTS, sleepMs: 0 }, { sleep: async () => {}, log: () => {} });
  assert.equal(r.status, 'complete');
  assert.equal(r.skipped, true);
  assert.equal(sqls.length, 0, 'no SQL at all: the table is not walked');
});

test('applyBackfill: something to backfill delegates to the batch walk', async () => {
  const sqls = [];
  const client = {
    query: async (sql) => {
      sqls.push(sql);
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql)) return { rows: [] };
      return { rows: [{ last_id: 'bftest-3', scanned: 0, updated: 0 }] };
    },
  };
  const r = await applyBackfill(client, { to_backfill: 5 }, { ...DEFAULTS, sleepMs: 0 }, { sleep: async () => {}, log: () => {} });
  assert.equal(r.status, 'complete');
  assert.equal(r.skipped, undefined);
  assert.ok(sqls.some((q) => /^\s*BEGIN/.test(q)), 'the walk ran');
});

// ── integration (real database) ─────────────────────────────────────────────────

const URL = process.env.BACKFILL_TEST_DATABASE_URL;
const integration = URL ? test : test.skip;
if (!URL) {
  process.stdout.write('audit-company-backfill: integration tests SKIPPED (set BACKFILL_TEST_DATABASE_URL to run them)\n');
}

async function withClient(fn) {
  const c = new pg.Client({ connectionString: URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function seedTestRows(c) {
  // Upsert and reset only the bftest- rows to the legacy state. Never a DELETE on the audit table.
  await c.query(`
    INSERT INTO audit_logs (id, action, "actorType", "companyId", metadata, "createdAt") VALUES
      ('bftest-1', 'x', 'tenant', NULL, '{"companyId":"bf_co_a"}', now() - interval '1 day'),
      ('bftest-2', 'x', 'tenant', NULL, '{"companyId":"bf_co_b"}', now() - interval '2 day'),
      ('bftest-3', 'x', 'tenant', NULL, '{"companyId":"  "}', now() - interval '3 day'),
      ('bftest-4', 'x', 'tenant', NULL, '{"companyId":7}', now() - interval '4 day'),
      ('bftest-5', 'x', 'owner', NULL, NULL, now() - interval '5 day')
    ON CONFLICT (id) DO UPDATE SET "companyId" = NULL, metadata = EXCLUDED.metadata, action = EXCLUDED.action,
      "actorType" = EXCLUDED."actorType"`);
}

integration('apply: sets companyId only for legacy rows with a non-blank string company', async () => {
  await withClient(async (c) => {
    await seedTestRows(c);
    // Bounded: the scan starts at bftest-0 and would otherwise walk the whole table.
    const r = await backfill(c, { ...DEFAULTS, batch: 2, sleepMs: 0, fromId: 'bftest-0', maxBatches: 3 }, { sleep: async () => {}, log: () => {} });
    assert.equal(r.status, 'paused');
    // Three batches of two cover bftest-1..bftest-4 and the first id after them, so the checkpoint is past bftest-4.
    assert.ok(r.checkpoint > 'bftest-4', `checkpoint must advance past bftest-4, got ${r.checkpoint}`);
    const rows = (await c.query(`SELECT id, "companyId", action, "actorType", metadata FROM audit_logs WHERE id LIKE 'bftest-%' ORDER BY id`)).rows;
    const byId = Object.fromEntries(rows.map((x) => [x.id, x]));
    assert.equal(byId['bftest-1']['companyId'], 'bf_co_a');
    assert.equal(byId['bftest-2']['companyId'], 'bf_co_b');
    assert.equal(byId['bftest-3']['companyId'], null, 'blank company stays NULL (fails closed)');
    assert.equal(byId['bftest-4']['companyId'], null, 'numeric company stays NULL (not a string)');
    assert.equal(byId['bftest-5']['companyId'], null, 'owner row has no company');
    // Other columns are untouched.
    assert.equal(byId['bftest-1'].action, 'x');
    assert.equal(byId['bftest-1']['actorType'], 'tenant');
  });
});

integration('apply: a second run changes nothing (idempotent)', async () => {
  await withClient(async (c) => {
    await seedTestRows(c);
    const opts = { ...DEFAULTS, batch: 2, sleepMs: 0, fromId: 'bftest-0', maxBatches: 3 };
    await backfill(c, opts, { sleep: async () => {}, log: () => {} });
    const again = await backfill(c, opts, { sleep: async () => {}, log: () => {} });
    assert.equal(again.updated, 0);
  });
});

integration('lock wait: a batch blocked by a row lock gives up, is retried, and the checkpoint does not move', async () => {
  const holder = new pg.Client({ connectionString: URL });
  await holder.connect();
  try {
    await withClient((c) => seedTestRows(c));
    await holder.query('BEGIN');
    await holder.query(`SELECT 1 FROM audit_logs WHERE id = 'bftest-1' FOR UPDATE`);
    const r = await withClient((c) =>
      backfill(c, { ...DEFAULTS, batch: 10, sleepMs: 0, lockTimeoutMs: 100, maxAttempts: 2, fromId: 'bftest-0' }, {
        sleep: async () => {},
        log: () => {},
      }),
    );
    assert.equal(r.status, 'failed');
    assert.equal(r.checkpoint, 'bftest-0', 'a failed batch must not advance the checkpoint');
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
    await holder.end();
  }
});
