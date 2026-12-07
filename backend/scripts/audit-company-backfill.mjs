#!/usr/bin/env node
/**
 * Operator job: backfill audit_logs."companyId" for legacy rows.
 *
 * WHAT IT DOES
 *   Migration 20261207092000 adds audit_logs."companyId" as a plain nullable column and
 *   deliberately does NOT backfill it (a data statement cannot be recorded by the release
 *   rehearsal). Rows written before that migration keep companyId NULL and carry their company
 *   only in metadata.companyId. This job sets companyId from metadata for exactly those rows,
 *   in bounded batches, so the tenant read can use the (companyId, createdAt) index and drop the
 *   legacy arm of the OR query.
 *
 * WHAT IT WILL NOT DO
 *   - It changes only the "companyId" column, and only where it is NULL and metadata has a
 *     non-blank string companyId (the same rule as app_audit_company in the migration).
 *   - It never deletes or edits any other column, and never touches owner rows (no company).
 *   - It never runs inside a migration. It is a separate, recorded operator step.
 *
 * WHY THESE CHOICES (from current PostgreSQL and large-table migration practice)
 *   - Keyset batches on the primary key (id), not OFFSET: each batch resumes after the last id,
 *     so the cost of a batch does not grow with how far the job has progressed.
 *   - One transaction per batch, committed before the next: a single UPDATE over the whole table
 *     holds row locks for its full runtime and bloats the table with dead row versions.
 *   - SET LOCAL lock_timeout per batch: a batch that waits on a lock gives up and is retried after
 *     a backoff. It does not queue behind live traffic. The checkpoint does not advance on failure.
 *   - SET LOCAL statement_timeout per batch: one slow batch cannot hold locks for hours.
 *   - A pause between batches (--sleep-ms) so replicas, autovacuum and the app keep up.
 *   - Dry-run by default. Writes require --apply.
 *   - Refuses to run as a role without BYPASSRLS or superuser. audit_logs has FORCE ROW LEVEL
 *     SECURITY and no UPDATE policy, so such a role's UPDATE matches zero rows and reports success.
 *   - Re-runnable and resumable: the IS NULL condition makes completed rows safe to see again.
 *     --from-id resumes from a printed checkpoint.
 *   - Verifies at the end, then runs ANALYZE (non-blocking) so the planner sees the new data.
 *     Exit 0 only when no legacy row with a company remains. Rows written by
 *     an old app version during the job can appear after it passed them, so re-run the job after
 *     the code that writes companyId is live everywhere.
 *   - Ctrl-C finishes the current batch, then stops with the resume id printed. A second Ctrl-C stops
 *     at once; the batch in flight rolls back, so nothing is left half-applied.
 *   - If the count finds nothing to backfill, the batch walk is skipped (no table scan, no pauses).
 *
 * USAGE
 *   BACKFILL_DATABASE_URL=postgres://<owner-or-bypassrls-role>@<direct-host>/<db> \
 *     node scripts/audit-company-backfill.mjs                     # dry run: counts and plan only
 *     node scripts/audit-company-backfill.mjs --apply             # performs the backfill
 *     node scripts/audit-company-backfill.mjs --apply --from-id=<id>   # resume
 *
 * Options: --batch=5000 --sleep-ms=200 --lock-timeout-ms=300 --statement-timeout-ms=30000
 *          --max-batches=<n> (stop after n batches; for staged runs)
 *
 * Exit codes: 0 verified complete (or dry run) | 1 verification failed or a batch failed for good
 *             | 2 refused (bad options, wrong role, column missing) | 3 interrupted, resume with --from-id
 */

import { pathToFileURL } from 'node:url';

export const DEFAULTS = Object.freeze({
  batch: 5000,
  sleepMs: 200,
  lockTimeoutMs: 300,
  statementTimeoutMs: 30000,
  maxBatches: 0, // 0 = no limit
  maxAttempts: 5,
});

/** Lock, timeout and deadlock errors are expected under load. They are retried, never escalated. */
export const RETRYABLE_SQLSTATES = Object.freeze(['55P03', '40P01', '57014']);

const POSITIVE_INT_KEYS = {
  batch: 'batch',
  'lock-timeout-ms': 'lockTimeoutMs',
  'statement-timeout-ms': 'statementTimeoutMs',
};
// Zero is meaningful here: no pause between batches, or no batch limit.
const NON_NEGATIVE_INT_KEYS = { 'sleep-ms': 'sleepMs', 'max-batches': 'maxBatches' };

/**
 * Parse argv into options. Throws on anything malformed: a typo in a backfill flag must not fall
 * back to a default that writes.
 */
