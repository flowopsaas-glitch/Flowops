/**
 * Tests for prisma/migrations/20261119090000_partial_unique_integrity.
 *
 * WHY THIS RUNS A REAL POSTGRES
 * -----------------------------
 * The risk in this migration is the data, not the DDL. `CREATE UNIQUE INDEX`
 * is two lines and obviously correct; what aborts a deploy at 02:00 is a
 * duplicate row that has been sitting in the table since before the constraint
 * existed. A test that only checks the SQL parses would pass happily and then
 * fail in production.
 *
 * So this boots PGlite — real PostgreSQL compiled to WASM, no server needed —
 * creates the two tables, seeds duplicates shaped like the failures the
 * constraints exist to prevent, and applies the actual migration.sql from disk
 * (read and split, never copied, so the test cannot drift from what ships).
 *
 * It asserts the interesting directions:
 *   * the index CANNOT be created before de-duplication, which is what proves
 *     the dedup step is load-bearing rather than ceremony;
 *   * after de-duplication it CAN, and the constraint is genuinely enforced
 *     against a new duplicate insert;
 *   * the NULL and non-SUCCESS cases are NOT constrained — the whole reason
 *     these are partial indexes;
 *   * the row that survives de-duplication is the right one, and the losers
 *     are relabelled, not deleted.
 *
 * Runs under `node --test` rather than jest, like the other PGlite tests:
 * jest's CJS runtime cannot perform the dynamic ESM import PGlite needs
 * without --experimental-vm-modules.
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATION = join(
  HERE,
  '..',
  'prisma',
  'migrations',
  '20261119090000_partial_unique_integrity',
  'migration.sql',
);

const MARKER = '-- ── The constraints themselves';

/**
 * The real migration, split into its two halves at the section marker.
 *
 * Split line-wise, not on the marker substring: the marker is a full-width rule
 * (`-- ── The constraints themselves ─────…`) and a substring split leaves the
 * trailing dashes behind as a syntax error.
 */
function readMigration() {
  const lines = readFileSync(MIGRATION, 'utf8').split('\n');
  const at = lines.findIndex((l) => l.startsWith(MARKER));
  assert.ok(at > 0, 'migration must keep the section marker this test splits on');
  return { dedup: lines.slice(0, at).join('\n'), indexes: lines.slice(at + 1).join('\n') };
}

const DDL = `
  CREATE TABLE "order_sync_logs" (
    "id" text PRIMARY KEY,
    "integrationId" text NOT NULL,
    "companyId" text NOT NULL,
    "externalOrderId" text,
    "waybillId" text,
    "status" text NOT NULL,
    "errorMessage" text,
    "createdAt" timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE "plan_upgrade_requests" (
    "id" text PRIMARY KEY,
    "companyId" text NOT NULL,
    "status" text NOT NULL,
    "requestedPlan" text NOT NULL,
    "decisionNote" text,
    "createdAt" timestamptz NOT NULL DEFAULT now()
  );
`;

/**
 * Seed data shaped like the two failures:
 *
 *   order_sync_logs — integration i1 ingested order 1001 successfully three
 *   times (three webhook retries that raced), integration i2 ingested the same
 *   order number 1001 once (correct data, must not be touched), i1 failed twice
 *   on order 1002 with no external id on one of them (legitimate, must not be
 *   constrained).
 *
 *   plan_upgrade_requests — company c1 has three PENDING requests, c2 has one,
 *   c3 has only historical APPROVED/REJECTED rows.
 */
