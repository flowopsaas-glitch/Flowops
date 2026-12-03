/**
 * Unit tests for the migration rehearsal tool.
 *
 * The database-facing behaviour is exercised separately by running the tool
 * against real clones (see docs/MIGRATION-REHEARSAL-RUNBOOK-2026-09-26.md);
 * these tests pin the parsing, comparison and decision logic it depends on.
 *
 * Run with: npm run migrations:test (or node --test scripts/migrate-rehearsal.test.mjs)
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

import {
  applyRefusal,
  assertDisposableTarget,
  compareInventory,
  decide,
  describeTarget,
  normalizeDefault,
  normalizeFormattedType,
  normalizeType,
  parseColumnDefinition,
  QUERIES,
  parseConstraintDef,
  parseIndexDef,
  normalizePredicate,
  parseMigration,
  parsePrimaryKeyDef,
  gateFindings,
  renderReport,
  safetyChecks,
} from './migrate-rehearsal.mjs';
import { parseVerdict } from './rehearse-migrations-in-ci.mjs';

const MIGRATION_SQL = `
-- CreateEnum
CREATE TYPE "Status" AS ENUM ('DRAFT', 'APPROVED');

-- CreateTable
CREATE TABLE "Widget" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "Status" NOT NULL DEFAULT 'DRAFT',
    "quantity" INTEGER NOT NULL DEFAULT 0,
    "tags" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "parentId" TEXT,

    CONSTRAINT "Widget_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Widget_name_key" ON "Widget"("name");

-- CreateIndex
CREATE INDEX "Widget_parentId_idx" ON "Widget"("parentId");

-- AddForeignKey
ALTER TABLE "Widget" ADD CONSTRAINT "Widget_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Widget"("id") ON DELETE CASCADE ON UPDATE CASCADE;
`;

const EMPTY_INVENTORY = {
  tables: [],
  enums: [],
  indexes: [],
  foreignKeys: [],
  primaryKeys: [],
  migrationBookkeeping: { present: false, applied: [] },
};

test('normalises migration types to the PostgreSQL spellings', () => {
  assert.equal(normalizeType('TEXT'), 'text');
  assert.equal(normalizeType('TIMESTAMP(3)'), 'timestamp(3)');
  assert.equal(normalizeType('DOUBLE PRECISION'), 'double precision');
  assert.equal(normalizeType('VARCHAR(255)'), 'varchar(255)');
  assert.equal(normalizeType('DECIMAL(10,2)'), 'decimal(10,2)');
  assert.equal(normalizeType('"Status"'), 'Status');
  assert.equal(normalizeType('TEXT[]'), 'text[]');
  assert.equal(normalizeType('"Status"[]'), 'Status[]');
});

test('normalises pg_catalog format_type output to the migration spellings', () => {
  assert.equal(normalizeFormattedType('text'), 'text');
  assert.equal(normalizeFormattedType('timestamp(3) without time zone'), 'timestamp(3)');
  assert.equal(normalizeFormattedType('timestamp(3) with time zone'), 'timestamptz(3)');
  assert.equal(normalizeFormattedType('timestamp without time zone'), 'timestamp(6)');
  assert.equal(normalizeFormattedType('character varying(255)'), 'varchar(255)');
  assert.equal(normalizeFormattedType('numeric(10,2)'), 'decimal(10,2)');
  assert.equal(normalizeFormattedType('text[]'), 'text[]');
  assert.equal(normalizeFormattedType('integer'), 'integer');
  assert.equal(normalizeFormattedType('double precision'), 'double precision');
  assert.equal(normalizeFormattedType('boolean'), 'boolean');
  assert.equal(normalizeFormattedType('jsonb'), 'jsonb');
  // format_type() quotes and may schema-qualify enum types.
  assert.equal(normalizeFormattedType('"Status"'), 'Status');
  assert.equal(normalizeFormattedType('"Status"[]'), 'Status[]');
  assert.equal(normalizeFormattedType('public."Status"'), 'Status');
});

test('normalises defaults so casts and parentheses do not fake a drift', () => {
  // Literal case is data and is preserved; lowercasing it hid real drift.
  assert.equal(normalizeDefault(`'DRAFT'::"Status"`), `'DRAFT'`);
  assert.equal(normalizeDefault(`'DRAFT'::text`), `'DRAFT'`);
  assert.equal(normalizeDefault('CURRENT_TIMESTAMP'), 'current_timestamp');
  assert.equal(normalizeDefault('(now())'), 'current_timestamp');
  assert.equal(normalizeDefault('0'), '0');
  assert.equal(normalizeDefault('false'), 'false');
  assert.equal(normalizeDefault('ARRAY[]::text[]'), 'array[]');
  assert.equal(normalizeDefault(null), null);
  assert.equal(normalizeDefault(''), null);
});

test('parses enums, tables, columns, indexes and foreign keys out of a migration', () => {
  const migration = parseMigration(MIGRATION_SQL);

  assert.deepEqual(migration.enums, [{ name: 'Status', values: ['DRAFT', 'APPROVED'] }]);
  assert.equal(migration.tables.length, 1);

  const widget = migration.tables[0];
  assert.equal(widget.name, 'Widget');
  assert.deepEqual(widget.primaryKey, ['id']);
  assert.deepEqual(widget.columns, [
    { name: 'id', type: 'text', notNull: true, default: null },
    { name: 'name', type: 'text', notNull: true, default: null },
    { name: 'status', type: 'Status', notNull: true, default: `'DRAFT'` },
    { name: 'quantity', type: 'integer', notNull: true, default: '0' },
    { name: 'tags', type: 'text[]', notNull: false, default: 'array[]' },
    { name: 'createdAt', type: 'timestamp(3)', notNull: true, default: 'current_timestamp' },
    { name: 'parentId', type: 'text', notNull: false, default: null },
  ]);

  assert.deepEqual(migration.indexes, [
    { name: 'Widget_name_key', table: 'Widget', columns: ['name'], unique: true, predicate: null },
    { name: 'Widget_parentId_idx', table: 'Widget', columns: ['parentId'], unique: false, predicate: null },
  ]);
  assert.deepEqual(migration.foreignKeys, [
    {
      name: 'Widget_parentId_fkey',
      table: 'Widget',
      columns: ['parentId'],
      refTable: 'Widget',
      refColumns: ['id'],
      // Foreign-key actions are part of the constraint's identity and are parsed.
      actions: 'ON DELETE CASCADE ON UPDATE CASCADE',
    },
  ]);
});

test('parses PostgreSQL index and constraint definitions', () => {
  assert.deepEqual(
    parseIndexDef(
      'CREATE UNIQUE INDEX "Widget_name_key" ON public."Widget" USING btree ("name")',
    ),
    {
      name: 'Widget_name_key',
      table: 'Widget',
      unique: true,
      method: 'btree',
      columns: ['name'],
      predicate: null,
    },
  );
  assert.deepEqual(
    parseConstraintDef(
      'FOREIGN KEY ("parentId") REFERENCES "Widget"("id") ON DELETE CASCADE ON UPDATE CASCADE',
    ),
    {
      columns: ['parentId'],
      refTable: 'Widget',
      refColumns: ['id'],
      actions: 'ON DELETE CASCADE ON UPDATE CASCADE',
    },
  );
  assert.deepEqual(parsePrimaryKeyDef('PRIMARY KEY ("id", "name")'), ['id', 'name']);
  assert.equal(parseIndexDef('not an index'), undefined);
});

/**
 * Partial indexes.
 *
 * The schema has had none until now, so nothing exercised this path — and both
 * directions were quietly broken. `parseIndexDef` was anchored so that `(.*)`
 * ended at the last bracket, which swallowed `) WHERE (…)` into the column
 * list; `parseMigration` matched per line and could see neither `IF NOT EXISTS`
 * (the house style for every hand-written index) nor a statement wrapped onto a
 * second line.
 *
 * The consequence was not a bad error message: an index the tool could not see
 * is reported as drift, and `indexesOnlyInDb` is one of the terms that stops a
 * migration counting as additive.
 */
