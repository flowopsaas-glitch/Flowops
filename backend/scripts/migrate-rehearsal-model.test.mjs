/**
 * Regression tests for the statements the migration rehearsal now models:
 * row-level security and policies, DO blocks, ALTER TYPE, partial indexes, and
 * plain function definitions (CREATE [OR REPLACE] FUNCTION, compared through pg_proc).
 *
 * Each behaviour is tested in both directions. A difference must be reported,
 * and a statement the model cannot follow must stay unknown rather than match.
 *
 * Run with: node --test scripts/migrate-rehearsal-model.test.mjs
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compareInventory,
  decide,
  functionKey,
  normalizeFormattedType,
  normalizePredicate,
  normalizeType,
  parseHistory,
  parseIndexDef,
  parseMigration,
  QUERIES,
  readBaseline,
  readInventory,
  releasedDataNames,
  renderReport,
} from './migrate-rehearsal.mjs';
import { canonicalExpression } from './rehearsal-expression.mjs';
import { main as pinsMain, planReleasedPins, readHistory } from './rehearsal-release-pins.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.join(HERE, '..', 'prisma', 'migrations');
const BASELINE = path.join(HERE, '..', 'prisma', 'rehearsal-baseline.json');

const emptyInventory = (overrides = {}) => ({
  tables: [],
  enums: [],
  indexes: [],
  foreignKeys: [],
  primaryKeys: [],
  rowSecurity: [],
  policies: [],
  functions: [],
  unsupported: [],
  migrationBookkeeping: { present: false, readable: true, records: [], applied: [] },
  ...overrides,
});

/** A client that answers each catalog query from a map keyed by the query text. */
function catalogClient(answers) {
  return {
    async query(sql) {
      return { rows: answers.get(sql) ?? [] };
    },
  };
}

describe('expression canonicaliser', () => {
  test('precedence is significant: a AND (b OR c) differs from a AND b OR c', () => {
    assert.notEqual(
      canonicalExpression('a AND (b OR c)'),
      canonicalExpression('a AND b OR c'),
    );
  });

  test('redundant brackets and nested AND chains are not significant', () => {
    assert.equal(
      canonicalExpression('((a AND b) AND c)'),
      canonicalExpression('a AND b AND c'),
    );
  });

  test('literal content and case are significant', () => {
    assert.notEqual(canonicalExpression("status = 'SUCCESS'"), canonicalExpression("status = 'success'"));
  });

  test('IS NULL and IS NOT NULL are different', () => {
    assert.notEqual(canonicalExpression('"x" IS NULL'), canonicalExpression('"x" IS NOT NULL'));
  });

  test('the PostgreSQL deparse of a partial-index predicate equals the migration spelling', () => {
    const deparsed = `((status = 'SUCCESS'::text) AND ("externalOrderId" IS NOT NULL))`;
    assert.equal(canonicalExpression(deparsed), canonicalExpression(`status = 'SUCCESS' AND "externalOrderId" IS NOT NULL`));
  });

  test('the deparsed EXISTS policy equals the migration spelling', () => {
    const deparsed =
      'EXISTS (SELECT 1 FROM rail_networks n WHERE ((n.id = rail_escalation_rungs."networkId") AND app_tenant_guard_shared(n."companyId")))';
    const written =
      'EXISTS (SELECT 1 FROM rail_networks n WHERE n.id = rail_escalation_rungs."networkId" AND app_tenant_guard_shared(n."companyId"))';
    assert.equal(canonicalExpression(deparsed), canonicalExpression(written));
  });

  test('an expression outside the grammar is null, never guessed', () => {
    assert.equal(canonicalExpression(`"code" ~ '^A'`), null);
    assert.equal(canonicalExpression('CASE WHEN a THEN b END'), null);
    assert.equal(canonicalExpression('a -- comment'), null);
    assert.equal(canonicalExpression('a AND'), null);
  });

  test('normalizePredicate keeps precedence, so the old bracket-stripping bug cannot return', () => {
    assert.notEqual(normalizePredicate('a AND (b OR c)'), normalizePredicate('a AND b OR c'));
  });
});

describe('enums', () => {
  test('ALTER TYPE ADD VALUE BEFORE and AFTER places the value at its position', () => {
    const parsed = parseMigration(`
      CREATE TYPE "Stage" AS ENUM ('A', 'C');
      ALTER TYPE "Stage" ADD VALUE 'B' BEFORE 'C';
      ALTER TYPE "Stage" ADD VALUE 'D' AFTER 'C';
    `);
    assert.deepEqual(parsed.enums[0].values, ['A', 'B', 'C', 'D']);
    assert.deepEqual(parsed.unsupported, []);
  });

  test('the rename, recreate and drop sequence keeps the new value order (EscalationStage)', () => {
    const parsed = parseHistory([
      { name: '001', sql: `CREATE TYPE "EscalationStage" AS ENUM ('NONE', 'HEAD', 'REGULATOR');` },
      {
        name: '002',
        sql: `
          ALTER TYPE "EscalationStage" RENAME TO "EscalationStage_old";
          CREATE TYPE "EscalationStage" AS ENUM ('NONE', 'HEAD', 'NSPO_72H', 'REGULATOR');
          ALTER TABLE "t" ALTER COLUMN "stage" TYPE "EscalationStage" USING ("stage"::text::"EscalationStage");
          DROP TYPE "EscalationStage_old";
        `,
      },
    ]);
    assert.deepEqual(parsed.enums.map((entry) => entry.name), ['EscalationStage']);
    assert.deepEqual(parsed.enums[0].values, ['NONE', 'HEAD', 'NSPO_72H', 'REGULATOR']);
    assert.deepEqual(parsed.unsupported, []);
  });

  test('adding a value the enum already holds, without a guard, is unsupported', () => {
    const parsed = parseMigration(`CREATE TYPE "S" AS ENUM ('A');\nALTER TYPE "S" ADD VALUE 'A';`);
    assert.equal(parsed.unsupported.length, 1);
  });

  test('ADD VALUE IF NOT EXISTS on a held value is accepted', () => {
    const parsed = parseMigration(`CREATE TYPE "S" AS ENUM ('A');\nALTER TYPE "S" ADD VALUE IF NOT EXISTS 'A';`);
    assert.deepEqual(parsed.unsupported, []);
  });

  test('ALTER TYPE on an enum the history does not declare is unsupported', () => {
    assert.equal(parseMigration(`ALTER TYPE "Ghost" ADD VALUE 'X';`).unsupported.length, 1);
  });
});

