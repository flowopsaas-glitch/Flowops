import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCheck } from './cross-tenant-check.mjs';

/**
 * A fake `pg` module that models the database side of tenant isolation:
 *   - rows are visible only when app.company_id matches (fail-closed with no context)
 *   - WITH CHECK rejects moving a row to another company (SQLSTATE 42501)
 *   - BEGIN/ROLLBACK restore a snapshot; COMMIT keeps the writes
 *   - the tenant context is transaction-local: cleared on COMMIT and ROLLBACK
 * `mode` injects one defect at a time so each check can be shown to catch its own leak.
 * This is a MODEL of PostgreSQL behaviour. The real engine is exercised by the scratch-database run.
 */
function fakePg(mode = 'correct') {
  const initial = [
    { id: 'a1', companyId: 'co_A', name: 'Client A' },
    { id: 'b1', companyId: 'co_B', name: 'Client B' },
  ];
  const store = { rows: structuredClone(initial) };
  const state = { ctx: null, snapshot: null };
  const tables = [
    { table: 'clients', rls: mode !== 'no-rls-table', force: mode !== 'not-forced', policies: mode === 'no-policy' ? 0 : 1 },
    { table: 'drivers', rls: mode !== 'no-rls-drivers', force: true, policies: 1 },
  ];

  const visible = () => {
    if (mode === 'leak-read') return store.rows;
    if (mode === 'no-ctx-open' && state.ctx === null) return store.rows;
    if (state.ctx === null) return [];
    if (mode === 'broken-owner' && state.ctx === 'co_A') return [];
    return store.rows.filter((r) => r.companyId === state.ctx);
  };
  const ok = (rows = [], rowCount = rows.length) => ({ rows, rowCount });
  const endTx = () => {
    if (mode !== 'session-leak') state.ctx = null;
  };

  class Client {
    async connect() {}
    async end() {}
    async query(sql, params = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q === 'BEGIN') { state.snapshot = structuredClone(store.rows); return ok(); }
      if (q === 'COMMIT') { state.snapshot = null; endTx(); return ok(); }
      if (q === 'ROLLBACK') {
        store.rows = state.snapshot ?? store.rows;
        state.snapshot = null;
        endTx();
        return ok();
      }
      if (q.startsWith("SELECT set_config('app.company_id'")) { state.ctx = params[0]; return ok([{}], 1); }
      if (q.startsWith("SELECT current_setting('app.company_id'")) return ok([{ c: state.ctx }]);
      if (q.startsWith('SELECT current_user AS u')) {
        return ok([{ u: 'flowops_app', rolsuper: false, rolbypassrls: mode === 'bypass' }]);
      }
      if (q.startsWith("SELECT current_setting('app.rls_strict'")) {
        return ok([{ s: mode === 'rls-off' ? 'off' : 'on' }]);
      }
      if (q === 'SELECT 1 FROM "driver_refresh_tokens" LIMIT 1') {
        if (mode === 'unreadable-child') {
          const denied = new Error('permission denied for table driver_refresh_tokens');
          denied.code = '42501';
          throw denied;
        }
        if (mode === 'unreadable-child-leaks') return ok([{ '?column?': 1 }], 1);
      }
      if (q.startsWith('SELECT c.relname AS "table"')) return ok(tables);
      if (q.startsWith('SELECT c.relname AS "unprotected"')) {
        if (mode === 'unclassified') return ok([{ unprotected: 'audit_logs' }]);
        if (mode === 'unlisted') return ok([{ unprotected: 'legacy_table' }]);
        return ok([]);
      }
      if (q.startsWith('SELECT cc.relname AS child')) {
        if (mode === 'unreadable-child' || mode === 'unreadable-child-leaks') {
          return ok([
            { child: 'driver_refresh_tokens', fkcol: 'driverId', parent: 'drivers', pkcol: 'id', childReadable: false, parentReadable: true },
          ]);
        }
        if (mode === 'unreadable-parent') {
          return ok([
            { child: 'driver_refresh_tokens', fkcol: 'driverId', parent: 'drivers', pkcol: 'id', childReadable: true, parentReadable: false },
          ]);
        }
        return ok(mode === 'child-leak'
          ? [{ child: 'invoice_items', fkcol: 'invoiceId', parent: 'invoices', pkcol: 'id', childReadable: true, parentReadable: true }]
          : []);
      }
      if (q.startsWith('SELECT c.relname AS child, a1.attname AS fkcol')) {
        return ok(mode === 'child-leak-2'
          ? [{ child: 'bin_locations', fkcol: 'zoneId', mid: 'warehouse_zones', midpk: 'id', midfk: 'warehouseId', grand: 'warehouses', grandpk: 'id', childReadable: true, midReadable: true, grandReadable: true }]
          : []);
      }
      const childCount = q.match(/^SELECT count\(\*\)::int AS n FROM "([a-z_]+)" ch/);
      if (childCount) {
        const leaky = (mode === 'child-leak' && childCount[1] === 'invoice_items') || (mode === 'child-leak-2' && childCount[1] === 'bin_locations');
        return ok([{ n: leaky ? 1 : 0 }]);
      }
      if (q.startsWith('SELECT t.relname AS "tbl"')) {
        return ok(params[0].map((t) => ({
          tbl: t,
          can_read: (mode === 'credential-grant' && t === 'owner_users') || (mode === 'platform-grant' && t === 'mrr_snapshots'),
        })));
      }
      if (q === 'SELECT count(*)::int AS n FROM clients WHERE id = $1') {
        return ok([{ n: visible().filter((r) => r.id === params[0]).length }]);
      }
      if (q === 'SELECT count(*)::int AS n FROM clients WHERE "companyId" = $1') {
        return ok([{ n: visible().filter((r) => r.companyId === params[0]).length }]);
      }
      if (q === 'UPDATE clients SET "companyId" = $1 WHERE id = $2') {
        const [newCompany, id] = params;
        const targets = visible().filter((r) => r.id === id);
        if (mode !== 'leak-check' && targets.some((r) => newCompany !== state.ctx)) {
          const err = new Error('new row violates row-level security policy');
          err.code = '42501';
          throw err;
        }
        targets.forEach((r) => { r.companyId = newCompany; });
        return ok([], targets.length);
      }
      if (q === 'UPDATE clients SET name = name WHERE id = $1') {
        const targets = mode === 'leak-update'
          ? store.rows.filter((r) => r.id === params[0])
          : visible().filter((r) => r.id === params[0]);
        return ok([], targets.length);
      }
      if (q === 'DELETE FROM clients WHERE id = $1') {
        const targets = mode === 'leak-update'
          ? store.rows.filter((r) => r.id === params[0])
          : visible().filter((r) => r.id === params[0]);
        store.rows = store.rows.filter((r) => !targets.includes(r));
        return ok([], targets.length);
      }
      throw new Error(`fake pg: unexpected SQL: ${q}`);
    }
  }
  return { pgModule: { Client }, store, initial };
}