describe('partial indexes', () => {
  /** What `pg_indexes.indexdef` renders — casts added, identifiers unquoted. */
  const DB_DEF =
    'CREATE UNIQUE INDEX "order_sync_logs_integration_external_success_key" ' +
    "ON public.\"order_sync_logs\" USING btree (\"integrationId\", \"externalOrderId\") " +
    "WHERE ((status = 'SUCCESS'::text) AND (\"externalOrderId\" IS NOT NULL))";

  /** The same index as written in prisma/migrations — wrapped, IF NOT EXISTS. */
  const MIGRATION_DEF = `
CREATE UNIQUE INDEX IF NOT EXISTS "order_sync_logs_integration_external_success_key"
  ON "order_sync_logs"("integrationId", "externalOrderId")
  WHERE "status" = 'SUCCESS' AND "externalOrderId" IS NOT NULL;
`;

  test('the predicate is not mistaken for part of the column list', () => {
    const parsed = parseIndexDef(DB_DEF);
    // Before the fix: ['integrationId', 'externalOrderId) WHERE (status = …'].
    assert.deepEqual(parsed.columns, ['integrationId', 'externalOrderId']);
    assert.equal(parsed.unique, true);
    assert.match(parsed.predicate, /"externalOrderId" IS NOT NULL/);
    assert.match(parsed.predicate, /status = 'SUCCESS'::text/);
  });

  test('a total index still parses, with no predicate', () => {
    const parsed = parseIndexDef('CREATE INDEX "t_a_idx" ON public."t" USING btree ("a")');
    assert.equal(parsed.predicate, null);
    assert.deepEqual(parsed.columns, ['a']);
  });

  test('NULLS NOT DISTINCT is preserved from both migration SQL and pg_indexes', () => {
    const migration = parseMigration(
      'CREATE UNIQUE INDEX "t_a_nulls_key" ON "t"("a") NULLS NOT DISTINCT;',
    ).indexes[0];
    const installed = parseIndexDef(
      'CREATE UNIQUE INDEX "t_a_nulls_key" ON public."t" USING btree ("a") NULLS NOT DISTINCT',
    );
    assert.equal(migration.nullsNotDistinct, true);
    assert.equal(installed.nullsNotDistinct, true);
  });

  test('the database rendering and the migration spelling compare equal', () => {
    // The whole point: pg_indexes does not echo the DDL back verbatim, so an
    // unnormalised comparison reports drift on an index that is installed.
    assert.equal(
      normalizePredicate(parseIndexDef(DB_DEF).predicate),
      normalizePredicate(parseMigration(MIGRATION_DEF).indexes[0].predicate),
    );
  });

  test('a predicate that differs is not normalised into agreement', () => {
    // Two partial indexes over the same columns are different constraints.
    assert.notEqual(
      normalizePredicate("status = 'SUCCESS'"),
      normalizePredicate("status = 'FAILED'"),
    );
  });

  test('parseMigration sees IF NOT EXISTS, a wrapped statement and the predicate', () => {
    const [index] = parseMigration(MIGRATION_DEF).indexes;
    assert.equal(index.name, 'order_sync_logs_integration_external_success_key');
    assert.equal(index.table, 'order_sync_logs');
    assert.deepEqual(index.columns, ['integrationId', 'externalOrderId']);
    assert.equal(index.unique, true);
    assert.match(index.predicate, /IS NOT NULL/);
  });

  test('a partial index is not reported as drift when the database has it', () => {
    const migration = parseMigration(MIGRATION_DEF);
    const comparison = compareInventory(migration, {
      ...EMPTY_INVENTORY,
      tables: [{ name: 'order_sync_logs', columns: [], primaryKey: undefined }],
      indexes: [parseIndexDef(DB_DEF)],
    });
    assert.deepEqual(comparison.indexesOnlyInMigration, []);
    assert.deepEqual(comparison.indexesOnlyInDb, []);
  });

  test('a partial index is reported as drift when only the predicate differs', () => {
    // The dangerous direction: same columns, same uniqueness, different rows
    // constrained. Keyed on columns alone this would have matched.
    const migration = parseMigration(MIGRATION_DEF);
    const comparison = compareInventory(migration, {
      ...EMPTY_INVENTORY,
      tables: [{ name: 'order_sync_logs', columns: [], primaryKey: undefined }],
      indexes: [
        parseIndexDef(
          'CREATE UNIQUE INDEX "order_sync_logs_integration_external_success_key" ' +
            'ON public."order_sync_logs" USING btree ("integrationId", "externalOrderId") ' +
            "WHERE (status = 'FAILED'::text)",
        ),
      ],
    });
    assert.equal(comparison.indexesOnlyInMigration.length, 1);
    assert.equal(comparison.indexesOnlyInDb.length, 1);
  });
});