describe('row-level security and policies (history side)', () => {
  const POLICY_SQL = `
    CREATE TABLE "Widget" ("id" TEXT NOT NULL, "companyId" TEXT NOT NULL, CONSTRAINT "Widget_pkey" PRIMARY KEY ("id"));
    ALTER TABLE "Widget" ENABLE ROW LEVEL SECURITY;
    ALTER TABLE "Widget" FORCE ROW LEVEL SECURITY;
    CREATE POLICY "tenant_isolation" ON "Widget"
      FOR ALL TO "app_user" USING ("companyId" = app_tenant()) WITH CHECK ("companyId" = app_tenant());
  `;

  test('ENABLE and FORCE are recorded per table, and a policy is parsed in canonical form', () => {
    const parsed = parseMigration(POLICY_SQL);
    assert.deepEqual(parsed.rowSecurity, [{ table: 'Widget', enabled: true, forced: true }]);
    assert.equal(parsed.policies.length, 1);
    assert.equal(parsed.policies[0].command, 'ALL');
    assert.deepEqual(parsed.policies[0].roles, ['app_user']);
    assert.deepEqual(parsed.unsupported, []);
  });

  test('DISABLE clears the flag, so a table with no effective RLS is not reported', () => {
    const parsed = parseMigration(`
      CREATE TABLE "W" ("id" TEXT NOT NULL);
      ALTER TABLE "W" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "W" DISABLE ROW LEVEL SECURITY;
    `);
    assert.deepEqual(parsed.rowSecurity, []);
  });

  test('DROP POLICY removes the policy it names', () => {
    const parsed = parseMigration(`${POLICY_SQL}\nDROP POLICY "tenant_isolation" ON "Widget";`);
    assert.deepEqual(parsed.policies, []);
  });

  test('a policy expression outside the grammar is unsupported, not matched by raw text', () => {
    const parsed = parseMigration(`CREATE POLICY "p" ON "W" USING ("code" ~ 'x');`);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /policy expression/);
  });

  // DROP INDEX used to be skipped silently when the named index was not in the parsed
  // state. PostgreSQL fails that statement at migrate time, so the rehearsal must not
  // pass it. DROP POLICY has always behaved this way; DROP INDEX now matches it.
  test('DROP INDEX of an index the history never created is unsupported, not skipped', () => {
    const parsed = parseMigration(`DROP INDEX \"W_missing_idx\";`);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /DROP INDEX \"W_missing_idx\"/);
  });

  test('DROP INDEX IF EXISTS of a missing index is fine: the database has nothing to drop', () => {
    assert.deepEqual(parseMigration(`DROP INDEX IF EXISTS \"W_missing_idx\";`).unsupported, []);
  });

  test('DROP INDEX removes the index it names, so it is no longer declared', () => {
    const parsed = parseMigration(
      `CREATE TABLE \"W\" (\"id\" TEXT NOT NULL);\nCREATE INDEX \"W_x_idx\" ON \"W\"(\"id\");\nDROP INDEX \"W_x_idx\";`,
    );
    assert.deepEqual(parsed.unsupported, []);
    assert.equal(parsed.indexes.some((index) => index.name === 'W_x_idx'), false);
  });

  test('DROP INDEX names are case-sensitive, as PostgreSQL quoted identifiers are', () => {
    const parsed = parseMigration(
      `CREATE TABLE \"t\" (\"id\" TEXT NOT NULL);\nCREATE INDEX \"W_x_idx\" ON \"t\"(\"id\");\nDROP INDEX \"W_X_IDX\";`,
    );
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /W_X_IDX/);
  });

  test('DROP INDEX matches a name longer than 63 bytes, as CREATE INDEX stored it', () => {
    const name = `W_${'x'.repeat(70)}_idx`;
    const parsed = parseMigration(
      `CREATE TABLE \"W\" (\"id\" TEXT NOT NULL);\nCREATE INDEX \"${name}\" ON \"W\"(\"id\");\nDROP INDEX \"${name}\";`,
    );
    assert.deepEqual(parsed.unsupported, []);
    assert.equal(parsed.indexes.length, 0);
  });

  test('a policy created twice is unsupported', () => {
    const parsed = parseMigration(`CREATE POLICY "p" ON "W" USING (a = 1);\nCREATE POLICY "p" ON "W" USING (a = 1);`);
    assert.equal(parsed.unsupported.length, 1);
  });
});

