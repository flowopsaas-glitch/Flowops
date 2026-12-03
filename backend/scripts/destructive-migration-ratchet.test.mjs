/**
 * Destructive-migration ratchet — new migrations may not quietly destroy data.
 *
 * WHY THIS EXISTS, AND WHY IT IS NOT JUST "RUN review-migration.mjs"
 *
 * `review-migration.mjs` already finds destructive statements, but it is
 * all-or-nothing: run over this repo's history it flags statements that are all
 * structural (see BENIGN) and exits 1. Enabling it as-is would mean either going
 * red on main forever or passing `--allow-destructive` on every run — and a
 * permanent `--allow-destructive` is indistinguishable from having no check.
 *
 * So this ratchet separates the two things the word "destructive" conflates:
 *
 *   DATA LOSS — `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `DELETE FROM`. The rows
 *   are gone and no amount of later migration gets them back.
 *
 *   NOT DATA LOSS — `DROP INDEX`, an enum rebuild (`DROP TYPE` of a `_old`
 *   shadow created moments earlier in the same file), `SET NOT NULL` preceded by
 *   a backfill. These are structural, and treating them as data loss is how a
 *   check earns a permanent waiver.
 *
 * Released data loss would be grandfathered by migration name in BASELINE, with
 * the reason it was acceptable, so the ratchet never demands a rewrite of
 * history; a test asserts every entry still exists, so the list cannot hide dead
 * weight. BASELINE is empty — this history destroys no rows — and a NEW
 * migration introducing data loss fails.
 *
 * The other half of the rehearsal story — does this migration survive a database
 * that already holds rows? — cannot be answered without a database, so it is
 * handled by `rehearse-migrations-in-ci.mjs` against the Postgres service CI
 * already runs. This file is the half that needs no database.
 *
 * Run: node --test scripts/destructive-migration-ratchet.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { splitStatements, migrationSqlFiles, findDestructive } from './review-migration.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(HERE, '..');
const MIGRATIONS_DIR = path.join(BACKEND_ROOT, 'prisma', 'migrations');

/**
 * Statements that destroy rows. Deliberately narrower than review-migration's
 * list, and the comment on each says why it is in or out.
 */
const DATA_LOSS_PATTERNS = [
  // Rows in a table or every table in a schema/database are gone.
  { pattern: /\bDROP\s+TABLE\b/i, what: 'DROP TABLE' },
  { pattern: /\bDROP\s+(?:SCHEMA|DATABASE)\b/i, what: 'DROP SCHEMA/DATABASE' },
  // CASCADE can turn dropping a type into dropping the table columns that use it.
  { pattern: /\bDROP\s+TYPE\b[^;]*\bCASCADE\b/i, what: 'DROP TYPE ... CASCADE' },
  // A column's values are gone. This is the one most likely to be added by
  // accident — "Prisma generated it" — and the least noticed.
  { pattern: /\bALTER\s+TABLE\b[^;]*\bDROP\s+COLUMN\b/i, what: 'DROP COLUMN' },
  // Empties a table wholesale.
  { pattern: /\bTRUNCATE\b/i, what: 'TRUNCATE' },
  // Removes rows selectively, including a DELETE after a CTE. A migration that
  // needs this wants a backfill script with its own evidence trail, not a schema
  // migration.
  { pattern: /\bDELETE\s+FROM\b/i, what: 'DELETE FROM' },
];

export function findDataLoss(statements) {
  const found = [];
  for (const statement of statements) {
    for (const { pattern, what } of DATA_LOSS_PATTERNS) {
      if (pattern.test(statement)) {
        found.push({ what, statement: statement.replace(/\s+/g, ' ').slice(0, 160) });
        break;
      }
    }
  }
  return found;
}

/**
 * Destructive statements that are NOT data loss, and why.
 *
 * Each entry names a migration and the kind of statement; the reason is required
 * so that adding a waiver is a deliberate act with an argument attached. A waiver
 * with no reason is how a ratchet rots.
 */
const BENIGN = [
  {
    kind: 'DROP INDEX',
    why: 'An index holds no data. Dropping one changes a query plan and force-rebuilds ' +
      'it on the next write; no row is lost. Included here because review-migration ' +
      'flags it and a reader should not have to re-derive that it is safe.',
  },
  {
    kind: 'DROP TYPE (enum rebuild)',
    why: 'A `_old` enum is created earlier in the SAME migration by renaming the live ' +
      'type, its values are cast across, and the shadow is dropped. The values live on ' +
      'in the new type.',
  },
  {
    kind: 'SET NOT NULL',
    why: 'Rejected only if a NULL already exists. Both occurrences in this history are ' +
      'preceded by a backfill (and, for booking_requests, a RAISE EXCEPTION guard) in ' +
      'the same file.',
  },
];

/**
 * The grandfathered backlog: data-loss FILES that predate this ratchet.
 *
 * Keyed by migration directory name, so it is stable across renames of the SQL
 * body. Currently empty — this history contains no row-destroying statement,
 * which is worth knowing and worth keeping true.
 */
const BASELINE = {
  // migration directory -> reason it is allowed
};

/** Every migration file, in apply order. */
export function migrationFiles() {
  return migrationSqlFiles(MIGRATIONS_DIR);
}

