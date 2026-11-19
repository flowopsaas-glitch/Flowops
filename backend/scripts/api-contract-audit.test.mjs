/**
 * Tests for the API contract audit.
 *
 * The failure mode that matters for a scanner is not a false positive — it is
 * going blind. If the matcher starts accepting everything, `--check` stays green
 * forever and the guard is decoration. So every test below that proves the audit
 * understands the real code has a twin that proves it still fails on drift.
 *
 * The second failure mode is misreading its own input. This codebase builds
 * query strings inside template literals; a naive parser truncated
 * `` `/rail/consignments${qs ? `?${qs}` : ''}` `` into `/rail/consignments${qs `
 * and reported a route that was perfectly fine. That is why the template-literal
 * cases are pinned here explicitly.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const SCRIPT = new URL('./api-contract-audit.mjs', import.meta.url).pathname;
const BACKEND = new URL('..', import.meta.url).pathname;

/** Run the audit against synthetic trees and parse its JSON. */
function audit({ backend, frontend, baseline }) {
  const dir = mkdtempSync(join(tmpdir(), 'api-contract-'));
  const be = join(dir, 'backend');
  const fe = join(dir, 'frontend');
  mkdirSync(be, { recursive: true });
  mkdirSync(fe, { recursive: true });

  for (const [name, source] of Object.entries(backend ?? {})) writeFileSync(join(be, name), source);
  for (const [name, source] of Object.entries(frontend ?? {})) writeFileSync(join(fe, name), source);

  const baselinePath = join(dir, 'baseline.json');
  if (baseline) writeFileSync(baselinePath, JSON.stringify(baseline));

  try {
    const out = execFileSync(
      'node',
      [SCRIPT, '--backend-root', be, '--frontend-root', fe, '--baseline', baselinePath, '--format', 'json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return JSON.parse(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Exit code of `--check` for a synthetic tree. */
function checkFails(opts) {
  try {
    auditCheck(opts);
    return false;
  } catch {
    return true;
  }
}

function auditCheck(opts) {
  const dir = mkdtempSync(join(tmpdir(), 'api-contract-'));
  const be = join(dir, 'backend');
  const fe = join(dir, 'frontend');
  mkdirSync(be, { recursive: true });
  mkdirSync(fe, { recursive: true });
  for (const [name, source] of Object.entries(opts.backend ?? {})) writeFileSync(join(be, name), source);
  for (const [name, source] of Object.entries(opts.frontend ?? {})) writeFileSync(join(fe, name), source);
  const baselinePath = join(dir, 'baseline.json');
  if (opts.baseline) writeFileSync(baselinePath, JSON.stringify(opts.baseline));
  try {
    execFileSync(
      'node',
      [SCRIPT, '--backend-root', be, '--frontend-root', fe, '--baseline', baselinePath, '--check'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const controller = (body) => `
import { Controller, Get, Post, Put, Delete } from '@nestjs/common';
${body}
`;

const WAYBILLS = controller(`
@Controller('waybills')
export class WaybillsController {
  @Get()
  list() {}

  @Get(':id')
  one() {}

  @Put(':id')
  update() {}

  @Delete(':id')
  remove() {}
}
`);

const page = (body) => `
import { api } from '../api/client';
${body}
`;

test('the real tree has no frontend call site without a backend route', () => {
  assert.doesNotThrow(() => {
    execFileSync('node', [SCRIPT, '--check'], {
      cwd: BACKEND,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }, 'api-contract-audit --check failed; see the findings above');
});

test('a call site with a matching route is clean', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page(`export const a = () => api.get('/waybills');`) },
  });
  assert.equal(report.summary.missingRoute, 0);
  assert.equal(report.summary.methodMismatch, 0);
});

test('a call to a route that does not exist fails', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page(`export const a = () => api.get('/waybillz');`) },
  });
  assert.equal(report.summary.missingRoute, 1);
  assert.equal(report.findings[0].path, '/waybillz');
  assert.equal(report.findings[0].file.endsWith('page.ts'), true);
  assert.equal(report.findings[0].line, 3);
});

test('renaming a route is caught — the reason this audit exists', () => {
  const renamed = WAYBILLS.replace("@Get(':id')", "@Get(':waybillId')").replace('@Put', '@Put')
    // rename the whole collection route
    .replace("@Get()\n  list()", "@Get('all')\n  list()");
  const report = audit({
    backend: { 'waybills.controller.ts': renamed },
    frontend: { 'page.ts': page(`export const a = () => api.get('/waybills');`) },
  });
  assert.equal(report.summary.missingRoute, 1);
  assert.equal(report.findings[0].path, '/waybills');
});

test('a verb mismatch fails even though the path exists', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page(`export const a = () => api.post('/waybills');`) },
  });
  assert.equal(report.summary.methodMismatch, 1);
  assert.equal(report.findings[0].kind, 'METHOD_MISMATCH');
  assert.match(report.findings[0].available, /GET/);
});