describe('row-level security and policies (database side, through readInventory)', () => {
  const DEPARSED_QUAL = `(("companyId" = app_tenant()) AND (status = 'DRAFT'::text))`;

  test('pg_policies rows are read and compare equal to the migration spelling', async () => {
    const migration = parseMigration(`
      CREATE TABLE "W" ("id" TEXT NOT NULL, "companyId" TEXT NOT NULL, "status" TEXT NOT NULL);
      ALTER TABLE "W" ENABLE ROW LEVEL SECURITY;
      CREATE POLICY "p" ON "W" FOR ALL TO "app_user"
        USING ("companyId" = app_tenant() AND status = 'DRAFT');
    `);
    const client = catalogClient(
      new Map([
        [QUERIES.rowSecurity, [{ name: 'W', enabled: true, forced: false }]],
        [
          QUERIES.policies,
          [
            {
              tablename: 'W',
              policyname: 'p',
              permissive: 'PERMISSIVE',
              cmd: 'ALL',
              roles: ['app_user'],
              qual: DEPARSED_QUAL,
              with_check: null,
            },
          ],
        ],
      ]),
    );
    const inventory = await readInventory(client);
    const comparison = compareInventory(migration, inventory);
    assert.deepEqual(comparison.rowSecurityDiffs, []);
    assert.deepEqual(comparison.policyDiffs, []);
    assert.deepEqual(comparison.policiesOnlyInDb, []);
    assert.deepEqual(inventory.unsupported, []);
  });

  test('a policy whose expression changed is reported as a difference, not as a match', async () => {
    const migration = parseMigration(`CREATE POLICY "p" ON "W" USING (a = 1 AND (b = 2 OR c = 3));`);
    const inventory = emptyInventory({
      policies: [
        { table: 'W', name: 'p', permissive: 'PERMISSIVE', command: 'ALL', roles: ['public'], using: canonicalExpression('a = 1 AND b = 2 OR c = 3'), check: null },
      ],
    });
    const comparison = compareInventory(migration, inventory);
    assert.equal(comparison.policyDiffs.length, 1);
    assert.equal(comparison.identical, false);
  });

  test('a policy that exists only in the database is drift', () => {
    const migration = parseMigration(`CREATE TABLE "W" ("id" TEXT NOT NULL);`);
    const inventory = emptyInventory({
      tables: [{ name: 'W', columns: [{ name: 'id', type: 'text', notNull: true, default: null }] }],
      policies: [{ table: 'W', name: 'extra', permissive: 'PERMISSIVE', command: 'ALL', roles: ['public'], using: null, check: null }],
    });
    const comparison = compareInventory(migration, inventory);
    assert.equal(comparison.policiesOnlyInDb.length, 1);
    assert.equal(decide(migration, inventory, comparison).verdict, 'drift');
  });

  test('RLS enabled in the database but not in the history is drift', () => {
    const migration = parseMigration(`CREATE TABLE "W" ("id" TEXT NOT NULL);`);
    const inventory = emptyInventory({
      tables: [{ name: 'W', columns: [{ name: 'id', type: 'text', notNull: true, default: null }] }],
      rowSecurity: [{ table: 'W', enabled: true, forced: false }],
    });
    const comparison = compareInventory(migration, inventory);
    assert.equal(comparison.rowSecurityDiffs.length, 1);
    assert.equal(comparison.identical, false);
  });

  test('a database policy outside the grammar stays unsupported and the verdict is unknown', async () => {
    const migration = parseMigration(`CREATE TABLE "W" ("id" TEXT NOT NULL);`);
    const client = catalogClient(
      new Map([[QUERIES.policies, [{ tablename: 'W', policyname: 'odd', permissive: 'PERMISSIVE', cmd: 'ALL', roles: ['public'], qual: `"id" ~ 'x'`, with_check: null }]]]),
    );
    const inventory = await readInventory(client);
    assert.equal(inventory.unsupported.length, 1);
    assert.equal(inventory.unsupported[0].kind, 'policy-expression');
    const comparison = compareInventory(migration, inventory);
    assert.equal(decide(migration, inventory, comparison).verdict, 'unknown');
  });
});

describe('DO blocks', () => {
  // The shape used by the rail_* foreign-key migrations: two guards in one block.
  const TWO_GUARDS = `
    CREATE TABLE "rail_networks" ("id" TEXT NOT NULL, CONSTRAINT "rail_networks_pkey" PRIMARY KEY ("id"));
    CREATE TABLE "rail_handshake_reports" ("id" TEXT NOT NULL, "networkId" TEXT, CONSTRAINT "rail_handshake_reports_pkey" PRIMARY KEY ("id"));
    CREATE TABLE "rail_handshake_deviations" ("id" TEXT NOT NULL, "escalationRungId" TEXT, CONSTRAINT "rail_handshake_deviations_pkey" PRIMARY KEY ("id"));
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rail_handshake_reports_networkId_fkey') THEN
        ALTER TABLE "rail_handshake_reports" ADD CONSTRAINT "rail_handshake_reports_networkId_fkey" FOREIGN KEY ("networkId") REFERENCES "rail_networks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rail_handshake_deviations_escalationRungId_fkey') THEN
        ALTER TABLE "rail_handshake_deviations" ADD CONSTRAINT "rail_handshake_deviations_escalationRungId_fkey" FOREIGN KEY ("escalationRungId") REFERENCES "rail_networks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
      END IF;
    END
    $$;
  `;

  test('a guarded block adds every foreign key it declares, and ON UPDATE CASCADE is not a data change', () => {
    const parsed = parseMigration(TWO_GUARDS);
    assert.deepEqual(parsed.unsupported, []);
    assert.deepEqual(parsed.foreignKeys.map((fk) => fk.name).sort(), [
      'rail_handshake_deviations_escalationRungId_fkey',
      'rail_handshake_reports_networkId_fkey',
    ]);
    assert.match(parsed.foreignKeys[0].actions, /ON DELETE SET NULL ON UPDATE CASCADE/);
  });

  test('a guard that names a different constraint than the one it creates is unsupported', () => {
    const parsed = parseMigration(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'a_fkey') THEN
          ALTER TABLE "t" ADD CONSTRAINT "b_fkey" FOREIGN KEY ("x") REFERENCES "u"("id");
        END IF;
      END $$;
    `);
    assert.equal(parsed.unsupported.length, 1);
  });

  test('a guarded enum value is applied; a guard for a value already held changes nothing', () => {
    const parsed = parseMigration(`
      CREATE TYPE "RailDataStatus" AS ENUM ('OK');
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'RailDataStatus' AND e.enumlabel = 'PARTIAL') THEN
          ALTER TYPE "RailDataStatus" ADD VALUE 'PARTIAL';
        END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'RailDataStatus' AND e.enumlabel = 'OK') THEN
          ALTER TYPE "RailDataStatus" ADD VALUE 'OK';
        END IF;
      END $$;
    `);
    assert.deepEqual(parsed.enums[0].values, ['OK', 'PARTIAL']);
    assert.deepEqual(parsed.unsupported, []);
  });

  test('a check-only block (RAISE, SELECT) is accepted and changes nothing', () => {
    const parsed = parseMigration(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM "booking_requests" WHERE "companyId" IS NULL) THEN
          RAISE EXCEPTION 'booking_requests: rows could not be backfilled';
        END IF;
      END $$;
    `);
    assert.deepEqual(parsed.unsupported, []);
    assert.deepEqual(parsed.tables, []);
  });

  test('a DO block that changes data is unsupported', () => {
    const parsed = parseMigration(`DO $$ BEGIN UPDATE "t" SET "x" = 1 WHERE "x" IS NULL; END $$;`);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /Data change/);
  });

  test('a DO block that runs dynamic SQL is unsupported', () => {
    const parsed = parseMigration(`DO $$ BEGIN EXECUTE 'DROP TABLE x'; END $$;`);
    assert.equal(parsed.unsupported.length, 1);
  });

  test('DDL outside a guard, in a DO block, is unsupported', () => {
    const parsed = parseMigration(`DO $$ BEGIN ALTER TABLE "t" ADD COLUMN "x" INTEGER; END $$;`);
    assert.equal(parsed.unsupported.length, 1);
  });
});