const INVENTORY_MATCHING = {
  tables: [
    {
      name: 'Widget',
      rowEstimate: 3,
      columns: [
        { name: 'id', type: 'text', notNull: true, default: null },
        { name: 'name', type: 'text', notNull: true, default: null },
        { name: 'status', type: 'Status', notNull: true, default: `'DRAFT'` },
        { name: 'quantity', type: 'integer', notNull: true, default: '0' },
        { name: 'tags', type: 'text[]', notNull: false, default: 'array[]' },
        { name: 'createdAt', type: 'timestamp(3)', notNull: true, default: 'current_timestamp' },
        { name: 'parentId', type: 'text', notNull: false, default: null },
      ],
    },
  ],
  enums: [{ name: 'Status', values: ['DRAFT', 'APPROVED'] }],
  indexes: [
    { name: 'Widget_name_key', table: 'Widget', columns: ['name'], unique: true, method: 'btree', predicate: null },
    { name: 'Widget_parentId_idx', table: 'Widget', columns: ['parentId'], unique: false, method: 'btree' },
  ],
  foreignKeys: [
    {
      name: 'Widget_parentId_fkey',
      table: 'Widget',
      columns: ['parentId'],
      refTable: 'Widget',
      refColumns: ['id'],
      actions: 'ON DELETE CASCADE ON UPDATE CASCADE',
    },
  ],
  // Names are part of a primary key's identity; readInventory always supplies one.
  primaryKeys: [{ name: 'Widget_pkey', table: 'Widget', columns: ['id'] }],
  migrationBookkeeping: { present: false, applied: [] },
};

test("Prisma's own bookkeeping table does not count as drift", () => {
  const migration = {
    ...parseMigration(MIGRATION_SQL),
    path: '/x/prisma/migrations/20260101000000_init/migration.sql',
  };
  const withoutImplicitPk = INVENTORY_MATCHING.indexes.filter((index) => index.name !== 'Widget_pkey');
  const withLedger = {
    ...INVENTORY_MATCHING,
    tables: [
      ...INVENTORY_MATCHING.tables,
      {
        name: '_prisma_migrations',
        rowEstimate: 1,
        columns: [
          { name: 'id', type: 'varchar(36)', notNull: true, default: null },
          { name: 'migration_name', type: 'varchar(255)', notNull: true, default: null },
        ],
      },
    ],
    // The ledger's own index and primary key live in the database, not the migration.
    indexes: [
      ...withoutImplicitPk,
      { name: '_prisma_migrations_pkey', table: '_prisma_migrations', columns: ['id'], unique: true },
    ],
    primaryKeys: [
      ...INVENTORY_MATCHING.primaryKeys,
      { table: '_prisma_migrations', columns: ['id'] },
    ],
  };

  const comparison = compareInventory(migration, withLedger);
  assert.deepEqual(comparison.tablesOnlyInDb, []);
  assert.deepEqual(comparison.columnsOnlyInDb, []);
  assert.deepEqual(comparison.indexesOnlyInDb, []);
  assert.deepEqual(comparison.primaryKeysOnlyInDb, []);
  assert.equal(comparison.identical, true);

  const recorded = {
    ...withLedger,
    migrationBookkeeping: { present: true, readable: true, applied: ['20260101000000_init'] },
  };
  assert.equal(decide(migration, recorded, compareInventory(migration, recorded)).verdict, 'already-applied');
});

test('a database that matches the migration is reported as identical', () => {
  const migration = parseMigration(MIGRATION_SQL);
  // readInventory excludes the btree index behind a primary key, unique or exclusion
  // constraint from `indexes`; the primary key is compared via `primaryKeys` instead.
  const comparison = compareInventory(migration, INVENTORY_MATCHING);
  assert.deepEqual(comparison.indexesOnlyInDb, []);
  assert.equal(comparison.identical, true);
});

