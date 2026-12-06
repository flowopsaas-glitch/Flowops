#!/usr/bin/env node
/**
 * Rehearse the committed migrations against a disposable clone, in CI.
 *
 * WHY THIS EXISTS
 *
 * Two different questions get conflated, and CI only answered the easier one:
 *
 *   1. "Do the migrations reconstruct schema.prisma?"  — already covered by the
 *      drift guard, on a database that was migrated from empty.
 *   2. "Would these migrations survive a database that already holds ROWS?" —
 *      not answered anywhere automatically. That is the question that decides
 *      whether a deploy can run at all, and the one an operator has to answer
 *      from a rehearsal report produced by hand.
 *
 * The rehearsal tooling (`migrate-rehearsal.mjs`) already answers (2) properly —
 * it checks duplicate keys against new unique indexes, orphaned foreign keys,
 * NULLs against new NOT NULL columns, and distinguishes "no differences" from
 * "would fail". But it needs a *populated* clone, the runbook process is manual,
 * and nothing in CI invoked it. So the tool was tested and never run, which is
 * the failure mode guard-inventory.test.mjs exists to catch.
 *
 * WHAT THIS SCRIPT DOES
 *
 *   1. Creates `<db>_rehearsal` fresh (dropping any previous one), so the run is
 *      repeatable and never inspects leftover state.
 *   2. Applies the migration history UP TO the last one that already exists in
 *      the repo's released baseline — i.e. everything except the migrations
 *      under review. "Already released" is decided by an explicit cutoff, not by
 *      guessing.
 *   3. Populates the clone with the application's representative E2E fixtures.
 *      This is deliberately not described as a copy of production data. The
 *      rehearsal requires rows in every existing table whose new constraints
 *      it needs to validate; an empty/untouched table is reported as unknown.
 *   4. Runs `migrate-rehearsal.mjs --fail-on-blocking` against the FULL history
 *      while the clone is still at the released schema.
 *   5. If the checks pass, applies the pending migrations to that same populated
 *      clone with Prisma. The exact DDL, including constraints the inspector does
 *      not model, must succeed against the fixture rows before the job can pass.
 *
 * WHY THE CUTOFF IS EXPLICIT
 *
 * A rehearsal is only meaningful if the clone represents a database that predates
 * the change. Deriving that automatically from git ("migrations added in this
 * PR") is wrong on a squash-merge and impossible on a shallow clone. So the
 * cutoff is a file, `prisma/rehearsal-baseline.json`, updated by the operator
 * when a migration is released. CI can prove the named directory exists; it
 * cannot independently prove what is live in production. The baseline is an
 * explicit, reviewable trust boundary, not something this script claims to infer.
 *
 * Usage:
 *   node scripts/rehearse-migrations-in-ci.mjs [--url <admin-url>] [--report <file>]
 *                                             [--i-have-a-clone]
 *
 * The source URL must name a disposable database ending in _test, _ci,
 * _ephemeral, _clone or _shadow. Non-local hosts also need --i-have-a-clone;
 * hosts or database names containing "prod" are always refused.
 *
 * The `<db>_rehearsal` database is created and dropped by this script only; it
 * never touches the database named in --url.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeTarget } from './migrate-rehearsal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(HERE, '..');
const MIGRATIONS_DIR = path.join(BACKEND_ROOT, 'prisma', 'migrations');
const BASELINE_FILE = path.join(BACKEND_ROOT, 'prisma', 'rehearsal-baseline.json');

const argv = process.argv.slice(2);
const argOf = (flag, fallback) => {
  const index = argv.indexOf(flag);
  return index !== -1 && argv[index + 1] ? argv[index + 1] : fallback;
};

const REPORT = argOf('--report', 'rehearsal-report.md');
const ADMIN_URL = argOf('--url', process.env.DATABASE_URL);
const ALLOW_REMOTE = argv.includes('--i-have-a-clone') || process.env.REHEARSAL_ALLOW_REMOTE === '1';
const SAFE_SOURCE_SUFFIXES = ['_test', '_ci', '_ephemeral', '_clone', '_shadow'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const POSTGRES_IDENTIFIER_LIMIT = 63;

const INVOKED_DIRECTLY =
  process.argv[1] && path.resolve(process.argv[1]).endsWith('rehearse-migrations-in-ci.mjs');

if (INVOKED_DIRECTLY && !ADMIN_URL) {
  console.error('::error::No database URL. Pass --url or set DATABASE_URL.');
  process.exit(1);
}

/** Parse and validate the database this script is allowed to use as its source. */
export function assertSafeAdminUrl(adminUrl, { allowRemote = false } = {}) {
  let url;
  try {
    url = new URL(adminUrl);
  } catch {
    throw new Error('The database URL is not a valid PostgreSQL connection URL.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('The database URL must use postgres:// or postgresql://.');
  }

  let sourceDatabase;
  try {
    sourceDatabase = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error('The database URL contains an invalid percent-encoded database name.');
  }
  if (!sourceDatabase || sourceDatabase.includes('/')) {
    throw new Error('The connection string must name exactly one database.');
  }
  if (!/^[A-Za-z0-9_]+$/.test(sourceDatabase)) {
    throw new Error('The source database name must contain only letters, digits, and underscores.');
  }
  if (Buffer.byteLength(sourceDatabase, 'utf8') > POSTGRES_IDENTIFIER_LIMIT) {
    throw new Error(`The source database name exceeds PostgreSQL's ${POSTGRES_IDENTIFIER_LIMIT}-byte limit.`);
  }
  if (sourceDatabase.toLowerCase().endsWith('_rehearsal')) {
    throw new Error(
      'The source database already ends in _rehearsal. Refusing to use it as both source and disposable target.',
    );
  }
  if (!SAFE_SOURCE_SUFFIXES.some((suffix) => sourceDatabase.toLowerCase().endsWith(suffix))) {
    throw new Error(
      `Refusing source database "${sourceDatabase}": use a disposable database ending in ` +
        `${SAFE_SOURCE_SUFFIXES.join(', ')}.`,
    );
  }

  const override = url.searchParams.get('host');
  const hosts = (override || url.hostname).split(',').map((host) => host.trim());
  if (hosts.some((host) => /prod/i.test(host)) || /prod/i.test(sourceDatabase)) {
    throw new Error('Refusing a database host or name that contains "prod".');
  }
  const isLocalHost = (host) => {
    const normalized = host.replace(/^\[|\]$/g, '').replace(/:\d+$/, '').toLowerCase();
    return (
      normalized === '' ||
      normalized.startsWith('/') ||
      LOCAL_HOSTS.has(normalized) ||
      normalized.endsWith('.local')
    );
  };
  if (!hosts.every(isLocalHost) && !allowRemote) {
    throw new Error(
      `Refusing non-local database host "${hosts.join(',')}" without --i-have-a-clone. ` +
        'The source must be disposable; this script creates and drops a sibling database.',
    );
  }

  return { sourceDatabase, url };
}

/** Derive a distinct, safely-quoted sibling database for the disposable rehearsal. */
export function rehearsalUrl(adminUrl, options = {}) {
  const { sourceDatabase, url } = assertSafeAdminUrl(adminUrl, options);
  const rehearsalName = `${sourceDatabase}_rehearsal`;
  if (Buffer.byteLength(rehearsalName, 'utf8') > POSTGRES_IDENTIFIER_LIMIT) {
    throw new Error(
      `The rehearsal database name exceeds PostgreSQL's ${POSTGRES_IDENTIFIER_LIMIT}-byte limit. ` +
        'Shorten the source database name before rehearsing.',
    );
  }
  url.pathname = `/${rehearsalName}`;
  return { url: url.toString(), adminUrl, sourceDatabase, rehearsalDatabase: rehearsalName };
}

/** Quote an identifier even at boundaries where validation rules may change. */
export function quoteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

/** The migration directories, in the order Prisma applies them. */
export function listMigrations(dir = MIGRATIONS_DIR) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Decide where the "released" boundary is.
 *
 * Returns the index of the first migration under review. Every migration before
 * it is applied to the clone; every migration from it onwards is what the
 * rehearsal is testing.
 */
export function releasedBoundary(allNames, baseline) {
  if (!baseline || typeof baseline.lastReleasedMigration !== 'string' || !baseline.lastReleasedMigration) {
    throw new Error(
      `prisma/rehearsal-baseline.json is missing or has no "lastReleasedMigration". ` +
        'It exists so the rehearsal knows which migrations are already live and which are ' +
        'under review. Write it by hand, as the comment in that file describes, once a release is confirmed.',
    );
  }
  const name = baseline.lastReleasedMigration;
  if (!allNames.includes(name)) {
    throw new Error(
      `prisma/rehearsal-baseline.json names "${name}", which is not in prisma/migrations. ` +
        'Either the migration was renamed (update the baseline) or the baseline is stale.',
    );
  }
  return allNames.indexOf(name) + 1;
}

/**
 * The inspector's arguments. The history is every migration up to the last one under
 * review (`--migrations-dir`), and that last file is the one the checksum names.
 * Expected host, database and role are read from the same URL the clone uses, so the
 * inspector refuses if the URL it receives names a different target.
 */
export function inspectArgs({ url, rehearsalDatabase, pendingFile, pendingSha256, migrationsDir, baselinePath, reportPath, revision }) {
  const target = describeTarget(url);
  return [
    path.join(BACKEND_ROOT, 'scripts', 'migrate-rehearsal.mjs'),
    '--mode', 'inspect',
    '--i-have-a-clone',
    '--migration', pendingFile,
    '--migration-sha256', pendingSha256,
    '--migrations-dir', migrationsDir,
    // The released baseline and its pins decide which data statements are recorded.
    '--baseline', baselinePath,
    '--report', reportPath,
    '--source-revision', revision,
    '--migration-revision', revision,
    '--expected-host', target.host,
    '--expected-database', rehearsalDatabase,
    '--expected-role', target.role,
    '--clone-source', 'released baseline plus seeded fixture rows (rehearsal harness)',
    '--fail-on-blocking',
  ];
}

/**
 * The commit under test, as a full SHA. The order is deliberate:
 *  1. REHEARSAL_REVISION, which the workflow sets to the PR head SHA. This is the
 *     reviewed commit.
 *  2. GITHUB_SHA, but only off a pull request. On `pull_request` events GITHUB_SHA
 *     is GitHub's synthetic merge commit, not the reviewed head, so it is refused.
 *  3. Locally, HEAD.
 * A malformed value is an error, never a silent fallback.
 */
export function resolveRevision(env, gitHead) {
  const sha = (value) => (typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value.trim()) ? value.trim().toLowerCase() : null);
  if (env.REHEARSAL_REVISION !== undefined && env.REHEARSAL_REVISION !== '') {
    const explicit = sha(env.REHEARSAL_REVISION);
    if (!explicit) throw new Error('REHEARSAL_REVISION must be a full 40-character Git SHA.');
    return explicit;
  }
  if (env.GITHUB_EVENT_NAME === 'pull_request' || env.GITHUB_EVENT_NAME === 'pull_request_target') {
    throw new Error(
      'On a pull request GITHUB_SHA is the merge commit, not the reviewed head. Set REHEARSAL_REVISION to the PR head SHA.',
    );
  }
  if (env.GITHUB_SHA !== undefined && env.GITHUB_SHA !== '') {
    const fromCi = sha(env.GITHUB_SHA);
    if (!fromCi) throw new Error('GITHUB_SHA is not a full 40-character Git SHA.');
    return fromCi;
  }
  const local = sha(gitHead());
  if (!local) throw new Error('git rev-parse HEAD did not return a full SHA.');
  return local;
}