describe('data statements stay unsupported; plain function definitions are modelled', () => {
  test('without a pin, an UPDATE in a released migration stays unsupported', () => {
    const parsed = parseHistory([
      { name: 'released_2026', sql: `CREATE TABLE "t" ("x" INTEGER);\nUPDATE "t" SET "x" = 1;` },
    ]);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /Data statement/);
  });

  test('a WITH ... DML statement is unsupported', () => {
    const parsed = parseMigration(`WITH r AS (SELECT 1) UPDATE "t" SET "x" = 1;`);
    assert.equal(parsed.unsupported.length, 1);
  });

  test('CREATE OR REPLACE FUNCTION with a modelled header is modelled, not unsupported', () => {
    const parsed = parseMigration(`CREATE OR REPLACE FUNCTION app_tenant() RETURNS TEXT STABLE LANGUAGE sql AS $$ SELECT 1 $$;`);
    assert.deepEqual(parsed.unsupported, []);
    assert.equal(parsed.functions.length, 1);
    assert.equal(parsed.functions[0].name, 'app_tenant');
    assert.equal(parsed.functions[0].returns, 'text');
    assert.equal(parsed.functions[0].volatility, 's');
    assert.equal(parsed.functions[0].body, 'SELECT 1');
  });

  test('a function header the model does not follow stays unsupported (SET clause)', () => {
    const parsed = parseMigration(`CREATE FUNCTION f() RETURNS INT LANGUAGE sql SET search_path = public AS $$ SELECT 1 $$;`);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /Function definition not modelled/);
  });

  test('argument modes, defaults and unnamed arguments stay unsupported', () => {
    for (const header of [
      'f(OUT x INT)',
      'f(x INT DEFAULT 1)',
      'f(INT)',
    ]) {
      const parsed = parseMigration(`CREATE FUNCTION ${header} RETURNS INT LANGUAGE sql AS $$ SELECT 1 $$;`);
      assert.equal(parsed.unsupported.length, 1, header);
    }
  });

  test('a function declared twice without OR REPLACE is unsupported', () => {
    const parsed = parseHistory([
      { name: 'a', sql: `CREATE FUNCTION f(x INT) RETURNS INT LANGUAGE sql AS $$ SELECT 1 $$;` },
      { name: 'b', sql: `CREATE FUNCTION f(x INT) RETURNS INT LANGUAGE sql AS $$ SELECT 2 $$;` },
    ]);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /declared more than once/);
  });

  test('a set-returning function (SETOF or TABLE) stays unsupported on both sides', async () => {
    for (const returns of ['SETOF TEXT', 'TABLE(a INT)']) {
      const parsed = parseMigration(`CREATE FUNCTION f(x INT) RETURNS ${returns} LANGUAGE sql AS $$ SELECT 1 $$;`);
      assert.equal(parsed.unsupported.length, 1, returns);
    }
    const client = catalogClient(
      new Map([[QUERIES.functions, [{ name: 'f', kind: 'f', argument_types: ['integer'], return_type: 'text', language: 'sql', volatility: 'v', strict: false, security_definer: false, leakproof: false, parallel: 'u', config: null, body: 'SELECT 1', returns_set: true }]]]),
    );
    const inventory = await readInventory(client);
    assert.equal(inventory.functions.length, 0);
    assert.equal(inventory.unsupported[0].kind, 'routine');
  });

  test('DROP FUNCTION is unsupported, not silently ignored', () => {
    const parsed = parseHistory([
      { name: 'a', sql: `CREATE FUNCTION f(x INT) RETURNS INT LANGUAGE sql AS $$ SELECT 1 $$;` },
      { name: 'b', sql: `DROP FUNCTION f(INT);` },
    ]);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /DROP FUNCTION/);
  });
});