test('reports additive drift, extra objects and in-place changes in both directions', () => {
  const migration = parseMigration(MIGRATION_SQL);

  const behindTheMigration = {
    ...EMPTY_INVENTORY,
    tables: [{ name: 'Legacy', rowEstimate: 1, columns: [{ name: 'id', type: 'text', notNull: true, default: null }] }],
    enums: [{ name: 'LegacyKind', values: ['A'] }],
  };
  const additive = compareInventory(migration, behindTheMigration);
  assert.deepEqual(additive.tablesOnlyInMigration, ['Widget']);
  assert.deepEqual(additive.enumsOnlyInMigration, ['Status']);
  assert.deepEqual(additive.tablesOnlyInDb, ['Legacy']);
  assert.equal(additive.identical, false);

  const drifted = {
    ...INVENTORY_MATCHING,
    tables: [
      {
        name: 'Widget',
        rowEstimate: 1,
        columns: [
          { name: 'id', type: 'text', notNull: true, default: null },
          { name: 'name', type: 'text', notNull: false, default: null }, // was NOT NULL
          { name: 'status', type: 'text', notNull: true, default: `'DRAFT'` }, // was enum
          { name: 'quantity', type: 'integer', notNull: true, default: '1' }, // default changed
          { name: 'tags', type: 'text[]', notNull: false, default: 'array[]' },
          { name: 'createdAt', type: 'timestamp(3)', notNull: true, default: 'current_timestamp' },
          { name: 'parentId', type: 'text', notNull: false, default: null },
          { name: 'legacyNote', type: 'text', notNull: false, default: null }, // extra column
        ],
      },
    ],
  };
  const comparison = compareInventory(migration, drifted);
  assert.deepEqual(comparison.columnTypeDiffs, [
    { table: 'Widget', column: 'status', db: 'text', migration: 'Status' },
  ]);
  assert.deepEqual(comparison.columnNullabilityDiffs, [
    { table: 'Widget', column: 'name', db: false, migration: true },
  ]);
  assert.deepEqual(comparison.columnDefaultDiffs, [
    { table: 'Widget', column: 'quantity', db: '1', migration: '0' },
  ]);
  assert.deepEqual(comparison.columnsOnlyInDb, [
    { table: 'Widget', column: 'legacyNote', type: 'text' },
  ]);
});

test('decides between clean, baseline, already-applied and drift', () => {
  const migration = { ...parseMigration(MIGRATION_SQL), path: '/x/prisma/migrations/20260101000000_init/migration.sql' };

  assert.equal(decide(migration, EMPTY_INVENTORY, compareInventory(migration, EMPTY_INVENTORY)).verdict, 'clean');

  const matching = { ...INVENTORY_MATCHING, indexes: INVENTORY_MATCHING.indexes.filter((i) => i.name !== 'Widget_pkey') };
  const baselineDecision = decide(migration, matching, compareInventory(migration, matching));
  assert.equal(baselineDecision.verdict, 'baseline');
  // The tool prints no migration command: the action after a baseline is a reviewed decision.
  assert.deepEqual(baselineDecision.commands, []);

  const applied = {
    ...matching,
    migrationBookkeeping: { present: true, applied: ['20260101000000_init'] },
  };
  assert.equal(decide(migration, applied, compareInventory(migration, applied)).verdict, 'already-applied');

  // A recorded migration on a database that does not match it is a disagreement,
  // not an "already applied".
  const recordedButDrifted = { ...applied, tables: [] , indexes: [], foreignKeys: [], primaryKeys: [] };
  const ledger = decide(migration, recordedButDrifted, compareInventory(migration, recordedButDrifted));
  assert.equal(ledger.verdict, 'drift');
  assert.match(ledger.summary, /ledger and the schema disagree/);
  assert.equal(ledger.additive, true, 'still additive — nothing extra in the database');

  // Behind the migration, but holding nothing the migration does not know
  // about — the additive case (baseline-resolve, then apply a generated delta).
  const partialSubset = {
    ...EMPTY_INVENTORY,
    tables: [
      { name: 'Widget', rowEstimate: 0, columns: [{ name: 'id', type: 'text', notNull: true, default: null }] },
    ],
    enums: [{ name: 'Status', values: ['DRAFT', 'APPROVED'] }],
  };
  const drift = decide(migration, partialSubset, compareInventory(migration, partialSubset));
  assert.equal(drift.verdict, 'drift');
  assert.equal(drift.additive, true, 'the database has no objects the migration does not know about');

  // One extra object in the database is enough to make this a human decision.
  const mixed = {
    ...partialSubset,
    tables: [
      ...partialSubset.tables,
      { name: 'Surprise', rowEstimate: 0, columns: [{ name: 'id', type: 'text', notNull: true, default: null }] },
    ],
  };
  assert.equal(decide(migration, mixed, compareInventory(migration, mixed)).additive, false);
});

test('reads the target out of both TCP and unix-socket connection strings', () => {
  // The host is bare; the port and role are separate fields (credentials never appear).
  assert.deepEqual(describeTarget('postgresql://u:p@localhost:5432/flowops_staging_clone'), {
    host: 'localhost',
    port: 5432,
    database: 'flowops_staging_clone',
    role: 'u',
  });
  assert.deepEqual(describeTarget('postgresql://postgres:@/flowops_rehearsal?host=/tmp/dev-pg/data'), {
    host: '/tmp/dev-pg/data',
    port: null,
    database: 'flowops_rehearsal',
    role: 'postgres',
  });
});

test('the index inventory hides only constraint-backed indexes, never foreign-key targets', () => {
  // Regression: a foreign key sets conindid to the REFERENCED unique index, so excluding
  // every constraint-backed index hid real indexes (e.g. invoices_id_companyId_key,
  // referenced by disbursements_invoiceId_companyId_fkey) and reported them as missing.
  assert.match(QUERIES.indexes, /con\.contype IN \('p', 'u', 'x'\)/);
});

test('a bare localhost URL (no userinfo, no port) is read as local, not "unknown"', () => {
  // Regression: a userinfo-first regex took `localhost` for credentials and
  // reported the host as "unknown", so the inspector refused a URL the harness accepted.
  assert.deepEqual(describeTarget('postgresql://localhost/flowops_test_rehearsal'), {
    host: 'localhost',
    port: null,
    database: 'flowops_test_rehearsal',
    role: '',
  });
  assert.doesNotThrow(() => assertDisposableTarget('postgresql://localhost/flowops_test_rehearsal'));
});

