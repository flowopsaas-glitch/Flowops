#!/usr/bin/env node
/**
 * Read-only check: does a database's migration ledger record the checksum of each migration
 * file in this repository?
 *
 * It never connects to a database. The ledger is passed in as a text export (produced by the
 * SELECT shown in the runbook), so nothing here can write to a database, and no credentials
 * are handled. It writes nothing; the result goes to stdout.
 *
 * Checksums use the same rules as the inspector (ledgerChecksumsFor in migrate-rehearsal.mjs):
 * the bytes as written, LF and CRLF normalised, and the unpadded legacy form.
 *
 * Usage:
 *   node scripts/check-ledger-checksums.mjs --migrations-dir <dir> --ledger <export.tsv> [--pending <name>]
 *
 * The export is tab-separated, one row per ledger record, in started_at order, with columns:
 *   migration_name, checksum, finished (t/f), rolled_back (t/f)
 *
 * --pending names the migration that is not deployed yet. It may legitimately have no row,
 * so a missing row for it is reported as PENDING, not MISSING.
 *
 * Exit codes: 0 every migration is recorded with a matching checksum; 1 at least one problem
 * (CHANGED, MISSING, UNFINISHED, DUPLICATE, NOT IN REPO); 2 usage or input error.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ledgerChecksumsFor } from './migrate-rehearsal.mjs';

export const USAGE = `Usage: node scripts/check-ledger-checksums.mjs --migrations-dir <dir> --ledger <export.tsv> [--pending <name>]`;

const PROBLEM_STATUSES = new Set(['CHANGED', 'MISSING', 'UNFINISHED', 'DUPLICATE', 'NOT IN REPO']);

/** Parse the tab-separated ledger export. Throws on a malformed line. */
export function parseLedger(text) {
  const rows = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trim() === '') return;
    const columns = line.split('\t');
    if (columns.length !== 4) {
      throw new Error(
        `ledger line ${index + 1}: expected 4 tab-separated columns (migration_name, checksum, finished, rolled_back), found ${columns.length}.`,
      );
    }
    const [name, checksum, finished, rolledBack] = columns;
    rows.push({
      name: name.trim(),
      checksum: checksum.trim().toLowerCase(),
      finished: ['t', 'true'].includes(finished.trim().toLowerCase()),
      rolledBack: ['t', 'true'].includes(rolledBack.trim().toLowerCase()),
    });
  });
  return rows;
}

/** Migration directories that hold a migration.sql, in name order (timestamp-prefixed). */
export function listMigrations(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(dir, entry.name, 'migration.sql')))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Judge each migration in the repository against the ledger rows.
 * `migrations` is [{ name, bytes }] in order; `rows` is the parsed ledger in order.
 * The latest record per name decides the status, as the inspector's ledger check does.
 */
export function checkLedger({ migrations, rows, pending = null }) {
  const byName = new Map();
  for (const row of rows) {
    if (!byName.has(row.name)) byName.set(row.name, []);
    byName.get(row.name).push(row);
  }
  const known = new Set(migrations.map((m) => m.name));
  const results = [];

  for (const migration of migrations) {
    const records = byName.get(migration.name) ?? [];
    if (records.length === 0) {
      // A pending migration has no row and nothing after it has one. If a later migration is
      // recorded, this one was skipped: it is MISSING whatever --pending says.
      const laterRecorded = rows.some((r) => r.name > migration.name);
      const isPending = migration.name === pending && !laterRecorded;
      let detail = 'no ledger row: migrate deploy would run this migration again';
      if (isPending) detail = 'not recorded yet; expected while the migration is not deployed';
      else if (migration.name === pending) detail = 'no ledger row, but a later migration is recorded, so it was skipped and is not pending';
      results.push({ name: migration.name, status: isPending ? 'PENDING' : 'MISSING', detail });
      continue;
    }
    const latest = records[records.length - 1];
    const successes = records.filter((r) => r.finished && !r.rolledBack).length;
    const accepted = ledgerChecksumsFor(migration.bytes);
    let status = 'MATCH';
    let detail = 'recorded with the checksum of this file';
    if (successes > 1) {
      status = 'DUPLICATE';
      detail = `${successes} completed records exist for one migration`;
    } else if (!accepted.includes(latest.checksum)) {
      status = 'CHANGED';
      detail = 'the recorded checksum is not this file: it changed after it was applied';
    } else if (!latest.finished || latest.rolledBack) {
      status = 'UNFINISHED';
      detail = latest.rolledBack ? 'the latest record was rolled back' : 'the latest record never finished';
    }
    results.push({ name: migration.name, status, detail });
  }

  for (const name of byName.keys()) {
    if (known.has(name)) continue;
    results.push({ name, status: 'NOT IN REPO', detail: 'recorded in the ledger but no migration file has this name' });
  }
  return results;
}

/** Run the check. `out` receives each output line; returns the exit code. */
export function runCheck(argv, out = console.log) {
  const values = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    if (!['--migrations-dir', '--ledger', '--pending'].includes(flag) || argv[i + 1] === undefined) {
      out(USAGE);
      return 2;
    }
    values.set(flag, argv[i + 1]);
  }
  const dir = values.get('--migrations-dir');
  const ledgerPath = values.get('--ledger');
  if (!dir || !ledgerPath) {
    out(USAGE);
    return 2;
  }
  if (!existsSync(dir)) {
    out(`migrations directory not found: ${dir}`);
    return 2;
  }
  if (!existsSync(ledgerPath)) {
    out(`ledger export not found: ${ledgerPath}`);
    return 2;
  }

  let rows;
  try {
    rows = parseLedger(readFileSync(ledgerPath, 'utf8'));
  } catch (error) {
    out(error.message);
    return 2;
  }
  const migrations = listMigrations(dir).map((name) => ({
    name,
    bytes: readFileSync(path.join(dir, name, 'migration.sql')),
  }));
  const pending = values.get('--pending') ?? null;
  if (pending !== null && !migrations.some((m) => m.name === pending)) {
    out(`--pending names no migration in ${dir}: ${pending}. Pass only the migration you are deploying.`);
    return 2;
  }
  const results = checkLedger({ migrations, rows, pending });

  out(`Ledger export: ${rows.length} record(s) for ${new Set(rows.map((r) => r.name)).size} migration name(s).`);
  out(`Repository: ${migrations.length} migration(s) in ${dir}.`);
  if (rows.length === 0) {
    out('The export holds no ledger rows. Check the SELECT ran against the intended database and role.');
  }
  for (const result of results) {
    out(`${result.status.padEnd(11)} ${result.name} — ${result.detail}`);
  }
  const counts = new Map();
  for (const result of results) counts.set(result.status, (counts.get(result.status) ?? 0) + 1);
  out(`Summary: ${[...counts].map(([status, n]) => `${status} ${n}`).join(', ') || 'nothing to check'}.`);
  const problems = results.filter((r) => PROBLEM_STATUSES.has(r.status));
  out(problems.length === 0 ? 'Result: every migration is recorded with its checksum.' : `Result: ${problems.length} problem(s). Stop; do not deploy until each is explained.`);
  return problems.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(runCheck(process.argv.slice(2)));
}