describe('functions compare by identity and signature', () => {
  const MIGRATION = `CREATE OR REPLACE FUNCTION app_tenant_guard(\"companyId\" TEXT) RETURNS BOOLEAN
    STABLE LANGUAGE sql AS $$
      SELECT \"companyId\" = app_tenant()
    $$;`;

  /** An inventory that is exactly what the migration declares. */
  const mirror = (migration) =>
    emptyInventory({
      functions: JSON.parse(JSON.stringify(migration.functions)),
      tables: migration.tables,
      enums: migration.enums ?? [],
      indexes: migration.indexes,
      foreignKeys: migration.foreignKeys,
      rowSecurity: migration.rowSecurity,
      policies: migration.policies,
    });

  test('an identical function is identical', () => {
    const migration = parseMigration(MIGRATION);
    const comparison = compareInventory(migration, mirror(migration));
    assert.equal(comparison.identical, true);
    assert.deepEqual(comparison.functionDiffs, []);
  });

  test('a changed body is a difference, not a match', () => {
    const migration = parseMigration(MIGRATION);
    const inventory = mirror(migration);
    inventory.functions[0].body = 'SELECT true';
    const comparison = compareInventory(migration, inventory);
    assert.equal(comparison.identical, false);
    assert.deepEqual(comparison.functionDiffs[0].fields, ['body']);
  });

  test('a changed volatility is a difference', () => {
    const migration = parseMigration(MIGRATION);
    const inventory = mirror(migration);
    inventory.functions[0].volatility = 'v';
    const comparison = compareInventory(migration, inventory);
    assert.deepEqual(comparison.functionDiffs[0].fields, ['volatility']);
  });

  test('a function that exists only in the database is drift and blocks additive', () => {
    const migration = parseMigration(MIGRATION);
    const inventory = mirror(migration);
    inventory.functions.push({ ...inventory.functions[0], name: 'stray', argumentTypes: [] });
    const comparison = compareInventory(migration, inventory);
    assert.equal(comparison.identical, false);
    assert.equal(comparison.functionsOnlyInDb.length, 1);
    assert.equal(decide(migration, inventory, comparison).additive, false);
  });

  test('a function keyed by its argument types: an overload is a separate function', () => {
    const migration = parseMigration(MIGRATION);
    const inventory = mirror(migration);
    inventory.functions.push({ ...inventory.functions[0], argumentTypes: ['integer'] });
    const comparison = compareInventory(migration, inventory);
    assert.equal(comparison.functionsOnlyInDb.length, 1);
    assert.equal(comparison.functionDiffs.length, 0);
  });

  test('readInventory reads pg_proc rows, normalising types and the body', async () => {
    const client = catalogClient(
      new Map([
        [
          QUERIES.functions,
          [
            {
              name: 'app_tenant_guard',
              kind: 'f',
              argument_types: ['text'],
              return_type: 'boolean',
              language: 'sql',
              volatility: 's',
              strict: false,
              security_definer: false,
              leakproof: false,
              parallel: 'u',
              config: null,
              body: '\n  SELECT   "companyId" = app_tenant()\n',
            },
          ],
        ],
      ]),
    );
    const inventory = await readInventory(client);
    assert.deepEqual(inventory.unsupported, []);
    assert.equal(inventory.functions[0].body, 'SELECT "companyId" = app_tenant()');
    assert.equal(inventory.functions[0].returns, 'boolean');
    assert.equal(functionKey(inventory.functions[0]), 'app_tenant_guard(text)');
    const comparison = compareInventory(parseMigration(MIGRATION), inventory);
    assert.deepEqual(comparison.functionDiffs, []);
  });

  test('a procedure, aggregate or window function in the database is unsupported, not matched', async () => {
    const client = catalogClient(
      new Map([[QUERIES.functions, [{ name: 'agg', kind: 'a', argument_types: [], return_type: 'integer', language: 'internal', volatility: 'i', strict: false, security_definer: false, leakproof: false, parallel: 's', config: null, body: '' }]]]),
    );
    const inventory = await readInventory(client);
    assert.equal(inventory.functions.length, 0);
    assert.equal(inventory.unsupported.length, 1);
    assert.equal(inventory.unsupported[0].kind, 'routine');
  });
});

describe('a target holding only functions or policies is not empty', () => {
  test('a database with only a function is not reported as an empty target (clean)', () => {
    const migration = parseMigration(`CREATE OR REPLACE FUNCTION f(x INT) RETURNS INT LANGUAGE sql AS $$ SELECT 1 $$;`);
    const inventory = emptyInventory({
      functions: [{ ...migration.functions[0], body: 'SELECT 2' }],
    });
    const verdict = decide(migration, inventory, compareInventory(migration, inventory));
    assert.notEqual(verdict.verdict, 'clean');
  });
});

describe('DO check blocks cannot call functions that might write', () => {
  test('a check block that only raises and reads is still a check block', () => {
    const parsed = parseHistory([
      { name: 'a', sql: `DO $$ BEGIN IF EXISTS (SELECT 1 FROM "t" WHERE "x" IS NULL) THEN RAISE EXCEPTION 'bad %', (SELECT count(*) FROM "t"); END IF; END $$;` },
    ]);
    assert.deepEqual(parsed.unsupported, []);
  });

  test('a check block that calls a function outside the pure list is unsupported', () => {
    const parsed = parseHistory([
      { name: 'a', sql: `DO $$ BEGIN IF bump_counter() > 0 THEN RAISE NOTICE 'x'; END IF; END $$;` },
    ]);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /calls bump_counter/);
  });
});

