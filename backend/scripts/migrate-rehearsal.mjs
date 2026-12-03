#!/usr/bin/env node
/**
 * Migration rehearsal against a disposable clone of an existing database.
 *
 * A clean disposable database proves a migration is syntactically valid; it does
 * not prove the migration is safe for a database that already holds data. This
 * tool answers the questions that decision actually needs:
 *
 *   1. what does the existing database contain (tables, enums, indexes,
 *      constraints, row estimates)?
 *   2. how does it differ from the migration — missing objects, extra objects,
 *      columns whose type/nullability/default changed?
 *   3. must the migration be applied, or marked as an already-applied baseline
 *      because the database already matches it?
 *   4. are the data-preserving alterations safe — would the unique indexes,
 *      foreign keys or NOT NULL columns the migration expects be rejected by
 *      the rows that actually exist?
 *
 * Read-only by default. `--mode apply` only ever runs on a target that passed
 * the guards below and only when the verdict says applying is the right move.
 *
 * Usage:
 *   node scripts/migrate-rehearsal.mjs --url <clone-url> [--mode inspect|apply]
 *                                     [--migration <path>] [--schema <path>]
 *                                     [--report <file>] [--i-have-a-clone]
 *                                     [--confirm-apply]
 *
 * Exit codes: 0 = rehearsal completed (whatever the verdict), 1 = could not run
 * (guard refused, connection failed, unreadable migration).
 */

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(HERE, '..');

/** Database names this tool will ever touch. */
const DISPOSABLE_SUFFIXES = ['_clone', '_rehearsal', '_test', '_ci', '_ephemeral', '_shadow'];
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1'];

// ─────────────────────────────────────────────────────────────────────────────
// Parsing the migration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Canonical form for a column type, so a migration's `TIMESTAMP(3)` and
 * PostgreSQL's `timestamp without time zone` + precision 3 compare equal.
 */
export function normalizeType(raw) {
  const type = String(raw).trim().replace(/\s+/g, ' ');
  if (type.endsWith('[]')) return `${normalizeType(type.slice(0, -2))}[]`;
  const enumMatch = /^"([^"]+)"$/.exec(type);
  if (enumMatch) return enumMatch[1];

  const upper = type.toUpperCase();
  let match;
  if ((match = /^VARCHAR\((\d+)\)$/.exec(upper))) return `varchar(${match[1]})`;
  if ((match = /^DECIMAL\((\d+),(\d+)\)$/.exec(upper))) return `decimal(${match[1]},${match[2]})`;
  if ((match = /^NUMERIC\((\d+),(\d+)\)$/.exec(upper))) return `decimal(${match[1]},${match[2]})`;
  if ((match = /^TIMESTAMP\((\d)\)$/.exec(upper))) return `timestamp(${match[1]})`;
  if ((match = /^TIMESTAMPTZ\((\d)\)$/.exec(upper))) return `timestamptz(${match[1]})`;
  if (upper === 'TEXT') return 'text';
  if (upper === 'DOUBLE PRECISION') return 'double precision';
  if (upper === 'INTEGER' || upper === 'INT' || upper === 'INT4') return 'integer';
  if (upper === 'BIGINT' || upper === 'INT8') return 'bigint';
  if (upper === 'BOOLEAN' || upper === 'BOOL') return 'boolean';
  if (upper === 'JSONB') return 'jsonb';
  if (upper === 'UUID') return 'uuid';
  if (upper === 'DATE') return 'date';
  return upper.toLowerCase();
}

/** Canonical form for the same type as reported by information_schema. */
/**
 * Normalise `format_type()` output (what pg_catalog hands back) into the same
 * spellings the migration uses. `format_type` is the canonical DDL text, so
 * this needs fewer special cases than information_schema, but PostgreSQL spells
 * timestamps in full and defaults the precision to 6.
 */
export function normalizeFormattedType(formatted) {
  // format_type() schema-qualifies a type that is not on the caller's search path.
  const raw = String(formatted).trim().replace(/\s+/g, ' ').replace(/^public\./, '');
  const arrayMatch = /^(.*)\[\]$/.exec(raw);
  if (arrayMatch) return `${normalizeFormattedType(arrayMatch[1])}[]`;
  let match;
  if ((match = /^timestamp\((\d+)\) without time zone$/.exec(raw))) return `timestamp(${match[1]})`;
  if ((match = /^timestamp\((\d+)\) with time zone$/.exec(raw))) return `timestamptz(${match[1]})`;
  if (raw === 'timestamp without time zone') return 'timestamp(6)';
  if (raw === 'timestamp with time zone') return 'timestamptz(6)';
  if ((match = /^character varying\((\d+)\)$/.exec(raw))) return `varchar(${match[1]})`;
  if (raw === 'character varying') return 'varchar';
  if ((match = /^character\((\d+)\)$/.exec(raw))) return `char(${match[1]})`;
  if ((match = /^numeric\((\d+),(\d+)\)$/.exec(raw))) return `decimal(${match[1]},${match[2]})`;
  return normalizeType(raw);
}

/**
 * Defaults are stored as expressions, so `'PENDING'` comes back as
 * `'PENDING'::"ApprovalStatus"` and `CURRENT_TIMESTAMP` may be wrapped in
 * parentheses. Normalise both sides; a difference that survives this is worth a
 * human look, but harmless spelling differences should not fake a drift.
 */
export function normalizeDefault(raw) {
  if (raw === null || raw === undefined) return null;
  let value = String(raw).trim();
  if (value === '') return null;
  value = value.replace(/::"?[a-zA-Z_][\w ]*"?(\(\d+(,\d+)?\))?(\[\])?/g, '');
  while (/^\(.*\)$/.test(value) && balanced(value)) value = value.slice(1, -1).trim();
  return value
    .replace(/\s+/g, ' ')
    .replace(/^now\(\)$/i, 'current_timestamp')
    .replace(/'([^']*)'/, "'$1'")
    .toLowerCase();
}

function balanced(value) {
  let depth = 0;
  for (const char of value) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    if (depth === 0 && char !== value[value.length - 1]) return false;
  }
  return depth === 0;
}

/**
 * Parse the objects a migration creates. Prisma emits predictable shapes:
 * one-line CREATE TYPE / CREATE INDEX / ALTER TABLE ... FOREIGN KEY, and
 * CREATE TABLE blocks whose columns are one per line.
 */
/**
 * A column definition as Prisma writes it inside a CREATE TABLE body, or the tail of
 * an `ADD COLUMN` clause: `"name" TYPE [NOT NULL] [DEFAULT ...]`.
 */
export function parseColumnDefinition(name, rest) {
  let remainder = rest.trim();
  let columnDefault = null;
  const defaultIndex = remainder.indexOf(' DEFAULT ');
  if (defaultIndex !== -1) {
    columnDefault = normalizeDefault(remainder.slice(defaultIndex + ' DEFAULT '.length));
    remainder = remainder.slice(0, defaultIndex);
  }
  let notNull = false;
  if (/ NOT NULL$/.test(remainder)) {
    notNull = true;
    remainder = remainder.slice(0, -' NOT NULL'.length);
  }
  return { name, type: normalizeType(remainder), notNull, default: columnDefault };
}