const dbEnv = {
  DATABASE_URL_APP: 'postgres://flowops_app@db.invalid/flowops',
  DB_APP_ROLE: 'flowops_app',
  XT_CLIENT_A: 'a1',
  XT_CLIENT_B: 'b1',
  XT_COMPANY_A: 'co_A',
  XT_COMPANY_B: 'co_B',
};

const noFetch = async () => { throw new Error('the HTTP layer must not run in a DB-only test'); };

async function runDb(mode, extraEnv = {}) {
  const fake = fakePg(mode);
  const out = await runCheck({ ...dbEnv, ...extraEnv }, { fetchImpl: noFetch, pgModule: fake.pgModule });
  return { ...out, fake };
}

const statusOf = (results, id) => results.find((r) => r.id === id)?.status;
const DB_IDS = ['D01', 'D02', 'D03', 'D04', 'D05', 'D06', 'D07', 'D08', 'D09', 'D10', 'D11', 'D12', 'D13', 'D14', 'D15', 'D16'];

test('correct database: D01 to D13 all pass, none skipped, and rolled-back writes leave the data untouched', async () => {
  const { results, verdict, fake } = await runDb('correct');
  for (const id of DB_IDS) assert.equal(statusOf(results, id), 'PASS', `${id} should pass`);
  assert.equal(verdict.code, 0);
  assert.deepEqual(fake.store.rows, fake.initial, 'no write survived');
});

const DB_LEAKS = [
  ['rls-off', ['D02'], 'the strict flag is off, so the role is not fail-closed'],
  ['bypass', ['D01'], 'the application role has BYPASSRLS'],
  ['no-ctx-open', ['D03'], 'with no tenant context, every row is visible'],
  ['broken-owner', ['D04'], "the owner cannot see its own client (control fails, so the others mean nothing)"],
  ['leak-read', ['D05', 'D06'], "tenant B reads tenant A's client, and lists A's rows by companyId"],
  ['leak-check', ['D08'], 'tenant B moves a row into tenant A and WITH CHECK does not stop it'],
  ['leak-update', ['D09', 'D10'], "tenant B updates and deletes tenant A's row"],
  ['session-leak', ['D12', 'D13'], 'tenant context persists after COMMIT on a reused connection'],
  ['no-rls-table', ['D11'], 'a tenant table has RLS disabled'],
  ['not-forced', ['D11'], 'a tenant table has RLS enabled but not forced'],
  ['no-policy', ['D11'], 'a tenant table has RLS enabled but no policy (default deny hides the gap)'],
  ['unclassified', ['D14'], 'a table with no companyId and no RLS is not classified'],
  ['child-leak', ['D15'], "a child table shows rows whose parent belongs to another tenant"],
  ['child-leak-2', ['D15'], 'a two-hop child (bin_locations via warehouse_zones) shows rows whose warehouse belongs to another tenant'],
  ['platform-grant', ['D16'], 'the application role can read mrr_snapshots (platform table, per-tenant revenue)'],
  ['credential-grant', ['D16'], 'the application role can read owner_users (credential table)'],
];