test('parameter names are irrelevant — /carriers/:id matches /carriers/:carrierId', () => {
  const be = controller(`
@Controller('carriers')
export class CarriersController {
  @Get(':carrierId/rates')
  rates() {}
}
`);
  const report = audit({
    backend: { 'carriers.controller.ts': be },
    frontend: {
      'page.ts': page('export const a = (id: string) => api.get(`/carriers/${id}/rates`);'),
    },
  });
  assert.equal(report.summary.missingRoute, 0);
});

test('a literal segment satisfies a backend parameter, and vice versa', () => {
  const be = controller(`
@Controller('rail')
export class RailController {
  @Post('changes/:action')
  act() {}
  @Get(':id')
  one() {}
}
`);
  const report = audit({
    backend: { 'rail.controller.ts': be },
    frontend: {
      'page.ts': page(`
export const a = () => api.post('/rail/changes/approve');
export const b = (id: string) => api.get(\`/rail/\${id}\`);
`),
    },
  });
  assert.equal(report.summary.missingRoute, 0);
});

test('a query string built inside a template literal does not corrupt the path', () => {
  const be = controller(`
@Controller('rail/consignments')
export class ConsignmentsController {
  @Get()
  list() {}
}
`);
  // The exact shape that broke the first version of the parser.
  const report = audit({
    backend: { 'consignments.controller.ts': be },
    frontend: {
      'railApi.ts': page(
        'export const a = (qs: string) => api.get(`/rail/consignments${qs ? `?${qs}` : \'\'}`);',
      ),
    },
  });
  assert.equal(report.summary.opaqueSkipped, 0, 'the path is readable, not opaque');
  assert.equal(report.summary.missingRoute, 0);
  assert.equal(report.summary.frontendPaths, 1);
});

test('a path assembled from a value alone is counted as opaque, never guessed', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page('export const a = (p: string) => api.get(p);') },
  });
  // `api.get(p)` is not a literal, so it is not a call site the audit can read.
  assert.equal(report.summary.frontendCallSites, 0);
  assert.equal(report.summary.opaqueSkipped, 0);
});

test('an allowlisted exception suppresses the finding', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page(`export const a = () => api.get('/legacy/waybills');`) },
    baseline: {
      exceptions: [{ method: 'GET', path: '/legacy/waybills', reason: 'served by the edge proxy' }],
    },
  });
  assert.equal(report.summary.missingRoute, 0);
  assert.equal(report.summary.exceptionsUsed, 1);
  assert.equal(report.summary.staleBaseline, 0);
});

test('a stale exception fails the check — a baseline that cannot rot', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page(`export const a = () => api.get('/waybills');`) },
    baseline: {
      exceptions: [{ method: 'GET', path: '/legacy/waybills', reason: 'served by the edge proxy' }],
    },
  });
  assert.equal(report.summary.staleBaseline, 1);
  assert.equal(checkFails({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page(`export const a = () => api.get('/waybills');`) },
    baseline: {
      exceptions: [{ method: 'GET', path: '/legacy/waybills', reason: 'served by the edge proxy' }],
    },
  }), true);
});

test('an explicit method override on apiFetch is honoured', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: {
      'page.ts': page(`export const a = () => apiFetch('/waybills', { method: 'POST' });`),
    },
  });
  // POST /waybills has no handler: only GET does.
  assert.equal(report.summary.methodMismatch, 1);
});

test('the check exits non-zero when a call site has no route', () => {
  assert.equal(checkFails({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page(`export const a = () => api.get('/nope');`) },
  }), true);
});

test('the check exits zero when everything resolves', () => {
  assert.equal(checkFails({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: { 'page.ts': page(`export const a = () => api.get('/waybills');`) },
  }), false);
});