export function parseArgs(argv) {
  const opts = { ...DEFAULTS, apply: false, fromId: null };
  for (const raw of argv) {
    if (raw === '--apply') {
      opts.apply = true;
      continue;
    }
    const m = /^--([a-z-]+)=(.*)$/.exec(raw);
    if (!m) throw new Error(`unknown argument: ${raw}`);
    const [, key, value] = m;
    if (key === 'from-id') {
      if (!value) throw new Error('--from-id needs a value');
      opts.fromId = value;
      continue;
    }
    if (POSITIVE_INT_KEYS[key]) {
      if (!/^[1-9][0-9]*$/.test(value)) throw new Error(`--${key} must be a positive integer`);
      opts[POSITIVE_INT_KEYS[key]] = Number(value);
      continue;
    }
    if (NON_NEGATIVE_INT_KEYS[key]) {
      if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(`--${key} must be a non-negative integer`);
      opts[NON_NEGATIVE_INT_KEYS[key]] = Number(value);
      continue;
    }
    throw new Error(`unknown option: --${key}`);
  }
  return opts;
}

/**
 * The keyset batch. The batch is chosen by primary key, and the UPDATE touches only "companyId"
 * and only rows that still need it. The same expression as app_audit_company in the migration.
 * Returns the last id examined (the checkpoint), not the last id updated.
 */
export function buildBatchSql() {
  return `
WITH batch AS (
  SELECT id FROM audit_logs WHERE id > $1 ORDER BY id LIMIT $2
),
upd AS (
  UPDATE audit_logs AS a
     SET "companyId" = app_audit_company(a.metadata)
    FROM batch
   WHERE a.id = batch.id
     AND a."companyId" IS NULL
     AND app_audit_company(a.metadata) IS NOT NULL
  RETURNING a.id
)
SELECT (SELECT max(id) FROM batch) AS last_id,
       (SELECT count(*)::int FROM batch) AS scanned,
       (SELECT count(*)::int FROM upd) AS updated`;
}

const COUNT_SQL = `
SELECT count(*)::int AS total,
       count(*) FILTER (WHERE "companyId" IS NULL)::int AS null_company,
       count(*) FILTER (WHERE "companyId" IS NULL AND app_audit_company(metadata) IS NOT NULL)::int AS to_backfill
  FROM audit_logs`;

const ROLE_SQL = `
SELECT current_user AS role, r.rolbypassrls AS bypass, r.rolsuper AS super
  FROM pg_roles r WHERE r.rolname = current_user`;

const COLUMN_SQL = `
SELECT 1 FROM information_schema.columns
 WHERE table_schema = current_schema() AND table_name = 'audit_logs' AND column_name = 'companyId'`;

export function roleCanSeeAllRows(row) {
  return Boolean(row && (row.bypass || row.super));
}

function log(msg) {
  process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
}

export function isRetryable(err) {
  return Boolean(err && RETRYABLE_SQLSTATES.includes(err.code));
}