function gitRevision() {
  return resolveRevision(process.env, () =>
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: BACKEND_ROOT, encoding: 'utf8' }),
  );
}

function run(command, args, options = {}) {
  const { quiet, ...rest } = options;
  // Captured (rather than inherited) for quiet runs so the caller can print the
  // tail on failure — a seed that dies needs its own output, not just an exit code.
  // `maxBuffer` is raised because a Prisma deploy on 49 migrations is chatty.
  return execFileSync(command, args, {
    cwd: BACKEND_ROOT,
    encoding: 'utf8',
    stdio: quiet ? 'pipe' : 'inherit',
    maxBuffer: 32 * 1024 * 1024,
    ...rest,
  });
}

/**
 * Count application rows across the public schema, not Prisma's migration ledger.
 *
 * Exact counts avoid `reltuples`, which is -1 before ANALYZE and stale afterwards.
 * `_prisma_migrations` must be excluded: a freshly migrated but unseeded clone has
 * dozens of ledger rows, which otherwise make an empty application database look
 * populated. Count as bigint so even a large fixture cannot overflow PostgreSQL's
 * 32-bit `int` cast.
 */
export async function countApplicationRows(client) {
  const { rows } = await client.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        AND table_name <> '_prisma_migrations'`,
  );
  let total = 0n;
  for (const { table_name: table } of rows) {
    const counted = await client.query(
      `SELECT count(*)::text AS n FROM public.${quoteIdentifier(table)}`,
    );
    total += BigInt(counted.rows[0].n);
  }
  return total;
}

async function countRows(url) {
  const pg = await import('pg');
  const Client = pg.Client ?? pg.default?.Client;
  if (!Client) throw new Error('The `pg` package is not installed or does not export Client');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    return await countApplicationRows(client);
  } finally {
    await client.end().catch(() => {});
  }
}

async function withAdminClient(adminUrl, callback) {
  const pg = await import('pg');
  const Client = pg.Client ?? pg.default?.Client;
  if (!Client) throw new Error('The `pg` package is not installed or does not export Client');
  const client = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    return await callback(client);
  } finally {
    await client.end();
  }
}

/** Drop only the disposable rehearsal database, including leaked sessions. */
export async function dropClone(client, rehearsalDatabase) {
  await client.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(rehearsalDatabase)} WITH (FORCE)`);
}

