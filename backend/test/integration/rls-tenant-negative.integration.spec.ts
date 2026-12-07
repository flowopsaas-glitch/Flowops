/**
 * Tenant isolation at the PostgreSQL role layer, proven with the runtime role.
 *
 * The HTTP and service layers scope queries in code. This suite checks the
 * backstop beneath them: connected as `flowops_app` (NOSUPERUSER, NOBYPASSRLS,
 * app.rls_strict = 'on'), a tenant context must not be able to read, change,
 * delete, move, or create rows that belong to another tenant. Every denied
 * operation is followed by a checksum of the whole table, so a refused request
 * is shown to leave the data unchanged.
 *
 * Order matters. Control cases run first: they prove the harness can see a
 * tenant's own rows and that the role is configured as the runtime expects.
 * Without them, a denial could simply mean the harness is broken.
 *
 * KNOWN GAPS are written with `it.failing`. They assert the desired state and
 * are expected to fail today. When the gap is closed they start failing, which
 * is the signal to flip them to a normal test.
 *
 * Prerequisites: a disposable PostgreSQL, the same as the other integration
 * specs (`INTEGRATION_DATABASE_URL` or `DATABASE_URL`, name ending in _test,
 * _ci, _ephemeral or _shadow). The suite creates its own rows, prefixed with a
 * per-run id, and removes them afterwards.
 */

import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import { resolveIntegrationDatabaseUrl } from './support/env';

jest.setTimeout(180_000);

const APP_PASSWORD = 'flowops_app_rls_negative_pw';
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PREFIX = `rlsneg-${RUN}`;
const TENANT_A = `${PREFIX}-A`;
const TENANT_B = `${PREFIX}-B`;

/** Tables with FORCE RLS and a tenant policy on companyId (checked in control 3). */
const PROTECTED = [
  'users',
  'drivers',
  'waybills',
  'shipments',
  'driver_chat_messages',
  'invoices',
  'payments',
  'warehouses',
  'pick_orders',
  'inventory_items',
  'electronic_pods',
  'stock_movements',
] as const;

type Row = Record<string, unknown>;

function roleUrl(base: string, username: string, password: string): string {
  const parsed = new URL(base);
  parsed.username = username;
  parsed.password = password;
  return parsed.toString();
}

function loadRlsRolesSql(): string {
  const sqlPath = path.resolve(__dirname, '../../scripts/rls-roles.sql');
  // psql meta-commands (\set, \echo) are not SQL; the rest is applied verbatim.
  return fs
    .readFileSync(sqlPath, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('\\'))
    .join('\n');
}