test('IPv6 loopback is local with or without a port, and credentials never appear in the description', () => {
  const secret = 'pw-MUST-NOT-APPEAR';
  for (const url of [
    `postgresql://u:${secret}@[::1]:5432/okay_clone`,
    `postgresql://u:${secret}@[::1]/okay_clone`,
  ]) {
    assert.doesNotThrow(() => assertDisposableTarget(url));
    assert.ok(!JSON.stringify(describeTarget(url)).includes(secret));
  }
  assert.equal(describeTarget(`postgresql://u:${secret}@[::1]:5432/okay_clone`).host, '::1');
  assert.equal(describeTarget(`postgresql://u:${secret}@[::1]:5432/okay_clone`).port, 5432);
});

test('refuses anything that is not unmistakably a disposable clone', () => {
  assert.doesNotThrow(() => assertDisposableTarget('postgresql://u:p@localhost:5432/flowops_staging_clone'));
  assert.doesNotThrow(() => assertDisposableTarget('postgresql://postgres:@/flowops_test?host=/tmp/dev-pg/data'));
  assert.doesNotThrow(() =>
    assertDisposableTarget('postgresql://u:p@db.example.com:5432/flowops_rehearsal', { allowRemote: true }),
  );

  assert.throws(
    () => assertDisposableTarget('postgresql://u:p@localhost:5432/flowops'),
    /must end in one of/,
  );
  assert.throws(
    () => assertDisposableTarget('postgresql://u:p@localhost:5432/flowops_production'),
    /names production/,
  );
  assert.throws(
    () => assertDisposableTarget('postgresql://u:p@db.example.com:5432/flowops_clone'),
    /--i-have-a-clone/,
  );
});

