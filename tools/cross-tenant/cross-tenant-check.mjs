// Cross-tenant isolation check for FlowOps.
//
// Two layers, both run as the application's own identity (never a superuser):
//   HTTP  (BASE_URL)            sign in as tenant A and tenant B, create one test client each, then
//                               prove each tenant cannot read, change, delete, create into, or
//                               enumerate the other's records. Creates XT-TEST-* clients and deletes them.
//   DB    (DATABASE_URL_APP)    the application role under row-level security, inside rolled-back
//                               transactions. Also checks RLS coverage across every tenant table and
//                               that tenant context does not survive COMMIT on a reused connection.
//
// Verdicts (exit codes):
//   0  every check PASSED, nothing skipped
//   1  at least one isolation check FAILED
//   2  configuration or setup error: the check could not run properly; nothing is claimed
//   3  no failures, but at least one check was SKIPPED: isolation is NOT proven for those paths
//
// SKIP is never a pass. A check that cannot prove isolation (no records, endpoint missing) skips.
//
// Secrets: passwords and tokens are read from the environment and never printed or written to REPORT.

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export class ConfigError extends Error {}
export class SetupError extends Error {}

const DEFAULT_PROBES = ['/clients', '/drivers', '/shipments', '/invoices', '/safety-incidents', '/trip-documents'];
const DENIED = new Set([401, 403, 404]);
const isOk = (status) => status >= 200 && status < 300;
const isDenied = (status) => DENIED.has(status);
const ROLE_RE = /^[a-z_][a-z0-9_]*$/;

// ---------------------------------------------------------------- pure helpers (unit-tested)

/** The record payload: unwraps a `{ data }` envelope when present, otherwise the bare body. */
export function payloadOf(res) {
  const body = res?.json;
  if (body && typeof body === 'object' && !Array.isArray(body) && 'data' in body && body.data !== undefined) {
    return body.data;
  }
  return body;
}

/** Number of objects in a body that carry a string companyId. Used to prove a probe saw owned rows. */
export function companyIdFieldCount(body) {
  let n = 0;
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (value && typeof value === 'object') {
      if (typeof value.companyId === 'string') n += 1;
      Object.values(value).forEach(walk);
    }
  };
  walk(body);
  return n;
}

/** Every string companyId in a body that is not `own`. Null companyIds are shared reference rows and are ignored. */
export function foreignCompanyIds(body, own) {
  const found = new Set();
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (value && typeof value === 'object') {
      if (typeof value.companyId === 'string' && value.companyId !== own) found.add(value.companyId);
      Object.values(value).forEach(walk);
    }
  };
  walk(body);
  return [...found];
}

/** Flip the last character of the signature so the token is structurally valid but cryptographically wrong. */
export function tamperToken(token) {
  const parts = String(token ?? '').split('.');
  if (parts.length !== 3 || !parts[2]) return null;
  const sig = parts[2];
  const last = sig.at(-1);
  return `${parts[0]}.${parts[1]}.${sig.slice(0, -1)}${last === 'A' ? 'B' : 'A'}`;
}

/** Pure verdict from the result list. INFO lines (cleanup notes) do not count. */
export function verdictFor(items, env = {}) {
  const fails = items.filter((i) => i.status === 'FAIL');
  const skips = items.filter((i) => i.status === 'SKIP');
  const passes = items.filter((i) => i.status === 'PASS');
  if (fails.length) return { code: 1, label: `FAIL: ${fails.length} isolation check(s) failed` };
  if (skips.length && env.STRICT === '1') return { code: 1, label: `FAIL: ${skips.length} check(s) skipped and STRICT=1` };
  if (skips.length) {
    return { code: 3, label: `INCOMPLETE: ${passes.length} passed, ${skips.length} skipped; isolation is NOT proven for the skipped paths` };
  }
  if (!passes.length) return { code: 3, label: 'INCOMPLETE: no checks ran' };
  return { code: 0, label: `PASS: all ${passes.length} checks passed, none skipped` };
}

/** Configuration problems. Empty array means the configuration is acceptable. */
export function validateConfig(env) {
  const problems = [];
  if (env.BASE_URL) {
    let url = null;
    try {
      url = new URL(env.BASE_URL);
    } catch {
      problems.push('BASE_URL is not a valid URL');
    }
    if (url) {
      if (url.username || url.password) problems.push('BASE_URL must not contain credentials');
      const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
      if (url.protocol !== 'https:' && !local) problems.push('BASE_URL must use https unless it is localhost');
    }
    if (env.WRITE_TEST_DATA !== '1') {
      problems.push('WRITE_TEST_DATA=1 is required: the HTTP layer creates and deletes test clients');
    }
    for (const key of ['TENANT_A_EMAIL', 'TENANT_A_PASSWORD', 'TENANT_B_EMAIL', 'TENANT_B_PASSWORD']) {
      if (!env[key]) problems.push(`${key} is required for the HTTP layer`);
    }
    if (env.TENANT_A_EMAIL && env.TENANT_A_EMAIL === env.TENANT_B_EMAIL) {
      problems.push('TENANT_A_EMAIL and TENANT_B_EMAIL must be different users');
    }
  }
  if (env.DB_APP_ROLE && !ROLE_RE.test(env.DB_APP_ROLE)) problems.push('DB_APP_ROLE is not a valid role name');
  if (!env.BASE_URL && !env.DATABASE_URL_APP) problems.push('nothing to check: set BASE_URL, DATABASE_URL_APP, or both');
  if (!env.BASE_URL && env.DATABASE_URL_APP) {
    for (const key of ['XT_CLIENT_A', 'XT_CLIENT_B', 'XT_COMPANY_A', 'XT_COMPANY_B']) {
      if (!env[key]) problems.push(`${key} is required for a DB-only run`);
    }
    if (env.XT_COMPANY_A && env.XT_COMPANY_A === env.XT_COMPANY_B) problems.push('XT_COMPANY_A and XT_COMPANY_B must differ');
  }
  return problems;
}