async function dropCloneFromAdmin(adminUrl, rehearsalDatabase) {
  return withAdminClient(adminUrl, (client) => dropClone(client, rehearsalDatabase));
}

/** Create the clone, replacing any previous rehearsal run. */
async function recreateClone(adminUrl, rehearsalDatabase) {
  return withAdminClient(adminUrl, async (client) => {
    // WITH (FORCE) terminates other sessions, so a leaked connection from a
    // previous run cannot block the drop. assertSafeAdminUrl guarantees this
    // identifier differs from the source database before this destructive step.
    await dropClone(client, rehearsalDatabase);
    await client.query(`CREATE DATABASE ${quoteIdentifier(rehearsalDatabase)}`);
  });
}

/** Only a successful seed plus measured application rows constitutes evidence. */
export function classifySeedResult({ seedSucceeded, rows, measured = true }) {
  if (!measured || rows === null || rows === undefined) return 'unmeasured';
  if (!seedSucceeded) return 'seed-failed';
  return rows > 0n ? 'seeded' : 'empty';
}

async function main() {
  const { url, sourceDatabase, rehearsalDatabase } = rehearsalUrl(ADMIN_URL, {
    allowRemote: ALLOW_REMOTE,
  });
  const all = listMigrations();
  const baseline = existsSync(BASELINE_FILE)
    ? JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
    : null;
  const boundary = releasedBoundary(all, baseline);
  const underReview = all.slice(boundary);
  const reportPath = path.resolve(BACKEND_ROOT, REPORT);

  console.log(`Source database : ${sourceDatabase}`);
  console.log(`Rehearsal clone : ${rehearsalDatabase}`);
  console.log(`Released through: ${baseline.lastReleasedMigration}`);
  console.log(`Under review    : ${underReview.length ? underReview.join(', ') : '(none)'}`);

  if (underReview.length === 0) {
    // A no-op is not a rehearsal pass. Emit an explicit, artifact-backed notice
    // so the reviewer can distinguish "nothing pending" from "checks passed".
    const report =
      `# Migration rehearsal\n\nNo migrations follow the released baseline ` +
      `\`${baseline.lastReleasedMigration}\`; nothing was rehearsed.\n`;
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, report);
    if (process.env.GITHUB_STEP_SUMMARY) {
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`, { flag: 'a' });
    }
    console.log(workflowAnnotation(
      'notice',
      'Migration rehearsal',
      `No migrations follow the released baseline ${baseline.lastReleasedMigration}; nothing was rehearsed.`,
    ));
    return 0;
  }

  const staged = path.join(BACKEND_ROOT, '.rehearsal-migrations');
  // Use a per-process report path for the child. A previous local run's report
  // must never be mistaken for evidence from this run if the child crashes before
  // writing its output.
  const childReportPath = `${reportPath}.${process.pid}.tmp`;
  rmSync(childReportPath, { force: true });
  let cloneMayExist = false;
  let result = 1;
  let dataState = 'unmeasured';
  let applicationRows = 0n;
  let verdict = 'none';
  let findingCount = 0;
  let report = '';
  let migrationApplied = false;

  try {
    console.log('\n── Creating the clone ─────────────────────────────────────────');
    // Mark it before creation: DROP may succeed and CREATE or connection cleanup
    // may then fail, and that partial path still needs a best-effort DROP.
    cloneMayExist = true;
    await recreateClone(ADMIN_URL, rehearsalDatabase);

    // 1. Bring the clone to the RELEASED state, so it looks like the state
    // against which the pending migration will be applied.
    console.log('\n── Applying released migrations to the clone ──────────────────');
    // Applying the released subset is done with `migrate deploy` against a copy
    // of the migrations directory containing only those, which keeps the
    // bookkeeping table consistent with what the rehearsal tool expects.
    run('node', ['-e', `
      const fs = require('node:fs');
      const path = require('node:path');
      const src = ${JSON.stringify(MIGRATIONS_DIR)};
      const dst = ${JSON.stringify(staged)};
      fs.rmSync(dst, { recursive: true, force: true });
      fs.mkdirSync(dst, { recursive: true });
      // Prisma looks for a sibling 'migrations' directory next to the schema, so
      // the staged tree is: <staged>/schema.prisma and <staged>/migrations/<name>/.
      const stagedMigrations = path.join(dst, 'migrations');
      fs.mkdirSync(stagedMigrations, { recursive: true });
      for (const name of ${JSON.stringify(all.slice(0, boundary))}) {
        fs.cpSync(path.join(src, name), path.join(stagedMigrations, name), { recursive: true });
      }
      fs.copyFileSync(${JSON.stringify(path.join(MIGRATIONS_DIR, '..', 'schema.prisma'))},
                      path.join(dst, 'schema.prisma'));
      fs.copyFileSync(${JSON.stringify(path.join(MIGRATIONS_DIR, 'migration_lock.toml'))},
                      path.join(stagedMigrations, 'migration_lock.toml'));
    `]);

    run('npx', ['prisma', 'migrate', 'deploy', '--schema', path.join(staged, 'schema.prisma')], {
      env: { ...process.env, DATABASE_URL: url },
    });

    // 2. Seed BEFORE the migrations under review. These are representative E2E
    // fixtures, not a production data copy; below, the constraint checker also
    // requires a fixture row in each existing table it needs to validate.
    // Applying new migrations before seeding would make every check vacuous.
    console.log('\n── Seeding the clone at the released schema ───────────────────');
    console.log('RLS context: no tenant set, app.rls_strict off (matches the CI seed path).');
    const seeder = path.join(BACKEND_ROOT, 'scripts', 'seed-fullstack-e2e.mjs');
    let seedSucceeded = false;
    if (existsSync(seeder)) {
      try {
        run('node', [seeder], { env: { ...process.env, DATABASE_URL: url }, quiet: true });
        seedSucceeded = true;
      } catch (error) {
        console.log('::warning::The application seed failed against the released schema.');
        console.log('A partial seed is not evidence: even rows left behind by a failed seed are rejected.');
        // Prefix every line so output from a child cannot be interpreted as a
        // GitHub Actions workflow command (for example, an injected ::error::).
        for (const stream of ['stdout', 'stderr']) {
          if (error?.[stream]) {
            const safe = String(error[stream])
              .replace(/\r/g, '')
              .split('\n')
              .map((line) => `[seed ${stream}] ${line}`)
              .join('\n');
            console.log(safe.slice(-4000));
          }
        }
      }
    } else {
      console.log('::warning::No seed script found.');
    }

    // The Prisma migration ledger itself contains rows after the released schema
    // is applied. countRows excludes it and only counts application tables.
    // An exit code alone is not proof, and a failed partial seed must never be
    // promoted to "seeded" just because it left some rows behind.
    try {
      applicationRows = await countRows(url);
      dataState = classifySeedResult({ seedSucceeded, rows: applicationRows });
      if (dataState === 'seeded') {
        console.log(
          `Seed applied: the clone holds ${applicationRows.toLocaleString('en-US')} application fixture rows ` +
            '(Prisma migration ledger excluded).',
        );
      } else if (dataState === 'empty') {
        console.log('::warning::The seed succeeded, but the clone holds NO application rows.');
      } else if (dataState === 'seed-failed') {
        console.log(
          `::warning::The seed failed; the clone has ${applicationRows.toLocaleString('en-US')} ` +
            'application row(s), but a partial seed is unproven.',
        );
      }
    } catch (error) {
      dataState = 'unmeasured';
      console.log('::error::The clone\'s application row count could not be read.');
      console.log(`[row count] ${error?.message ?? error}`);
      console.log('This is a defect in the rehearsal harness, not in the migration under test.');
    }

    // 3. Inspect before applying: once the pending migration runs, the tool can
    // no longer observe which constraints are missing from the released clone.
    console.log('\n── Inspecting the pending migrations against the fixture rows ──');
    let inspectExitCode = 0;
    try {
      // The inspector gets the connection string from the environment, never argv.
      const pendingName = underReview[underReview.length - 1];
      const pendingFile = path.join(MIGRATIONS_DIR, pendingName, 'migration.sql');
      run('node', inspectArgs({
        url,
        rehearsalDatabase,
        pendingFile,
        pendingSha256: createHash('sha256').update(readFileSync(pendingFile)).digest('hex'),
        migrationsDir: MIGRATIONS_DIR,
        baselinePath: BASELINE_FILE,
        reportPath: childReportPath,
        revision: gitRevision(),
      }), { env: { ...process.env, REHEARSAL_DATABASE_URL: url } });
    } catch (error) {
      inspectExitCode = error.status ?? 1;
    }

    report = existsSync(childReportPath) ? readFileSync(childReportPath, 'utf8') : '';
    if (report) {
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, report);
      console.log(`\n${report}`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        writeFileSync(process.env.GITHUB_STEP_SUMMARY, `# Migration rehearsal\n\n${report}\n`, { flag: 'a' });
      }
    } else {
      report = '# Migration rehearsal\n\nERROR: the inspector exited without a report.\n';
      mkdirSync(path.dirname(reportPath), { recursive: true });
      writeFileSync(reportPath, report);
      console.error('::error::The migration inspector produced no report; its verdict is unverified.');
      inspectExitCode = inspectExitCode || 1;
    }

    const parsed = parseVerdict(report);
    verdict = parsed.verdict;
    findingCount = parsed.count;
    const outcome = inspectOutcome({
      exitCode: inspectExitCode,
      verdict,
      findingCount,
      valid: parsed.valid,
    });
    for (const message of outcome.messages) console.error(message);
    inspectExitCode = outcome.exitCode;

    if (inspectExitCode === 0 && dataState !== 'seeded') {
      const reason =
        dataState === 'unmeasured'
          ? 'the application row count could not be read'
          : dataState === 'seed-failed'
            ? 'the seed failed (any partial rows are untrusted)'
            : 'the clone contains no application rows';
      console.error(
        `::error::The rehearsal cannot pass: ${reason}. A migration ledger is not application data.`,
      );
      inspectExitCode = 1;
    }

    // 4. Apply the actual pending SQL to the same populated clone. The inspector
    // is intentionally read-only; migrate deploy is the end-to-end proof that
    // PostgreSQL accepts the real DDL against these fixture rows, including
    // CHECK constraints and alterations the static safety checker does not model.
    if (inspectExitCode === 0) {
      console.log('\n── Applying pending migrations to the populated clone ─────────');
      try {
        run('npx', ['prisma', 'migrate', 'deploy'], {
          env: { ...process.env, DATABASE_URL: url },
        });
        migrationApplied = true;
      } catch (error) {
        inspectExitCode = error.status ?? 1;
        console.error(
          workflowAnnotation(
            'error',
            'Migration apply on rehearsal clone',
            `Prisma could not apply pending migrations to the populated fixture clone (exit ${inspectExitCode}).`,
          ),
        );
      }
    }

    result = inspectExitCode;
    const stateDescription =
      dataState === 'seeded'
        ? `a clone holding ${applicationRows.toLocaleString('en-US')} application fixture rows`
        : dataState === 'empty'
          ? 'a clone holding NO application rows (unproven)'
          : dataState === 'seed-failed'
            ? `a clone with a failed seed and ${applicationRows.toLocaleString('en-US')} partial application row(s) (unproven)`
            : 'a clone whose application row count is unmeasured (unproven)';
    const applyDescription = migrationApplied
      ? 'Prisma applied all pending migrations successfully to the populated clone.'
      : result === 0
        ? 'No pending migrations needed applying.'
        : 'Pending migrations were not successfully applied to the populated clone.';
    if (process.env.GITHUB_STEP_SUMMARY) {
      writeFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `\n## End-to-end rehearsal outcome\n\n` +
          `- Application fixture rows (migration ledger excluded): ${applicationRows.toLocaleString('en-US')}\n` +
          `- Inspector verdict: ${verdict}\n` +
          `- Blocking/unverifiable findings: ${findingCount}\n` +
          `- ${applyDescription}\n` +
          `- The CI seed is representative fixture data, not a production database copy.\n`,
        { flag: 'a' },
      );
    }
    const annotationLevel = result === 0 ? 'notice' : 'error';
    for (const message of [
      `Rehearsal of ${underReview.length} migration(s) under review against ${stateDescription}.`,
      `Verdict: ${verdict}. Blocking/unverifiable findings: ${findingCount}.`,
      applyDescription,
      `Released through ${baseline.lastReleasedMigration}.`,
    ]) {
      console.log(workflowAnnotation(annotationLevel, 'Migration rehearsal', message));
    }
  } finally {
    // A clone and staged tree are disposable build artefacts. Always remove both,
    // including when Prisma deploy or the seed fails; cleanup must DROP, never
    // recreate, the clone. A cleanup failure is a failed rehearsal, not a pass.
    try {
      rmSync(staged, { recursive: true, force: true });
    } catch (error) {
      console.error(workflowAnnotation('error', 'Migration rehearsal cleanup', `Could not remove the staged migration tree: ${error.message}`));
      result = 1;
    }
    try {
      rmSync(childReportPath, { force: true });
    } catch (error) {
      console.error(workflowAnnotation('warning', 'Migration rehearsal cleanup', `Could not remove the temporary report: ${error.message}`));
    }
    if (cloneMayExist) {
      try {
        await dropCloneFromAdmin(ADMIN_URL, rehearsalDatabase);
      } catch (error) {
        console.error(
          workflowAnnotation('error', 'Migration rehearsal cleanup', `Could not drop the disposable clone: ${error.message}`),
        );
        result = 1;
      }
    }
  }

  return result;
}