function q(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/** Run `fn` inside a transaction with the tenant established, like withTenant(). */
async function asTenant<T>(app: Client, tenant: string | null, fn: (c: Client) => Promise<T>): Promise<T> {
  await app.query('BEGIN');
  try {
    if (tenant !== null) {
      await app.query("SELECT set_config('app.company_id', $1, true)", [tenant]);
    }
    const out = await fn(app);
    await app.query('COMMIT');
    return out;
  } catch (err) {
    await app.query('ROLLBACK');
    throw err;
  }
}

async function tableChecksum(admin: Client, table: string): Promise<{ n: number; h: string }> {
  const r = await admin.query(
    `SELECT count(*)::int AS n, coalesce(md5(string_agg(t::text, '|' ORDER BY t.id)), '') AS h FROM ${q(table)} t`,
  );
  return { n: r.rows[0].n, h: r.rows[0].h };
}

describe('tenant isolation at the PostgreSQL role layer (flowops_app)', () => {
  let adminUrl: string;
  let admin: Client;
  let app: Client;
  let enumLabel: string;
  const created: Array<{ table: string; id: string }> = [];
  const victimId = (table: string) => `${PREFIX}-${table}-B`;
  const controlId = (table: string) => `${PREFIX}-${table}-A`;
  // One tenant-B row per destructive operation. A permissive policy that lets
  // an update or delete through must not also remove the row that a later
  // test relies on, or a later denial would pass for the wrong reason.
  const opVictimId = (table: string, op: 'upd' | 'del' | 'mv') => `${PREFIX}-${table}-B-${op}`;

  // Rows are built per table. Each tenant gets its own parent rows (company,
  // driver, waybill, warehouse, zone, bin, pick order) so every foreign key in
  // a fixture points at a row of the same tenant. The tenant letter is derived
  // from the company id.
  const tenantLetter = (co: string): 'A' | 'B' => (co === TENANT_A ? 'A' : 'B');
  const parent = (t: 'A' | 'B', kind: string) => `${PREFIX}-${t}-${kind}`;

  const fixture = (table: string, id: string, co: string): Row => {
    const t = tenantLetter(co);
    const now = new Date();
    switch (table) {
      case 'users':
        return { id, email: `${id}@rls.test`, passwordHash: 'x', name: 'n', companyId: co, updatedAt: now };
      case 'drivers':
        return { id, name: 'd', phone: '0', companyId: co, updatedAt: now };
      case 'waybills':
        return {
          id, trackingNumber: id, senderName: 's', senderPhone: '1', senderAddress: 'a',
          recipientName: 'r', recipientPhone: '2', recipientAddress: 'b', companyId: co, updatedAt: now,
        };
      case 'shipments':
        return { id, waybillId: parent(t, 'wb'), companyId: co, updatedAt: now };
      case 'driver_chat_messages':
        return { id, driverId: parent(t, 'drv'), companyId: co, senderType: 'dispatch', message: 'hi' };
      case 'invoices':
        return { id, invoiceNumber: id, clientName: 'c', companyId: co, updatedAt: now };
      case 'payments':
        return { id, reference: id, amount: 1, companyId: co, updatedAt: now };
      case 'warehouses':
        return { id, companyId: co, name: 'w', updatedAt: now };
      case 'pick_orders':
        return { id, companyId: co, warehouseId: parent(t, 'wh'), orderNumber: id, updatedAt: now };
      case 'inventory_items':
        return { id, companyId: co, binId: parent(t, 'bin'), sku: 'SKU', description: 'd', updatedAt: now };
      case 'electronic_pods':
        return { id, companyId: co, waybillId: parent(t, 'wb'), updatedAt: now };
      case 'stock_movements':
        return { id, companyId: co, type: enumLabel, sku: 'SKU', quantity: 1 };
      default:
        throw new Error(`no fixture for ${table}`);
    }
  };

  async function insertRow(table: string, row: Row): Promise<void> {
    const cols = Object.keys(row);
    const params = cols.map((_, i) => `$${i + 1}`).join(', ');
    await admin.query(
      `INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${params})`,
      cols.map((c) => row[c]),
    );
    created.push({ table, id: String(row.id) });
  }

  /**
   * Columns in a non-primary UNIQUE index that a copy may change to avoid a
   * unrelated conflict. Foreign-key columns are excluded: they must keep
   * pointing at a real parent (and at the same tenant's parent).
   */
  async function uniqueColumns(table: string): Promise<string[]> {
    const r = await admin.query(
      `SELECT DISTINCT a.attname AS col
         FROM pg_index i
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
        WHERE i.indrelid = $1::regclass AND i.indisunique AND NOT i.indisprimary
          AND NOT EXISTS (
            SELECT 1 FROM pg_constraint c
             WHERE c.conrelid = i.indrelid AND c.contype = 'f' AND a.attnum = ANY(c.conkey))`,
      [`public.${table}`],
    );
    return r.rows.map((x) => x.col as string);
  }

  /** A copy of `source` with a new id, the given company, and suffixed unique columns. */
  async function copyOf(table: string, source: Row, newId: string, company: string): Promise<Row> {
    const row: Row = { ...source, id: newId, companyId: company };
    // The tenant key is part of some unique indexes (e.g. users(companyId, email)).
    // Suffix only the other unique columns; never change the tenant.
    for (const col of await uniqueColumns(table)) {
      if (col === 'companyId' || col === 'id') continue;
      if (typeof row[col] === 'string') row[col] = `${String(row[col])}-copy-${RUN}`;
    }
    return row;
  }

  beforeAll(async () => {
    const base = resolveIntegrationDatabaseUrl();
    adminUrl = base;
    admin = new Client({ connectionString: base });
    await admin.connect();

    // Roles and passwords, provisioned the way the runtime does.
    await admin.query(loadRlsRolesSql());
    await admin.query(`ALTER ROLE flowops_app PASSWORD '${APP_PASSWORD}'`);

    const enumRow = await admin.query(
      `SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
        WHERE t.typname = 'StockMovementType' ORDER BY e.enumsortorder LIMIT 1`,
    );
    enumLabel = enumRow.rows[0]?.enumlabel;
    if (!enumLabel) throw new Error('StockMovementType has no labels; migrations are not applied');

    app = new Client({ connectionString: roleUrl(base, 'flowops_app', APP_PASSWORD) });
    await app.connect();

    // Parents first, then the tested rows, so every foreign key is satisfied.
    const seed = async (table: string, row: Row) => insertRow(table, row);
    for (const t of ['A', 'B'] as const) {
      const co = t === 'A' ? TENANT_A : TENANT_B;
      await seed('companies', { id: co, name: `RLS negative ${t}`, updatedAt: new Date() });
      await seed('drivers', fixture('drivers', parent(t, 'drv'), co));
      await seed('waybills', fixture('waybills', parent(t, 'wb'), co));
      await seed('warehouses', fixture('warehouses', parent(t, 'wh'), co));
      await seed('warehouse_zones', { id: parent(t, 'zone'), warehouseId: parent(t, 'wh'), name: 'z', code: `Z-${t}` });
      await seed('bin_locations', { id: parent(t, 'bin'), zoneId: parent(t, 'zone'), code: `B-${t}` });
      await seed('pick_orders', fixture('pick_orders', parent(t, 'po'), co));
      await seed('pick_order_lines', { id: parent(t, 'pol'), pickOrderId: parent(t, 'po'), sku: 'SKU', requestedQty: 1 });
    }
    for (const table of PROTECTED) {
      await insertRow(table, fixture(table, victimId(table), TENANT_B));
      await insertRow(table, fixture(table, controlId(table), TENANT_A));
      for (const op of ['upd', 'del', 'mv'] as const) {
        await insertRow(table, fixture(table, opVictimId(table, op), TENANT_B));
      }
    }
  });

  afterAll(async () => {
    if (!admin) return;
    // Reverse insert order: children before parents.
    for (const row of [...created].reverse()) {
      await admin.query(`DELETE FROM ${q(row.table)} WHERE id = $1`, [row.id]);
    }
    await app?.end();
    await admin.end();
  });

  // ── Control cases: run first, prove the harness and the role configuration ──

  describe('control cases (must pass before any denial is meaningful)', () => {
    it('flowops_app is NOSUPERUSER and NOBYPASSRLS', async () => {
      const r = await admin.query(
        "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'flowops_app'",
      );
      expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    });

    it('flowops_app defaults to app.rls_strict = on', async () => {
      const c = new Client({ connectionString: roleUrl(adminUrl, 'flowops_app', APP_PASSWORD) });
      await c.connect();
      try {
        const r = await c.query("SELECT current_setting('app.rls_strict', true) AS v");
        expect(r.rows[0].v).toBe('on');
      } finally {
        await c.end();
      }
    });

    it.each(PROTECTED)('%s has FORCE RLS and a tenant policy', async (table) => {
      const r = await admin.query(
        `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
                (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
           FROM pg_class c WHERE c.oid = $1::regclass`,
        [`public.${table}`],
      );
      expect(r.rows[0]).toEqual({ rls: true, force: true, policies: expect.any(Number) });
      expect(r.rows[0].policies).toBeGreaterThan(0);
    });

    it.each(PROTECTED)('%s: tenant B sees its own row', async (table) => {
      const n = await asTenant(app, TENANT_B, async (c) => {
        const r = await c.query(`SELECT count(*)::int AS n FROM ${q(table)} WHERE id = $1`, [victimId(table)]);
        return r.rows[0].n;
      });
      expect(n).toBe(1);
    });

    it.each(PROTECTED)('%s: tenant A sees its own row', async (table) => {
      const n = await asTenant(app, TENANT_A, async (c) => {
        const r = await c.query(`SELECT count(*)::int AS n FROM ${q(table)} WHERE id = $1`, [controlId(table)]);
        return r.rows[0].n;
      });
      expect(n).toBe(1);
    });

    it.each(PROTECTED)('%s: no tenant context sees nothing (fail closed under strict)', async (table) => {
      const n = await asTenant(app, null, async (c) => {
        const r = await c.query(`SELECT count(*)::int AS n FROM ${q(table)}`);
        return r.rows[0].n;
      });
      expect(n).toBe(0);
    });

    it.each(PROTECTED)('%s: tenant A can insert its own row (write path works)', async (table) => {
      const source = fixture(table, controlId(table), TENANT_A);
      const newId = `${PREFIX}-${table}-A-ins`;
      const row = await copyOf(table, source, newId, TENANT_A);
      await asTenant(app, TENANT_A, async (c) => {
        const cols = Object.keys(row);
        await c.query(
          `INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
          cols.map((k) => row[k]),
        );
      });
      created.push({ table, id: newId });
      const check = await admin.query(`SELECT count(*)::int AS n FROM ${q(table)} WHERE id = $1`, [newId]);
      expect(check.rows[0].n).toBe(1);
    });
  });

  // ── Denied operations: each must be refused and leave the table unchanged ──

  describe.each(PROTECTED)('%s: tenant A cannot touch tenant B rows', (table) => {
    it('read: B row is invisible', async () => {
      const n = await asTenant(app, TENANT_A, async (c) => {
        const r = await c.query(`SELECT count(*)::int AS n FROM ${q(table)} WHERE id = $1`, [victimId(table)]);
        return r.rows[0].n;
      });
      expect(n).toBe(0);
    });

    it('update: refused (zero rows) and the table is unchanged', async () => {
      const before = await tableChecksum(admin, table);
      const rows = await asTenant(app, TENANT_A, async (c) => {
        const r = await c.query(
          `UPDATE ${q(table)} SET "companyId" = "companyId" WHERE id = $1`,
          [opVictimId(table, 'upd')],
        );
        return r.rowCount;
      });
      expect(rows).toBe(0);
      expect(await tableChecksum(admin, table)).toEqual(before);
    });

    it('delete: refused (zero rows) and the table is unchanged', async () => {
      const before = await tableChecksum(admin, table);
      const rows = await asTenant(app, TENANT_A, async (c) => {
        const r = await c.query(`DELETE FROM ${q(table)} WHERE id = $1`, [opVictimId(table, 'del')]);
        return r.rowCount;
      });
      expect(rows).toBe(0);
      expect(await tableChecksum(admin, table)).toEqual(before);
    });

    it('move: cannot reassign a B row to A (zero rows) and the table is unchanged', async () => {
      const before = await tableChecksum(admin, table);
      const rows = await asTenant(app, TENANT_A, async (c) => {
        const r = await c.query(`UPDATE ${q(table)} SET "companyId" = $2 WHERE id = $1`, [opVictimId(table, 'mv'), TENANT_A]);
        return r.rowCount;
      });
      expect(rows).toBe(0);
      expect(await tableChecksum(admin, table)).toEqual(before);
    });

    it('insert: a row claiming tenant B is refused by WITH CHECK and nothing is written', async () => {
      const before = await tableChecksum(admin, table);
      const row = await copyOf(table, fixture(table, victimId(table), TENANT_B), `${PREFIX}-${table}-x`, TENANT_B);
      await expect(
        asTenant(app, TENANT_A, async (c) => {
          const cols = Object.keys(row);
          await c.query(
            `INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
            cols.map((k) => row[k]),
          );
        }),
      ).rejects.toMatchObject({ code: '42501' });
      expect(await tableChecksum(admin, table)).toEqual(before);
    });
  });

  // ── KNOWN GAPS: WMS child tables have no database policy ──
  // Their tenant boundary exists only in application code. These tests are
  // written as the desired state and are expected to fail until a policy (or
  // another database-level control) is added.

  describe('KNOWN GAP P0-08: WMS child tables are not protected in the database', () => {
    it('control: tenant B can see its own bin location', async () => {
      const n = await asTenant(app, TENANT_B, async (c) => {
        const r = await c.query('SELECT count(*)::int AS n FROM bin_locations WHERE id = $1', [parent('B', 'bin')]);
        return r.rows[0].n;
      });
      expect(n).toBe(1);
    });

    it('control: tenant B can see its own pick order line', async () => {
      const n = await asTenant(app, TENANT_B, async (c) => {
        const r = await c.query('SELECT count(*)::int AS n FROM pick_order_lines WHERE id = $1', [parent('B', 'pol')]);
        return r.rows[0].n;
      });
      expect(n).toBe(1);
    });

    it.failing('tenant A cannot read tenant B bin locations (currently readable: the gap)', async () => {
      const n = await asTenant(app, TENANT_A, async (c) => {
        const r = await c.query('SELECT count(*)::int AS n FROM bin_locations WHERE id = $1', [parent('B', 'bin')]);
        return r.rows[0].n;
      });
      expect(n).toBe(0);
    });

    it.failing('tenant A cannot read tenant B pick order lines (currently readable: the gap)', async () => {
      const n = await asTenant(app, TENANT_A, async (c) => {
        const r = await c.query('SELECT count(*)::int AS n FROM pick_order_lines WHERE id = $1', [parent('B', 'pol')]);
        return r.rows[0].n;
      });
      expect(n).toBe(0);
    });
  });
});