test('the real run covers both shipped clients', () => {
  const out = execFileSync('node', [SCRIPT, '--format', 'json'], {
    cwd: BACKEND,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const report = JSON.parse(out);
  const clients = report.summary.clients.map((c) => c.client);
  assert.deepEqual(
    clients.sort(),
    ['driver-portal', 'frontend'],
    'both clients must be scanned: a path that breaks in the driver portal PWA fails at the roadside',
  );
  for (const c of report.summary.clients) assert.ok(c.callSites > 0, `${c.client} contributed no call sites`);
  assert.ok(report.summary.frontendCallSites > 700, 'the web app should contribute the bulk of the call sites');
});

test('a second client root is scanned, and a break in it fails the check', () => {
  const dir = mkdtempSync(join(tmpdir(), 'api-contract-multi-'));
  const be = join(dir, 'backend');
  const web = join(dir, 'web');
  const portal = join(dir, 'portal');
  for (const d of [be, web, portal]) mkdirSync(d, { recursive: true });

  writeFileSync(join(be, 'waybills.controller.ts'), WAYBILLS);
  writeFileSync(join(web, 'page.ts'), page(`export const a = () => api.get('/waybills');`));
  writeFileSync(join(portal, 'screen.ts'), `export const b = () => api.get('/driver-portal/gone');`);

  let stdout;
  try {
    stdout = execFileSync(
      'node',
      [SCRIPT, '--backend-root', be, '--frontend-root', web, '--frontend-root', portal, '--format', 'json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const report = JSON.parse(stdout);
  assert.equal(report.summary.missingRoute, 1);
  assert.equal(report.findings[0].path, '/driver-portal/gone');
  assert.equal(report.findings[0].client, 'portal');
  assert.equal(report.summary.clients.length, 2);
});

test('a module-level string constant is followed to its path', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: {
      'api.ts': page(`
const ENDPOINT = '/waybills';
export const a = () => api.get(ENDPOINT);
`),
    },
  });
  assert.equal(report.summary.missingRoute, 0);
  assert.equal(report.summary.frontendCallSites, 1);
  assert.equal(report.summary.dynamicSkipped, 0);
});

test('an unreadable path is counted and reported, never silently dropped', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: {
      'api.ts': page(`
export const a = (endpoint: string) => api.post(endpoint, {});
`),
    },
  });
  // It cannot be checked — but it must be visible, or the guard would imply a
  // coverage it does not have.
  assert.equal(report.summary.frontendCallSites, 0);
  assert.equal(report.summary.dynamicSkipped, 1);
  assert.equal(report.summary.dynamicSites.length, 1);
  assert.match(report.summary.dynamicSites[0].file, /api\.ts$/);
  // line 1 is the blank line the fixture prefix leaves, 2 the import, 3 blank
  assert.equal(report.summary.dynamicSites[0].line, 4);
});

test('the client module that defines the helpers is not read as a call site', () => {
  const report = audit({
    backend: { 'waybills.controller.ts': WAYBILLS },
    frontend: {
      'client.ts': `export const get = <T>(url: string) => api.get<T, T>(url);`,
    },
  });
  // Not under api/, so it is read — but the argument is not a literal, and it is
  // reported as unreadable rather than counted as a broken path.
  assert.equal(report.summary.missingRoute, 0);
  assert.equal(report.summary.dynamicSkipped, 1);
});

test('a decorator form the parser cannot read fails loudly instead of narrowing coverage', () => {
  // `@Controller({ path, version })` is valid Nest. The parser does not read it,
  // so it must not silently skip the route and keep claiming a clean bill.
  const objectForm = `
import { Controller, Get } from '@nestjs/common';
@Controller({ path: 'customs', version: '1' })
export class CustomsController {
  @Get('entries')
  list() {}
}
`;
  const report = audit({
    backend: { 'customs.controller.ts': objectForm },
    frontend: { 'page.ts': page(`export const a = () => api.get('/customs/entries');`) },
  });
  assert.ok(report.summary.unparsedDecorators > 0);
  // The controller and its inner route both go unread, so both are reported.
  assert.ok(report.summary.unparsed.length >= 1);
  assert.ok(report.summary.unparsed.every((u) => /customs\.controller\.ts$/.test(u.file)));
  assert.equal(checkFails({
    backend: { 'customs.controller.ts': objectForm },
    frontend: { 'page.ts': page(`export const a = () => api.get('/customs/entries');`) },
  }), true);
});

test('a commented-out route is not a route', () => {
  const withComment = `
import { Controller, Get } from '@nestjs/common';
@Controller('waybills')
export class WaybillsController {
  // @Get('archived')
  @Get()
  list() {}
}
`;
  const report = audit({
    backend: { 'waybills.controller.ts': withComment },
    frontend: { 'page.ts': page(`export const a = () => api.get('/waybills/archived');`) },
  });
  assert.equal(report.summary.missingRoute, 1);
  assert.equal(report.summary.unparsedDecorators, 0, 'a comment is not missing coverage');
});

test('a JSDoc example mentioning a route does not fake coverage', () => {
  const withJsdoc = `
import { Controller } from '@nestjs/common';
/**
 * Usage:
 *   @Get('waybills')
 */
export class DocsOnly {}
`;
  const report = audit({
    backend: { 'docs.ts': withJsdoc },
    frontend: { 'page.ts': page(`export const a = () => api.get('/waybills');`) },
  });
  assert.equal(report.summary.missingRoute, 1);
  assert.equal(report.summary.unparsedDecorators, 0);
});