describe('precedence and types in the canonicaliser (review fixes)', () => {
  test('a || b || c keeps every operand: it is not the same as a || b', () => {
    const three = canonicalExpression('a || b || c');
    assert.notEqual(three, null);
    assert.notEqual(three, canonicalExpression('a || b'));
    assert.equal(three, canonicalExpression('a||b||c'));
  });

  test('timestamp(3) with time zone parses and differs from without time zone', () => {
    const withZone = canonicalExpression('x = now()::timestamp(3) with time zone');
    assert.notEqual(withZone, null);
    assert.notEqual(withZone, canonicalExpression('x = now()::timestamp(3) without time zone'));
  });

  test('the history and PostgreSQL spell timestamps the same way, with or without a precision', () => {
    const pairs = [
      ['TIMESTAMP WITH TIME ZONE', 'timestamp with time zone'],
      ['TIMESTAMP', 'timestamp without time zone'],
      ['TIMESTAMPTZ', 'timestamp with time zone'],
      ['TIMESTAMP(3) WITH TIME ZONE', 'timestamp(3) with time zone'],
    ];
    for (const [history, database] of pairs) {
      assert.equal(normalizeType(history), normalizeFormattedType(database), history);
    }
  });

  test('a trailing statement terminator is rejected, not swallowed', () => {
    assert.equal(canonicalExpression('a = 1; DROP TABLE x'), null);
  });
});

describe('partial indexes', () => {
  const PARTIAL = `CREATE UNIQUE INDEX "plan_upgrade_requests_companyId_pending_key" ON "plan_upgrade_requests"("companyId") WHERE "status" = 'PENDING';`;

  test('a supported partial index is modelled with its predicate and is not unsupported', () => {
    const parsed = parseMigration(PARTIAL);
    assert.deepEqual(parsed.unsupported, []);
    assert.equal(parsed.indexes[0].predicate, `"status" = 'PENDING'`);
  });

  test('the database spelling of the same predicate compares equal; a different literal does not', () => {
    // pg_indexes spells the index unquoted, schema-qualified and with deparsed casts.
    // That form is read by parseIndexDef, the same path readInventory uses.
    const fromDatabase = parseIndexDef(
      'CREATE UNIQUE INDEX plan_upgrade_requests_companyId_pending_key ON public.plan_upgrade_requests USING btree ("companyId") WHERE (status = \'PENDING\'::text)',
    );
    const fromHistory = parseMigration(PARTIAL).indexes[0];
    assert.equal(normalizePredicate(fromDatabase.predicate), normalizePredicate(fromHistory.predicate));

    const otherLiteral = parseMigration(PARTIAL.replace("'PENDING'", "'pending'")).indexes[0];
    assert.notEqual(normalizePredicate(fromDatabase.predicate), normalizePredicate(otherLiteral.predicate));
  });

  test('a predicate with precedence the history spells differently is drift', () => {
    const a = parseMigration(`CREATE INDEX "i" ON "t"("c") WHERE a = 1 AND (b = 2 OR c = 3);`).indexes[0];
    const b = parseMigration(`CREATE INDEX "i" ON "t"("c") WHERE a = 1 AND b = 2 OR c = 3;`).indexes[0];
    assert.notEqual(normalizePredicate(a.predicate), normalizePredicate(b.predicate));
  });

  test('a predicate outside the grammar is unsupported', () => {
    const parsed = parseMigration(`CREATE INDEX "i" ON "t"("c") WHERE "c" ~ 'x';`);
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /partial index/);
  });
});

describe('the released history, as a whole', () => {
  const realEntries = () =>
    fs
      .readdirSync(MIGRATIONS)
      .sort()
      .filter((dir) => fs.existsSync(path.join(MIGRATIONS, dir, 'migration.sql')))
      .map((dir) => ({ name: dir, bytes: fs.readFileSync(path.join(MIGRATIONS, dir, 'migration.sql')) }));

  test('the released history, with its pins, has no unsupported item at all', () => {
    const entries = realEntries();
    const recordData = releasedDataNames(entries, readBaseline(BASELINE));
    const parsed = parseHistory(
      entries.map((entry) => ({ name: entry.name, sql: entry.bytes.toString('utf8') })),
      { recordData, pendingName: entries[entries.length - 1].name },
    );
    assert.deepEqual(parsed.unsupported, [], 'a new unsupported category must be reviewed, not absorbed');
    assert.equal(parsed.recordedData.length, 11, 'the eleven released data statements are recorded, not replayed');
  });

  test('without the pins, the same history keeps its released data statements unsupported', () => {
    const entries = realEntries();
    const parsed = parseHistory(entries.map((entry) => ({ name: entry.name, sql: entry.bytes.toString('utf8') })));
    const dataItems = parsed.unsupported.filter((message) => /^Data statement/.test(message));
    assert.equal(dataItems.length, 11);
  });

  test('the modelled objects the history declares are all present', () => {
    const entries = fs
      .readdirSync(MIGRATIONS)
      .sort()
      .filter((dir) => fs.existsSync(path.join(MIGRATIONS, dir, 'migration.sql')))
      .map((dir) => ({ name: dir, sql: fs.readFileSync(path.join(MIGRATIONS, dir, 'migration.sql'), 'utf8') }));
    const parsed = parseHistory(entries);
    const escalation = parsed.enums.find((entry) => entry.name === 'EscalationStage');
    assert.ok(escalation.values.includes('HEAD_NSPO_72H'));
    assert.ok(parsed.policies.length > 0);
    assert.ok(parsed.rowSecurity.length > 0);
    assert.ok(parsed.indexes.some((index) => index.predicate));
  });
});

describe('SQL value functions are keywords, not columns', () => {
  test('an unquoted current_user is the same expression whatever its case, and is not a column', () => {
    assert.equal(canonicalExpression('"ownerId" = current_user'), canonicalExpression('"ownerId" = CURRENT_USER'));
    assert.notEqual(canonicalExpression('"ownerId" = current_user'), canonicalExpression('"ownerId" = "current_user"'));
  });
});