const INDEX_STATEMENT =
  /CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?"([^"]+)"\s+ON\s+"([^"]+)"\s*\(([^)]*)\)([^;]*)/gi;

export function parseMigration(sql) {
  const enums = [];
  const tables = [];
  const indexes = [];
  const foreignKeys = [];
  // `ALTER TABLE ... ADD COLUMN` / `ALTER COLUMN ...` statements, applied after the
  // whole file is read so ordering between files in a history cannot matter.
  const alterations = [];

  const lines = sql.split('\n');
  let block = null;

  const flush = () => {
    if (!block) return;
    tables.push({ name: block.name, columns: block.columns, primaryKey: block.primaryKey });
    block = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('--')) continue;

    if (block) {
      if (line.startsWith(')')) {
        flush();
        continue;
      }
      const body = line.replace(/,$/, '');
      const primaryKey = /^CONSTRAINT\s+"[^"]+"\s+PRIMARY KEY\s+\(([^)]*)\)$/i.exec(body);
      if (primaryKey) {
        block.primaryKey = splitColumns(primaryKey[1]);
        continue;
      }
      if (/^CONSTRAINT\s+/i.test(body)) continue;
      const column = /^"([^"]+)"\s+(.+)$/.exec(body);
      if (!column) continue;
      block.columns.push(parseColumnDefinition(column[1], column[2]));
      continue;
    }

    // `ALTER TABLE "t" ADD COLUMN     "c" TYPE ...;` — how Prisma adds a column to a table
    // that already exists, which is the form every delta migration uses. Without this the
    // tool reports the added column as an object the migration does not know about, and a
    // perfectly migrated database verdicts as drift.
    const addColumn = /^ALTER TABLE "([^"]+)" ADD COLUMN\s+"([^"]+)"\s+(.+);$/i.exec(line);
    if (addColumn) {
      const definition = addColumn[3].replace(/;$/, '');
      alterations.push({ table: addColumn[1], definition: parseColumnDefinition(addColumn[2], definition) });
      continue;
    }

    // In-place changes to a column: `SET NOT NULL`, `DROP NOT NULL`, `SET DEFAULT ...`,
    // `DROP DEFAULT` and `TYPE ...`.
    const alterColumn = /^ALTER TABLE "([^"]+)" ALTER COLUMN "([^"]+)" (.+);$/i.exec(line);
    if (alterColumn) {
      const clause = alterColumn[3].trim();
      alterations.push({ table: alterColumn[1], column: alterColumn[2], clause });
      continue;
    }

    // `IF NOT EXISTS` is accepted here, not merely tolerated.
    //
    // Four migrations in this repo use `CREATE TABLE IF NOT EXISTS`, and the
    // stricter pattern silently skipped every one. The consequence was not
    // cosmetic: those four tables were then reported as "objects only in the
    // database", so `identical` could never be true, `decide()` could never
    // return `already-applied`, and a correctly migrated database was always
    // verdicted `drift`. A parser that cannot see a statement the repo actually
    // writes reports the repo as broken.
    const createTable = /^CREATE TABLE (?:IF NOT EXISTS )?"([^"]+)"\s*\($/.exec(line);
    if (createTable) {
      block = { name: createTable[1], columns: [], primaryKey: undefined };
      continue;
    }

    const createEnum = /^CREATE TYPE (?:IF NOT EXISTS )?"([^"]+)" AS ENUM \((.*)\);?$/i.exec(line);
    if (createEnum) {
      enums.push({ name: createEnum[1], values: splitLabels(createEnum[2]) });
      continue;
    }

    // Indexes are NOT matched here. They are extracted from the whole file
    // after this loop — see the note above `INDEX_STATEMENT` for why a
    // line-anchored match cannot work.

    const addForeignKey =
      /^ALTER TABLE "([^"]+)" ADD CONSTRAINT "([^"]+)" FOREIGN KEY \(([^)]*)\) REFERENCES "([^"]+)"\s*\(([^)]*)\)(.*)$/i.exec(
        line,
      );
    if (addForeignKey) {
      foreignKeys.push({
        name: addForeignKey[2],
        table: addForeignKey[1],
        columns: splitColumns(addForeignKey[3]),
        refTable: addForeignKey[4],
        refColumns: splitColumns(addForeignKey[5]),
      });
    }
  }
  flush();

  for (const alteration of alterations) {
    const table = tables.find((candidate) => candidate.name === alteration.table);
    if (!table) continue; // the table is not in this history; nothing to reconcile
    if (alteration.definition) {
      const existing = table.columns.findIndex((column) => column.name === alteration.definition.name);
      if (existing === -1) table.columns.push(alteration.definition);
      else table.columns[existing] = alteration.definition;
      continue;
    }
    const column = table.columns.find((candidate) => candidate.name === alteration.column);
    if (!column) continue;
    const clause = alteration.clause;
    if (/^SET NOT NULL$/i.test(clause)) column.notNull = true;
    else if (/^DROP NOT NULL$/i.test(clause)) column.notNull = false;
    else if (/^SET DEFAULT (.+)$/i.test(clause)) {
      column.default = normalizeDefault(/^SET DEFAULT (.+)$/i.exec(clause)[1]);
    } else if (/^DROP DEFAULT$/i.test(clause)) column.default = null;
    else if (/^TYPE (.+)$/i.test(clause)) {
      column.type = normalizeType(/^TYPE (.+)$/i.exec(clause)[1].replace(/ USING .*$/i, ''));
    }
  }

  // Indexes, read from the whole file rather than line by line. Two shapes
  // defeated the line-anchored match this replaces, and both are the house
  // style for every hand-written index in prisma/migrations:
  //
  //   CREATE UNIQUE INDEX IF NOT EXISTS "x"  - the old regex demanded a quote
  //   immediately after `INDEX`, so `IF NOT EXISTS` made it never match.
  //
  //   The statement wraps onto a second line, so no single line carries the
  //   column list, let alone a WHERE clause.
  //
  // An index this tool cannot see is reported as drift on the next rehearsal,
  // and `indexesOnlyInDb` is one of the things that stops a migration counting
  // as additive - so the failure is not cosmetic.
  //
  // The last group grabs everything up to the next semicolon, which is where a
  // partial index keeps its predicate. It cannot run past the statement
  // because `[^;]*` stops at the first `;`.
  for (const match of sql.matchAll(INDEX_STATEMENT)) {
    const trailing = match[5] ?? '';
    const where = /\bWHERE\s+(.*)$/is.exec(trailing);
    indexes.push({
      name: match[2],
      table: match[3],
      columns: splitColumns(match[4] ?? ''),
      unique: Boolean(match[1]),
      predicate: where ? where[1] : null,
      ...(/\bNULLS\s+NOT\s+DISTINCT\b/i.test(trailing) ? { nullsNotDistinct: true } : {}),
    });
  }

  return { enums, tables, indexes, foreignKeys };

}

function splitColumns(list) {
  return list
    .split(',')
    .map((part) => part.trim().replace(/^"|"$/g, '').replace(/ (ASC|DESC)$/i, ''))
    .filter(Boolean);
}

function splitLabels(list) {
  return [...list.matchAll(/'((?:[^']|'')*)'/g)].map((match) => match[1].replace(/''/g, "'"));
}

// ─────────────────────────────────────────────────────────────────────────────
// Introspection
// ─────────────────────────────────────────────────────────────────────────────

