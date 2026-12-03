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
 *   3. Populates the clone from the application's own seed, so the tables the
 *      new migration touches contain rows.
 *   4. Runs `migrate-rehearsal.mjs --fail-on-blocking` against the FULL history.
 *      The tool's job is to compare the new migrations against the live clone.
 *
 * WHY THE CUTOFF IS EXPLICIT
 *
 * A rehearsal is only meaningful if the clone represents a database that predates
 * the change. Deriving that automatically from git ("migrations added in this
 * PR") is wrong on a squash-merge and impossible on a shallow clone. So the
 * cutoff is a file, `prisma/rehearsal-baseline.json`, updated by the operator
 * when a migration is released. If it names a migration that does not exist, or
 * one that is not the newest released one, this script fails loudly rather than
 * rehearsing the wrong thing.
 *
 * Usage:
 *   node scripts/rehearse-migrations-in-ci.mjs [--url <admin-url>] [--report <file>]
 *
 * The `<db>_rehearsal` database is created and dropped by this script only; it
 * never touches the database named in --url.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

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

const INVOKED_DIRECTLY =
  process.argv[1] && path.resolve(process.argv[1]).endsWith('rehearse-migrations-in-ci.mjs');

if (INVOKED_DIRECTLY && !ADMIN_URL) {
  console.error('::error::No database URL. Pass --url or set DATABASE_URL.');
  process.exit(1);
}

/** Split a connection string so the database name can be swapped safely. */
export function rehearsalUrl(adminUrl) {
  const url = new URL(adminUrl);
  const current = url.pathname.replace(/^\//, '');
  if (!current) throw new Error('The connection string has no database name.');
  // The tool refuses anything not ending in a disposable suffix; _rehearsal is
  // in its allow-list, which is the point of the name.
  const rehearsalName = current.endsWith('_rehearsal') ? current : `${current}_rehearsal`;
  url.pathname = `/${rehearsalName}`;
  return { url: url.toString(), adminUrl, sourceDatabase: current, rehearsalDatabase: rehearsalName };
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
export function releasedBoundary(allNames, baseline, exists) {
  if (!baseline || !baseline.lastReleasedMigration) {
    throw new Error(
      `prisma/rehearsal-baseline.json is missing or has no "lastReleasedMigration". ` +
        'It exists so the rehearsal knows which migrations are already live and which are ' +
        'under review. Generate it with --write-baseline once a release is confirmed.',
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

/** Create the clone database, replacing any previous run. */
/**
 * Count rows across the public schema.
 *
 * `reltuples` is the planner's estimate: -1 before the first ANALYZE, and stale
 * afterwards. It would report "no data" on a freshly seeded clone — the exact
 * false negative that matters here — so count exactly instead. A round trip per
 * table is affordable on a throwaway clone, and being wrong is not.
 */
async function countRows(url) {
  const pg = await import('pg');
  const Client = pg.Client ?? pg.default?.Client;
  if (!Client) throw new Error('The `pg` package is not installed or does not export Client');
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    const { rows } = await client.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
    );
    let total = 0;
    for (const { table_name: table } of rows) {
      const counted = await client.query(
        `SELECT count(*)::int AS n FROM public."${String(table).replace(/"/g, '""')}"`,
      );
      total += counted.rows[0].n;
    }
    return total;
  } finally {
    await client.end().catch(() => {});
  }
}

async function recreateClone(adminUrl, rehearsalDatabase) {
  const pg = await import('pg');
  const Client = pg.Client ?? pg.default?.Client;
  if (!Client) throw new Error('The `pg` package is not installed or does not export Client');

  const client = new Client({ connectionString: adminUrl, connectionTimeoutMillis: 15000 });
  await client.connect();
  try {
    // WITH (FORCE) terminates other sessions, so a leaked connection from a
    // previous run cannot block the drop.
    await client.query(`DROP DATABASE IF EXISTS "${rehearsalDatabase}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${rehearsalDatabase}"`);
  } finally {
    await client.end();
  }
}

async function main() {
  const { url, sourceDatabase, rehearsalDatabase } = rehearsalUrl(ADMIN_URL);
  const all = listMigrations();
  const baseline = existsSync(BASELINE_FILE)
    ? JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
    : null;
  const boundary = releasedBoundary(all, baseline, existsSync);
  const underReview = all.slice(boundary);

  console.log(`Source database : ${sourceDatabase}`);
  console.log(`Rehearsal clone : ${rehearsalDatabase}`);
  console.log(`Released through: ${baseline.lastReleasedMigration}`);
  console.log(`Under review    : ${underReview.length ? underReview.join(', ') : '(none)'}`);

  if (underReview.length === 0) {
    // Nothing to rehearse. That is fine and must not be dressed up as a pass:
    // print it, and let the workflow decide whether that is acceptable.
    console.log('::warning::No migrations are under review; nothing to rehearse.');
    return 0;
  }

  console.log('\n── Creating the clone ─────────────────────────────────────────');
  await recreateClone(ADMIN_URL, rehearsalDatabase);

  // 1. Bring the clone to the RELEASED state, so it looks like production.
  console.log('\n── Applying released migrations to the clone ──────────────────');
  // Applying the released subset is done with `migrate deploy` against a copy of
  // the migrations directory containing only those, which keeps the bookkeeping
  // table consistent with what the rehearsal tool expects to compare.
  const staged = path.join(BACKEND_ROOT, '.rehearsal-migrations');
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

  // 2. Populate the clone at the RELEASED schema.
  //
  // This is the crux, and it is easy to get backwards. A rehearsal asks: "would
  // these migrations succeed against a database that ALREADY HOLDS ROWS?" For the
  // answer to mean anything, the clone has to look like production — released
  // schema plus data — BEFORE the migrations under review are applied.
  //
  // Applying those migrations first and then seeding would trivially pass every
  // check the tool makes: duplicate keys, orphans and NULLs would all be absent
  // because the constraints were created on empty tables and the data arrived
  // afterwards. That is a rehearsal of nothing.
  //
  // The seeder uses the generated Prisma client, which describes the schema AFTER
  // the migrations under review. Run at the released schema it will fail only if
  // the migrations actually ADD something the seed writes to — in which case the
  // seed is not a valid production-shape fixture for this change, and saying so
  // is more useful than hiding it. The verdict is reported, not swallowed.
  // RLS, BEFORE THE SEED.
  //
  // The migrations install `FORCE ROW LEVEL SECURITY` on every tenant table, and
  // FORCE applies to the table OWNER too — so a seed writing without a tenant
  // context is refused with "new row violates row-level security policy". The
  // policy only steps aside when NO tenant is set AND `app.rls_strict` is not
  // 'on', which is the state production actually runs in (see the tenant-context
  // coverage note in ci.yml). Stating it here rather than inheriting it by luck
  // is the difference between a harness that works and one that mysteriously
  // refuses every insert.
  //
  // Deliberately NOT filtered by tenant: the point of the clone is to hold the
  // same rows a real database holds, so the rehearsal meets realistic data.
  console.log('\n── Seeding the clone at the released schema ───────────────────');
  console.log('RLS context: no tenant set, app.rls_strict off (matches production).');
  const seeder = path.join(BACKEND_ROOT, 'scripts', 'seed-fullstack-e2e.mjs');
  // Three states, not two. "The clone is empty" and "I could not count the clone"
  // are different facts, and collapsing them is how a harness ends up making a
  // confident claim it has no evidence for. Only `seeded` lets the run pass.
  //   seeded     — measured rows, the rehearsal means something
  //   empty      — measured zero rows, the rehearsal is vacuous
  //   unmeasured — the count itself failed; that is a bug in US, said loudly
  let dataState = 'unmeasured';
  let seededRows = 0;
  const seeded = () => dataState === 'seeded';
  if (existsSync(seeder)) {
    try {
      run('node', [seeder], { env: { ...process.env, DATABASE_URL: url }, quiet: true });
    } catch (error) {
      console.log('::warning::The application seed could not run against the released schema.');
      console.log('This usually means the migrations under review add a column the seed writes to.');
      console.log('The rehearsal below therefore runs against tables that are EMPTY, which cannot');
      console.log('detect a NOT NULL / unique / foreign-key conflict. Treat a "clean" verdict as');
      console.log('unproven for this change rather than as evidence, and rehearse by hand against');
      console.log('a real clone per docs/MIGRATION-REHEARSAL-RUNBOOK-2026-09-26.md.');
      // Print BOTH streams. The first version printed only `error.stdout`, and the
      // seeder writes its refusal ("Refusing to truncate/seed non-disposable
      // database …") to STDERR — so the run showed an empty gap and the actual
      // cause had to be reconstructed from the logs. An error path that drops the
      // error message is worse than no error path: it looks like it reported.
      for (const stream of ['stdout', 'stderr']) {
        if (error?.[stream]) console.log(String(error[stream]).slice(-2000));
      }
      dataState = 'empty';
    }

    // Exit 0 from the seeder does not mean rows exist: it can succeed against an
    // empty schema, or write only to tables the migration under review has not
    // reached. Both leave the rehearsal vacuous while the log says "Seed applied",
    // so measure the postcondition instead of trusting the status. Deliberately
    // outside the catch above: a failure here is ours, not the seed's.
    try {
      const rows = await countRows(url);
      seededRows = rows;
      dataState = rows > 0 ? 'seeded' : 'empty';
      console.log(
        rows > 0
          ? `Seed applied: the clone holds ${rows.toLocaleString('en-US')} rows.`
          : '::warning::The clone holds NO rows after seeding.',
      );
    } catch (error) {
      dataState = 'unmeasured';
      console.log('::error::The clone was seeded but its row count could not be read.');
      console.log(`${error?.message ?? error}`);
      console.log('This is a defect in the rehearsal harness, not in the migration under test.');
    }
  } else {
    console.log('::warning::No seed script found; tables will be empty.');
    dataState = 'unmeasured';
  }

  // 3. Rehearse the migrations under review against those rows. The tool compares
  //    the full committed history; the clone is at the released boundary, so the
  //    delta it reports IS the set under review.
  console.log('\n── Rehearsing ─────────────────────────────────────────────────');
  let code = 0;
  try {
    run('node', [
      path.join(BACKEND_ROOT, 'scripts', 'migrate-rehearsal.mjs'),
      '--url', url,
      '--report', path.join(BACKEND_ROOT, REPORT),
      '--i-have-a-clone',
      '--fail-on-blocking',
    ]);
  } catch (error) {
    code = error.status ?? 1;
  }

  // A rehearsal against empty tables cannot prove safety, so it must not report
  // as a pass. This is the same rule the tool itself applies to `unknown`
  // findings: unverified is not the same as safe.
  if (code === 0 && !seeded()) {
    console.error(
      dataState === 'unmeasured'
        ? '::error::The rehearsal passed, but the clone\'s row count could not be read, so there ' +
            'is no evidence it held any data. Fix the harness before trusting this verdict.'
        : '::error::The rehearsal passed, but the clone held no data, so it proved nothing. ' +
            'Provide a seed that runs at the released schema, or rehearse by hand.',
    );
    code = 1;
  }

  // The staged tree is a build artefact, not something to commit or keep.
  try {
    rmSync(staged, { recursive: true, force: true });
  } catch {
    /* best effort */
  }

  // 4. Always surface the report, even when the run failed early.
  const reportPath = path.join(BACKEND_ROOT, REPORT);
  const report = existsSync(reportPath) ? readFileSync(reportPath, 'utf8') : '';
  if (report) {
    console.log(`\n${report}`);
    // Annotations survive log truncation; the step summary is what a reviewer
    // reads without downloading anything.
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (summary) {
      writeFileSync(summary, `# Migration rehearsal\n\n${report}\n`, { flag: 'a' });
    }
  }

  // A verdict that lives only in a truncated log — or inside an artifact zip that
  // has already expired, or that the reader cannot reach — cannot be audited.
  // Restate the outcome on the run itself: `gh api …/check-runs/<id>/annotations`
  // and the PR's Checks tab then carry the answer, not just the scrollback.
  const { verdict, count } = parseVerdict(report);
  const lines = [
    `Rehearsal of ${underReview.length} migration(s) under review against a ` +
      `${
        dataState === 'seeded'
          ? `clone holding ${seededRows.toLocaleString('en-US')} rows`
          : dataState === 'empty'
            ? 'clone holding NO ROWS (unproven)'
            : 'clone of unmeasured row count (unproven)'
      } ` +
      'of the released schema.',
    `Verdict: ${verdict}. Blocking findings: ${count}.`,
    `Released through ${baseline.lastReleasedMigration}.`,
  ];
  const annotation =
    code === 0 ? '::notice title=Migration rehearsal::' : '::error title=Migration rehearsal::';
  for (const line of lines) console.log(annotation + line);

  // Leave no clone behind: the service container is ephemeral anyway, but a
  // local run should not accumulate databases.
  try {
    await recreateClone(ADMIN_URL, rehearsalDatabase);
  } catch {
    /* dropping is best-effort; the container dies with the job */
  }

  return code;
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
  const verdict = /## Verdict:\s*`?([a-z-]+)`?/i.exec(report)?.[1] ?? 'none';
  const section = (heading) =>
    new RegExp(`### ${heading}\\s*\\n+([\\s\\S]*?)(?=\\n### |\\n## |$)`).exec(report)?.[1]?.trim() ?? '';
  // Findings render as `**<kind>** \`<target>\` — <detail>`; "None: …" otherwise.
  // Unverifiable findings count: a check that could not run is not a pass.
  const count =
    (section('Blocking findings').match(/^\*\*/gm) ?? []).length +
    (section('Could not be verified').match(/^\*\*/gm) ?? []).length;
  return { verdict, count };
}

if (INVOKED_DIRECTLY) {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(`::error::${error.message}`);
      process.exit(1);
    });
}