describe('the report names every difference it finds', () => {
  test('RLS and policy differences appear in the rendered report, not only in the verdict', () => {
    const migration = parseMigration(
      'CREATE TABLE "W" ("id" TEXT NOT NULL);\nALTER TABLE "W" ENABLE ROW LEVEL SECURITY;\nCREATE POLICY "p" ON "W" USING (a = 1);',
    );
    const inventory = emptyInventory({
      tables: [{ name: 'W', columns: [{ name: 'id', type: 'text', notNull: true, default: null }] }],
      policies: [{ table: 'W', name: 'q', permissive: 'PERMISSIVE', command: 'ALL', roles: ['public'], using: null, check: null }],
    });
    const comparison = compareInventory(migration, inventory);
    const decision = decide(migration, inventory, comparison);
    const text = renderReport({
      target: { host: 'localhost', port: 55432, database: 'clone', role: 'postgres' },
      migration: { path: 'm.sql', sha256: '0'.repeat(64) },
      decision,
      findings: [],
      comparison,
      unsupported: [],
      inventory: { tables: 1, enums: 0, indexes: 0, foreignKeys: 0, primaryKeys: 0, policies: 1, rowSecurityTables: 0, ledger: { present: false } },
      status: 'REVIEW_REQUIRED',
      approval: 'NOT_GRANTED',
      mode: 'inspect',
      checksRun: 0,
    });
    assert.match(text, /row-level security on `W`/);
    assert.match(text, /policy `p` on `W`/);
    assert.match(text, /policy `q` on `W`/);
    assert.match(text, /policies:\*\* 1/);
  });
});

