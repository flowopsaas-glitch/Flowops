/**
 * The shared-row RLS policy, executed against a real PostgreSQL (PGlite).
 *
 * WHY THIS FILE EXISTS
 *
 * `rail_schedule_imports` and `rail_schedule_rows` hold two populations: a
 * tenant import carries that tenant's companyId, and a shared Transnet import —
 * published by the owner console for every entitled tenant — carries NULL.
 * Those rows were moved from `app_tenant_guard` to `app_tenant_guard_shared` in
 * migration 20261118090000, and that move is load-bearing in two directions at
 * once. Asserting it in TypeScript would only test our reading of the SQL.
 *
 * WHAT IT PINS
 *
 *   BEFORE the migration, with a tenant set, the shared row is INVISIBLE —
 *   `NULL = 'co-1'` is NULL, not TRUE, so the strict clause matches it in no
 *   branch. That is why the timetable reads could not simply be wrapped in
 *   withTenant: doing so would have removed every shared timetable from every
 *   tenant's view.
 *
 *   BEFORE the migration, with no context and rls_strict on, NOTHING matches —
 *   not even the shared row. That is the Phase 2 breakage: the owner endpoints
 *   would have started returning empty, with a 200 and no error.
 *
 *   AFTER it, the shared row is readable by a tenant and readable with no
 *   context under Phase 2, and another tenant's row is never readable.
 *
 * It also runs the migration's own SQL text, so the migration cannot drift from
 * what is asserted here — and a syntax error in it fails here instead of in CI.
 *
 * Runs under `node --test` rather than jest, like the other PGlite tests:
 * jest's CJS runtime cannot perform the dynamic ESM import PGlite needs without
 * --experimental-vm-modules.
 *
 * A NOTE ON THE ROLE
 *
 * PGlite connects as the initdb superuser, and a superuser BYPASSES row level
 * security outright — `FORCE ROW LEVEL SECURITY` notwithstanding. Every query
 * below therefore runs as an unprivileged role, which is what the API connects
 * as. Without the `SET LOCAL ROLE`, all rows are visible in every scenario and
 * this file proves nothing.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '..', 'prisma', 'migrations');

const RLS_MIGRATION = join(MIGRATIONS, '20261012210000_rls_tenant_isolation', 'migration.sql');
const LADDER_MIGRATION = join(
  MIGRATIONS, '20261111090000_rail_network_escalation_ladder', 'migration.sql',
);
// The migration under test, read as text so the SQL itself is what runs.
const SHARED_MIGRATION = join(
  MIGRATIONS, '20261118090000_rail_schedule_shared_rows', 'migration.sql',
);

const TABLES = ['rail_schedule_imports', 'rail_schedule_rows'];

/** A function's full definition, taken verbatim from the migration that defines it. */
function sqlFunction(source, name) {
  const m = source.match(
    new RegExp(`CREATE OR REPLACE FUNCTION ${name}[\\s\\S]*?\\$\\$[\\s\\S]*?\\$\\$;`, 'm'),
  );
  assert.ok(m, `could not find ${name} in the migration — did it move?`);
  return m[0];
}

let PGlite;
let db;

/** One scenario in its own transaction: role, strict flag, optional tenant. */
async function visible({ strict = 'off', companyId } = {}) {
  await db.exec('BEGIN');
  try {
    await db.exec('SET LOCAL ROLE app_role');
    await db.exec(`SET LOCAL app.rls_strict = '${strict}'`);
    if (companyId !== undefined) {
      await db.query(`SELECT set_config('app.company_id', $1, true)`, [companyId]);
    }
    const r = await db.query(`SELECT id FROM "rail_schedule_imports" ORDER BY id`);
    return r.rows.map((row) => row.id);
  } finally {
    await db.exec('COMMIT');
  }
}

before(async () => {
  ({ PGlite } = await import('@electric-sql/pglite'));
  db = await PGlite.create();

  const rls = readFileSync(RLS_MIGRATION, 'utf8');
  const ladder = readFileSync(LADDER_MIGRATION, 'utf8');

  // Both guards, exactly as the database defines them.
  await db.exec(sqlFunction(rls, 'app_tenant'));
  await db.exec(sqlFunction(rls, 'app_tenant_guard'));
  await db.exec(sqlFunction(ladder, 'app_tenant_guard_shared'));

  // Stand-ins for the two tables: only companyId matters to the policy.
  for (const table of TABLES) {
    await db.exec(`CREATE TABLE "${table}" ("id" TEXT, "companyId" TEXT);`);
    await db.exec(`ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;`);
    await db.exec(`ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;`);
    // The policy these tables shipped with, before the migration under test.
    await db.exec(`CREATE POLICY "tenant_isolation" ON "${table}"
      USING (app_tenant_guard("companyId")) WITH CHECK (app_tenant_guard("companyId"));`);
  }
  await db.exec(
    `INSERT INTO "rail_schedule_imports" VALUES ('shared', NULL), ('mine', 'co-1'), ('theirs', 'co-2');`,
  );

  // An unprivileged role: the API does not connect as the superuser.
  await db.exec('CREATE ROLE app_role NOLOGIN;');
  for (const table of TABLES) {
    await db.exec(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO app_role;`);
  }
});

after(async () => {
  if (db) await db.close();
});

describe('the strict guard cannot see a shared row — the reason for the migration', () => {
  test('a tenant context hides the shared timetable entirely', async () => {
    // The regression that stopped these reads being scoped: NULL matches no
    // branch of `app_tenant_guard` once a tenant is named.
    const rows = await visible({ strict: 'on', companyId: 'co-1' });
    assert.deepEqual(rows, ['mine']);
  });

  test('Phase 2 with no context matches nothing at all', async () => {
    // The breakage the migration prevents: rls_strict closes the fallback, so
    // even the platform's own rows disappear and the owner endpoints go quiet
    // with a 200.
    const rows = await visible({ strict: 'on' });
    assert.deepEqual(rows, []);
  });

  test('a tenant never sees another tenant’s import', async () => {
    const rows = await visible({ strict: 'off', companyId: 'co-1' });
    assert.ok(!rows.includes('theirs'));
  });
});

describe('the shared guard, applied by the migration', () => {
  test('the migration applies against a database that already has the strict policy', async () => {
    // Ordering matters: the block above asserts the BEFORE behaviour, so the
    // migration has to be applied here rather than in the shared `before`.
    // node:test runs these in declaration order; do not move this test.
    //
    // Runs the real SQL text, so a syntax error or a dropped table fails here
    // rather than in CI — and it proves the DROP/CREATE is safe to re-run.
    await db.exec(readFileSync(SHARED_MIGRATION, 'utf8'));
  });

  test('a tenant sees its own imports AND the shared ones', async () => {
    const rows = await visible({ strict: 'on', companyId: 'co-1' });
    assert.deepEqual(rows, ['mine', 'shared']);
  });

  test('the shared timetable survives Phase 2 with no context', async () => {
    // The whole point: `companyId IS NULL` is admitted on its own, so the owner
    // surface keeps working once rls_strict is switched on.
    const rows = await visible({ strict: 'on' });
    assert.deepEqual(rows, ['shared']);
  });

  test('still never exposes another tenant’s import', async () => {
    for (const strict of ['on', 'off']) {
      const rows = await visible({ strict, companyId: 'co-1' });
      assert.ok(!rows.includes('theirs'), `theirs leaked with strict=${strict}`);
    }
  });
});