for (const [mode, expectedFailures, description] of DB_LEAKS) {
  test(`${mode}: ${description}, and ${expectedFailures.join(', ')} fail`, async () => {
    const { results, verdict } = await runDb(mode);
    for (const id of expectedFailures) assert.equal(statusOf(results, id), 'FAIL', `${id} must fail for ${mode}`);
    assert.equal(verdict.code, 1);
  });
}

test('an exempt table (RLS_EXEMPT_TABLES) is listed by name and does not fail coverage', async () => {
  const { results, verdict } = await runDb('no-rls-drivers', { RLS_EXEMPT_TABLES: 'drivers' });
  assert.equal(statusOf(results, 'D11'), 'PASS');
  assert.match(results.find((r) => r.id === 'D11').detail, /exempt by RLS_EXEMPT_TABLES: drivers/);
  assert.equal(verdict.code, 0);
});

test('a table missing from the classification file is named, and RLS_EXEMPT_TABLES resolves it', async () => {
  const open = await runDb('unlisted');
  assert.match(open.results.find((r) => r.id === 'D14').detail, /legacy_table \(not classified\)/);
  const classified = await runDb('unlisted', { RLS_EXEMPT_TABLES: 'legacy_table' });
  assert.equal(statusOf(classified.results, 'D14'), 'PASS');
});

test('an unprotected table that is not classified fails D14 (audit_logs is protected now, so it is not in this list)', async () => {
  const open = await runDb('unclassified');
  assert.equal(statusOf(open.results, 'D14'), 'FAIL');
  assert.match(open.results.find((r) => r.id === 'D14').detail, /audit_logs \(not classified\)/);
});

test('a table that is not exempt and has RLS disabled fails coverage and names the table', async () => {
  const { results } = await runDb('no-rls-drivers');
  assert.equal(statusOf(results, 'D11'), 'FAIL');
  assert.match(results.find((r) => r.id === 'D11').detail, /drivers \(no RLS\)/);
});

test('a leaky database never reports PASS, even if only one check fails', async () => {
  const { verdict } = await runDb('leak-update');
  assert.equal(verdict.code, 1);
  assert.match(verdict.label, /FAIL/);
});

test('connecting as the wrong role is caught before any isolation claim is made', async () => {
  const fake = fakePg('correct');
  const out = await runCheck({ ...dbEnv, DB_APP_ROLE: 'postgres' }, { fetchImpl: noFetch, pgModule: fake.pgModule });
  assert.equal(statusOf(out.results, 'D01'), 'FAIL');
  assert.equal(out.verdict.code, 1);
});

test('CREDENTIAL_TABLES adds to the D16 list and cannot narrow it', async () => {
  // owner_users is readable in this fake. Naming only another table must not hide it.
  const narrowed = await runDb('credential-grant', { CREDENTIAL_TABLES: 'refresh_tokens' });
  assert.equal(statusOf(narrowed.results, 'D16'), 'FAIL');
  // An extra table is added to the default set. The default still applies.
  const added = await runDb('platform-grant', { CREDENTIAL_TABLES: 'legacy_table' });
  assert.equal(statusOf(added.results, 'D16'), 'FAIL');
  assert.match(added.results.find((r) => r.id === 'D16').detail, /mrr_snapshots/);
});

test('a classification entry that is no longer unprotected is reported without failing D14', async () => {
  const { results } = await runDb('correct');
  const d14 = results.find((r) => r.id === 'D14');
  assert.equal(d14.status, 'PASS');
  assert.match(d14.detail, /no longer unprotected, so the file needs pruning/);
});

test('a child table the application role cannot read is PROVEN denied (42501 as each tenant), so D15 passes on evidence, not on a skip', async () => {
  const { results, fake } = await runDb('unreadable-child');
  assert.equal(statusOf(results, 'D15'), 'PASS');
  const detail = results.find((r) => r.id === 'D15').detail;
  assert.match(detail, /1 child table\(s\) denied to flowops_app .*42501.*driver_refresh_tokens/);
  assert.doesNotMatch(detail, /not run/, 'nothing may be described as not run');
  assert.deepEqual(fake.store.rows, fake.initial, 'no write survived');
});

test('a child the catalogue calls unreadable, but a read returns rows, is a D15 FAIL: the privilege view and the database disagree', async () => {
  const { results, verdict } = await runDb('unreadable-child-leaks');
  assert.equal(statusOf(results, 'D15'), 'FAIL');
  assert.match(results.find((r) => r.id === 'D15').detail, /driver_refresh_tokens is not readable by flowops_app, but a read as A succeeded/);
  assert.equal(verdict.code, 1);
});

test('a readable child whose parent the role cannot read cannot be proven isolated, so D15 FAILS rather than passes', async () => {
  const { results } = await runDb('unreadable-parent');
  assert.equal(statusOf(results, 'D15'), 'FAIL');
  assert.match(results.find((r) => r.id === 'D15').detail, /parent not readable by flowops_app/);
});
