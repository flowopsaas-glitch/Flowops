#!/usr/bin/env node
/**
 * Operator job: hash the truck-appointment share tokens that were stored in plain text.
 *
 * WHAT IT DOES
 *   Before this change a share link's token was written to terminal_truck_appointments."shareToken"
 *   as the value the haulier holds. From this change on, new tokens are stored as their SHA-256
 *   (see hashShareToken in src/rail/rail-truck-gate.shared.ts). This job converts the rows still in
 *   plain text: each one becomes encode(sha256(token), 'hex'). A haulier's existing link keeps working,
 *   because the lookup hashes the token they present and matches the stored hash.
 *
 * WHY IT IS NOT A MIGRATION
 *   A data statement inside a migration cannot be recorded by the release rehearsal (see
 *   scripts/migrate-rehearsal.mjs, "Data statement, which the schema check cannot verify"). The same
 *   rule is why scripts/audit-company-backfill.mjs is a job. This job runs after the code is live.
 *
 * ORDER (this matters)
 *   1. Deploy the code that hashes new tokens and accepts both forms on lookup.
 *   2. Run this job (dry run first, then --apply).
 *   3. Only then, in a later release, drop the plain-text match on lookup.
 *   Running this job before step 1 breaks every existing link: the old code looks up the plain value.
 *
 * WHAT IT WILL NOT DO
 *   - It changes only "shareToken", and only on rows where it is not null and not already a 64-character
 *     lower-case hex digest. A second run finds nothing to do, so the job is re-runnable.
 *   - It never sets a token to null, never deletes, and never touches another column.
 *   - It refuses to run as a role without BYPASSRLS or superuser. The table is FORCE ROW LEVEL SECURITY,
 *     so a restricted role's UPDATE would match zero rows and report success.
 *   - It verifies at the end by counting the plain-text rows that remain, not by trusting the update count.
 *
 * GENERATED TOKEN SHAPE
 *   Tokens are randomBytes(24) in base64url: 32 characters, never 64 hex. That is why the "already hashed"
 *   test below cannot mistake a live token for a hash.
 *
 * USAGE
 *   BACKFILL_DATABASE_URL=postgres://<owner-or-bypassrls-role>@<direct-host>/<db> \
 *     node scripts/truck-share-token-hash-backfill.mjs            # dry run: counts only
 *     node scripts/truck-share-token-hash-backfill.mjs --apply    # performs the backfill
 *
 * Options: --batch=500 --sleep-ms=200 --lock-timeout-ms=300 --statement-timeout-ms=30000
 *
 * Exit codes: 0 verified complete (or dry run) | 1 failed or not verified | 2 refused (bad options, wrong role)
 */

import { pathToFileURL } from 'node:url';

export const DEFAULTS = Object.freeze({
  batch: 500,
  sleepMs: 200,
  lockTimeoutMs: 300,
  statementTimeoutMs: 30000,
  apply: false,
});

/** The same test the SQL uses to decide a row is already a hash. Kept in step with HASHED_SHARE_TOKEN. */
export const HASHED_PATTERN = '^[0-9a-f]{64}$';
const HASHED_RE = new RegExp(HASHED_PATTERN);
export const isHashedValue = (value) => HASHED_RE.test(value);

const POSITIVE_INT_KEYS = {
  batch: 'batch',
  'lock-timeout-ms': 'lockTimeoutMs',
  'statement-timeout-ms': 'statementTimeoutMs',
};
const NON_NEGATIVE_INT_KEYS = { 'sleep-ms': 'sleepMs' };