test('--mode apply refuses anything unverified, not just blocking findings', () => {
  assert.equal(applyRefusal({ verdict: 'clean', findings: [] }), null);
  assert.match(applyRefusal({ verdict: 'baseline', findings: [] }), /verdict/);
  assert.match(
    applyRefusal({ verdict: 'clean', findings: [{ severity: 'blocking' }] }),
    /blocking/,
  );
  assert.match(
    applyRefusal({ verdict: 'clean', findings: [{ severity: 'unknown' }] }),
    /could not be verified/,
  );
  // Blocking wins when both are present: name what will actually fail first.
  assert.match(
    applyRefusal({
      verdict: 'clean',
      findings: [{ severity: 'unknown' }, { severity: 'blocking' }],
    }),
    /blocking/,
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Multi-migration history (baseline + delta)
// ─────────────────────────────────────────────────────────────────────────────

test('a set of migrations is recorded only when every name is in the ledger', () => {
  const migration = {
    ...parseMigration(MIGRATION_SQL),
    path: '/repo/prisma/migrations/20240101120000_init/migration.sql',
    appliedNames: ['20240101120000_init', '20240201120000_more'],
  };
  const inventory = {
    ...INVENTORY_MATCHING,
    indexes: INVENTORY_MATCHING.indexes.filter((index) => index.name !== 'Widget_pkey'),
  };

  const partial = structuredClone(inventory);
  partial.migrationBookkeeping = { present: true, readable: true, applied: ['20240101120000_init'] };
  const partialDecision = decide(migration, partial, compareInventory(migration, partial));
  assert.equal(partialDecision.verdict, 'baseline');
  assert.deepEqual(partialDecision.commands, []);

  const full = structuredClone(inventory);
  full.migrationBookkeeping = {
    present: true,
    readable: true,
    applied: ['20240101120000_init', '20240201120000_more'],
  };
  assert.equal(decide(migration, full, compareInventory(migration, full)).verdict, 'already-applied');
});

test('a set that the database is behind is additive drift and emits no migration command', () => {
  const migration = {
    ...parseMigration(MIGRATION_SQL),
    path: '/repo/prisma/migrations/20240101120000_init/migration.sql',
    appliedNames: ['20240101120000_init', '20240201120000_more'],
  };
  const behind = structuredClone({
    ...INVENTORY_MATCHING,
    indexes: INVENTORY_MATCHING.indexes.filter((index) => index.name !== 'Widget_pkey'),
  });
  behind.migrationBookkeeping = { present: false, readable: false, applied: [] };
  // Drop one table from the database: the history creates it, the clone does not have it.
  behind.tables = behind.tables.filter((table) => table.name !== 'Widget');

  const decision = decide(migration, behind, compareInventory(migration, behind));
  assert.equal(decision.verdict, 'drift');
  assert.equal(decision.additive, true);
  assert.deepEqual(decision.commands, []);
});

// ─────────────────────────────────────────────────────────────────────────────
// ALTER TABLE support (a delta migration changes tables it did not create)
// ─────────────────────────────────────────────────────────────────────────────

test('ALTER TABLE ... ADD COLUMN is folded into the table, so a migrated database is not "drift"', () => {
  const migration = parseMigration(`
CREATE TABLE "Widget" (
    "id" TEXT NOT NULL,

    CONSTRAINT "Widget_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "Widget" ADD COLUMN     "note" TEXT;

-- AlterTable
ALTER TABLE "Widget" ADD COLUMN     "count" INTEGER NOT NULL DEFAULT 0;
`);

  const widget = migration.tables.find((table) => table.name === 'Widget');
  assert.deepEqual(
    widget.columns.map((column) => column.name),
    ['id', 'note', 'count'],
  );
  assert.deepEqual(parseColumnDefinition('note', 'TEXT'), {
    name: 'note',
    type: 'text',
    notNull: false,
    default: null,
  });
  assert.equal(widget.columns[1].type, 'text');
  assert.equal(widget.columns[1].notNull, false);
  assert.equal(widget.columns[2].notNull, true);
  assert.equal(widget.columns[2].default, normalizeDefault('0'));
});

test('ALTER COLUMN set/drop NOT NULL, set/drop DEFAULT and TYPE are applied', () => {
  const migration = parseMigration(`
CREATE TABLE "Widget" (
    "id" TEXT NOT NULL,
    "note" TEXT,
    "count" INTEGER NOT NULL,

    CONSTRAINT "Widget_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "Widget" ALTER COLUMN "note" SET NOT NULL;
ALTER TABLE "Widget" ALTER COLUMN "note" SET DEFAULT 'draft';
ALTER TABLE "Widget" ALTER COLUMN "count" DROP NOT NULL;
`);
  const widget = migration.tables.find((table) => table.name === 'Widget');
  const note = widget.columns.find((column) => column.name === 'note');
  const count = widget.columns.find((column) => column.name === 'count');
  assert.equal(note.notNull, true);
  assert.equal(note.default, normalizeDefault("'draft'"));
  assert.equal(count.notNull, false);
});

test('a recorded two-migration history that matches is already-applied, and names the history not the folder', () => {
  const migration = {
    ...parseMigration(MIGRATION_SQL),
    path: '/repo/prisma/migrations/20240101120000_first/migration.sql',
    appliedNames: ['20240101120000_first', '20240201120000_second'],
  };
  const inventory = {
    ...INVENTORY_MATCHING,
    indexes: INVENTORY_MATCHING.indexes.filter((index) => index.name !== 'Widget_pkey'),
    migrationBookkeeping: {
      present: true,
      readable: true,
      applied: ['20240101120000_first', '20240201120000_second'],
    },
  };
  const decision = decide(migration, inventory, compareInventory(migration, inventory));
  assert.equal(decision.verdict, 'already-applied');
  assert.match(decision.summary, /records all 2 migrations/);
  assert.doesNotMatch(decision.summary, /records prisma/);
});

describe('safetyChecks require representative fixture rows', () => {
  const inventoryFor = (...names) => ({ tables: names.map((name) => ({ name })) });

  test('an empty table is unknown, not a clean unique-index check', async () => {
    const calls = [];
    const client = {
      async query(sql) {
        // checkedQuery wraps each check in SAVEPOINT/RELEASE; only the checks themselves are recorded.
        if (!sql.startsWith('SELECT')) return { rows: [] };
        calls.push(sql);
        return { rows: [{ count: '0' }] };
      },
    };
    const findings = await safetyChecks(
      client,
      {},
      {
        indexesOnlyInMigration: [
          { name: 'events_external_key', table: 'events', columns: ['externalId'], unique: true },
        ],
        foreignKeysOnlyInMigration: [],
        columnNullabilityDiffs: [],
      },
      inventoryFor('events'),
    );

    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'unknown');
    assert.match(findings[0].detail, /no applicable row/);
    // Duplicates are counted first; applicability (the rows the index would cover) second.
    assert.match(calls[0], /GROUP BY/);
    assert.match(calls[1], /SELECT COUNT\(\*\)::text AS count FROM "public"\."events"/);
    assert.doesNotMatch(calls[1], /reltuples/);
  });

  test('partial unique indexes filter to qualifying, non-NULL keys', async () => {
    const calls = [];
    const client = {
      async query(sql) {
        // checkedQuery wraps each check in SAVEPOINT/RELEASE; only the checks themselves are recorded.
        if (!sql.startsWith('SELECT')) return { rows: [] };
        calls.push(sql);
        return { rows: [{ count: sql.includes('GROUP BY') ? '0' : '2' }] };
      },
    };
    const findings = await safetyChecks(
      client,
      {},
      {
        indexesOnlyInMigration: [
          {
            name: 'successful_external_key',
            table: 'events',
            columns: ['externalId'],
            unique: true,
            predicate: '"status" = \'SUCCESS\'',
          },
        ],
        foreignKeysOnlyInMigration: [],
        columnNullabilityDiffs: [],
      },
      inventoryFor('events'),
    );

    assert.deepEqual(findings, []);
    assert.match(calls[0], /WHERE \("status" = 'SUCCESS'\) AND "externalId" IS NOT NULL/);
    assert.match(calls[0], /GROUP BY "externalId" HAVING COUNT\(\*\) > 1/);
    assert.match(calls[1], /WHERE \("status" = 'SUCCESS'\) AND "externalId" IS NOT NULL/);
    assert.doesNotMatch(calls[1], /GROUP BY/);
  });

  test('NULLS NOT DISTINCT indexes retain NULLs in the duplicate check', async () => {
    const calls = [];
    const client = {
      async query(sql) {
        // checkedQuery wraps each check in SAVEPOINT/RELEASE; only the checks themselves are recorded.
        if (!sql.startsWith('SELECT')) return { rows: [] };
        calls.push(sql);
        return { rows: [{ count: calls.length === 1 ? '2' : '0' }] };
      },
    };
    await safetyChecks(
      client,
      {},
      {
        indexesOnlyInMigration: [
          {
            name: 'events_nulls_not_distinct_key',
            table: 'events',
            columns: ['externalId'],
            unique: true,
            nullsNotDistinct: true,
          },
        ],
        foreignKeysOnlyInMigration: [],
        columnNullabilityDiffs: [],
      },
      inventoryFor('events'),
    );
    assert.doesNotMatch(calls[0], /externalId" IS NOT NULL/);
  });

  test('a composite foreign key with no fully populated fixture tuple is unknown', async () => {
    const calls = [];
    const client = {
      async query(sql) {
        // checkedQuery wraps each check in SAVEPOINT/RELEASE; only the checks themselves are recorded.
        if (!sql.startsWith('SELECT')) return { rows: [] };
        calls.push(sql);
        return { rows: [{ count: '0' }] };
      },
    };
    const findings = await safetyChecks(
      client,
      {},
      {
        indexesOnlyInMigration: [],
        foreignKeysOnlyInMigration: [
          {
            name: 'child_parent_fkey',
            table: 'child',
            columns: ['parentA', 'parentB'],
            refTable: 'parent',
            refColumns: ['idA', 'idB'],
          },
        ],
        columnNullabilityDiffs: [],
      },
      inventoryFor('child', 'parent'),
    );

    assert.equal(findings[0].severity, 'unknown');
    assert.match(calls[0], /child\."parentA" IS NOT NULL AND child\."parentB" IS NOT NULL/);
  });

  test('an empty table is unknown when adding NOT NULL', async () => {
    const client = {
      async query() {
        return { rows: [{ count: '0' }] };
      },
    };
    const findings = await safetyChecks(
      client,
      {},
      {
        indexesOnlyInMigration: [],
        foreignKeysOnlyInMigration: [],
        columnNullabilityDiffs: [{ table: 'events', column: 'requiredAt', db: false, migration: true }],
      },
      inventoryFor('events'),
    );
    assert.equal(findings[0].severity, 'unknown');
    assert.match(findings[0].detail, /no applicable row/);
  });
});

/**
 * `--fail-on-blocking` must fail on FINDINGS, not on the verdict.
 *
 * This distinction is the whole reason the flag exists. A rehearsal clone is
 * deliberately brought to the RELEASED state, so it does not match the migrations
 * under review and the verdict is `drift` — by design. Failing on that would fail
 * every legitimate rehearsal, and an earlier draft of the flag did exactly that.
 *
 * What decides safety is whether the constraints the migration adds would be
 * rejected by the rows that exist. Those checks run whatever the verdict is.
 */
describe('--fail-on-blocking decides on findings, not on the verdict', () => {
  // Exercise the same helper used by the CLI, not a duplicate test predicate.
  const gates = (findings) => gateFindings(findings).fails;

  test('a drift verdict with no findings does not fail', () => {
    const decision = { verdict: 'drift', summary: 'differences remain' };
    const findings = [];
    // This is the normal, healthy rehearsal: the clone is behind, the migration
    // would apply cleanly to the rows present.
    assert.equal(decision.verdict, 'drift');
    assert.equal(gates(findings), false);
  });

  test('a duplicate-key finding fails even though the verdict is drift', () => {
    const findings = [{ severity: 'blocking', kind: 'unique-index', target: 't(c)' }];
    assert.equal(gates(findings), true);
  });

  test('an unverifiable finding also fails, because unverified is not safe', () => {
    // Same rule applyRefusal already applies: "could not check" must never read
    // as "checked and fine".
    const findings = [{ severity: 'unknown', kind: 'foreign-key', target: 't(c)' }];
    assert.equal(gates(findings), true);
  });
});

/**
 * Parsing regression: `IF NOT EXISTS` forms.
 *
 * Four migrations in this repo write `CREATE TABLE IF NOT EXISTS`. The stricter
 * pattern skipped every one, so those tables were reported as "objects only in
 * the database", `identical` could never be true, and a correctly migrated
 * database was always verdicted `drift`. A parser that cannot see a statement the
 * repo actually writes reports the repo as broken.
 */
describe('parseMigration accepts IF NOT EXISTS forms', () => {
  test('CREATE TABLE IF NOT EXISTS is parsed as a table the migration creates', () => {
    const parsed = parseMigration(
      'CREATE TABLE IF NOT EXISTS "rail_networks" (\n  "id" TEXT NOT NULL,\n  PRIMARY KEY ("id")\n);\n',
    );
    assert.deepEqual(parsed.tables.map((t) => t.name), ['rail_networks']);
  });

  test('CREATE TYPE IF NOT EXISTS is parsed as an enum the migration creates', () => {
    const parsed = parseMigration('CREATE TYPE IF NOT EXISTS "Foo" AS ENUM (\'A\', \'B\');\n');
    assert.deepEqual(parsed.enums.map((e) => e.name), ['Foo']);
  });

  test('the plain forms still parse — the widening did not break them', () => {
    const parsed = parseMigration(
      'CREATE TABLE "plain" (\n  "id" TEXT NOT NULL\n);\nCREATE TYPE "Bar" AS ENUM (\'A\');\n',
    );
    assert.deepEqual(parsed.tables.map((t) => t.name), ['plain']);
    assert.deepEqual(parsed.enums.map((e) => e.name), ['Bar']);
  });
});

/**
 * The two disposable-suffix lists must agree.
 *
 * `seed-fullstack-e2e.mjs` truncates and rewrites whatever database it is given,
 * so it keeps its own allow-list; `migrate-rehearsal.mjs` creates the clone. They
 * disagreed: the rehearsal creates `<db>_rehearsal`, the seed refused it, and the
 * failure surfaced as "the seed could not run" — which reads like a broken
 * fixture rather than a list that had drifted from its consumer's.
 */
describe('the disposable-database allow-lists agree', () => {
  test('seed and rehearsal accept the same suffixes', () => {
    const read = (file) => readFileSync(path.join(HERE, file), 'utf8');
    const extract = (source, name) => {
      const match = new RegExp(`${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(source);
      assert.ok(match, `${name} not found`);
      return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
    };

    const seed = extract(read('seed-fullstack-e2e.mjs'), 'ALLOWED_SUFFIXES');
    const rehearsal = extract(read('migrate-rehearsal.mjs'), 'DISPOSABLE_SUFFIXES');

    assert.deepEqual(
      seed,
      rehearsal,
      'These two lists gate the same act — truncating a database — for two scripts that ' +
        'must agree. The rehearsal creates names the seed must accept; when they drifted, ' +
        'the rehearsal silently ran against empty tables.',
    );
  });
});

/**
 * The harness reads the tool's verdict back out of its Markdown report. That is a
 * contract between two scripts across a process boundary: if the report's headings
 * change, the regex matches nothing and the harness reports verdict "none" — which
 * looks identical to a run that crashed before writing a report. Pinned here so a
 * formatting change fails loudly instead of quietly disarming the gate.
 */
describe('parseVerdict reads the report the tool actually writes', () => {
  test('parses an empty and populated report rendered by the migration tool', () => {
    const migration = parseMigration('');
    const comparison = compareInventory(migration, EMPTY_INVENTORY);
    const report = (findings) =>
      renderReport({
        target: describeTarget('postgresql://u:p@localhost:5432/flowops_test_rehearsal'),
        migration: { path: path.join(HERE, 'fixture.sql'), names: ['pending'] },
        // The summary inspectDatabase writes: counts and a ledger, not the raw arrays.
        inventory: {
          tables: 0,
          enums: 0,
          indexes: 0,
          foreignKeys: 0,
          primaryKeys: 0,
          ledger: { present: false, readable: false, records: 0 },
        },
        comparison,
        decision: { verdict: 'drift', summary: 'Fixture report.', commands: [] },
        findings,
        mode: 'inspect',
      });

    assert.deepEqual(parseVerdict(report([])), { verdict: 'drift', count: 0, valid: true });
    assert.deepEqual(
      parseVerdict(
        report([
          { severity: 'blocking', kind: 'unique-index', target: 'Widget.name', detail: 'duplicates' },
          { severity: 'unknown', kind: 'foreign-key', target: 'Widget.parentId', detail: 'not checked' },
        ]),
      ),
      { verdict: 'drift', count: 2, valid: true },
    );
  });

  test('counts findings omitted by the report cap', () => {
    const parsed = parseVerdict(
      '## Verdict: blocked\n\n### Blocking findings\n\n' +
        '- **unique** `Widget.name` — duplicates\n- …and 27 more\n\n' +
        '### Could not be verified\n\nNone: every check ran.\n',
    );
    assert.equal(parsed.count, 28);
    assert.equal(parsed.valid, true);
  });

  test('a missing or malformed report is not accepted as a pass', () => {
    assert.deepEqual(parseVerdict(''), { verdict: 'none', count: 0, valid: false });
    const malformed = parseVerdict('## Verdict: drift\n\n### Blocking findings\n\n');
    assert.equal(malformed.valid, false);
  });
});;

test('a multi-clause ALTER TABLE is split, so no ADD COLUMN after the first is lost', () => {
  // Prisma writes several ADD COLUMN clauses in one statement (see 20261012180000_driver_modes_duties).
  const migration = parseMigration(`
CREATE TABLE "drivers" ("id" TEXT NOT NULL, CONSTRAINT "drivers_pkey" PRIMARY KEY ("id"));
ALTER TABLE "drivers" ADD COLUMN "defaultMode" TEXT,
                      ADD COLUMN "allowedModes" TEXT[],
                      ADD COLUMN "label" TEXT NOT NULL DEFAULT 'a, b';
`);
  const table = migration.tables.find((candidate) => candidate.name === 'drivers');
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ['id', 'defaultMode', 'allowedModes', 'label'],
  );
  assert.equal(table.columns[3].default, normalizeDefault("'a, b'"));
  assert.equal(table.columns[3].notNull, true);
});

test('an inline CREATE TABLE foreign key wrapped over two lines is parsed, and literal spacing survives', () => {
  const migration = parseMigration(`
CREATE TABLE "companies" ("id" TEXT NOT NULL, CONSTRAINT "companies_pkey" PRIMARY KEY ("id"));
CREATE TABLE "rungs" (
    "id" TEXT NOT NULL,
    "networkId" TEXT NOT NULL,
    "title" TEXT NOT NULL DEFAULT 'It''s  Mixed CASE',
    CONSTRAINT "rungs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "rungs_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "companies"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);
`);
  assert.deepEqual(migration.unsupported, []);
  assert.deepEqual(migration.foreignKeys, [
    {
      name: 'rungs_networkId_fkey',
      table: 'rungs',
      columns: ['networkId'],
      refTable: 'companies',
      refColumns: ['id'],
      actions: 'ON DELETE CASCADE ON UPDATE CASCADE',
    },
  ]);
  const title = migration.tables.find((table) => table.name === 'rungs').columns.find((column) => column.name === 'title');
  assert.equal(title.default, "'It''s  Mixed CASE'");
});

test('identifiers longer than 63 bytes compare as PostgreSQL stores them', async () => {
  const { pgIdentifier, parseMigration, compareInventory } = await import('./migrate-rehearsal.mjs');
  const long = 'terminal_truck_window_changes_companyId_appointmentId_version_idx_extra_long';
  assert.equal(pgIdentifier(long).length, 63);
  // Two-byte characters: the cut backs up to a character boundary, so no byte is split.
  assert.equal(pgIdentifier('é'.repeat(40)), 'é'.repeat(31));

  const migration = parseMigration(`CREATE TABLE "t" ("a" TEXT);\nCREATE INDEX "${long}" ON "t"("a");`);
  assert.equal(migration.indexes[0].name, pgIdentifier(long));
  const inventory = {
    tables: [{ name: 't', rowEstimate: 0, columns: [{ name: 'a', type: 'text', notNull: false, default: null }] }],
    enums: [],
    indexes: [{ name: pgIdentifier(long), table: 't', columns: ['a'], unique: false, method: 'btree', predicate: null }],
    foreignKeys: [],
    primaryKeys: [],
    migrationBookkeeping: { present: false, applied: [] },
  };
  assert.equal(compareInventory(migration, inventory).identical, true);
});

test('composing the history cannot fuse two files that lack a final semicolon', async () => {
  const { composeHistory, parseMigration } = await import('./migrate-rehearsal.mjs');
  const composed = composeHistory([
    { name: 'a', bytes: Buffer.from('CREATE TABLE "a" ("x" TEXT)') },
    { name: 'b', bytes: Buffer.from('CREATE TABLE "b" ("y" TEXT);\n') },
  ]);
  const parsed = parseMigration(composed);
  assert.deepEqual(parsed.tables.map((table) => table.name), ['a', 'b']);
  assert.deepEqual(parsed.unsupported, []);
});
