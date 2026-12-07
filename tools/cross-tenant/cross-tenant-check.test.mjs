import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ConfigError,
  SetupError,
  companyIdFieldCount,
  foreignCompanyIds,
  main,
  payloadOf,
  runCheck,
  tamperToken,
  validateConfig,
  verdictFor,
  CATEGORIES,
  loadClassification,
  restrictedTables,
} from './cross-tenant-check.mjs';

/**
 * A mock tenant API. `mode` selects one implementation or one defect:
 *   correct          every record and route is tenant-scoped; denials are 404
 *   envelope         as correct, but every body is wrapped in { data } and login returns { data: { access_token } }
 *   leak-read        GET /clients/:id returns any tenant's client
 *   leak-list        GET /clients returns every tenant's clients
 *   leak-write       PATCH and DELETE ignore the owner
 *   side-effect      PATCH is rejected with 404 but still applies the change
 *   leak-body        cross-tenant read is denied with 403, but the body echoes the record
 *   enum-oracle      foreign id gets 403 while a nonexistent id gets 404
 *   leak-mass        POST /clients takes companyId from the request body
 *   leak-unauth      anonymous GET /clients/:id returns data
 *   leak-token       a token with a forged signature is accepted
 *   leak-probe       GET /drivers returns every tenant's drivers
 *   no-companyid     GET /drivers returns rows without companyId
 *   same-company     tenant B belongs to tenant A's company
 *   b-create-denied  tenant B cannot create a client (setup fails after A's client exists)
 */