/** Throws on anything malformed. A typo in a flag must never fall back to a default that writes. */
export function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  for (const raw of argv) {
    if (raw === '--apply') {
      opts.apply = true;
      continue;
    }
    const m = /^--([a-z-]+)=(.*)$/.exec(raw);
    if (!m) throw new Error(`unknown argument: ${raw}`);
    const [, key, value] = m;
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
 * One keyset batch: pick the next ids, hash the plain-text tokens among them, report what changed.
 * The hash is the same as hashShareToken: SHA-256 of the UTF-8 bytes, lower-case hex.
 */
export function buildBatchSql() {
  return `
WITH batch AS (
  SELECT id FROM terminal_truck_appointments WHERE id > $1 ORDER BY id LIMIT $2
),
upd AS (
  UPDATE terminal_truck_appointments AS t
     SET "shareToken" = encode(sha256(convert_to(t."shareToken", 'UTF8')), 'hex')
    FROM batch
   WHERE t.id = batch.id
     AND t."shareToken" IS NOT NULL
     AND t."shareToken" !~ '${HASHED_PATTERN}'
  RETURNING t.id
)
SELECT (SELECT max(id) FROM batch) AS last_id,
       (SELECT count(*)::int FROM batch) AS scanned,
       (SELECT count(*)::int FROM upd) AS updated`;
}

export const COUNT_SQL = `
SELECT count(*)::int AS total,
       count(*) FILTER (WHERE "shareToken" IS NOT NULL)::int AS with_token,
       count(*) FILTER (WHERE "shareToken" IS NOT NULL AND "shareToken" !~ '${HASHED_PATTERN}')::int AS plain_text
  FROM terminal_truck_appointments`;

export const ROLE_SQL = `
SELECT current_user AS role, r.rolbypassrls AS bypass, r.rolsuper AS super
  FROM pg_roles r WHERE r.rolname = current_user`;

export function roleCanSeeAllRows(row) {
  return Boolean(row && (row.bypass || row.super));
}

function log(msg) {
  process.stdout.write(`${new Date().toISOString()} ${msg}\n`);
}

/** One batch in its own transaction. A lock wait gives up after lockTimeoutMs rather than queueing. */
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

/** Walk the table in id order until it is exhausted. Returns a status; never reports success on its own. */
export async function backfill(client, opts, io = {}) {
  const sleep = io.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const say = io.log ?? log;
  let checkpoint = null;
  let batches = 0;
  let scanned = 0;
  let updated = 0;
  for (;;) {
    let row;
    try {
      row = await runBatch(client, checkpoint, opts.batch, opts);
    } catch (err) {
      return { status: 'failed', checkpoint, batches, scanned, updated, error: err.message };
    }
    if (!row || row.scanned === 0) return { status: 'complete', checkpoint, batches, scanned, updated };
    batches += 1;
    scanned += row.scanned;
    updated += row.updated;
    checkpoint = row.last_id;
    say(`batch ${batches}: scanned ${row.scanned}, updated ${row.updated}, checkpoint ${checkpoint}`);
    if (row.scanned < opts.batch) return { status: 'complete', checkpoint, batches, scanned, updated };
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
  const client = new pg.Client({ connectionString: url, application_name: 'truck-share-token-hash-backfill' });
  await client.connect();
  try {
    const role = (await client.query(ROLE_SQL)).rows[0];
    if (!roleCanSeeAllRows(role)) {
      process.stderr.write(
        `refused: role ${role.role} has neither BYPASSRLS nor superuser. terminal_truck_appointments is FORCE RLS, ` +
          'so an UPDATE would match zero rows and report success. Use the owner or a BYPASSRLS role.\n',
      );
      return 2;
    }
    const before = (await client.query(COUNT_SQL)).rows[0];
    log(`role ${role.role} ok; appointments ${before.total}, with a token ${before.with_token}, plain text ${before.plain_text}`);
    if (!opts.apply) {
      log('dry run: no rows changed. Re-run with --apply to hash the plain-text tokens.');
      return 0;
    }
    if (before.plain_text === 0) {
      log('nothing to hash.');
    } else {
      const result = await backfill(client, opts);
      log(`run ${result.status}: batches ${result.batches}, scanned ${result.scanned}, updated ${result.updated}`);
      if (result.status === 'failed') {
        log(`failed: ${result.error}. Fix the cause and re-run; the job is safe to repeat.`);
        return 1;
      }
    }
    const after = (await client.query(COUNT_SQL)).rows[0];
    if (after.plain_text === 0) {
      log('VERIFIED: no plain-text share token remains.');
      return 0;
    }
    log(`NOT VERIFIED: ${after.plain_text} plain-text token(s) remain. Re-run; rows written by old code can arrive after a pass.`);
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