const SEED = `
  INSERT INTO "order_sync_logs" ("id","integrationId","companyId","externalOrderId","waybillId","status","errorMessage","createdAt") VALUES
    ('s-1','i1','c1','1001','w-first', 'SUCCESS', NULL,'2026-01-01T00:00:00Z'),
    ('s-2','i1','c1','1001','w-second','SUCCESS', NULL,'2026-01-01T00:00:05Z'),
    ('s-3','i1','c1','1001','w-third', 'SUCCESS', NULL,'2026-01-01T00:00:10Z'),
    ('s-4','i2','c2','1001','w-other', 'SUCCESS', NULL,'2026-01-02T00:00:00Z'),
    ('s-5','i1','c1','1002', NULL,     'FAILED',  'timeout','2026-01-03T00:00:00Z'),
    ('s-6','i1','c1','1002', NULL,     'FAILED',  'timeout again','2026-01-03T00:00:01Z'),
    ('s-7','i1','c1', NULL,  NULL,     'SUCCESS', NULL,'2026-01-04T00:00:00Z'),
    ('s-8','i1','c1', NULL,  NULL,     'SUCCESS', NULL,'2026-01-04T00:00:01Z'),
    ('s-9','i1','c1','1003','w-skip',  'SKIPPED', NULL,'2026-01-05T00:00:00Z');

  INSERT INTO "plan_upgrade_requests" ("id","companyId","status","requestedPlan","decisionNote","createdAt") VALUES
    ('p-1','c1','PENDING',  'professional',    NULL,'2026-01-01T00:00:00Z'),
    ('p-2','c1','PENDING',  'professional_10', NULL,'2026-01-02T00:00:00Z'),
    ('p-3','c1','PENDING',  'enterprise',      NULL,'2026-01-03T00:00:00Z'),
    ('p-4','c2','PENDING',  'professional',    NULL,'2026-01-04T00:00:00Z'),
    ('p-5','c3','APPROVED', 'professional',    'ok','2026-01-05T00:00:00Z'),
    ('p-6','c3','REJECTED', 'enterprise',      'no','2026-01-06T00:00:00Z'),
    ('p-7','c3','REJECTED', 'enterprise',      'no','2026-01-07T00:00:00Z');
`;

const rows = async (db, sql) => (await db.query(sql)).rows;

let PGlite;
let fresh; // () => Promise<db> seeded with DDL + SEED

before(async () => {
  ({ PGlite } = await import('@electric-sql/pglite'));
  fresh = async () => {
    const db = await new PGlite();
    await db.exec(DDL);
    await db.exec(SEED);
    return db;
  };
});

describe('the constraints cannot be created while duplicates exist', () => {
  test('index creation fails before de-duplication (the dedup step is load-bearing)', async () => {
    const { indexes } = readMigration();
    const db = await fresh();
    await assert.rejects(
      db.exec(indexes),
      /could not create unique index|duplicate key value/i,
      'the migration must fail here — otherwise the dedup step is ceremony',
    );
  });
});