/** One batch, in its own transaction. Returns the batch's counts and the checkpoint. */
export async function runBatch(client, afterId, batchSize, opts) {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL lock_timeout = '${opts.lockTimeoutMs}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${opts.statementTimeoutMs}ms'`);
    const r = await client.query(buildBatchSql(), [afterId ?? '', batchSize]);
    await client.query('COMMIT');
    return r.rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * The apply step. When the count finds nothing to backfill, the batch walk is skipped: it would scan
 * the whole table, pausing between batches, for no change. Verification still runs afterwards.
 */
export async function applyBackfill(client, before, opts, io = {}) {
  if (before.to_backfill === 0) {
    return { status: 'complete', skipped: true, checkpoint: opts.fromId, batches: 0, scanned: 0, updated: 0 };
  }
  return backfill(client, opts, io);
}

/**
 * Run batches until the table is exhausted, a stop is requested, or maxBatches is reached.
 * Retries retryable errors with exponential backoff. The checkpoint never moves on failure.
 */
export async function backfill(client, opts, io = {}) {
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const shouldStop = io.shouldStop ?? (() => false);
  const say = io.log ?? log;
  let checkpoint = opts.fromId;
  let batches = 0;
  let scanned = 0;
  let updated = 0;
  for (;;) {
    if (shouldStop()) return { status: 'interrupted', checkpoint, batches, scanned, updated };
    if (opts.maxBatches && batches >= opts.maxBatches) {
      return { status: 'paused', checkpoint, batches, scanned, updated };
    }
    let row = null;
    for (let attempt = 1; ; attempt++) {
      try {
        row = await runBatch(client, checkpoint, opts.batch, opts);
        break;
      } catch (err) {
        if (!isRetryable(err) || attempt >= opts.maxAttempts) {
          return { status: 'failed', checkpoint, batches, scanned, updated, error: err.message };
        }
        const wait = Math.min(30000, 250 * 2 ** (attempt - 1));
        say(`batch after ${checkpoint ?? '(start)'} hit ${err.code}; retry ${attempt} in ${wait}ms`);
        await sleep(wait);
      }
    }
    if (!row || row.scanned === 0) return { status: 'complete', checkpoint, batches, scanned, updated };
    batches += 1;
    scanned += row.scanned;
    updated += row.updated;
    checkpoint = row.last_id;
    say(`batch ${batches}: scanned ${row.scanned}, updated ${row.updated}, checkpoint ${checkpoint}`);
    if (row.scanned < opts.batch) {
      return { status: 'complete', checkpoint, batches, scanned, updated };
    }
    await sleep(opts.sleepMs);
  }
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`refused: ${err.message}\n`);
    return 2;
  }
  const url = process.env.BACKFILL_DATABASE_URL;
  if (!url) {
    process.stderr.write('refused: set BACKFILL_DATABASE_URL (a direct connection, not a pooler)\n');
    return 2;
  }
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString: url, application_name: 'audit-company-backfill' });
  await client.connect();
  try {
    const role = (await client.query(ROLE_SQL)).rows[0];
    if (!roleCanSeeAllRows(role)) {
      process.stderr.write(
        `refused: role ${role.role} has neither BYPASSRLS nor superuser. audit_logs is FORCE RLS with no UPDATE policy, ` +
          'so its UPDATE would match zero rows and report success. Use the owner or a BYPASSRLS role.\n',
      );
      return 2;
    }
    if ((await client.query(COLUMN_SQL)).rowCount === 0) {
      process.stderr.write('refused: audit_logs."companyId" is missing. Apply migration 20261207092000 first.\n');
      return 2;
    }
    const before = (await client.query(COUNT_SQL)).rows[0];
    log(`role ${role.role} ok; audit_logs total ${before.total}, null companyId ${before.null_company}, to backfill ${before.to_backfill}`);
    if (!opts.apply) {
      log('dry run: no rows changed. Re-run with --apply to backfill.');
      if (before.to_backfill === 0) log('nothing to backfill.');
      return 0;
    }
    // First signal: finish the current batch, then stop. Second signal: exit now. Each batch is one
    // transaction, so a batch in flight rolls back on disconnect and the last printed checkpoint is safe.
    let stop = false;
    let signals = 0;
    const onSignal = (name) => () => {
      signals += 1;
      if (signals === 1) {
        stop = true;
        log(`${name}: finishing the current batch. Send it again to stop now.`);
        return;
      }
      log('second signal: exiting now. The batch in flight rolls back; resume from the last checkpoint printed above.');
      process.exit(3);
    };
    const onInt = onSignal('SIGINT');
    const onTerm = onSignal('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    let result;
    try {
      result = await applyBackfill(client, before, opts, { shouldStop: () => stop });
    } finally {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
    }
    if (result.skipped) log('nothing to backfill: skipped the batch walk, verifying.');
    log(`run ${result.status}: batches ${result.batches}, scanned ${result.scanned}, updated ${result.updated}, checkpoint ${result.checkpoint ?? '(none)'}`);
    if (result.status === 'failed') {
      log(`failed: ${result.error}. Resume with --from-id=${result.checkpoint ?? '<none>'} after fixing the cause.`);
      return 1;
    }
    if (result.status === 'interrupted' || result.status === 'paused') {
      log(`resume with --apply --from-id=${result.checkpoint ?? '<none>'}`);
      return 3;
    }

    const after = (await client.query(COUNT_SQL)).rows[0];
    if (after.to_backfill === 0) {
      // A bulk UPDATE leaves the planner's statistics describing the old data. ANALYZE takes only a
      // SHARE UPDATE EXCLUSIVE lock, which does not block reads or writes.
      await client.query('ANALYZE audit_logs');
      log(`VERIFIED: no legacy row with a company remains (null companyId ${after.null_company}, all of them owner or companyless). Statistics refreshed.`);
      return 0;
    }
    log(`NOT VERIFIED: ${after.to_backfill} legacy rows with a company remain. Re-run the job (rows written by an old app version can arrive after a pass).`);
    return 1;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`error: ${err.message}\n`);
      process.exitCode = 1;
    },
  );
}