test('no migration destroys rows — beyond the grandfathered baseline', () => {
  const offences = [];
  for (const file of migrationFiles()) {
    const name = path.basename(path.dirname(file));
    if (Object.prototype.hasOwnProperty.call(BASELINE, name)) continue;
    for (const finding of findDataLoss(splitStatements(readFileSync(file, 'utf8')))) {
      offences.push(`${name}: ${finding.what} — ${finding.statement}`);
    }
  }
  assert.deepEqual(
    offences,
    [],
    'A migration would destroy data. If this is intended, it needs a backfill plan, ' +
      'a rehearsal run against a populated clone (npm run migrations:rehearse), and an ' +
      'explicit entry in BASELINE with the reason. Do not add --allow-destructive to CI:\n  ' +
      offences.join('\n  '),
  );
});

test('every baseline entry is still needed and still explains itself', () => {
  // A waiver for a migration that has since been fixed, or renamed, is dead
  // weight that makes the ratchet look stricter than it is.
  for (const [name, reason] of Object.entries(BASELINE)) {
    const dir = path.join(MIGRATIONS_DIR, name);
    assert.ok(existsSync(dir), `BASELINE names "${name}" but that migration does not exist`);
    assert.ok(
      typeof reason === 'string' && reason.trim().length > 20,
      `BASELINE entry "${name}" needs a real reason, not "${reason}"`,
    );
  }
});

test('the non-data-loss buckets are actually exercised, so the split is not theoretical', () => {
  // If these counts drop to zero the distinction stops mattering, and this test
  // is the place to notice that the classification has drifted.
  const statements = migrationFiles().flatMap((file) =>
    splitStatements(readFileSync(file, 'utf8')),
  );
  const flagged = findDestructive(statements);
  assert.ok(flagged.length > 0, 'review-migration found nothing destructive; the scanner broke');
  // Every flagged statement must be data loss or belong to a documented benign
  // class. Nothing may be silently unclassified.
  const unclassified = flagged.filter((item) => {
    if (findDataLoss([item.statement]).length > 0) return false;
    if (/DROP\s+INDEX/i.test(item.statement)) return false;
    if (/DROP\s+TYPE\s+"[^"]*_old"/i.test(item.statement)) return false;
    if (/SET\s+NOT\s+NULL/i.test(item.statement)) return false;
    return true;
  });
  assert.deepEqual(
    unclassified,
    [],
    'These flagged statements fit no known-safe category. Decide what they are, then ' +
      'either add a pattern to DATA_LOSS_PATTERNS or a class to the documented benign list:\n  ' +
      unclassified.map((item) => `${item.what}: ${item.statement}`).join('\n  '),
  );
});

test('the ratchet detects the exact statement it is meant to stop', () => {
  // A guard that cannot fail is a README with an exit code.
  const samples = [
    'ALTER TABLE "users" DROP COLUMN "legacyToken";',
    'DROP TABLE "old_audit_log";',
    'DROP SCHEMA "tenant_data" CASCADE;',
    'DROP TYPE "legacy_enum" CASCADE;',
    'TRUNCATE "webhook_deliveries";',
    'DELETE FROM "sessions" WHERE "expiresAt" < now();',
    'WITH expired AS (SELECT id FROM sessions) DELETE FROM sessions USING expired WHERE sessions.id = expired.id;',
  ];
  for (const sql of samples) {
    assert.equal(
      findDataLoss(splitStatements(sql)).length,
      1,
      `scanner missed: ${sql}`,
    );
  }
  // And must NOT fire on the benign look-alikes, or it earns a waiver.
  const benign = [
    'DROP INDEX IF EXISTS "webhook_endpoints_companyId_idx";',
    'DROP TYPE "EscalationStage_old";',
    'ALTER TABLE "x" ALTER COLUMN "y" SET NOT NULL;',
  ];
  for (const sql of benign) {
    assert.equal(findDataLoss(splitStatements(sql)).length, 0, `false positive: ${sql}`);
  }
});

test('CI never runs the blanket review — the ratchet is the gate', () => {
  // `migrations:review` exits 1 on this history and always will: it flags the
  // structural statements in BENIGN, and it cannot tell old from new. As a
  // blocking step it is permanently red. Under `continue-on-error` it is no
  // better: the script prints `::error::` and exits 1, so every green run
  // carried two failure annotations (how that wiring was caught, in #673).
  // Noise that never changes teaches people to skip the annotation that matters.
  //
  // Nothing depends on it: this ratchet gates row-destroying SQL, and the CI
  // rehearsal checks each new NOT NULL, unique index and foreign key against
  // real rows. The review remains a local tool.
  const workflow = path.join(BACKEND_ROOT, '..', '.github', 'workflows', 'ci.yml');
  const invocations = readFileSync(workflow, 'utf8')
    .split('\n')
    .map((line, index) => ({ line, number: index + 1 }))
    // Comments may name the script; only executable lines count. Matching every
    // non-comment line also covers the body of a multi-line `run: |` block.
    .filter(({ line }) => !line.trimStart().startsWith('#'))
    .filter(({ line }) => /migrations:review|review-migration\.mjs/.test(line));

  assert.deepEqual(
    invocations,
    [],
    'ci.yml runs the blanket migration review. It is red on this history forever and ' +
      'prints ::error:: even under continue-on-error; destructive-migration-ratchet is ' +
      'the gate. Remove the step:\n  ' +
      invocations.map(({ number, line }) => `ci.yml:${number}: ${line.trim()}`).join('\n  '),
  );
});