function workflowAnnotation(level, title, message) {
  const escape = (value) => String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::${level} title=${escape(title)}::${escape(message)}`;
}

/**
 * What the inspector result means for the gate. Pure, so the rules are tested directly.
 *   - An invalid report fails, whatever the exit code.
 *   - `unknown` fails on its own. It can arrive with zero findings (constructs the inspector
 *     does not model), and a reviewer must read the report before the rehearsal can pass.
 *   - A zero exit that still reports findings is a contradiction, and fails.
 */
export function inspectOutcome({ exitCode, verdict, findingCount, valid }) {
  const messages = [];
  let code = exitCode;
  if (!valid) {
    messages.push('::error::The migration inspector report is incomplete or unrecognized.');
    code = code || 1;
  }
  if (verdict === 'unknown') {
    messages.push(
      '::error::The inspector could not verify this history: it holds constructs it does not model ' +
        '(see the "Unsupported" section of the report). The rehearsal cannot pass automatically.',
    );
    code = code || 1;
  }
  if (code === 0 && findingCount > 0) {
    messages.push(
      `::error::The inspector reported ${findingCount} blocking or unverifiable finding(s) but exited 0.`,
    );
    code = 1;
  }
  return { exitCode: code, messages };
}

/**
 * Read the verdict out of a rehearsal report.
 *
 * Exported because the shape of this report is a contract between two scripts,
 * and a regex that silently matches nothing would report "none" — indistinguishable
 * from a run that crashed before writing anything. Tested against the real report
 * shapes rather than trusted.
 */
export function parseVerdict(report) {
  const verdictMatch = /## Verdict:\s*`?([a-z-]+)`?/i.exec(report);
  const section = (heading) =>
    new RegExp(`### ${heading}\\s*\\n+([\\s\\S]*?)(?=\\n### |\\n## |$)`).exec(report)?.[1]?.trim() ?? '';
  const blocking = section('Blocking findings');
  const unverifiable = section('Could not be verified');
  const countFindings = (body) => {
    // renderReport lists every finding as `- **finding**`. The `- …and N more` form is
    // still counted, so a report from an older renderer is not read as clean.
    const shown = (body.match(/^- \*\*/gm) ?? []).length;
    const hidden = [...body.matchAll(/^- …and (\d+) more$/gm)].reduce(
      (total, match) => total + Number(match[1]),
      0,
    );
    return shown + hidden;
  };
  const recognizedSection = (body) =>
    /^None:/m.test(body) || /^- \*\*/m.test(body) || /^- …and \d+ more$/m.test(body);
  const verdict = verdictMatch?.[1] ?? 'none';
  const count = countFindings(blocking) + countFindings(unverifiable);
  return {
    verdict,
    count,
    valid:
      Boolean(verdictMatch) &&
      Boolean(blocking) &&
      Boolean(unverifiable) &&
      recognizedSection(blocking) &&
      recognizedSection(unverifiable),
  };
}

if (INVOKED_DIRECTLY) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(workflowAnnotation('error', 'Migration rehearsal', error?.message ?? error));
      process.exit(1);
    });
}