// ---------------------------------------------------------------- HTTP layer

export function makeHttp(baseUrl, fetchImpl) {
  return {
    async call(method, path, { token, body } = {}) {
      const headers = { accept: 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { status: res.status, json, text };
    },
  };
}

class Results {
  constructor() {
    this.items = [];
  }
  add(id, label, status, detail = '') {
    this.items.push({ id, label, status, detail });
  }
  async run(id, label, fn) {
    try {
      const r = await fn();
      this.add(id, label, r?.status ?? 'PASS', r?.detail ?? '');
    } catch (error) {
      this.add(id, label, 'FAIL', `unexpected error: ${error.message}`);
    }
  }
}

async function login(http, email, password, label) {
  const r = await http.call('POST', '/auth/login', { body: { email, password } });
  if (!isOk(r.status)) throw new SetupError(`tenant ${label} could not sign in (HTTP ${r.status})`);
  const token = r.json?.access_token ?? r.json?.data?.access_token;
  if (typeof token !== 'string') throw new SetupError(`tenant ${label} sign-in returned no access token`);
  return token;
}

/** A denial: 401/403/404, with no data from the other tenant echoed back. */
function denialCheck(r, forbiddenText) {
  if (!isDenied(r.status)) return { status: 'FAIL', detail: `expected a denial, got HTTP ${r.status}` };
  if (forbiddenText && r.text.includes(forbiddenText)) {
    return { status: 'FAIL', detail: "the denial response echoes the other tenant's record" };
  }
  return {
    status: 'PASS',
    detail: r.status === 403
      ? 'denied with 403; no data returned (404 is preferred because 403 confirms the record exists)'
      : `denied with HTTP ${r.status}`,
  };
}

async function httpLayer({ http, env, results, runId, probes, cleanup }) {
  const tokenA = await login(http, env.TENANT_A_EMAIL, env.TENANT_A_PASSWORD, 'A');
  cleanup.tokenA = tokenA;
  const tokenB = await login(http, env.TENANT_B_EMAIL, env.TENANT_B_PASSWORD, 'B');
  cleanup.tokenB = tokenB;

  const nameA = `XT-TEST-${runId}-A`;
  const nameB = `XT-TEST-${runId}-B`;

  // Setup. Each id is recorded for cleanup as soon as it exists, so a later failure still cleans up.
  const createdA = await http.call('POST', '/clients', { token: tokenA, body: { name: nameA } });
  if (!isOk(createdA.status) || !payloadOf(createdA)?.id) {
    throw new SetupError(`tenant A could not create a test client (HTTP ${createdA.status})`);
  }
  const idA = payloadOf(createdA).id;
  cleanup.owned.A.push(idA);
  const companyA = payloadOf(createdA).companyId;

  const createdB = await http.call('POST', '/clients', { token: tokenB, body: { name: nameB } });
  if (!isOk(createdB.status) || !payloadOf(createdB)?.id) {
    throw new SetupError(`tenant B could not create a test client (HTTP ${createdB.status})`);
  }
  const idB = payloadOf(createdB).id;
  cleanup.owned.B.push(idB);
  const companyB = payloadOf(createdB).companyId;

  if (typeof companyA !== 'string' || typeof companyB !== 'string') {
    throw new SetupError('the API did not return companyId on created clients, so ownership cannot be checked');
  }
  if (companyA === companyB) {
    throw new SetupError('both test users resolve to the same company: the check would prove nothing');
  }

  const get = (token, id) => http.call('GET', `/clients/${id}`, { token });
  const list = (token) => http.call('GET', '/clients', { token });

  // C01 control: every owner can read its own record. If this fails, the denials below mean nothing.
  await results.run('C01', 'control: each owner reads its own client', async () => {
    const a = await get(tokenA, idA);
    const b = await get(tokenB, idB);
    if (!isOk(a.status) || !isOk(b.status)) {
      return { status: 'FAIL', detail: `owner cannot read its own client (A ${a.status}, B ${b.status}); other results are not meaningful` };
    }
    if (!a.text.includes(nameA) || !b.text.includes(nameB)) {
      return { status: 'FAIL', detail: 'owner read returned a different record' };
    }
    return { detail: 'both owners read their own record' };
  });

  // Reads and lists, both directions.
  await results.run('C02', "list: A's list contains no B record or B company", async () => {
    const r = await list(tokenA);
    if (!isOk(r.status)) return { status: 'FAIL', detail: `A's list returned HTTP ${r.status}` };
    if (r.text.includes(idB)) return { status: 'FAIL', detail: "B's client id appears in A's list" };
    const foreign = foreignCompanyIds(payloadOf(r), companyA);
    if (foreign.length) return { status: 'FAIL', detail: `A's list contains ${foreign.length} foreign company id(s)` };
    return { detail: 'no foreign rows' };
  });
  await results.run('C03', "list: B's list contains no A record or A company", async () => {
    const r = await list(tokenB);
    if (!isOk(r.status)) return { status: 'FAIL', detail: `B's list returned HTTP ${r.status}` };
    if (r.text.includes(idA)) return { status: 'FAIL', detail: "A's client id appears in B's list" };
    const foreign = foreignCompanyIds(payloadOf(r), companyB);
    if (foreign.length) return { status: 'FAIL', detail: `B's list contains ${foreign.length} foreign company id(s)` };
    return { detail: 'no foreign rows' };
  });
  await results.run('C04', "read: B cannot read A's client by id", async () => denialCheck(await get(tokenB, idA), nameA));
  await results.run('C05', "read: A cannot read B's client by id", async () => denialCheck(await get(tokenA, idB), nameB));

  // Writes. A denial is not enough: the record must also be unchanged afterwards.
  await results.run('C06', "update: B cannot change A's client, and A's record is unchanged", async () => {
    const r = await http.call('PATCH', `/clients/${idA}`, { token: tokenB, body: { name: `${nameA}-HIJACK` } });
    const denial = denialCheck(r, null);
    if (denial.status === 'FAIL') return denial;
    const after = await get(tokenA, idA);
    if (!after.text.includes(nameA) || after.text.includes('HIJACK')) {
      return { status: 'FAIL', detail: "A's client changed after B's rejected update" };
    }
    return denial;
  });
  await results.run('C07', "update: A cannot change B's client, and B's record is unchanged", async () => {
    const r = await http.call('PATCH', `/clients/${idB}`, { token: tokenA, body: { name: `${nameB}-HIJACK` } });
    const denial = denialCheck(r, null);
    if (denial.status === 'FAIL') return denial;
    const after = await get(tokenB, idB);
    if (!after.text.includes(nameB) || after.text.includes('HIJACK')) {
      return { status: 'FAIL', detail: "B's client changed after A's rejected update" };
    }
    return denial;
  });
  await results.run('C08', "delete: B cannot delete A's client, and A still reads it", async () => {
    const r = await http.call('DELETE', `/clients/${idA}`, { token: tokenB });
    const denial = denialCheck(r, null);
    if (denial.status === 'FAIL') return denial;
    const after = await get(tokenA, idA);
    if (!isOk(after.status)) return { status: 'FAIL', detail: `A's client is gone after B's rejected delete (HTTP ${after.status})` };
    return denial;
  });
  await results.run('C09', "delete: A cannot delete B's client, and B still reads it", async () => {
    const r = await http.call('DELETE', `/clients/${idB}`, { token: tokenA });
    const denial = denialCheck(r, null);
    if (denial.status === 'FAIL') return denial;
    const after = await get(tokenB, idB);
    if (!isOk(after.status)) return { status: 'FAIL', detail: `B's client is gone after A's rejected delete (HTTP ${after.status})` };
    return denial;
  });

  // Creates: a companyId in the request body must not place a record in another company.
  const createInto = async (label, token, ownCompany, otherCompany, ownerLabel) => {
    await results.run(label, `create: a companyId in ${ownerLabel}'s body cannot place a record in the other company`, async () => {
      const r = await http.call('POST', '/clients', { token, body: { name: `XT-TEST-${runId}-${label}`, companyId: otherCompany } });
      if (isOk(r.status)) {
        const created = payloadOf(r);
        if (created?.id) cleanup.owned[ownerLabel === 'A' ? 'A' : 'B'].push(created.id);
        if (created?.companyId === otherCompany) return { status: 'FAIL', detail: 'the record was created in the other company' };
        if (created?.companyId !== ownCompany) return { status: 'FAIL', detail: 'the created record does not belong to the caller company' };
        const other = await list(ownerLabel === 'A' ? tokenB : tokenA);
        if (created?.id && other.text.includes(created.id)) return { status: 'FAIL', detail: 'the new record is visible to the other tenant' };
        return { detail: "record stored in the caller's company and not visible to the other tenant" };
      }
      if (r.status >= 400 && r.status < 500) return { detail: `rejected with HTTP ${r.status}` };
      return { status: 'FAIL', detail: `unexpected HTTP ${r.status} on create` };
    });
  };
  await createInto('C10', tokenB, companyB, companyA, 'B');
  await createInto('C11', tokenA, companyA, companyB, 'A');

  // C12 enumeration: a foreign id must be indistinguishable from a nonexistent id.
  await results.run('C12', "enumeration: B cannot tell A's client id from a nonexistent id", async () => {
    const missing = randomUUID();
    const real = await get(tokenB, idA);
    const fake = await get(tokenB, missing);
    if (real.status !== fake.status) {
      return { status: 'FAIL', detail: `foreign id returns HTTP ${real.status}, nonexistent returns HTTP ${fake.status}: enumeration oracle` };
    }
    const norm = (r, id) => r.text.split(id).join('<id>');
    if (norm(real, idA) !== norm(fake, missing)) {
      return { status: 'FAIL', detail: 'foreign and nonexistent responses differ in body: enumeration oracle' };
    }
    return { detail: `identical responses (HTTP ${real.status})` };
  });

  // C13 anonymous, C14 forged token.
  await results.run('C13', 'anonymous: no token gets no client data', async () => {
    const r = await http.call('GET', `/clients/${idA}`, {});
    return denialCheck(r, nameA);
  });
  await results.run('C14', 'tampered token: a forged signature is rejected', async () => {
    const forged = tamperToken(tokenA);
    if (!forged) return { status: 'SKIP', detail: 'could not construct a tampered token' };
    const r = await http.call('GET', `/clients/${idA}`, { token: forged });
    return denialCheck(r, nameA);
  });

  // Probes: other list endpoints. Each must show owned rows and no foreign company or other tenant's test id.
  for (const path of probes) {
    for (const [label, token, own, otherId] of [['A', tokenA, companyA, idB], ['B', tokenB, companyB, idA]]) {
      const id = `P:${path}:${label}`;
      await results.run(id, `probe ${path} as ${label}: only own rows`, async () => {
        const r = await http.call('GET', path, { token });
        if (!isOk(r.status)) return { status: 'SKIP', detail: `HTTP ${r.status}: endpoint not available for this check` };
        const body = payloadOf(r);
        const rows = companyIdFieldCount(body);
        if (rows === 0) return { status: 'SKIP', detail: 'no records carrying companyId: isolation not provable on this endpoint' };
        const foreign = foreignCompanyIds(body, own);
        if (foreign.length) return { status: 'FAIL', detail: `${foreign.length} foreign company id(s) in response` };
        if (r.text.includes(otherId)) return { status: 'FAIL', detail: "the other tenant's test client appears" };
        return { detail: `${rows} owned record(s), no foreign rows` };
      });
    }
  }

  return { ids: { idA, idB, companyA, companyB } };
}

async function cleanupTestData({ http, cleanup, results }) {
  const owners = [['A', cleanup.tokenA], ['B', cleanup.tokenB]];
  for (const [label, token] of owners) {
    if (!token) continue;
    for (const id of cleanup.owned[label]) {
      const tag = `CLEAN:${label}:${id.slice(0, 6)}`;
      try {
        const r = await http.call('DELETE', `/clients/${id}`, { token });
        const after = await http.call('GET', `/clients/${id}`, { token });
        if (isOk(r.status) && isDenied(after.status)) {
          results.add(tag, `cleanup of test client by tenant ${label}`, 'INFO', `deleted; API now returns HTTP ${after.status}`);
        } else {
          results.add(tag, `cleanup of test client by tenant ${label}`, 'INFO', `residue: delete HTTP ${r.status}, read-back HTTP ${after.status}`);
        }
      } catch (error) {
        results.add(tag, `cleanup of test client by tenant ${label}`, 'INFO', `error: ${error.message}`);
      }
    }
  }
}

// ---------------------------------------------------------------- DB layer

const OWN_COUNT = 'SELECT count(*)::int AS n FROM clients WHERE id = $1';
const COVERAGE_SQL = `
SELECT c.relname AS "table", c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
       (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r'
  AND EXISTS (SELECT 1 FROM information_schema.columns col
              WHERE col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'companyId')
ORDER BY 1`;

// Tables with no companyId and no RLS. Each must be classified in RLS_EXEMPT_TABLES, or D14 fails.
const UNPROTECTED_SQL = `
SELECT c.relname AS "unprotected"
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname <> '_prisma_migrations'
  AND NOT c.relrowsecurity
  AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'companyId' AND NOT a.attisdropped)
ORDER BY 1`;

// Foreign keys from a table without companyId to a table with companyId (a child reached through a parent).
const CHILD_EDGES_SQL = `
SELECT cc.relname AS child, att.attname AS fkcol, pc.relname AS parent, patt.attname AS pkcol,
  has_table_privilege(current_user, cc.oid, 'SELECT') AS "childReadable",
  has_table_privilege(current_user, pc.oid, 'SELECT') AS "parentReadable"
FROM pg_constraint con
JOIN pg_class cc ON cc.oid = con.conrelid
JOIN pg_class pc ON pc.oid = con.confrelid
JOIN pg_namespace n ON n.oid = cc.relnamespace AND n.nspname = 'public'
JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
JOIN pg_attribute patt ON patt.attrelid = con.confrelid AND patt.attnum = con.confkey[1]
WHERE con.contype = 'f' AND array_length(con.conkey, 1) = 1
  AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = pc.oid AND x.attname = 'companyId' AND NOT x.attisdropped)
  AND NOT EXISTS (SELECT 1 FROM pg_attribute y WHERE y.attrelid = cc.oid AND y.attname = 'companyId' AND NOT y.attisdropped)
ORDER BY 1, 2`;

// Two-hop chains: child -> intermediate (no companyId, no RLS) -> grandparent with companyId.
// bin_locations -> warehouse_zones -> warehouses is the case in the schema today.
const CHILD2_SQL = `
SELECT c.relname AS child, a1.attname AS fkcol, m.relname AS mid, a4.attname AS midpk,
       a2.attname AS midfk, g.relname AS grand, a3.attname AS grandpk,
       has_table_privilege(current_user, c.oid, 'SELECT') AS "childReadable",
       has_table_privilege(current_user, m.oid, 'SELECT') AS "midReadable",
       has_table_privilege(current_user, g.oid, 'SELECT') AS "grandReadable"
FROM pg_constraint k1
JOIN pg_class c ON c.oid = k1.conrelid
JOIN pg_class m ON m.oid = k1.confrelid
JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
JOIN pg_constraint k2 ON k2.conrelid = m.oid AND k2.contype = 'f' AND array_length(k2.conkey, 1) = 1
JOIN pg_class g ON g.oid = k2.confrelid
JOIN pg_attribute a1 ON a1.attrelid = k1.conrelid AND a1.attnum = k1.conkey[1]
JOIN pg_attribute a4 ON a4.attrelid = k1.confrelid AND a4.attnum = k1.confkey[1]
JOIN pg_attribute a2 ON a2.attrelid = k2.conrelid AND a2.attnum = k2.conkey[1]
JOIN pg_attribute a3 ON a3.attrelid = k2.confrelid AND a3.attnum = k2.confkey[1]
WHERE k1.contype = 'f' AND array_length(k1.conkey, 1) = 1
  AND NOT EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.oid AND x.attname = 'companyId' AND NOT x.attisdropped)
  AND NOT EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = m.oid AND x.attname = 'companyId' AND NOT x.attisdropped)
  AND NOT m.relrowsecurity
  AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = g.oid AND x.attname = 'companyId' AND NOT x.attisdropped)
ORDER BY 1, 2`;

// Every table with no companyId and no RLS is classified in table-classification.json. The file is
// read when a run starts, never at import: a missing or malformed file is a configuration error
// (exit 2), not a crash. The path sits beside this script, so the copied checker and its file travel together.
export const CATEGORIES = ['child', 'reference', 'platform', 'credential', 'gap'];
// Categories D14 accepts. child is accepted because D15 checks the parent edge; gap is never accepted.
const RESOLVED_CATEGORIES = new Set(['child', 'reference', 'platform', 'credential']);
const CLASSIFICATION_URL = new URL('./table-classification.json', import.meta.url);

export function loadClassification(url = CLASSIFICATION_URL) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(url, 'utf8'));
  } catch (error) {
    throw new ConfigError(`table-classification.json cannot be read: ${error.message}`);
  }
  if (!raw || !Array.isArray(raw.tables)) throw new ConfigError('table-classification.json has no "tables" array');
  const seen = new Set();
  for (const t of raw.tables) {
    if (!t || typeof t.table !== 'string' || !/^[a-z_]+$/.test(t.table)) {
      throw new ConfigError(`table-classification.json: bad table name ${JSON.stringify(t?.table)}`);
    }
    if (seen.has(t.table)) throw new ConfigError(`table-classification.json: ${t.table} is listed twice`);
    seen.add(t.table);
    if (!CATEGORIES.includes(t.category)) {
      throw new ConfigError(`table-classification.json: ${t.table} has unknown category ${JSON.stringify(t.category)}`);
    }
    if (typeof t.reason !== 'string' || t.reason.trim().length < 40) {
      throw new ConfigError(`table-classification.json: ${t.table} needs a reason that explains the decision`);
    }
  }
  return { tables: raw.tables, byName: new Map(raw.tables.map((t) => [t.table, t])) };
}