describe('after de-duplication', () => {
  const applyMigration = async (db) => {
    const { dedup, indexes } = readMigration();
    await db.exec(dedup);
    await db.exec(indexes);
  };

  test('the constraints install cleanly', async () => {
    const db = await fresh();
    await applyMigration(db);
    const installed = await rows(
      db,
      `SELECT indexname FROM pg_indexes WHERE indexname IN
       ('order_sync_logs_integrationId_externalOrderId_success_key','plan_upgrade_requests_companyId_pending_key')
       ORDER BY indexname`,
    );
    assert.equal(installed.length, 2);
  });

  test('applying it twice changes nothing (idempotent)', async () => {
    const db = await fresh();
    await applyMigration(db);
    await applyMigration(db);
    const state = await rows(
      db,
      `SELECT "id","status" FROM "order_sync_logs" ORDER BY "id"`,
    );
    assert.deepEqual(
      state.filter((r) => r.id.startsWith('s-1') || r.id === 's-2' || r.id === 's-3'),
      [
        { id: 's-1', status: 'SUCCESS' },
        { id: 's-2', status: 'SKIPPED' },
        { id: 's-3', status: 'SKIPPED' },
      ],
    );
  });

  test('the OLDEST success is kept and the later ones are relabelled, not deleted', async () => {
    const db = await fresh();
    await applyMigration(db);
    const state = await rows(
      db,
      `SELECT "id","status","waybillId","errorMessage" FROM "order_sync_logs"
       WHERE "integrationId" = 'i1' AND "externalOrderId" = '1001' ORDER BY "id"`,
    );
    assert.equal(state.length, 3, 'no row may be deleted — this is an audit table');
    assert.equal(state[0].status, 'SUCCESS');
    assert.equal(state[0].waybillId, 'w-first', 'the first ingestion is the one that shipped');
    assert.equal(state[1].status, 'SKIPPED');
    assert.equal(state[2].status, 'SKIPPED');
    // The duplicate waybills stay findable: that list is what an operator needs
    // after this migration, not before it.
    assert.match(state[1].errorMessage, /w-second/);
    assert.match(state[1].errorMessage, /w-first/);
    assert.match(state[1].errorMessage, /Duplicate ingestion merged/);
  });

  test('another integration is untouched, even with the same order number', async () => {
    const db = await fresh();
    await applyMigration(db);
    const other = await rows(
      db,
      `SELECT "id","status" FROM "order_sync_logs" WHERE "integrationId" = 'i2'`,
    );
    assert.deepEqual(other, [{ id: 's-4', status: 'SUCCESS' }]);
  });

  test('a new duplicate SUCCESS insert is rejected', async () => {
    const db = await fresh();
    await applyMigration(db);
    await assert.rejects(
      db.exec(
        `INSERT INTO "order_sync_logs" ("id","integrationId","companyId","externalOrderId","waybillId","status")
         VALUES ('s-new','i1','c1','1001','w-fourth','SUCCESS')`,
      ),
      /duplicate key value violates unique constraint/i,
    );
  });

  test('NULL external ids and non-SUCCESS rows are NOT constrained', async () => {
    // The whole reason these are partial indexes. A plain unique index would
    // either do nothing here (NULLs are distinct in Postgres) or forbid the
    // retry rows the failure path depends on.
    const db = await fresh();
    await applyMigration(db);
    await db.exec(
      `INSERT INTO "order_sync_logs" ("id","integrationId","companyId","externalOrderId","waybillId","status")
       VALUES
         ('s-null-1','i1','c1',NULL, NULL,'SUCCESS'),
         ('s-null-2','i1','c1',NULL, NULL,'SUCCESS'),
         ('s-fail-1','i1','c1','1001', NULL,'FAILED'),
         ('s-fail-2','i1','c1','1001', NULL,'FAILED'),
         ('s-skip-1','i1','c1','1001', NULL,'SKIPPED')`,
    );
    const after = await rows(
      db,
      `SELECT "status", COUNT(*)::int AS n FROM "order_sync_logs"
       WHERE "externalOrderId" = '1001' GROUP BY "status" ORDER BY "status"`,
    );
    // SUCCESS is 2, not 1: this query is not integration-scoped, so i2's own
    // successful ingestion of order 1001 is counted alongside i1's — which is
    // the point. Two integrations, one order number, no violation.
    assert.deepEqual(after, [
      { status: 'FAILED', n: 2 },
      { status: 'SKIPPED', n: 3 },
      { status: 'SUCCESS', n: 2 },
    ]);
  });

  test('the NEWEST pending upgrade request is kept and older ones are closed', async () => {
    const db = await fresh();
    await applyMigration(db);
    const state = await rows(
      db,
      `SELECT "id","status","decisionNote" FROM "plan_upgrade_requests"
       WHERE "companyId" = 'c1' ORDER BY "id"`,
    );
    assert.equal(state.length, 3, 'no row may be deleted');
    const kept = state.find((r) => r.status === 'PENDING');
    assert.equal(kept.id, 'p-3', 'the tenant’s most recent intent is what survives');
    for (const closed of state.filter((r) => r.status === 'REJECTED')) {
      assert.match(closed.decisionNote, /superseded by a newer/i);
      assert.match(closed.decisionNote, /p-3/);
    }
  });

  test('a second pending request for one company is rejected, while history is not', async () => {
    const db = await fresh();
    await applyMigration(db);
    await assert.rejects(
      db.exec(
        `INSERT INTO "plan_upgrade_requests" ("id","companyId","status","requestedPlan")
         VALUES ('p-new','c2','PENDING','enterprise')`,
      ),
      /duplicate key value violates unique constraint/i,
    );
    // c3's two REJECTED rows and one APPROVED row coexist — only PENDING is
    // constrained, which is the entire point of the predicate.
    await db.exec(
      `INSERT INTO "plan_upgrade_requests" ("id","companyId","status","requestedPlan")
       VALUES
         ('p-hist-1','c3','REJECTED','enterprise'),
         ('p-hist-2','c3','APPROVED','enterprise')`,
    );
    const history = await rows(
      db,
      `SELECT COUNT(*)::int AS n FROM "plan_upgrade_requests" WHERE "companyId" = 'c3'`,
    );
    assert.equal(history[0].n, 5);
  });

  test('a company may open a new request after the previous one is decided', async () => {
    const db = await fresh();
    await applyMigration(db);
    await db.exec(`UPDATE "plan_upgrade_requests" SET "status" = 'APPROVED' WHERE "id" = 'p-3'`);
    await db.exec(
      `INSERT INTO "plan_upgrade_requests" ("id","companyId","status","requestedPlan")
       VALUES ('p-next','c1','PENDING','enterprise')`,
    );
    const pending = await rows(
      db,
      `SELECT "id" FROM "plan_upgrade_requests" WHERE "companyId" = 'c1' AND "status" = 'PENDING'`,
    );
    assert.deepEqual(pending, [{ id: 'p-next' }]);
  });
});