export const QUERIES = {
  // pg_catalog, not information_schema: information_schema only shows objects the
  // connecting role has privileges on, which silently turns a limited role into a
  // bogus "empty database" reading.
  tables: `SELECT c.relname AS table_name
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
            ORDER BY c.relname`,
  columns: `SELECT c.relname AS table_name,
                   a.attname AS column_name,
                   format_type(a.atttypid, a.atttypmod) AS formatted_type,
                   a.attnotnull AS not_null,
                   pg_get_expr(d.adbin, d.adrelid) AS column_default
              FROM pg_attribute a
              JOIN pg_class c ON c.oid = a.attrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
             WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
               AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY c.relname, a.attnum`,
  enums: `SELECT t.typname AS name, e.enumlabel AS label
          FROM pg_type t
          JOIN pg_enum e ON e.enumtypid = t.oid
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE n.nspname = 'public'
          ORDER BY t.typname, e.enumsortorder`,
  indexes: `SELECT i.indexname, i.indexdef
            FROM pg_indexes i
            LEFT JOIN pg_class ic
              ON ic.relname = i.indexname
             AND ic.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = 'public')
            -- Only indexes that BACK a primary key, unique or exclusion constraint are
            -- excluded (they are reported via constraints). A foreign key also sets
            -- conindid, to the REFERENCED unique index; excluding on any constraint hid
            -- those indexes, so the inspector reported real indexes as missing.
            LEFT JOIN pg_constraint con ON con.conindid = ic.oid AND con.contype IN ('p', 'u', 'x')
            WHERE i.schemaname = 'public' AND con.oid IS NULL
            ORDER BY i.indexname`,
  constraints: `SELECT c.conname AS name, c.contype AS type, rel.relname AS table_name,
                       pg_get_constraintdef(c.oid) AS definition
                FROM pg_constraint c
                JOIN pg_class rel ON rel.oid = c.conrelid
                JOIN pg_namespace n ON n.oid = rel.relnamespace
                WHERE n.nspname = 'public' AND c.contype IN ('p', 'f', 'u')
                ORDER BY rel.relname, c.conname`,
  rowEstimates: `SELECT c.relname AS name, c.reltuples AS rows
                   FROM pg_class c
                   JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
                  ORDER BY c.relname`,
  migrationBookkeeping: `SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS present`,
  appliedMigrations: `SELECT migration_name FROM _prisma_migrations ORDER BY started_at`,
};

/** Parse a PostgreSQL index definition into the same shape as the migration's. */
/**
 * Reduce a partial-index predicate to a comparable string.
 *
 * `pg_indexes` does not echo the DDL back verbatim: it renders the stored
 * expression, so `WHERE "status" = 'SUCCESS'` comes out as
 * `WHERE ((status = 'SUCCESS'::text) AND ("externalOrderId" IS NOT NULL))`
 * — casts added, identifiers unquoted, the whole thing re-parenthesised.
 * Compared as written, every partial index in the migration would look like
 * drift against the database that has it.
 *
 * DOCUMENTED LIMIT: parentheses are dropped and parenthesization is therefore
 * not compared. A predicate differing only in redundant brackets is treated as
 * the same predicate, which is the direction we want — a false alarm here
 * blocks a deploy — and it is bought with the theoretical risk of equating
 * `a AND (b OR c)` with `a AND b OR c`. Nothing in this schema writes a
 * predicate mixing AND with OR; if one is ever added, revisit this.
 */