async function startMock(mode = 'correct') {
  const users = {
    'a@a.test': { password: 'pw-a-secret', company: 'co_A' },
    'b@b.test': { password: 'pw-b-secret', company: mode === 'same-company' ? 'co_A' : 'co_B' },
  };
  const clients = [];
  const drivers = [
    { id: 'drv_A', companyId: 'co_A', name: 'Driver A' },
    { id: 'drv_B', companyId: 'co_B', name: 'Driver B' },
  ];
  let seq = 0;
  const b64 = (s) => Buffer.from(s).toString('base64url');
  const tokenFor = (email) => `h.${b64(email)}.OK`;
  const userFromAuth = (auth) => {
    const m = /^Bearer (.+)$/.exec(auth ?? '');
    if (!m) return null;
    const parts = m[1].split('.');
    if (parts.length !== 3) return null;
    if (mode !== 'leak-token' && parts[2] !== 'OK') return null;
    const email = Buffer.from(parts[1], 'base64url').toString();
    return users[email] ? { email, ...users[email] } : null;
  };
  const wrap = (body) => (mode === 'envelope' && !(body && typeof body === 'object' && 'data' in body) ? { data: body } : body);
  const send = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(wrap(body)));
  };

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://mock');
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const me = userFromAuth(req.headers.authorization);
    const clientMatch = /^\/clients\/([^/]+)$/.exec(path);

    if (req.method === 'POST' && path === '/auth/login') {
      const u = users[body.email];
      if (!u || u.password !== body.password) return send(res, 401, { message: 'invalid credentials' });
      const token = tokenFor(body.email);
      return send(res, 200, { access_token: token });
    }

    const anonymousReadAllowed = mode === 'leak-unauth' && req.method === 'GET' && clientMatch;
    if (!me && !anonymousReadAllowed) return send(res, 401, { message: 'unauthorized' });

    if (path === '/clients' && req.method === 'GET') {
      const list = mode === 'leak-list' || mode === 'leak-unauth' ? clients : clients.filter((c) => c.companyId === me?.company);
      return send(res, 200, { data: list });
    }
    if (path === '/clients' && req.method === 'POST') {
      if (mode === 'b-create-denied' && me.email === 'b@b.test') return send(res, 403, { message: 'forbidden' });
      if (typeof body.name !== 'string') return send(res, 400, { message: 'name is required' });
      const companyId = mode === 'leak-mass' && body.companyId ? body.companyId : me.company;
      const client = { id: `cl_${++seq}_${Math.random().toString(36).slice(2, 8)}`, companyId, name: body.name };
      clients.push(client);
      return send(res, 201, { data: client });
    }
    if (clientMatch) {
      const id = clientMatch[1];
      const client = clients.find((c) => c.id === id);
      const owner = Boolean(me && client && client.companyId === me.company);
      const canRead = Boolean(client) && (mode === 'leak-read' || mode === 'leak-unauth' || owner);
      const canWrite = Boolean(client) && (mode === 'leak-write' || owner);
      if (req.method === 'GET') {
        if (canRead) return send(res, 200, { data: client });
        if (client && mode === 'leak-body') return send(res, 403, { message: 'forbidden', client: client.name });
        if (client && mode === 'enum-oracle') return send(res, 403, { message: 'forbidden' });
        return send(res, 404, { message: 'not found' });
      }
      if (req.method === 'PATCH') {
        if (!canWrite) {
          if (mode === 'side-effect' && client) client.name = body.name ?? client.name;
          return send(res, 404, { message: 'not found' });
        }
        client.name = body.name ?? client.name;
        return send(res, 200, { data: client });
      }
      if (req.method === 'DELETE') {
        if (!canWrite) return send(res, 404, { message: 'not found' });
        clients.splice(clients.indexOf(client), 1);
        return send(res, 200, { data: { deleted: true } });
      }
    }
    if (path === '/drivers' && req.method === 'GET') {
      if (mode === 'no-companyid') return send(res, 200, { data: [{ id: 'x', name: 'no owner field' }] });
      const list = mode === 'leak-probe' ? drivers : drivers.filter((d) => d.companyId === me.company);
      return send(res, 200, { data: list });
    }
    return send(res, 404, { message: 'not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    clients,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

const envFor = (port, extra = {}) => ({
  BASE_URL: `http://127.0.0.1:${port}/api/v1`,
  TENANT_A_EMAIL: 'a@a.test',
  TENANT_A_PASSWORD: 'pw-a-secret',
  TENANT_B_EMAIL: 'b@b.test',
  TENANT_B_PASSWORD: 'pw-b-secret',
  WRITE_TEST_DATA: '1',
  PROBE_PATHS: '/clients,/drivers',
  ...extra,
});

async function withMock(mode, fn) {
  const mock = await startMock(mode);
  try {
    return await fn(mock);
  } finally {
    await mock.close();
  }
}

const statusOf = (results, id) => results.find((r) => r.id === id)?.status;
const detailOf = (results, id) => results.find((r) => r.id === id)?.detail ?? '';

const CONTROL_AND_ISOLATION_IDS = [
  'C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C09',
  'C10', 'C11', 'C12', 'C13', 'C14', 'P:/clients:A', 'P:/clients:B', 'P:/drivers:A', 'P:/drivers:B',
];

test('a correct tenant API passes every check, none skipped, and exits 0', async () => {
  await withMock('correct', async (mock) => {
    const { results, verdict } = await runCheck(envFor(mock.port));
    assert.deepEqual(results.filter((r) => r.status === 'FAIL').map((r) => r.id), []);
    assert.deepEqual(results.filter((r) => r.status === 'SKIP').map((r) => r.id), []);
    for (const id of CONTROL_AND_ISOLATION_IDS) assert.equal(statusOf(results, id), 'PASS', `${id} should pass`);
    assert.equal(verdict.code, 0);
    assert.match(verdict.label, /^PASS: all \d+ checks passed, none skipped$/);
    assert.equal(mock.clients.filter((c) => c.name.startsWith('XT-TEST-')).length, 0, 'test clients were cleaned up');
  });
});

test('a correct API with an envelope response format still passes', async () => {
  await withMock('envelope', async (mock) => {
    const { results, verdict } = await runCheck(envFor(mock.port));
    assert.deepEqual(results.filter((r) => r.status === 'FAIL').map((r) => r.id), []);
    assert.equal(verdict.code, 0);
  });
});

test('a probe whose endpoint does not exist is SKIP, and the run exits 3, never 0', async () => {
  await withMock('correct', async (mock) => {
    const { results, verdict } = await runCheck(envFor(mock.port, { PROBE_PATHS: '/clients,/shipments' }));
    assert.equal(statusOf(results, 'P:/shipments:A'), 'SKIP');
    assert.equal(verdict.code, 3);
    assert.match(verdict.label, /^INCOMPLETE: .*skipped; isolation is NOT proven/);
  });
});

test('STRICT=1 turns a skipped check into exit 1', async () => {
  await withMock('correct', async (mock) => {
    const { verdict } = await runCheck(envFor(mock.port, { PROBE_PATHS: '/shipments', STRICT: '1' }));
    assert.equal(verdict.code, 1);
  });
});

test('a probe that returns rows without any companyId is SKIP, not PASS', async () => {
  await withMock('no-companyid', async (mock) => {
    const { results, verdict } = await runCheck(envFor(mock.port));
    assert.equal(statusOf(results, 'P:/drivers:A'), 'SKIP');
    assert.match(detailOf(results, 'P:/drivers:A'), /isolation not provable/);
    assert.equal(verdict.code, 3);
  });
});

const LEAKS = [
  ['leak-read', ['C04', 'C05'], "a direct read of another tenant's client succeeds"],
  ['leak-list', ['C02', 'C03', 'P:/clients:A', 'P:/clients:B'], "a list shows another tenant's clients"],
  ['leak-write', ['C06', 'C07', 'C08', 'C09'], "another tenant can change or delete the record"],
  ['leak-mass', ['C10', 'C11'], 'companyId in the request body places a record in another company'],
  ['leak-unauth', ['C13'], 'an anonymous caller reads client data'],
  ['leak-token', ['C14'], 'a forged token is accepted'],
  ['leak-probe', ['P:/drivers:B'], "a probe returns another tenant's drivers"],
  ['leak-body', ['C04', 'C05'], 'the denial body echoes the other tenant\'s record'],
];

for (const [mode, expectedFailures, description] of LEAKS) {
  test(`${mode}: ${description}, and the named checks fail`, async () => {
    await withMock(mode, async (mock) => {
      const { results, verdict } = await runCheck(envFor(mock.port));
      for (const id of expectedFailures) assert.equal(statusOf(results, id), 'FAIL', `${id} must fail for ${mode}`);
      assert.equal(verdict.code, 1, `${mode} must not produce a passing verdict`);
    });
  });
}

test('side-effect: B\'s PATCH is answered with 404 but still changes A\'s record, so C06 fails on the side effect', async () => {
  await withMock('side-effect', async (mock) => {
    const { results, verdict } = await runCheck(envFor(mock.port));
    assert.match(detailOf(results, 'C06'), /changed after B's rejected update/);
    assert.equal(verdict.code, 1);
  });
});

test('enum-oracle: 403 for a foreign id against 404 for a missing id fails C12, while C04 still passes (no data leaked)', async () => {
  await withMock('enum-oracle', async (mock) => {
    const { results, verdict } = await runCheck(envFor(mock.port));
    assert.equal(statusOf(results, 'C04'), 'PASS');
    assert.equal(statusOf(results, 'C12'), 'FAIL');
    assert.match(detailOf(results, 'C12'), /enumeration oracle/);
    assert.equal(verdict.code, 1);
  });
});

test('b-create-denied: setup stops with exit 2, and A\'s test client is still cleaned up', async () => {
  await withMock('b-create-denied', async (mock) => {
    const lines = [];
    const code = await main(envFor(mock.port), (l) => lines.push(l));
    assert.equal(code, 2);
    assert.match(lines.join('\n'), /setup error: tenant B could not create a test client \(HTTP 403\)/);
    assert.equal(mock.clients.length, 0, 'the client created for A before the failure was deleted');
  });
});

test('two users in the same company is a setup error (exit 2): the check would prove nothing', async () => {
  await withMock('same-company', async (mock) => {
    const lines = [];
    assert.equal(await main(envFor(mock.port), (l) => lines.push(l)), 2);
    assert.match(lines.join('\n'), /setup error: both test users resolve to the same company/);
  });
});

test('a wrong password is a setup error (exit 2), and the password never reaches the output', async () => {
  await withMock('correct', async (mock) => {
    const lines = [];
    const code = await main(envFor(mock.port, { TENANT_B_PASSWORD: 'pw-b-WRONG-secret' }), (l) => lines.push(l));
    assert.equal(code, 2);
    const out = lines.join('\n');
    assert.match(out, /tenant B could not sign in \(HTTP 401\)/);
    assert.ok(!out.includes('pw-b-WRONG-secret'));
  });
});

test('the output and REPORT file never contain a password or a token', async () => {
  const { readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const report = join(tmpdir(), `xt-report-${process.pid}.json`);
  try {
    await withMock('leak-list', async (mock) => {
      const lines = [];
      await main(envFor(mock.port, { REPORT: report }), (l) => lines.push(l));
      const text = lines.join('\n') + readFileSync(report, 'utf8');
      assert.ok(!text.includes('pw-a-secret') && !text.includes('pw-b-secret'));
      assert.ok(!/h\.[A-Za-z0-9_-]+\.OK/.test(text), 'no bearer token in output or report');
    });
  } finally {
    rmSync(report, { force: true });
  }
});

test('configuration: the HTTP layer refuses to run without explicit write consent', () => {
  const problems = validateConfig({
    BASE_URL: 'https://app.example.com/api/v1',
    TENANT_A_EMAIL: 'a@x', TENANT_A_PASSWORD: 'p', TENANT_B_EMAIL: 'b@x', TENANT_B_PASSWORD: 'q',
  });
  assert.ok(problems.some((p) => p.includes('WRITE_TEST_DATA=1')));
});

test('configuration: plain http is refused for anything but localhost, and credentials in the URL are refused', () => {
  const base = { WRITE_TEST_DATA: '1', TENANT_A_EMAIL: 'a@x', TENANT_A_PASSWORD: 'p', TENANT_B_EMAIL: 'b@x', TENANT_B_PASSWORD: 'q' };
  assert.ok(validateConfig({ ...base, BASE_URL: 'http://app.example.com/api/v1' }).some((p) => p.includes('https')));
  assert.deepEqual(validateConfig({ ...base, BASE_URL: 'http://127.0.0.1:3000/api/v1' }), []);
  assert.ok(validateConfig({ ...base, BASE_URL: 'https://user:pass@app.example.com/api/v1' }).some((p) => p.includes('credentials')));
});

test('configuration: the same user for both tenants is refused', () => {
  const problems = validateConfig({
    BASE_URL: 'http://127.0.0.1:3000', WRITE_TEST_DATA: '1',
    TENANT_A_EMAIL: 'a@x', TENANT_A_PASSWORD: 'p', TENANT_B_EMAIL: 'a@x', TENANT_B_PASSWORD: 'p',
  });
  assert.ok(problems.some((p) => p.includes('must be different users')));
});

test('configuration: a DB-only run needs the four ids, and the two companies must differ', () => {
  assert.equal(validateConfig({ DATABASE_URL_APP: 'postgres://x' }).length, 4);
  assert.deepEqual(validateConfig({ DATABASE_URL_APP: 'postgres://x', XT_CLIENT_A: '1', XT_CLIENT_B: '2', XT_COMPANY_A: '3', XT_COMPANY_B: '4' }), []);
  assert.ok(validateConfig({ DATABASE_URL_APP: 'postgres://x', XT_CLIENT_A: '1', XT_CLIENT_B: '2', XT_COMPANY_A: '3', XT_COMPANY_B: '3' })
    .some((p) => p.includes('must differ')));
});

test('configuration: an invalid DB_APP_ROLE name is refused (no SQL injection through the role name)', () => {
  assert.ok(validateConfig({ DATABASE_URL_APP: 'postgres://x', DB_APP_ROLE: 'x; DROP ROLE y', XT_CLIENT_A: '1', XT_CLIENT_B: '2', XT_COMPANY_A: '3', XT_COMPANY_B: '4' })
    .some((p) => p.includes('DB_APP_ROLE')));
});

test('configuration: nothing to check is an error', () => {
  assert.throws(() => { throw new ConfigError(validateConfig({}).join('; ')); }, /nothing to check/);
});

test('an invalid config makes main() return 2, not 1 or 0', async () => {
  const lines = [];
  assert.equal(await main({ BASE_URL: 'https://app.example.com/api/v1' }, (l) => lines.push(l)), 2);
  assert.match(lines.join('\n'), /configuration error/);
});

test('foreignCompanyIds finds other companies, ignores own and null, and walks nested objects', () => {
  const body = { data: [{ companyId: 'co_A' }, { companyId: 'co_B' }, { companyId: null }, { nested: { companyId: 'co_C' } }] };
  assert.deepEqual(foreignCompanyIds(body, 'co_A').sort(), ['co_B', 'co_C']);
  assert.deepEqual(foreignCompanyIds({ data: [{ companyId: 'co_A' }] }, 'co_A'), []);
  assert.deepEqual(foreignCompanyIds(null, 'co_A'), []);
});

test('companyIdFieldCount counts string owner fields only, so a null or missing owner is not counted as proof', () => {
  assert.equal(companyIdFieldCount({ data: [{ id: 1 }, { id: 2 }] }), 0);
  assert.equal(companyIdFieldCount({ data: [{ companyId: null }] }), 0);
  assert.equal(companyIdFieldCount({ data: [{ companyId: 'x' }, { companyId: 'y' }] }), 2);
});

test('tamperToken changes the signature, keeps the header and payload, and returns null for a non-JWT', () => {
  const token = 'h.payload.OK';
  const forged = tamperToken(token);
  assert.notEqual(forged, token);
  assert.equal(forged.split('.').slice(0, 2).join('.'), 'h.payload');
  assert.equal(tamperToken('not-a-jwt'), null);
  assert.equal(tamperToken('a.b.'), null);
});

test('payloadOf unwraps the { data } envelope and passes bare bodies through', () => {
  assert.deepEqual(payloadOf({ json: { data: { id: 'x' } } }), { id: 'x' });
  assert.deepEqual(payloadOf({ json: { id: 'y' } }), { id: 'y' });
});

test('verdictFor: failure beats skips, skips are never a clean pass, INFO lines do not count', () => {
  const pass = [{ id: 'C01', status: 'PASS' }];
  assert.equal(verdictFor(pass, {}).code, 0);
  assert.equal(verdictFor([...pass, { id: 'X', status: 'FAIL' }], {}).code, 1);
  assert.equal(verdictFor([...pass, { id: 'X', status: 'FAIL' }, { id: 'P', status: 'SKIP' }], {}).code, 1);
  const skipped = [...pass, { id: 'P', status: 'SKIP' }];
  assert.equal(verdictFor(skipped, {}).code, 3);
  assert.equal(verdictFor(skipped, { STRICT: '1' }).code, 1);
  assert.equal(verdictFor([...pass, { id: 'CLEAN', status: 'INFO' }], {}).code, 0);
  assert.equal(verdictFor([{ id: 'CLEAN', status: 'INFO' }], {}).code, 3, 'no checks ran is not a pass');
});

// ---------------------------------------------------------------- classification file

const CLASSIFICATION = loadClassification();

test('every classified table has a valid category, a real reason, and a unique name', () => {
  const names = CLASSIFICATION.tables.map((t) => t.table);
  assert.equal(new Set(names).size, names.length, 'duplicate table names');
  for (const t of CLASSIFICATION.tables) {
    assert.match(t.table, /^[a-z_]+$/, `table name ${t.table}`);
    assert.ok(CATEGORIES.includes(t.category), `${t.table}: unknown category ${t.category}`);
    assert.ok(t.reason.length >= 40, `${t.table}: reason is too short to explain the decision`);
  }
});

test('no isolation gap is left in the classification (adding one is a deliberate edit)', () => {
  // companies was a gap until its tenant-root policy; invoice_items until its parent-aware policy;
  // audit_logs until its companyId column and split policy. All three are protected by RLS now.
  const gaps = CLASSIFICATION.tables.filter((t) => t.category === 'gap').map((t) => t.table).sort();
  assert.deepEqual(gaps, []);
  assert.equal(CLASSIFICATION.byName.get('audit_logs'), undefined);
  assert.equal(CLASSIFICATION.byName.get('companies'), undefined);
  assert.equal(CLASSIFICATION.byName.get('invoice_items'), undefined);
});

test('D16 covers every platform and credential table, and no child or reference table', () => {
  const restricted = restrictedTables(CLASSIFICATION);
  for (const t of CLASSIFICATION.tables) {
    assert.equal(restricted.includes(t.table), t.category === 'platform' || t.category === 'credential', `${t.table} (${t.category})`);
  }
  for (const name of ['owner_users', 'mrr_snapshots', 'platform_alerts', 'objectives']) assert.ok(restricted.includes(name), name);
});

test('a missing, malformed or inconsistent classification file is a configuration error, not a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xt-class-'));
  const write = (name, body) => { const p = join(dir, name); writeFileSync(p, body); return pathToFileURL(p); };
  const reason = 'A reason long enough to explain the decision for this table in review.';
  assert.throws(() => loadClassification(pathToFileURL(join(dir, 'absent.json'))), ConfigError);
  assert.throws(() => loadClassification(write('bad.json', '{not json')), ConfigError);
  assert.throws(() => loadClassification(write('noarray.json', '{}')), ConfigError);
  assert.throws(() => loadClassification(write('category.json', JSON.stringify({ tables: [{ table: 'x', category: 'public', reason }] }))), /unknown category/);
  assert.throws(() => loadClassification(write('dupe.json', JSON.stringify({ tables: [{ table: 'x', category: 'child', reason }, { table: 'x', category: 'child', reason }] }))), /listed twice/);
  assert.throws(() => loadClassification(write('short.json', JSON.stringify({ tables: [{ table: 'x', category: 'child', reason: 'short' }] }))), /needs a reason/);
  assert.throws(() => loadClassification(write('name.json', JSON.stringify({ tables: [{ table: 'x; DROP', category: 'child', reason }] }))), /bad table name/);
});