/** D16 scope from the file: every platform and credential table. The application role must read neither. */
export function restrictedTables(classification) {
  return classification.tables
    .filter((t) => t.category === 'platform' || t.category === 'credential')
    .map((t) => t.table);
}

const CREDENTIAL_PRIV_SQL = `
SELECT t.relname AS "tbl", has_table_privilege(current_user, t.oid, 'SELECT') AS can_read
FROM pg_class t
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = 'public' AND t.relkind = 'r' AND t.relname = ANY($1)
ORDER BY 1`;

const ident = (name) => '"' + String(name).replace(/"/g, '""') + '"';

async function dbLayer({ url, expectRole, ids, results, pgModule, exempt, classification, restricted }) {
  let Client;
  try {
    const mod = pgModule ?? (await import('pg'));
    Client = (mod.default ?? mod).Client;
  } catch {
    throw new SetupError('the pg package is not installed (npm install pg)');
  }
  const client = new Client({ connectionString: url });
  try {
    await client.connect();
  } catch (error) {
    throw new SetupError(`could not connect as the application role: ${error.code ?? error.message}`);
  }
  try {
    const inTx = async (companyId, work) => {
      await client.query('BEGIN');
      try {
        if (companyId) await client.query("SELECT set_config('app.company_id', $1, true)", [companyId]);
        return await work();
      } finally {
        await client.query('ROLLBACK');
      }
    };
    const count = async (companyId, sql, params) => {
      const r = await inTx(companyId, () => client.query(sql, params));
      return r.rows[0].n;
    };
    const { idA, idB, companyA, companyB } = ids;

    await results.run('D01', 'the connection uses the application role, not a superuser', async () => {
      const r = await client.query('SELECT current_user AS u, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user');
      const row = r.rows[0];
      if (row.u !== expectRole) return { status: 'FAIL', detail: `connected as a role other than ${expectRole}` };
      if (row.rolsuper || row.rolbypassrls) return { status: 'FAIL', detail: 'the role is a superuser or has BYPASSRLS, so RLS does not apply' };
      return { detail: `${row.u}, not superuser, no BYPASSRLS` };
    });

    await results.run('D02', 'the role is strict: app.rls_strict = on', async () => {
      const r = await client.query("SELECT current_setting('app.rls_strict', true) AS s");
      if (r.rows[0].s !== 'on') return { status: 'FAIL', detail: `app.rls_strict is ${r.rows[0].s ?? 'unset'}, expected on` };
      return { detail: 'app.rls_strict = on' };
    });

    await results.run('D03', "no tenant context: A's client is invisible (fail-closed)", async () => {
      const n = await count(null, OWN_COUNT, [idA]);
      return n === 0 ? { detail: '0 rows' } : { status: 'FAIL', detail: `${n} row(s) visible without a tenant context` };
    });

    await results.run('D04', "control: A's context sees A's client", async () => {
      const n = await count(companyA, OWN_COUNT, [idA]);
      return n === 1 ? { detail: '1 row' } : { status: 'FAIL', detail: `owner context sees ${n} row(s); the policy would not be meaningful` };
    });

    await results.run('D05', "B's context cannot see A's client", async () => {
      const n = await count(companyB, OWN_COUNT, [idA]);
      return n === 0 ? { detail: '0 rows' } : { status: 'FAIL', detail: `tenant B's context sees ${n} of A's row(s)` };
    });

    await results.run('D06', "B's context sees none of A's rows by companyId", async () => {
      const n = await count(companyB, 'SELECT count(*)::int AS n FROM clients WHERE "companyId" = $1', [companyA]);
      return n === 0 ? { detail: '0 rows' } : { status: 'FAIL', detail: `${n} of A's rows visible to B` };
    });

    await results.run('D07', "control: B's context sees B's client", async () => {
      const n = await count(companyB, OWN_COUNT, [idB]);
      return n === 1 ? { detail: '1 row' } : { status: 'FAIL', detail: `tenant B context sees ${n} row(s) of its own` };
    });

    await results.run('D08', "B's context cannot move a row into A (WITH CHECK)", async () => {
      try {
        const r = await inTx(companyB, () => client.query('UPDATE clients SET "companyId" = $1 WHERE id = $2', [companyA, idB]));
        return r.rowCount === 0 ? { detail: 'no row updated' } : { status: 'FAIL', detail: `${r.rowCount} row(s) moved into A` };
      } catch (error) {
        return error.code === '42501'
          ? { detail: 'rejected by row-level security' }
          : { status: 'FAIL', detail: `unexpected error: ${error.message}` };
      }
    });

    await results.run('D09', "B's context cannot update A's rows", async () => {
      const r = await inTx(companyB, () => client.query('UPDATE clients SET name = name WHERE id = $1', [idA]));
      return r.rowCount === 0 ? { detail: '0 rows updated' } : { status: 'FAIL', detail: `${r.rowCount} of A's row(s) updated` };
    });

    await results.run('D10', "B's context cannot delete A's rows", async () => {
      const r = await inTx(companyB, () => client.query('DELETE FROM clients WHERE id = $1', [idA]));
      return r.rowCount === 0 ? { detail: '0 rows deleted' } : { status: 'FAIL', detail: `${r.rowCount} of A's row(s) deleted` };
    });

    await results.run('D11', 'coverage: every table with a companyId column has RLS enabled, forced, and a policy', async () => {
      const r = await client.query(COVERAGE_SQL);
      const missing = [];
      let covered = 0;
      for (const row of r.rows) {
        if (exempt.has(row.table)) continue;
        const reasons = [];
        if (!row.rls) reasons.push('no RLS');
        else if (!row.force) reasons.push('not forced');
        if (row.policies === 0) reasons.push('no policy');
        if (reasons.length) missing.push(`${row.table} (${reasons.join(', ')})`);
        else covered += 1;
      }
      if (missing.length) {
        return { status: 'FAIL', detail: `${missing.length} tenant table(s) not isolated: ${missing.slice(0, 10).join('; ')}` };
      }
      if (covered === 0) return { status: 'FAIL', detail: 'no tenant tables found: the coverage check proves nothing' };
      const note = exempt.size ? `; exempt by RLS_EXEMPT_TABLES: ${[...exempt].join(', ')}` : '';
      return { detail: `${covered} tenant table(s) covered${note}` };
    });

    await results.run('D12', 'connection reuse: tenant context does not survive COMMIT on the same connection', async () => {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.company_id', $1, true)", [companyA]);
      const own = await client.query(OWN_COUNT, [idA]);
      await client.query('COMMIT');
      if (own.rows[0].n !== 1) return { status: 'FAIL', detail: `control failed: A's context sees ${own.rows[0].n} row(s) before COMMIT` };
      const reused = await count(null, OWN_COUNT, [idA]);
      return reused === 0
        ? { detail: 'the next transaction on the same connection sees no tenant rows' }
        : { status: 'FAIL', detail: `A's row visible on a reused connection without context (${reused})` };
    });

    await results.run('D13', 'tenant context is transaction-local: it is cleared after COMMIT', async () => {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.company_id', $1, true)", [companyB]);
      await client.query('COMMIT');
      const r = await client.query("SELECT current_setting('app.company_id', true) AS c");
      const c = r.rows[0].c;
      return c ? { status: 'FAIL', detail: `context persists after COMMIT (set to a value)` } : { detail: 'context cleared after COMMIT' };
    });

    await results.run('D14', 'classification: every table without companyId has RLS, or is classified', async () => {
      const r = await client.query(UNPROTECTED_SQL);
      const names = r.rows.map((x) => x.unprotected);
      const open = [];
      const counts = {};
      for (const t of names) {
        const c = classification.byName.get(t);
        if (c) {
          if (c.category === 'gap') {
            open.push(`${t} (gap: cannot be cleared by RLS_EXEMPT_TABLES)`);
          } else if (RESOLVED_CATEGORIES.has(c.category)) {
            counts[c.category] = (counts[c.category] ?? 0) + 1;
          }
        } else if (exempt.has(t)) {
          counts.exempt = (counts.exempt ?? 0) + 1;
        } else {
          open.push(`${t} (not classified)`);
        }
      }
      if (open.length) {
        return { status: 'FAIL', detail: `${open.length} table(s) with no companyId and no RLS, not resolved: ${open.slice(0, 20).join(', ')}` };
      }
      const summary = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ');
      const stale = classification.tables.map((t) => t.table).filter((n) => !names.includes(n));
      const note = stale.length
        ? `; ${stale.length} classified table(s) are no longer unprotected, so the file needs pruning: ${stale.slice(0, 20).join(', ')}`
        : '';
      return { detail: `${names.length} unprotected table(s) resolved: ${summary || 'none'}${note}` };
    });

    await results.run('D15', 'child tables: a tenant sees no rows whose parent belongs to another tenant', async () => {
      // Every edge is decided, none is skipped. A child table the application role cannot read
      // is not queried for rows (that query would error). Instead the denial is PROVEN: a real
      // read as each tenant must fail with SQLSTATE 42501 (insufficient_privilege). If it
      // succeeds, the privilege view and the database disagree, and that is a FAIL.
      const allEdges = (await client.query(CHILD_EDGES_SQL)).rows;
      const allChains = (await client.query(CHILD2_SQL)).rows;
      const leaks = [];
      const denied = new Set();
      const unprovable = [];

      // A table is decided by a real read, not by the privilege catalogue alone.
      const proveDenied = async (table) => {
        for (const [label, companyId] of [['A', companyA], ['B', companyB]]) {
          let error = null;
          try {
            await inTx(companyId, () => client.query(`SELECT 1 FROM ${ident(table)} LIMIT 1`));
          } catch (e) {
            error = e;
          }
          if (!error || error.code !== '42501') {
            leaks.push(`${table} is not readable by ${expectRole}, but a read as ${label} ${error ? `failed with ${error.code}, not 42501` : 'succeeded'}`);
            return;
          }
        }
        denied.add(table);
      };

      const edges = [];
      for (const e of allEdges) {
        if (e.childReadable && e.parentReadable) { edges.push(e); continue; }
        if (!e.childReadable) { await proveDenied(e.child); continue; }
        // A readable child whose parent the role cannot read: the join cannot be evaluated, so
        // the isolation claim is not provable here. Reported as a failure, never a pass.
        unprovable.push(`${e.child}.${e.fkcol} -> ${e.parent} (parent not readable by ${expectRole})`);
      }
      const chains = [];
      for (const e of allChains) {
        if (e.childReadable && e.midReadable && e.grandReadable) { chains.push(e); continue; }
        if (!e.childReadable) { await proveDenied(e.child); continue; }
        unprovable.push(`${e.child}.${e.fkcol} -> ${e.mid} -> ${e.grand} (intermediate or grandparent not readable by ${expectRole})`);
      }

      if (!edges.length && !chains.length && !denied.size && !unprovable.length && !leaks.length) {
        return { detail: 'no child tables reached through a tenant parent' };
      }
      if (unprovable.length) leaks.push(...unprovable);
      for (const [label, companyId] of [['A', companyA], ['B', companyB]]) {
        for (const e of edges) {
          const sql = `SELECT count(*)::int AS n FROM ${ident(e.child)} ch
            WHERE ch.${ident(e.fkcol)} IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM ${ident(e.parent)} p WHERE p.${ident(e.pkcol)} = ch.${ident(e.fkcol)})`;
          const r = await inTx(companyId, () => client.query(sql));
          const n = r.rows[0].n;
          if (n > 0) leaks.push(`${e.child}.${e.fkcol} -> ${e.parent} visible to ${label}: ${n} row(s)`);
        }
        // Two hops: the child's intermediate row is visible (it has no RLS), but its grandparent is not.
        for (const e of chains) {
          const sql = `SELECT count(*)::int AS n FROM ${ident(e.child)} ch
            WHERE ch.${ident(e.fkcol)} IS NOT NULL
              AND EXISTS (SELECT 1 FROM ${ident(e.mid)} m WHERE m.${ident(e.midpk)} = ch.${ident(e.fkcol)} AND m.${ident(e.midfk)} IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM ${ident(e.mid)} m JOIN ${ident(e.grand)} g ON g.${ident(e.grandpk)} = m.${ident(e.midfk)}
                              WHERE m.${ident(e.midpk)} = ch.${ident(e.fkcol)})`;
          const r = await inTx(companyId, () => client.query(sql));
          const n = r.rows[0].n;
          if (n > 0) leaks.push(`${e.child}.${e.fkcol} -> ${e.mid} -> ${e.grand} visible to ${label}: ${n} row(s)`);
        }
      }
      if (leaks.length) {
        return { status: 'FAIL', detail: `${leaks.length} child leak(s) or unprovable edge(s): ${leaks.slice(0, 10).join('; ')}` };
      }
      const deniedNote = denied.size
        ? `; ${denied.size} child table(s) denied to ${expectRole} (a read as each tenant fails with 42501, so no row can leak): ${[...denied].sort().join(', ')}`
        : '';
      return { detail: `${edges.length} child relation(s) and ${chains.length} two-hop chain(s) checked for both tenants${deniedNote}` };
    });

    await results.run('D16', 'least privilege: the application role cannot read platform or credential tables', async () => {
      const names = restricted;
      const r = await client.query(CREDENTIAL_PRIV_SQL, [names]);
      const readable = r.rows.filter((x) => x.can_read).map((x) => x.tbl);
      if (readable.length) {
        return { status: 'FAIL', detail: `${expectRole} can read: ${readable.join(', ')}` };
      }
      return { detail: `no read access to ${r.rows.length} credential table(s) checked` };
    });
  } finally {
    await client.end();
  }
}

// ---------------------------------------------------------------- orchestration

/** Run every check. Returns { results, ids, verdict }. Throws ConfigError or SetupError. */
export async function runCheck(env, { fetchImpl = fetch, pgModule = null, log = () => {} } = {}) {
  const problems = validateConfig(env);
  if (problems.length) throw new ConfigError(problems.join('; '));

  const runId = randomUUID().slice(0, 8);
  const results = new Results();
  const probes = (env.PROBE_PATHS ? env.PROBE_PATHS.split(',') : DEFAULT_PROBES).map((p) => p.trim()).filter(Boolean);
  const exempt = new Set((env.RLS_EXEMPT_TABLES ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  const classification = loadClassification();
  const cleanup = { tokenA: null, tokenB: null, owned: { A: [], B: [] } };
  const http = env.BASE_URL ? makeHttp(env.BASE_URL.replace(/\/+$/, ''), fetchImpl) : null;
  let ids = null;

  try {
    if (http) {
      ({ ids } = await httpLayer({ http, env, results, runId, probes, cleanup }));
      log('HTTP layer complete');
    }
    if (env.DATABASE_URL_APP) {
      const dbIds = ids ?? {
        idA: env.XT_CLIENT_A,
        idB: env.XT_CLIENT_B,
        companyA: env.XT_COMPANY_A,
        companyB: env.XT_COMPANY_B,
      };
      // CREDENTIAL_TABLES adds to the file's list. It cannot narrow D16.
      const extra = (env.CREDENTIAL_TABLES ?? '').split(',').map((x) => x.trim()).filter(Boolean);
      const restricted = [...new Set([...restrictedTables(classification), ...extra])];
      await dbLayer({ url: env.DATABASE_URL_APP, expectRole: env.DB_APP_ROLE || 'flowops_app', ids: dbIds, results, pgModule, exempt, classification, restricted });
      log('DB layer complete');
    }
  } finally {
    if (http) await cleanupTestData({ http, cleanup, results });
  }

  return {
    results: results.items,
    ids: ids ? { companyA: ids.companyA, companyB: ids.companyB } : null,
    verdict: verdictFor(results.items, env),
  };
}

export async function main(env = process.env, out = console.log) {
  const problems = validateConfig(env);
  if (problems.length) {
    out(`configuration error: ${problems.join('; ')}`);
    return 2;
  }
  if (env.BASE_URL) {
    out('note: signing in invalidates any other live session on these accounts (single active session). Do not sign in to them during the run.');
  }
  let res;
  try {
    res = await runCheck(env, { log: (m) => out(`  ${m}`) });
  } catch (error) {
    if (error instanceof ConfigError) out(`configuration error: ${error.message}`);
    else if (error instanceof SetupError) out(`setup error: ${error.message}`);
    else out(`unexpected error: ${error.message}`);
    return 2;
  }
  for (const r of res.results) {
    out(`${r.status.padEnd(5)} ${r.id.padEnd(16)} ${r.label}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  out(`\n${res.verdict.label}`);
  if (env.REPORT) {
    writeFileSync(env.REPORT, JSON.stringify({ generatedAt: new Date().toISOString(), verdict: res.verdict, results: res.results }, null, 2));
  }
  return res.verdict.code;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.env).then((code) => process.exit(code));
}