export function normalizePredicate(predicate) {
  if (!predicate) return null;
  return predicate
    .trim()
    .replace(/::\s*[\w"]+(\s*\[\])?/g, '') // explicit casts Postgres renders
    .replace(/"([^"]+)"/g, '$1') // quoted identifiers vs unquoted
    .replace(/[()]/g, ' ')
    .replace(/\s+/g, '')
    .trim();
}

export function parseIndexDef(indexdef) {
  // The column list stops at the FIRST closing bracket; anything after it may
  // include PostgreSQL 15's NULLS NOT DISTINCT option and/or a partial predicate.
  const match =
    /^CREATE (UNIQUE )?INDEX (\S+) ON (?:(\w+)\.)?(\S+) USING (\w+) \((.*?)\)(?:\s+(NULLS NOT DISTINCT))?(?:\s+WHERE\s+(.*))?$/.exec(
      indexdef.trim(),
    );
  if (!match) return undefined;
  return {
    // pg_indexes.indexdef quotes both the index and the table.
    name: match[2].replace(/"/g, ''),
    table: match[4].replace(/"/g, ''),
    unique: Boolean(match[1]),
    method: match[5],
    columns: splitColumns(match[6]),
    ...(match[7] ? { nullsNotDistinct: true } : {}),
    predicate: match[8] ? match[8] : null,
  };
}

/** Parse `FOREIGN KEY ("a") REFERENCES t("b") ON DELETE ...` into the same shape. */
export function parseConstraintDef(definition) {
  const match =
    /^FOREIGN KEY \(([^)]*)\) REFERENCES ([^()]+)\(([^)]*)\)(.*)$/.exec(definition.trim());
  if (!match) return undefined;
  return {
    columns: splitColumns(match[1]),
    refTable: match[2].trim().replace(/"/g, '').replace(/^public\./, ''),
    refColumns: splitColumns(match[3]),
    actions: match[4].trim(),
  };
}

/** `PRIMARY KEY (a, b)` → ['a', 'b']. */
export function parsePrimaryKeyDef(definition) {
  const match = /^PRIMARY KEY \(([^)]*)\)$/.exec(definition.trim());
  return match ? splitColumns(match[1]) : undefined;
}

export async function readInventory(client) {
  const q = async (sql) => (await client.query(sql)).rows;
  const [tables, columns, enums, indexes, constraints, estimates, bookkeeping] = await Promise.all([
    q(QUERIES.tables),
    q(QUERIES.columns),
    q(QUERIES.enums),
    q(QUERIES.indexes),
    q(QUERIES.constraints),
    q(QUERIES.rowEstimates),
    q(QUERIES.migrationBookkeeping),
  ]);

  const estimateByName = new Map(
    estimates.map((row) => [row.name, Number(row.rows) < 0 ? null : Number(row.rows)]),
  );
  const enumMap = new Map();
  for (const row of enums) {
    if (!enumMap.has(row.name)) enumMap.set(row.name, []);
    enumMap.get(row.name).push(row.label);
  }

  let applied = [];
  let bookkeepingReadable = true;
  if (bookkeeping[0]?.present) {
    try {
      applied = await q(QUERIES.appliedMigrations);
    } catch {
      // The role can see that the table exists but cannot read it. Say so,
      // rather than claiming the migration was never applied.
      bookkeepingReadable = false;
    }
  }

  return {
    tables: tables.map((row) => ({
      name: row.table_name,
      rowEstimate: estimateByName.get(row.table_name) ?? null,
      columns: columns
        .filter((column) => column.table_name === row.table_name)
        .map((column) => ({
          name: column.column_name,
          type: normalizeFormattedType(column.formatted_type),
          notNull: column.not_null === true || column.not_null === 't',
          default: normalizeDefault(column.column_default),
        })),
    })),
    enums: [...enumMap.entries()].map(([name, values]) => ({ name, values })),
    indexes: indexes.map((row) => parseIndexDef(row.indexdef)).filter(Boolean),
    foreignKeys: constraints
      .filter((row) => row.type === 'f')
      .map((row) => ({ name: row.name, table: row.table_name, ...parseConstraintDef(row.definition) }))
      .filter((fk) => fk.columns),
    primaryKeys: constraints
      .filter((row) => row.type === 'p')
      .map((row) => ({ table: row.table_name, columns: parsePrimaryKeyDef(row.definition) }))
      .filter((pk) => pk.columns),
    migrationBookkeeping: {
      present: Boolean(bookkeeping[0]?.present),
      readable: bookkeepingReadable,
      applied: applied.map((row) => row.migration_name),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Comparison
// ─────────────────────────────────────────────────────────────────────────────

const key = (table, columns) => `${table}(${columns.join(',')})`;

/**
 * Compare what the migration creates with what the database already has.
 * Everything is reported in both directions: objects only in the migration are
 * work to do, objects only in the database are schema the migration does not
 * know about (and therefore a migration-history question, not a code question).
 */
/**
 * Prisma's own ledger is bookkeeping, not application schema. It exists in any
 * database that `prisma migrate` has touched, and the migration never creates
 * it, so comparing it would make every real clone look drifted.
 */
export const LEDGER_TABLE = '_prisma_migrations';

export function compareInventory(migration, inventory) {
  const isLedger = (name) => name === LEDGER_TABLE;

  const migrationTables = new Map(migration.tables.map((table) => [table.name, table]));
  const dbTables = new Map(
    inventory.tables.filter((table) => !isLedger(table.name)).map((table) => [table.name, table]),
  );

  const tablesOnlyInMigration = [...migrationTables.keys()].filter((name) => !dbTables.has(name));
  const tablesOnlyInDb = [...dbTables.keys()].filter(
    (name) => !migrationTables.has(name) && !isLedger(name),
  );

  const columnsOnlyInMigration = [];
  const columnsOnlyInDb = [];
  const columnTypeDiffs = [];
  const columnNullabilityDiffs = [];
  const columnDefaultDiffs = [];

  for (const [name, table] of migrationTables) {
    const dbTable = dbTables.get(name);
    if (!dbTable) continue;
    const dbColumns = new Map(dbTable.columns.map((column) => [column.name, column]));
    for (const column of table.columns) {
      const dbColumn = dbColumns.get(column.name);
      if (!dbColumn) {
        columnsOnlyInMigration.push({ table: name, column: column.name, type: column.type });
        continue;
      }
      if (dbColumn.type !== column.type) {
        columnTypeDiffs.push({ table: name, column: column.name, db: dbColumn.type, migration: column.type });
      }
      if (dbColumn.notNull !== column.notNull) {
        columnNullabilityDiffs.push({ table: name, column: column.name, db: dbColumn.notNull, migration: column.notNull });
      }
      if ((dbColumn.default ?? null) !== (column.default ?? null)) {
        columnDefaultDiffs.push({
          table: name,
          column: column.name,
          db: dbColumn.default,
          migration: column.default,
        });
      }
    }
    for (const column of dbTable.columns) {
      if (!table.columns.some((candidate) => candidate.name === column.name)) {
        columnsOnlyInDb.push({ table: name, column: column.name, type: column.type });
      }
    }
  }

  const enumNames = (list) => new Map(list.map((entry) => [entry.name, entry]));
  const migrationEnums = enumNames(migration.enums);
  const dbEnums = enumNames(inventory.enums);
  const enumsOnlyInMigration = [...migrationEnums.keys()].filter((name) => !dbEnums.has(name));
  const enumsOnlyInDb = [...dbEnums.keys()].filter((name) => !migrationEnums.has(name));
  const enumValueDiffs = [];
  for (const [name, entry] of migrationEnums) {
    const dbEntry = dbEnums.get(name);
    if (!dbEntry) continue;
    const onlyInDb = dbEntry.values.filter((value) => !entry.values.includes(value));
    const onlyInMigration = entry.values.filter((value) => !dbEntry.values.includes(value));
    if (onlyInDb.length || onlyInMigration.length) {
      enumValueDiffs.push({ name, onlyInDb, onlyInMigration });
    }
  }

  // The predicate is part of an index's identity, not a detail of it. Two
  // partial indexes over the same columns with different predicates are
  // different constraints, and a total index over those columns is different
  // again — keyed on columns alone, all three collapse into one entry and a
  // real difference disappears into the match.
  const indexKey = (index) =>
    `${index.table}(${index.columns.join(',')})${index.unique ? ' unique' : ''}` +
    `${index.nullsNotDistinct ? ' nulls not distinct' : ''}` +
    `${index.predicate ? ` where ${normalizePredicate(index.predicate)}` : ''}`;
  const migrationIndexes = new Map(migration.indexes.map((index) => [indexKey(index), index]));
  const dbIndexes = new Map(
    inventory.indexes.filter((index) => !isLedger(index.table)).map((index) => [indexKey(index), index]),
  );
  const indexesOnlyInMigration = [...migrationIndexes.entries()]
    .filter(([k]) => !dbIndexes.has(k))
    .map(([, index]) => index);
  const indexesOnlyInDb = [...dbIndexes.entries()]
    .filter(([k]) => !migrationIndexes.has(k))
    .map(([, index]) => index);
  const indexNameDiffs = [...migrationIndexes.entries()]
    .filter(([k, index]) => dbIndexes.has(k) && dbIndexes.get(k).name !== index.name)
    .map(([k, index]) => ({ table: index.table, columns: index.columns, migration: index.name, db: dbIndexes.get(k).name }));

  const fkKey = (fk) => `${fk.table}(${fk.columns.join(',')})->${fk.refTable}(${fk.refColumns.join(',')})`;
  const migrationFks = new Map(migration.foreignKeys.map((fk) => [fkKey(fk), fk]));
  const dbFks = new Map(
    inventory.foreignKeys.filter((fk) => !isLedger(fk.table) && !isLedger(fk.refTable)).map((fk) => [fkKey(fk), fk]),
  );
  const foreignKeysOnlyInMigration = [...migrationFks.entries()]
    .filter(([k]) => !dbFks.has(k))
    .map(([, fk]) => fk);
  const foreignKeysOnlyInDb = [...dbFks.entries()]
    .filter(([k]) => !migrationFks.has(k))
    .map(([, fk]) => fk);

  const migrationPkKeys = new Set(
    migration.tables.filter((table) => table.primaryKey).map((table) => key(table.name, table.primaryKey)),
  );
  const dbPkKeys = new Set(
    inventory.primaryKeys.filter((pk) => !isLedger(pk.table)).map((pk) => key(pk.table, pk.columns)),
  );
  const primaryKeysOnlyInMigration = [...migrationPkKeys].filter((k) => !dbPkKeys.has(k));
  const primaryKeysOnlyInDb = [...dbPkKeys].filter((k) => !migrationPkKeys.has(k));

  const identical =
    tablesOnlyInMigration.length === 0 &&
    tablesOnlyInDb.length === 0 &&
    columnsOnlyInMigration.length === 0 &&
    columnsOnlyInDb.length === 0 &&
    columnTypeDiffs.length === 0 &&
    columnNullabilityDiffs.length === 0 &&
    columnDefaultDiffs.length === 0 &&
    enumsOnlyInMigration.length === 0 &&
    enumsOnlyInDb.length === 0 &&
    enumValueDiffs.length === 0 &&
    indexesOnlyInMigration.length === 0 &&
    indexesOnlyInDb.length === 0 &&
    foreignKeysOnlyInMigration.length === 0 &&
    foreignKeysOnlyInDb.length === 0 &&
    primaryKeysOnlyInMigration.length === 0 &&
    primaryKeysOnlyInDb.length === 0;

  return {
    identical,
    tablesOnlyInMigration,
    tablesOnlyInDb,
    columnsOnlyInMigration,
    columnsOnlyInDb,
    columnTypeDiffs,
    columnNullabilityDiffs,
    columnDefaultDiffs,
    enumsOnlyInMigration,
    enumsOnlyInDb,
    enumValueDiffs,
    indexesOnlyInMigration,
    indexesOnlyInDb,
    indexNameDiffs,
    foreignKeysOnlyInMigration,
    foreignKeysOnlyInDb,
    primaryKeysOnlyInMigration,
    primaryKeysOnlyInDb,
  };
}

/** Turn a comparison into the decision the merge gate asks for. */
export function decide(migration, inventory, comparison) {
  const hasObjects = inventory.tables.length > 0 || inventory.enums.length > 0;
  const appliedName = `${path.basename(path.dirname(migration.path))}`;

  if (!hasObjects) {
    return {
      verdict: 'clean',
      summary: 'The target is empty: apply the migration normally.',
      commands: [`npx prisma migrate deploy`],
    };
  }

  // The history may hold several migrations (the whole set is what has to match the
  // datamodel), so a set is recorded only when every one of its names is in the ledger.
  // `appliedNames` is absent when decide() is called with a single-migration object.
  const appliedNames = migration.appliedNames ?? [appliedName];
  const recorded = appliedNames.every((name) => inventory.migrationBookkeeping.applied.includes(name));
  const isSet = appliedNames.length > 1;

  if (comparison.identical && recorded) {
    return {
      verdict: 'already-applied',
      summary: isSet
        ? `_prisma_migrations already records all ${appliedNames.length} migrations, and the ` +
          'database matches them.'
        : `_prisma_migrations already records ${appliedName}, and the database matches it.`,
      commands: [`npx prisma migrate status`],
    };
  }

  const ledgerUnknown =
    inventory.migrationBookkeeping.present && inventory.migrationBookkeeping.readable === false
      ? ' Note: `_prisma_migrations` exists but this role cannot read it, so whether the ' +
        'migration is already recorded is unknown — check that before resolving.'
      : '';

  if (comparison.identical) {
    return {
      verdict: 'baseline',
      summary:
        `The database already matches ${isSet ? 'the whole history' : 'the migration'} exactly ` +
        '(typical of an environment that was maintained with `prisma db push`). Applying the SQL ' +
        'would fail on existing objects; record the migration(s) as applied instead, then deploy ' +
        'onward.' +
        // A rehearsal clone can reach `identical` for a completely different and
        // innocent reason: it was brought to the released state and the migrations
        // under review changed nothing structural (an index swap, a data-only
        // migration). `migrate resolve --applied` would then be actively wrong —
        // it would mark unreleased migrations as released. Name that possibility
        // rather than letting the operator follow the commands into a bad state.
        ' NOTE: if you are rehearsing against a clone, `identical` can also mean the ' +
        'migrations under review change nothing structural. Do NOT run `migrate resolve ' +
        '--applied` in that case — it records unreleased migrations as released. Confirm ' +
        'why the histories match before acting on these commands.' +
        ledgerUnknown,
      commands: [
        ...appliedNames.map((name) => `npx prisma migrate resolve --applied ${name}`),
        `npx prisma migrate deploy`,
      ],
    };
  }

  // "Additive" means: the database is behind, but holds nothing the migration
  // does not know about, and nothing differs in place. Anything that the
  // migration would have to undo or rewrite needs a human decision.
  const additive =
    comparison.tablesOnlyInDb.length === 0 &&
    comparison.columnsOnlyInDb.length === 0 &&
    comparison.enumsOnlyInDb.length === 0 &&
    comparison.indexesOnlyInDb.length === 0 &&
    comparison.foreignKeysOnlyInDb.length === 0 &&
    comparison.primaryKeysOnlyInDb.length === 0 &&
    comparison.columnTypeDiffs.length === 0 &&
    comparison.columnNullabilityDiffs.length === 0 &&
    comparison.columnDefaultDiffs.length === 0 &&
    comparison.enumValueDiffs.length === 0 &&
    comparison.indexNameDiffs.length === 0;

  return {
    verdict: 'drift',
    additive,
    summary: recorded
      ? `_prisma_migrations records ${isSet ? `all ${appliedNames.length} migrations` : appliedName}, ` +
        'but the database does not match them: the ' +
        'ledger and the schema disagree. Investigate before resolving anything — a migration ' +
        'must never be marked applied on a database it did not build.'
      : additive
        ? 'The database is behind the history but has no objects the history does not know ' +
          'about. This is the additive case: baseline-resolve the migration(s) the database ' +
          'already matches, then let `prisma migrate deploy` add the missing objects.'
        : 'The database and the migration disagree in both directions (or in type/nullability): ' +
          'this needs a reviewed delta plan before anything is applied.' +
          ledgerUnknown,
    commands: isSet
      ? [
          `npx prisma migrate resolve --applied ${appliedNames[0]}`,
          `npx prisma migrate deploy`,
        ]
      : [
          `npx prisma migrate resolve --applied ${appliedName}`,
          `npx prisma migrate diff --from-migrations ./prisma/migrations --to-schema-datamodel ./prisma/schema.prisma --script > delta.sql`,
          `# review delta.sql, commit it as a new migration, then: npx prisma migrate deploy`,
        ],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Data-level safety checks
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Can the indexes, foreign keys and NOT NULL columns the migration expects be
 * added to the rows that exist? Each check returns a finding only when there is
 * something to fix, so "no findings" means "safe to add".
 */
export async function safetyChecks(client, migration, comparison, inventory) {
  const findings = [];
  const quote = (identifier) => `"${String(identifier).replace(/"/g, '""')}"`;
  const count = async (sql) => {
    const value = (await client.query(sql)).rows[0]?.count;
    if (value === undefined || value === null) throw new Error('count query returned no value');
    return BigInt(value);
  };

  // A constraint can only be endangered by data that exists. If the target
  // does not hold the table yet, the migration creates it (empty) and there is
  // nothing to check — otherwise every CREATE TABLE in the migration would
  // produce a wall of "relation does not exist".
  const dbTables = new Set(inventory.tables.map((table) => table.name));
  const uncheckable = [];
  const unknown = (finding) => {
    if (uncheckable.length < 15) uncheckable.push(finding);
  };
  const emptyFixture = (kind, target) =>
    unknown({
      severity: 'unknown',
      kind,
      target,
      detail:
        'the rehearsal fixture has no applicable row for this constraint; the check would be vacuous. ' +
        'Seed a representative row before treating this migration as verified.',
    });

  // Unique indexes the migration expects that the database does not have yet.
  for (const index of comparison.indexesOnlyInMigration) {
    if (!index.unique || !dbTables.has(index.table)) continue;
    const columns = index.columns.map(quote).join(', ');
    // PostgreSQL's ordinary UNIQUE semantics allow multiple NULLs. A partial
    // unique index constrains only rows satisfying its predicate. The previous
    // check ignored both facts, so it could report duplicates the real index
    // would accept. Include precisely the rows PostgreSQL will index.
    const predicates = [];
    if (index.predicate) predicates.push(`(${index.predicate})`);
    if (!index.nullsNotDistinct) {
      predicates.push(...index.columns.map((column) => `${quote(column)} IS NOT NULL`));
    }
    const where = predicates.length ? ` WHERE ${predicates.join(' AND ')}` : '';
    const target = `${index.table}(${index.columns.join(',')})`;
    try {
      const applicable = await count(
        `SELECT COUNT(*)::text AS count FROM public.${quote(index.table)}${where}`,
      );
      if (applicable === 0n) {
        emptyFixture('unique-index', target);
        continue;
      }
      const duplicates = await count(`SELECT COALESCE(SUM(duplicates), 0)::text AS count FROM (
                   SELECT COUNT(*) AS duplicates FROM public.${quote(index.table)}${where}
                   GROUP BY ${columns} HAVING COUNT(*) > 1
                 ) grouped`);
      if (duplicates > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'unique-index',
          target,
          detail: `${duplicates} row(s) share a key with another row — CREATE UNIQUE INDEX "${index.name}" would fail. Resolve the duplicates first.`,
          sql: `SELECT COUNT(*) FROM public.${quote(index.table)}${where} GROUP BY ${columns} HAVING COUNT(*) > 1`,
        });
      }
    } catch (error) {
      unknown({
        severity: 'unknown',
        kind: 'unique-index',
        target,
        detail: `could not check duplicate keys: ${error.message}`,
      });
    }
  }

  // Foreign keys the migration expects that are not enforced yet. PostgreSQL's
  // default MATCH SIMPLE skips any composite key containing NULL, so count and
  // check only tuples with every child column present.
  for (const fk of comparison.foreignKeysOnlyInMigration) {
    if (!dbTables.has(fk.table)) continue;
    const childTable = quote(fk.table);
    const refTable = quote(fk.refTable);
    const childColumns = fk.columns.map((column) => `child.${quote(column)}`);
    const matchable = childColumns.map((column) => `${column} IS NOT NULL`).join(' AND ');
    const target = `${fk.table}(${fk.columns.join(',')}) → ${fk.refTable}`;
    let present;
    try {
      present = await count(
        `SELECT COUNT(*)::text AS count FROM public.${childTable} child WHERE ${matchable}`,
      );
    } catch (error) {
      unknown({
        severity: 'unknown',
        kind: 'foreign-key',
        target,
        detail: `could not count non-NULL foreign-key fixture rows: ${error.message}`,
      });
      continue;
    }
    if (present === 0n) {
      emptyFixture('foreign-key', target);
      continue;
    }

    if (!dbTables.has(fk.refTable)) {
      // The parent is created empty by the migration, so every existing row
      // with a complete key is guaranteed to be an orphan.
      findings.push({
        severity: 'blocking',
        kind: 'foreign-key',
        target,
        detail:
          `${present} row(s) carry a complete key in ${fk.columns.map(quote).join(', ')} but ` +
          `\`${fk.refTable}\` does not exist yet. The migration creates it empty, so adding "${fk.name}" would fail.`,
        sql: `SELECT COUNT(*) FROM public.${childTable} child WHERE ${matchable}`,
      });
      continue;
    }

    const pairs = fk.columns
      .map((column, position) => `child.${quote(column)} = parent.${quote(fk.refColumns[position])}`)
      .join(' AND ');
    const sql = `SELECT COUNT(*)::text AS count FROM public.${childTable} child
                 LEFT JOIN public.${refTable} parent ON ${pairs}
                 WHERE ${matchable} AND parent.${quote(fk.refColumns[0])} IS NULL`;
    try {
      const orphans = await count(sql);
      if (orphans > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'foreign-key',
          target,
          detail: `${orphans} row(s) reference a parent that does not exist — adding "${fk.name}" would fail.`,
          sql,
        });
      }
    } catch (error) {
      unknown({
        severity: 'unknown',
        kind: 'foreign-key',
        target,
        detail: `could not check orphan rows: ${error.message}`,
      });
    }
  }

  // Columns the migration wants NOT NULL that are currently nullable.
  for (const diff of comparison.columnNullabilityDiffs) {
    if (diff.migration !== true || !dbTables.has(diff.table)) continue;
    const table = quote(diff.table);
    const column = quote(diff.column);
    const target = `${diff.table}."${diff.column}"`;
    try {
      const result = (await client.query(
        `SELECT COUNT(*)::text AS total,
                COUNT(*) FILTER (WHERE ${column} IS NULL)::text AS nulls
           FROM public.${table}`,
      )).rows[0];
      if (!result?.total || result.nulls === undefined) {
        throw new Error('count query returned no value');
      }
      const total = BigInt(result.total);
      const nulls = BigInt(result.nulls);
      if (total === 0n) {
        emptyFixture('not-null', target);
      } else if (nulls > 0n) {
        findings.push({
          severity: 'blocking',
          kind: 'not-null',
          target,
          detail: `${nulls} row(s) are NULL — setting NOT NULL would fail without a backfill.`,
          sql: `SELECT COUNT(*) FROM public.${table} WHERE ${column} IS NULL`,
        });
      }
    } catch (error) {
      unknown({
        severity: 'unknown',
        kind: 'not-null',
        target,
        detail: `could not count fixture rows: ${error.message}`,
      });
    }
  }

  findings.push(...uncheckable);
  return findings;
}

// ─────────────────────────────────────────────────────────────────────────────
// Reporting
// ─────────────────────────────────────────────────────────────────────────────

/** Render a list, but never let one section bury the report body. */
const capped = (items, render, cap = 30) => {
  if (!items.length) return '- none';
  const shown = items.slice(0, cap).map((item) => `- ${render(item)}`);
  if (items.length > cap) shown.push(`- …and ${items.length - cap} more`);
  return shown.join('\n');
};

/** Render several related lists as one block, collapsing to a single "- none". */
const group = (specs) => {
  const body = specs
    .map(({ items, render, cap }) => (items.length ? capped(items, render, cap) : ''))
    .filter(Boolean)
    .join('\n');
  return body || '- none';
};

/**
 * Whether `--mode apply` may proceed, and if not, why.
 *
 * Applying is only ever a rehearsal on a disposable clone, but it still refuses
 * two things beyond a non-`clean` verdict: a `blocking` finding, which means the
 * SQL would fail, and an `unknown` finding, which means the check never ran.
 * Unverified is not the same as safe — see the runbook's decision rules.
 */
export function gateFindings(findings = []) {
  const blocking = findings.filter((finding) => finding.severity === 'blocking');
  const unverifiable = findings.filter((finding) => finding.severity !== 'blocking');
  return {
    blocking,
    unverifiable,
    fails: blocking.length > 0 || unverifiable.length > 0,
  };
}

export function applyRefusal({ verdict, findings = [] }) {
  if (verdict !== 'clean') return `the verdict is "${verdict}"`;
  const blocking = findings.filter((finding) => finding.severity === 'blocking');
  if (blocking.length > 0) {
    return `${blocking.length} blocking finding(s) must be resolved first`;
  }
  const unverifiable = findings.filter((finding) => finding.severity !== 'blocking');
  if (unverifiable.length > 0) {
    return (
      `${unverifiable.length} finding(s) could not be verified — resolve or explain them ` +
      'before applying'
    );
  }
  return null;
}

export function renderReport({
  target,
  migrationPath,
  migrationNames,
  inventory,
  comparison,
  decision,
  findings,
  mode,
}) {
  const { host, database } = target ?? describeTarget('');
  const emptyTarget = inventory.tables.length === 0 && inventory.enums.length === 0;
  const blocking = findings.filter((finding) => finding.severity === 'blocking');
  const unverifiable = findings.filter((finding) => finding.severity !== 'blocking');

  const onlyInMigration = emptyTarget
    ? `The target holds no tables and no enums: the migration creates all ${comparison.tablesOnlyInMigration.length} tables and ${comparison.enumsOnlyInMigration.length} enums from scratch.`
    : group([
        { items: comparison.tablesOnlyInMigration, render: (name) => `table \`${name}\`` },
        { items: comparison.enumsOnlyInMigration, render: (name) => `enum \`${name}\`` },
        {
          items: comparison.columnsOnlyInMigration,
          render: (c) => `column \`${c.table}."${c.column}"\` (${c.type})`,
        },
        {
          items: comparison.indexesOnlyInMigration,
          render: (i) => `${i.unique ? 'unique ' : ''}index on \`${i.table}(${i.columns.join(', ')})\``,
        },
        {
          items: comparison.foreignKeysOnlyInMigration,
          render: (fk) => `foreign key \`${fk.table}(${fk.columns.join(', ')})\` → \`${fk.refTable}\``,
        },
        { items: comparison.primaryKeysOnlyInMigration, render: (k) => `primary key \`${k}\`` },
      ]);

  return `# Migration rehearsal report

- Target: \`${host}/${database}\` (disposable clone)
- Migration${Array.isArray(migrationNames) && migrationNames.length > 1 ? ' history' : ''}: \`${path.relative(BACKEND_ROOT, migrationPath)}\`${
    Array.isArray(migrationNames) && migrationNames.length > 1
      ? ` — applied in order: ${migrationNames.map((name) => `\`${name}\``).join(', ')}`
      : ''
  }
- Mode: ${mode}
- Tables in target: ${inventory.tables.length}; enums: ${inventory.enums.length}; indexes: ${inventory.indexes.length}; foreign keys: ${inventory.foreignKeys.length}

## Verdict: ${decision.verdict}

${decision.summary}

${decision.commands.map((command) => `    ${command}`).join('\n')}

## Inventory

${capped(
  inventory.tables.slice().sort((a, b) => (b.rowEstimate ?? 0) - (a.rowEstimate ?? 0)),
  (table) => `\`${table.name}\` — ~${table.rowEstimate ?? '?'} rows, ${table.columns.length} columns`,
  25,
)}

## Differences from the migration

### Objects only in the migration (work to do)

${onlyInMigration}

### Objects only in the database (not in the migration)

${group([
  { items: comparison.tablesOnlyInDb, render: (name) => `table \`${name}\`` },
  { items: comparison.enumsOnlyInDb, render: (name) => `enum \`${name}\`` },
  { items: comparison.columnsOnlyInDb, render: (c) => `column \`${c.table}."${c.column}"\` (${c.type})` },
  {
    items: comparison.indexesOnlyInDb,
    render: (i) => `${i.unique ? 'unique ' : ''}index \`${i.name}\` on \`${i.table}(${i.columns.join(', ')})\``,
  },
  { items: comparison.foreignKeysOnlyInDb, render: (fk) => `foreign key \`${fk.name}\` on \`${fk.table}\`` },
  { items: comparison.primaryKeysOnlyInDb, render: (k) => `primary key \`${k}\`` },
])}

### Changed in place (needs a data-preserving alteration)

${group([
  { items: comparison.columnTypeDiffs, render: (d) => `\`${d.table}."${d.column}"\`: ${d.db} → ${d.migration}` },
  {
    items: comparison.columnNullabilityDiffs,
    render: (d) => `\`${d.table}."${d.column}"\`: ${d.db ? 'NOT NULL' : 'NULL'} → ${d.migration ? 'NOT NULL' : 'NULL'}`,
  },
  {
    items: comparison.columnDefaultDiffs,
    render: (d) => `\`${d.table}."${d.column}"\`: default ${d.db ?? '(none)'} → ${d.migration ?? '(none)'}`,
  },
  {
    items: comparison.enumValueDiffs,
    render: (d) =>
      `enum \`${d.name}\`: only in database ${JSON.stringify(d.onlyInDb)}, only in migration ${JSON.stringify(d.onlyInMigration)}`,
  },
  {
    items: comparison.indexNameDiffs,
    render: (d) =>
      `index on \`${d.table}(${d.columns.join(', ')})\`: named \`${d.db}\` but the migration calls it \`${d.migration}\``,
  },
])}

## Can the constraints be added to the existing rows?

### Blocking findings

${blocking.length === 0 ? 'None: no existing row contradicts a unique index, foreign key or NOT NULL column the migration wants to add.' : capped(blocking, (f) => `**${f.kind}** \`${f.target}\` — ${f.detail}`)}

### Could not be verified

${unverifiable.length === 0 ? 'None: every check ran against the target.' : capped(unverifiable, (f) => `**${f.kind}** \`${f.target}\` — ${f.detail}`)}
`;
}

/**
 * Read host and database from a connection string with the WHATWG URL parser, not a
 * regex. A regex mistook `localhost` in `postgresql://localhost/db` (no userinfo) for
 * userinfo and reported the host as "unknown". Credentials are never returned.
 */
export function describeTarget(url) {
  let parsed;
  try {
    // Drop userinfo before parsing: WHATWG rejects `postgres:@/db` (empty host with
    // an empty password), and the credentials have no business in this object.
    parsed = new URL(url.replace(/^(postgres(?:ql)?:\/\/)[^/?]*@/, '$1'));
  } catch {
    return { host: 'unknown', database: 'unknown' };
  }
  let database = 'unknown';
  try {
    database = decodeURIComponent(parsed.pathname.replace(/^\//, '')) || 'unknown';
  } catch {
    database = 'unknown';
  }
  // `?host=` names a unix-socket directory or a host and takes precedence, as libpq does.
  const override = parsed.searchParams.get('host');
  const endpoint = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  return { host: override || endpoint || '', database };
}

/** The bare host of a `describeTarget` host string: strips brackets and a port. */
export function hostnameOf(host) {
  if (host.startsWith('[')) return host.slice(1, host.indexOf(']'));
  // A single colon means host:port. Several colons mean a bare IPv6 literal.
  return host.split(':').length === 2 ? host.split(':')[0] : host;
}

/** Refuse anything that is not unmistakably a disposable clone. */
export function assertDisposableTarget(url, { allowRemote = false } = {}) {
  const { host, database } = describeTarget(url);
  if (!database || database === 'unknown') {
    throw new Error('Could not read the database name from the connection string.');
  }
  if (/prod/i.test(database) || /prod/i.test(host)) {
    throw new Error(`Refusing to rehearse against "${host}/${database}": it names production.`);
  }
  if (!DISPOSABLE_SUFFIXES.some((suffix) => database.toLowerCase().endsWith(suffix))) {
    throw new Error(
      `Refusing to rehearse against "${database}": the name must end in one of ${DISPOSABLE_SUFFIXES.join(', ')} ` +
        'so it is unmistakably a disposable clone.',
    );
  }
  const hostname = hostnameOf(host);
  const local = host === '' || host.startsWith('/') || LOCAL_HOSTS.includes(hostname) || hostname.endsWith('.local');
  if (!local && !allowRemote) {
    throw new Error(
      `Refusing to run against non-local host "${host}" without --i-have-a-clone. ` +
        'The target must be a disposable clone created for this rehearsal.',
    );
  }
  return { host, database, local };
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────

function argOf(argv, flag, fallback) {
  const index = argv.indexOf(flag);
  return index === -1 ? fallback : argv[index + 1];
}

/**
 * Every migration file in the history, in the order Prisma applies them. The history as
 * a whole is what has to reconstruct `prisma/schema.prisma`, so the rehearsal defaults to
 * the set rather than to the last file: a two-migration history (baseline + delta) is only
 * meaningful compared as a set.
 */
export function migrationSetPaths(migrationsDir = path.join(BACKEND_ROOT, 'prisma', 'migrations')) {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  return dirs
    .map((name) => path.join(migrationsDir, name, 'migration.sql'))
    .filter((file) => existsSync(file));
}

export function latestMigrationPath(migrationsDir = path.join(BACKEND_ROOT, 'prisma', 'migrations')) {
  const dirs = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  if (dirs.length === 0) throw new Error(`No migrations in ${migrationsDir}.`);
  return path.join(migrationsDir, dirs[dirs.length - 1], 'migration.sql');
}

async function main(argv) {
  const url = argOf(argv, '--url', process.env.REHEARSAL_DATABASE_URL);
  const mode = argOf(argv, '--mode', 'inspect');
  const allowRemote = argv.includes('--i-have-a-clone') || process.env.REHEARSAL_ALLOW_REMOTE === '1';
  const confirmApply = argv.includes('--confirm-apply');
  // `inspect` is a report, not a gate: it exits 0 whatever the verdict, on the
  // reasonable grounds that "the rehearsal ran" and "the migration is safe" are
  // different questions. A CI job needs the second one, so make it askable.
  // `unknown` counts as failing here for the same reason `applyRefusal` treats it
  // that way — unverified is not the same as safe.
  const failOnBlocking = argv.includes('--fail-on-blocking');
  const reportPath = argOf(argv, '--report', 'rehearsal-report.md');

  const wantsHelp = argv.includes('--help') || argv.includes('-h');
  if (!url || wantsHelp) {
    console.error(
      [
        'Rehearse the committed migration against a disposable clone of an existing database.',
        '',
        'Usage: node scripts/migrate-rehearsal.mjs --url <clone-url> [options]',
        '',
        'Options:',
        '  --url <clone-url>     Connection string of the disposable clone (or REHEARSAL_DATABASE_URL).',
        '  --mode <mode>         inspect (default, read-only) | apply (writes, and only on a clean, fully checked clone).',
        '  --migration <path>    Rehearse one migration file instead of the whole history',
        '                        (default: every migration under prisma/migrations, applied in order).',
        '  --report <file>       Where to write the markdown report (default: rehearsal-report.md).',
        '  --i-have-a-clone      Required for non-local hosts; acknowledges the target is disposable.',
        '  --confirm-apply       Required together with --mode apply.',
        '  --fail-on-blocking    Inspect only, but exit 1 if any finding is blocking or',
        '                        unverifiable, so the tool can gate CI. Without it,',
        '                        inspect always exits 0 because "I ran and looked" is not',
        '                        the same question as "is this safe".',
        '  --help                This text.',
        '',
        'Refuses any database whose name does not end in _clone, _rehearsal, _test, _ci, _ephemeral',
        'or _shadow, and any name or host containing "prod". Read the runbook first:',
        'docs/MIGRATION-REHEARSAL-RUNBOOK-2026-09-26.md',
      ].join('\n'),
    );
    return wantsHelp ? 0 : 1;
  }
  if (!['inspect', 'apply'].includes(mode)) {
    console.error(`Unknown --mode "${mode}" (expected inspect or apply).`);
    return 1;
  }
  if (mode === 'apply' && !confirmApply) {
    console.error('--mode apply also needs --confirm-apply: it writes to the clone.');
    return 1;
  }

  let target;
  try {
    target = assertDisposableTarget(url, { allowRemote });
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 1;
  }

  // Default to the whole history: `prisma migrate deploy` applies the set in order, so the
  // set is what has to reconstruct the datamodel and what a clone must be compared against.
  // `--migration <path>` still rehearses a single file (the pre-baseline workflow).
  const migrationFlag = argOf(argv, '--migration');
  const migrationsDir = path.join(BACKEND_ROOT, 'prisma', 'migrations');
  let migrationPath;
  let migrationNames;
  let migrationSql;

  if (migrationFlag) {
    migrationPath = path.resolve(BACKEND_ROOT, migrationFlag);
    if (!existsSync(migrationPath)) {
      console.error(`::error::No migration to rehearse at ${migrationPath}`);
      return 1;
    }
    migrationNames = [path.basename(path.dirname(migrationPath))];
    migrationSql = readFileSync(migrationPath, 'utf8');
  } else {
    const paths = migrationSetPaths(migrationsDir);
    if (paths.length === 0) {
      console.error(`::error::No migrations to rehearse under ${migrationsDir}`);
      return 1;
    }
    migrationPath = migrationsDir;
    migrationNames = paths.map((file) => path.basename(path.dirname(file)));
    migrationSql = paths.map((file) => readFileSync(file, 'utf8')).join('\n\n');
  }

  const migration = {
    ...parseMigration(migrationSql),
    path: migrationPath,
    appliedNames: migrationNames,
  };

  // `pg` is CommonJS: `import('pg')` exposes the module as `default` on some
  // Node versions and as named exports on others. Accept either shape.
  const pg = await import('pg');
  const Client = pg.Client ?? pg.default?.Client;
  if (typeof Client !== 'function') {
    console.error('::error::The `pg` package is not installed or does not export Client');
    return 1;
  }
  const client = new Client({ connectionString: url, connectionTimeoutMillis: 15000 });
  await client.connect();

  try {
    const inventory = await readInventory(client);
    const comparison = compareInventory(migration, inventory);
    const decision = decide(migration, inventory, comparison);
    const findings = await safetyChecks(client, migration, comparison, inventory);

    const report = renderReport({
      target,
      migrationPath,
      migrationNames,
      inventory,
      comparison,
      decision,
      findings,
      mode,
    });
    writeFileSync(reportPath, report);
    console.log(report);

    if (failOnBlocking) {
      // Evaluated after the report is written and printed, so the reason is on
      // screen before the exit code.
      const { blocking, unverifiable, fails } = gateFindings(findings);
      if (fails) {
        console.error(
          `::error::Migration rehearsal is not clean: ${blocking.length} blocking, ` +
            `${unverifiable.length} unverifiable finding(s). See ${reportPath}.`,
        );
        return 1;
      }
      // The verdict is NOT failed on here, and that is deliberate.
      //
      // `drift` is the EXPECTED verdict for the rehearsal this exists to serve: a
      // clone is deliberately brought to the *released* state, so by definition it
      // does not yet match the migrations under review. Failing on `drift` would
      // fail every legitimate rehearsal. `already-applied` and `baseline` are
      // equally legitimate answers about a particular clone.
      //
      // What decides safety is the FINDINGS — duplicate keys against a new unique
      // index, orphans against a new foreign key, NULLs against a new NOT NULL —
      // and those are computed above whether or not the schemas differ. So the
      // verdict is reported, and only unverifiable/blocking findings fail the run.
      console.log(`Rehearsal verdict: ${decision.verdict} — ${decision.summary}`);
    }

    if (mode === 'apply') {
      const refusal = applyRefusal({ verdict: decision.verdict, findings });
      if (refusal) {
        console.error(
          `::error::Not applying: ${refusal}.` +
            (decision.verdict === 'clean' ? '' : ` ${decision.summary}`),
        );
        return 1;
      }
      console.log('Applying the migration to the clone…');
      await client.query('BEGIN');
      try {
        await client.query(migrationSql);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      const after = await readInventory(client);
      const afterComparison = compareInventory(migration, after);
      console.log(
        afterComparison.identical
          ? 'Post-apply check: the clone now matches the migration exactly.'
          : 'Post-apply check: differences remain — see the report.',
      );
    }
  } finally {
    await client.end();
  }

  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(`::error::${error.message}`);
      process.exit(1);
    });
}