describe('recording released data statements (pinned, not replayed)', () => {
  const RELEASED = '20260101000000_released';
  const PENDING = '20260201000000_pending';
  const RELEASED_SQL = 'CREATE TABLE "t" ("x" INTEGER);\nUPDATE "t" SET "x" = 1;';

  test('a pinned released UPDATE is recorded, not unsupported', () => {
    const parsed = parseHistory(
      [{ name: RELEASED, sql: RELEASED_SQL }, { name: PENDING, sql: 'ALTER TABLE "t" ADD COLUMN "y" INTEGER;' }],
      { recordData: new Set([RELEASED]), pendingName: PENDING },
    );
    assert.deepEqual(parsed.unsupported, []);
    assert.equal(parsed.recordedData.length, 1);
    assert.equal(parsed.recordedData[0].migration, RELEASED);
    assert.match(parsed.recordedData[0].statement, /^UPDATE "t"/);
  });

  test('the migration under review is never recorded, even when it is named', () => {
    const parsed = parseHistory([{ name: PENDING, sql: 'UPDATE "t" SET "x" = 1;' }], {
      recordData: new Set([PENDING]),
      pendingName: PENDING,
    });
    assert.equal(parsed.recordedData.length, 0);
    assert.equal(parsed.unsupported.length, 1);
  });

  test('a released data statement not in the set stays unsupported', () => {
    const parsed = parseHistory([{ name: RELEASED, sql: RELEASED_SQL }], {
      recordData: new Set(),
      pendingName: PENDING,
    });
    assert.equal(parsed.unsupported.length, 1);
    assert.match(parsed.unsupported[0], /^Data statement/);
  });

  test('a WITH ... DML statement is recorded when the migration is pinned', () => {
    const parsed = parseHistory([{ name: RELEASED, sql: 'WITH r AS (SELECT 1) UPDATE "t" SET "x" = 1;' }], {
      recordData: new Set([RELEASED]),
      pendingName: PENDING,
    });
    assert.deepEqual(parsed.unsupported, []);
    assert.equal(parsed.recordedData.length, 1);
  });

  test('a data change inside a DO block is never recorded, even when pinned', () => {
    const parsed = parseHistory(
      [{ name: RELEASED, sql: 'DO $$ BEGIN UPDATE "t" SET "x" = 1; END $$;' }],
      { recordData: new Set([RELEASED]), pendingName: PENDING },
    );
    assert.equal(parsed.recordedData.length, 0);
    assert.equal(parsed.unsupported.length, 1);
  });

  test('releasedDataNames: a pin must match the exact bytes', () => {
    const bytes = Buffer.from(RELEASED_SQL);
    const entries = [{ name: RELEASED, bytes }, { name: PENDING, bytes: Buffer.from('SELECT 1;') }];
    const good = sha256Hex(bytes);
    assert.deepEqual([...releasedDataNames(entries, { lastReleasedMigration: RELEASED, releasedDataSha256: { [RELEASED]: good } })], [RELEASED]);
    assert.deepEqual([...releasedDataNames(entries, { lastReleasedMigration: RELEASED, releasedDataSha256: { [RELEASED]: '0'.repeat(64) } })], []);
  });

  test('releasedDataNames: a migration after the released boundary is never recorded', () => {
    const bytes = Buffer.from(RELEASED_SQL);
    const entries = [{ name: RELEASED, bytes }, { name: PENDING, bytes }];
    const pin = sha256Hex(bytes);
    const names = releasedDataNames(entries, { lastReleasedMigration: RELEASED, releasedDataSha256: { [RELEASED]: pin, [PENDING]: pin } });
    assert.deepEqual([...names], [RELEASED]);
  });

  test('releasedDataNames: a stale boundary is an error, not a silent empty set', () => {
    const entries = [{ name: RELEASED, bytes: Buffer.from('SELECT 1;') }];
    assert.throws(() => releasedDataNames(entries, { lastReleasedMigration: 'gone' }), /not in the history/);
  });

  test('readBaseline rejects a malformed pin map', () => {
    const file = path.join(fs.mkdtempSync(path.join(HERE, '.baseline-test-')), 'baseline.json');
    try {
      fs.writeFileSync(file, JSON.stringify({ lastReleasedMigration: RELEASED, releasedDataSha256: ['x'] }));
      assert.throws(() => readBaseline(file), /releasedDataSha256/);
    } finally {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  test('the committed pins are complete and exact (planReleasedPins finds no problem)', () => {
    const plan = planReleasedPins(readHistory(MIGRATIONS), readBaseline(BASELINE));
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.mismatched, []);
    assert.deepEqual(plan.stale, []);
    assert.deepEqual(plan.beyondBoundary, []);
    assert.equal(plan.required.length, 5);
  });

  test('a live migration with recorded data and no pin is reported as missing', () => {
    const history = readHistory(MIGRATIONS);
    const baseline = readBaseline(BASELINE);
    const pins = { ...baseline.releasedDataSha256 };
    const dropped = Object.keys(pins)[0];
    delete pins[dropped];
    const plan = planReleasedPins(history, { ...baseline, releasedDataSha256: pins });
    assert.deepEqual(plan.missing, [dropped]);
  });

  test('a pin that does not match the file is a mismatch, never a silent re-pin', () => {
    const history = readHistory(MIGRATIONS);
    const baseline = readBaseline(BASELINE);
    const pins = { ...baseline.releasedDataSha256, [Object.keys(baseline.releasedDataSha256)[0]]: '0'.repeat(64) };
    const plan = planReleasedPins(history, { ...baseline, releasedDataSha256: pins });
    assert.equal(plan.mismatched.length, 1);
  });

  test('a pin for a migration with no recorded data is stale', () => {
    const history = readHistory(MIGRATIONS);
    const baseline = readBaseline(BASELINE);
    const plainReleased = history.find((entry) => entry.name < baseline.lastReleasedMigration && !(entry.name in baseline.releasedDataSha256));
    const pins = { ...baseline.releasedDataSha256, [plainReleased.name]: sha256Hex(plainReleased.bytes) };
    const plan = planReleasedPins(history, { ...baseline, releasedDataSha256: pins });
    assert.deepEqual(plan.stale, [plainReleased.name]);
  });

  test('a pin after the released boundary is reported', () => {
    const history = readHistory(MIGRATIONS);
    const baseline = readBaseline(BASELINE);
    const pending = history[history.length - 1];
    const pins = { ...baseline.releasedDataSha256, [pending.name]: sha256Hex(pending.bytes) };
    const plan = planReleasedPins(history, { ...baseline, releasedDataSha256: pins });
    assert.deepEqual(plan.beyondBoundary, [pending.name]);
  });

  test('the CLI check exits 1 on a missing pin; --write adds it back, byte-identical to the committed file', () => {
    const dir = fs.mkdtempSync(path.join(HERE, '.pins-test-'));
    try {
      const baseline = readBaseline(BASELINE);
      const pins = { ...baseline.releasedDataSha256 };
      delete pins[Object.keys(pins)[0]];
      const baselineFile = path.join(dir, 'baseline.json');
      fs.writeFileSync(baselineFile, JSON.stringify({ ...baseline, releasedDataSha256: pins }, null, 2) + '\n');
      const before = fs.readFileSync(baselineFile, 'utf8');
      const silence = console.log;
      const silenceErr = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        assert.equal(pinsMain([], { migrationsDir: MIGRATIONS, baselineFile }), 1);
        assert.equal(pinsMain(['--write'], { migrationsDir: MIGRATIONS, baselineFile }), 0);
      } finally {
        console.log = silence;
        console.error = silenceErr;
      }
      // --write added the missing pin, and the file is byte-identical to the committed one.
      assert.equal(fs.readFileSync(baselineFile, 'utf8'), fs.readFileSync(BASELINE, 'utf8'));
      assert.notEqual(before, fs.readFileSync(baselineFile, 'utf8'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('--write refuses when a pin mismatches, and leaves the file alone', () => {
    const dir = fs.mkdtempSync(path.join(HERE, '.pins-test-'));
    try {
      const baseline = readBaseline(BASELINE);
      const pins = { ...baseline.releasedDataSha256, [Object.keys(baseline.releasedDataSha256)[0]]: '0'.repeat(64) };
      const baselineFile = path.join(dir, 'baseline.json');
      const body = JSON.stringify({ ...baseline, releasedDataSha256: pins }, null, 2) + '\n';
      fs.writeFileSync(baselineFile, body);
      const silence = console.log;
      const silenceErr = console.error;
      console.log = () => {};
      console.error = () => {};
      try {
        assert.equal(pinsMain(['--write'], { migrationsDir: MIGRATIONS, baselineFile }), 1);
      } finally {
        console.log = silence;
        console.error = silenceErr;
      }
      assert.equal(fs.readFileSync(baselineFile, 'utf8'), body);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('clone foreign keys carry whether they are validated', () => {
  test('a NOT VALID key is read as not validated, and a validated key as validated', async () => {
    // pg_get_constraintdef appends NOT VALID to a key that is not yet checked against its rows.
    const client = catalogClient(
      new Map([
        [
          QUERIES.constraints,
          [
            {
              name: 'Widget_a_fkey',
              type: 'f',
              table_name: 'Widget',
              validated: false,
              definition: 'FOREIGN KEY ("a") REFERENCES "Widget"(id) ON DELETE RESTRICT NOT VALID',
            },
            {
              name: 'Widget_b_fkey',
              type: 'f',
              table_name: 'Widget',
              validated: true,
              definition: 'FOREIGN KEY ("b") REFERENCES "Widget"(id) ON DELETE RESTRICT',
            },
          ],
        ],
      ]),
    );
    const inventory = await readInventory(client);
    const a = inventory.foreignKeys.find((k) => k.name === 'Widget_a_fkey');
    const b = inventory.foreignKeys.find((k) => k.name === 'Widget_b_fkey');
    assert.equal(a.validated, false);
    assert.equal(b.validated, true);
    assert.deepEqual(a.columns, ['a']);
  });
});

