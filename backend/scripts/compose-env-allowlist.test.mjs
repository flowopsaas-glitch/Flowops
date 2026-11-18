/**
 * Tests for the Compose env-allowlist guard.
 *
 * Run with: npm run compose-env:test   (also part of release:safety:test)
 *
 * The guard exists because of a real production incident: RBAC_STRICT was set
 * on the host and in CI, the route inventory was at zero undecided, and the
 * api container still ran NON-strict because docker-compose.yml passes only an
 * explicit `environment:` allowlist and no `env_file:`. These tests pin both
 * the guard's mechanics and the fact that the real repository satisfies it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import {
  BASE_COMPOSE,
  REPO_ROOT,
  REQUIRED_API_ENV,
  checkComposeEnvAllowlist,
  interpolate,
  readServiceEnvironment,
} from './compose-env-allowlist.mjs';

// ── Compose interpolation semantics ──────────────────────────────────────────

test('interpolate: ${VAR:-default} falls back when unset OR empty', () => {
  assert.equal(interpolate('${RBAC_STRICT:-false}', {}), 'false');
  assert.equal(interpolate('${RBAC_STRICT:-false}', { RBAC_STRICT: '' }), 'false');
  assert.equal(interpolate('${RBAC_STRICT:-false}', { RBAC_STRICT: 'false' }), 'false');
  assert.equal(interpolate('${RBAC_STRICT:-false}', { RBAC_STRICT: 'true' }), 'true');
});

test('interpolate: ${VAR-default} keeps an explicitly empty value', () => {
  assert.equal(interpolate('${RBAC_STRICT-false}', {}), 'false');
  assert.equal(interpolate('${RBAC_STRICT-false}', { RBAC_STRICT: '' }), '');
  assert.equal(interpolate('${RBAC_STRICT-false}', { RBAC_STRICT: 'true' }), 'true');
});

test('interpolate: ${VAR:?msg} aborts when unset or empty, as Compose does', () => {
  assert.throws(() => interpolate('${JWT_SECRET:?set it}', {}), /missing or empty/);
  assert.throws(() => interpolate('${JWT_SECRET:?set it}', { JWT_SECRET: '' }), /missing or empty/);
  assert.equal(interpolate('${JWT_SECRET:?set it}', { JWT_SECRET: 'abc' }), 'abc');
});

test('interpolate: ${VAR?msg} aborts only when unset — an explicit empty is allowed', () => {
  assert.throws(() => interpolate('${OTP_HMAC_SECRET?set it}', {}), /is missing/);
  assert.equal(interpolate('${OTP_HMAC_SECRET?set it}', { OTP_HMAC_SECRET: '' }), '');
  assert.equal(interpolate('${OTP_HMAC_SECRET?set it}', { OTP_HMAC_SECRET: 'k' }), 'k');
});

test('interpolate: ${VAR:+alt} / ${VAR+alt} substitute only when the value is present', () => {
  assert.equal(interpolate('${DEBUG:+--verbose}', {}), '');
  assert.equal(interpolate('${DEBUG:+--verbose}', { DEBUG: '' }), '');
  assert.equal(interpolate('${DEBUG:+--verbose}', { DEBUG: '1' }), '--verbose');
  assert.equal(interpolate('${DEBUG+--verbose}', { DEBUG: '' }), '--verbose');
  assert.equal(interpolate('${DEBUG+--verbose}', {}), '');
});

test('interpolate: the :- vs - distinction is preserved for the guarded key', () => {
  // The exact regression this guard exists for: RBAC_STRICT= (present but empty)
  // on the host must still land on the safe default, never on "".
  assert.equal(interpolate('${RBAC_STRICT:-false}', { RBAC_STRICT: '' }), 'false');
  assert.equal(interpolate('${RBAC_STRICT-false}', { RBAC_STRICT: '' }), '');
});

test('interpolate: bare ${VAR} renders empty when unset, and resolves nested defaults', () => {
  assert.equal(interpolate('${NOPE}', {}), '');
  assert.equal(interpolate('${IMAGE_TAG:-latest}', {}), 'latest');
  assert.equal(
    interpolate('flowops/backend:${IMAGE_TAG:-latest}', { IMAGE_TAG: 'sha-abc123' }),
    'flowops/backend:sha-abc123',
  );
  // Nested: the inner default resolves first, then the outer expression.
  assert.equal(interpolate('${BACKEND_IMAGE:-flowops/backend:${IMAGE_TAG:-latest}}', {}), 'flowops/backend:latest');
});

test('interpolate leaves non-interpolated scalars untouched', () => {
  assert.equal(interpolate('production', {}), 'production');
  assert.equal(interpolate('', {}), '');
  assert.equal(interpolate(undefined, {}), undefined);
});

// ── Service environment reader ───────────────────────────────────────────────

const BASE_FIXTURE = `name: flowops

services:
  frontend:
    environment:
      NGINX_PORT: 80

  api:
    build:
      context: ./backend
    environment:
      # ── Core ────────────────────────────────
      NODE_ENV: \${NODE_ENV:-production}
      PORT: \${API_PORT:-3000}

      # ── Security posture ────────────────────
      RBAC_STRICT: \${RBAC_STRICT:-false}
      INTEGRATIONS_ENC_KEY: \${INTEGRATIONS_ENC_KEY:-}
      DATABASE_URL: \${DATABASE_URL:-postgresql://u:\${POSTGRES_PASSWORD:?set it}@postgres:5432/db}
      PLATFORM_DATABASE_URL: \${PLATFORM_DATABASE_URL:-}
    depends_on:
      postgres:
        condition: service_healthy

  postgres:
    image: postgres:16-alpine

volumes:
  postgres-data:
`;

function fixture({ base = BASE_FIXTURE, overlays = {}, templates = {}, guard = null, crypto = null, platform = null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'flowops-compose-env-'));
  writeFileSync(path.join(root, BASE_COMPOSE), base);
  for (const [rel, text] of Object.entries(overlays)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  for (const [rel, text] of Object.entries(templates)) {
    writeFileSync(path.join(root, rel), text);
  }
  const guardRel = 'backend/src/common/guards/roles.guard.ts';
  const guardAbs = path.join(root, guardRel);
  mkdirSync(path.dirname(guardAbs), { recursive: true });
  writeFileSync(
    guardAbs,
    guard ?? "if (process.env.RBAC_STRICT === 'true') { throw new ForbiddenException(); }\n",
  );
  const cryptoAbs = path.join(root, 'backend/src/integrations/integration-crypto.service.ts');
  mkdirSync(path.dirname(cryptoAbs), { recursive: true });
  writeFileSync(
    cryptoAbs,
    crypto ?? "this.key = this.loadKey('INTEGRATIONS_ENC_KEY') ?? this.loadKey('CUSTOMS_EDI_KEY');\n",
  );
  const platformAbs = path.join(root, 'backend/src/prisma/platform-prisma.service.ts');
  mkdirSync(path.dirname(platformAbs), { recursive: true });
  writeFileSync(
    platformAbs,
    platform ?? "const platformUrl = process.env.PLATFORM_DATABASE_URL?.trim();\n",
  );
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const GOOD_TEMPLATES = {
  '.env.example': 'JWT_SECRET=x\nRBAC_STRICT=false\nINTEGRATIONS_ENC_KEY=\nPLATFORM_DATABASE_URL=\n',
  '.env.production.example': 'JWT_SECRET=x\nRBAC_STRICT=true\nINTEGRATIONS_ENC_KEY=\nPLATFORM_DATABASE_URL=\n',
};

test('readServiceEnvironment finds the api allowlist and ignores comment/blank lines', () => {
  const env = readServiceEnvironment(BASE_FIXTURE, 'api');
  assert.equal(env.found, true);
  assert.equal(env.hasEnvironment, true);
  assert.equal(env.hasEnvFile, false);
  assert.equal(env.replaceTag, null);
  assert.deepEqual(
    env.entries.map((e) => e.key),
    ['NODE_ENV', 'PORT', 'RBAC_STRICT', 'INTEGRATIONS_ENC_KEY', 'DATABASE_URL', 'PLATFORM_DATABASE_URL'],
  );
  assert.equal(env.entries.find((e) => e.key === 'RBAC_STRICT').raw, '${RBAC_STRICT:-false}');
});

test('readServiceEnvironment does not leak another service into the api block', () => {
  // `frontend` also has an environment block; scanning must stop at the next service.
  const env = readServiceEnvironment(BASE_FIXTURE, 'frontend');
  assert.deepEqual(env.entries.map((e) => e.key), ['NGINX_PORT']);
  const api = readServiceEnvironment(BASE_FIXTURE, 'api');
  assert.ok(!api.entries.some((e) => e.key === 'NGINX_PORT'));
});

test('readServiceEnvironment reports a missing service rather than passing silently', () => {
  const env = readServiceEnvironment(BASE_FIXTURE, 'does-not-exist');
  assert.equal(env.found, false);
  assert.match(env.reason, /not present/);
});

test('readServiceEnvironment reports a file with no services: block', () => {
  const env = readServiceEnvironment('name: flowops\n', 'api');
  assert.equal(env.found, false);
  assert.match(env.reason, /no top-level services/);
});

// ── The guard, on fixtures ───────────────────────────────────────────────────

test('a correctly-allowlisted key passes with renderings recorded as evidence', () => {
  const f = fixture({ templates: GOOD_TEMPLATES });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, true, JSON.stringify(result.gaps));
  assert.deepEqual(result.gaps, []);

  const renders = result.evidence.filter((e) => e.key === 'RBAC_STRICT' && e.hostEnv);
  assert.deepEqual(
    renders.map((r) => [r.hostEnv, r.rendersTo]),
    [['unset', 'false'], ['empty', 'false'], ['false', 'false'], ['true', 'true']],
  );
  f.cleanup();
});

test('GAP: the key missing from the allowlist (the real RBAC_STRICT production bug)', () => {
  const f = fixture({
    base: BASE_FIXTURE.replace('      RBAC_STRICT: ${RBAC_STRICT:-false}\n', ''),
    templates: GOOD_TEMPLATES,
  });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, false);
  assert.match(result.gaps.join('\n'), /RBAC_STRICT is missing from the api environment: allowlist/);
  assert.match(result.gaps.join('\n'), /never reach the container/);
  f.cleanup();
});

test('an env_file makes the key reachable, so a missing allowlist entry is evidence not a gap', () => {
  const f = fixture({
    base: BASE_FIXTURE.replace(
      '      RBAC_STRICT: ${RBAC_STRICT:-false}\n',
      '',
    ).replace('    environment:\n      # ── Core', '    env_file: .env\n    environment:\n      # ── Core'),
    templates: GOOD_TEMPLATES,
  });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, true, JSON.stringify(result.gaps));
  assert.ok(result.evidence.some((e) => e.key === 'RBAC_STRICT' && e.reachableVia === 'env_file'));
  f.cleanup();
});

test('GAP: a hardcoded overlay value (the hand-edited host file)', () => {
  const f = fixture({
    templates: GOOD_TEMPLATES,
    overlays: {
      'deploy/docker-compose.vps.yml': `services:
  api:
    restart: always
    environment:
      NODE_ENV: production
      RBAC_STRICT: "true"
`,
    },
  });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, false);
  assert.match(result.gaps.join('\n'), /hardcodes RBAC_STRICT/);
  assert.match(result.gaps.join('\n'), /single source of truth/);
  f.cleanup();
});

test('GAP: !reset on the overlay api environment discards the base allowlist', () => {
  for (const tag of ['!reset', '!override']) {
    const f = fixture({
      templates: GOOD_TEMPLATES,
      overlays: {
        'docker-compose.prod.yml': `services:
  api:
    environment: ${tag}
      NODE_ENV: production
`,
      },
    });
    const result = checkComposeEnvAllowlist(f.root);
    assert.equal(result.ok, false, `${tag} should discard the allowlist entry`);
    assert.match(result.gaps.join('\n'), new RegExp(`uses ${tag} on the api environment block`));
    f.cleanup();
  }
});

test('a plain overlay environment map MERGES, so it is not a gap', () => {
  const f = fixture({
    templates: GOOD_TEMPLATES,
    overlays: {
      'docker-compose.prod.yml': `services:
  api:
    restart: always
    environment:
      NODE_ENV: production
      APP_URL: https://app.flowop.work
`,
    },
  });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, true, JSON.stringify(result.gaps));
  f.cleanup();
});

test('GAP: a wrong default (renders empty instead of false)', () => {
  const f = fixture({
    base: BASE_FIXTURE.replace('${RBAC_STRICT:-false}', '${RBAC_STRICT}'),
    templates: GOOD_TEMPLATES,
  });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, false);
  assert.match(result.gaps.join('\n'), /renders to ""/);
  f.cleanup();
});

test('GAP: an env template that never mentions the key', () => {
  const f = fixture({
    templates: { '.env.example': 'JWT_SECRET=x\n', '.env.production.example': 'RBAC_STRICT=true\n' },
  });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, false);
  assert.match(result.gaps.join('\n'), /\.env\.example does not document RBAC_STRICT/);
  f.cleanup();
});

test('a commented-out template line does not count as documented', () => {
  const f = fixture({
    templates: {
      '.env.example': '# RBAC_STRICT=true\n',
      '.env.production.example': 'RBAC_STRICT=true\n',
    },
  });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, false);
  assert.match(result.gaps.join('\n'), /does not document RBAC_STRICT/);
  f.cleanup();
});

test('GAP: the consuming code drifts from the compose default', () => {
  const f = fixture({
    templates: GOOD_TEMPLATES,
    guard: "if (['1', 'yes', 'true'].includes(String(process.env.RBAC_STRICT).toLowerCase())) {}\n",
  });
  const result = checkComposeEnvAllowlist(f.root);
  assert.equal(result.ok, false);
  assert.match(result.gaps.join('\n'), /drifted apart/);
  f.cleanup();
});

test('GAP: a missing base compose file or api service fails loudly, never passes', () => {
  const empty = mkdtempSync(path.join(tmpdir(), 'flowops-compose-empty-'));
  const noFile = checkComposeEnvAllowlist(empty);
  assert.equal(noFile.ok, false);
  assert.match(noFile.gaps.join('\n'), /docker-compose\.yml not found/);

  writeFileSync(path.join(empty, BASE_COMPOSE), 'name: flowops\n\nservices:\n  postgres:\n    image: postgres:16\n');
  const noApi = checkComposeEnvAllowlist(empty);
  assert.equal(noApi.ok, false);
  assert.match(noApi.gaps.join('\n'), /service "api" not present/);

  writeFileSync(
    path.join(empty, BASE_COMPOSE),
    'name: flowops\n\nservices:\n  api:\n    image: flowops/backend\n',
  );
  const noEnv = checkComposeEnvAllowlist(empty);
  assert.equal(noEnv.ok, false);
  assert.match(noEnv.gaps.join('\n'), /has no environment: block/);
  rmSync(empty, { recursive: true, force: true });
});

// ── The real repository ──────────────────────────────────────────────────────

test('the real repository passes the allowlist guard', () => {
  const result = checkComposeEnvAllowlist(REPO_ROOT);
  assert.equal(result.ok, true, `gaps:\n${result.gaps.join('\n')}`);
});

test('RBAC_STRICT is the guarded key and its base entry is ${RBAC_STRICT:-false}', () => {
  const spec = REQUIRED_API_ENV.find((s) => s.key === 'RBAC_STRICT');
  assert.ok(spec, 'RBAC_STRICT must stay in REQUIRED_API_ENV');
  assert.equal(spec.raw, '${RBAC_STRICT:-false}');
  assert.deepEqual(spec.renders, { unset: 'false', empty: 'false', false: 'false', true: 'true' });

  const text = repoFile(BASE_COMPOSE);
  assert.match(text, /^\s{6}RBAC_STRICT: \$\{RBAC_STRICT:-false\}\s*$/m);
});

test('no committed overlay hardcodes RBAC_STRICT for the api service', () => {
  let checked = 0;
  for (const rel of [
    'docker-compose.prod.yml',
    'docker-compose.otel.yml',
    'deploy/docker-compose.vps.yml',
  ]) {
    if (!existsSync(path.join(REPO_ROOT, rel))) continue; // overlay not in this tree
    checked += 1;
    assert.doesNotMatch(repoFile(rel), /^\s*RBAC_STRICT:/m, `${rel} must not set RBAC_STRICT`);
  }
  assert.ok(checked >= 2, `expected the prod + VPS overlays to exist, saw ${checked}`);
});

test('the real RolesGuard treats only the literal string "true" as strict', () => {
  const guard = repoFile('backend/src/common/guards/roles.guard.ts');
  assert.match(guard, /process\.env\.RBAC_STRICT === 'true'/);
  // The strict branch must reject undecided routes, and must stay above the
  // user check so @Public routes (no authenticated user) are not 403ed.
  const strictIdx = guard.indexOf("process.env.RBAC_STRICT === 'true'");
  const userCheckIdx = guard.indexOf('const { user } = context.switchToHttp().getRequest();');
  assert.ok(strictIdx > -1 && userCheckIdx > -1);
  assert.ok(strictIdx < userCheckIdx, 'strict rejection must precede the tenant-user check');
});

function repoFile(rel) {
  return readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

// ── The CI step that renders the merged config ───────────────────────────────
//
// `docker compose config` only runs in CI (no Docker here), so the assertion
// step in .github/workflows/ci.yml is the one part of this guard that cannot be
// exercised by the checks above. It embeds a small Node reader that pulls
// `services.api.environment.RBAC_STRICT` out of whatever Compose printed. These
// tests lift that reader out of the workflow and run it against every shape
// Compose has used for `environment` — a map in recent releases, a list of
// KEY=VALUE entries in older ones, and a list of {name, value} objects — so the
// gate cannot fail on a runner whose Compose renders it differently, and so
// renaming or deleting the step fails here first.

function ciRbacReader() {
  const lines = repoFile('.github/workflows/ci.yml').split('\n');
  const fn = lines.findIndex((l) => l.includes('read_api_rbac_strict() {'));
  assert.ok(fn > -1, 'the RBAC_STRICT CI step no longer defines read_api_rbac_strict()');
  const start = lines.findIndex((l, i) => i > fn && l.trim().endsWith("node -e '"));
  assert.ok(start > fn, 'the RBAC_STRICT CI step no longer embeds a node reader');
  const body = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === "'") break;
    body.push(lines[i]);
  }
  assert.ok(body.length > 5, `expected the embedded reader, got ${body.length} lines`);
  return body.join('\n');
}

function readRbacStrict(payload) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rbac-reader-'));
  const file = path.join(dir, 'reader.js');
  writeFileSync(file, ciRbacReader());
  try {
    return execFileSync(process.execPath, [file], { input: payload, encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const apiEnv = (environment) => JSON.stringify({ services: { api: { environment } } });

test('CI reader: reads RBAC_STRICT from a Compose JSON map environment', () => {
  assert.equal(readRbacStrict(apiEnv({ RBAC_STRICT: 'false', NODE_ENV: 'production' })), 'false');
  assert.equal(readRbacStrict(apiEnv({ RBAC_STRICT: 'true' })), 'true');
});

test('CI reader: reads RBAC_STRICT from a Compose JSON KEY=VALUE list', () => {
  assert.equal(readRbacStrict(apiEnv(['RBAC_STRICT=true', 'NODE_ENV=production'])), 'true');
  // An empty value is a value: "" is what `RBAC_STRICT=` renders to, and it is
  // not the same as the key being missing.
  assert.equal(readRbacStrict(apiEnv(['RBAC_STRICT='])), '');
});

test('CI reader: reads RBAC_STRICT from a Compose JSON name/value list', () => {
  assert.equal(readRbacStrict(apiEnv([{ name: 'RBAC_STRICT', value: 'true' }])), 'true');
});

test('CI reader: reports __ABSENT__ when the key never reached the api service', () => {
  // This is the failure the guard exists for: the allowlist dropped the key, so
  // the container silently runs NON-strict.
  assert.equal(readRbacStrict(apiEnv({ NODE_ENV: 'production' })), '__ABSENT__');
  assert.equal(readRbacStrict(JSON.stringify({ services: {} })), '__ABSENT__');
});

test('CI reader: falls back to the YAML rendering, in map and list shape', () => {
  assert.equal(
    readRbacStrict('services:\n  api:\n    environment:\n      RBAC_STRICT: "false"\n'),
    'false',
  );
  assert.equal(
    readRbacStrict('services:\n  api:\n    environment:\n      RBAC_STRICT: false\n'),
    'false',
  );
  assert.equal(
    readRbacStrict('services:\n  api:\n    environment:\n      - RBAC_STRICT=true\n'),
    'true',
  );
  assert.equal(
    readRbacStrict('services:\n  api:\n    environment:\n      NODE_ENV: production\n'),
    '__ABSENT__',
  );
});

test('CI compose job: every variable Compose requires is provided, so the render cannot fail on a missing secret', () => {
  // `docker compose config` aborts on ${VAR:?message} when VAR is unset. The
  // workflow's compose job supplies placeholders for exactly those variables;
  // if a new required variable is added to a compose file without being added
  // to the job env, the gate would fail for a reason that has nothing to do
  // with RBAC_STRICT — so pin the pairing here instead.
  const wf = repoFile('.github/workflows/ci.yml');
  const required = new Set();
  for (const rel of ['docker-compose.yml', 'docker-compose.prod.yml', 'deploy/docker-compose.vps.yml']) {
    if (!existsSync(path.join(REPO_ROOT, rel))) continue;
    for (const m of repoFile(rel).matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):\?/g)) required.add(m[1]);
  }
  assert.ok(required.size >= 4, `expected the compose files to require secrets, saw ${required.size}`);
  const jobStart = wf.indexOf('\n  compose:');
  assert.ok(jobStart > -1, 'the compose job disappeared from ci.yml');
  const jobEnv = wf.slice(jobStart, wf.indexOf('\n    steps:', jobStart));
  for (const name of required) {
    assert.match(jobEnv, new RegExp(`^\\s+${name}:\\s*\\S`, 'm'), `compose job env must provide ${name}`);
  }
});

test('CI compose step passes every stack file and exercises unset, false and true', () => {
  const workflow = repoFile('.github/workflows/ci.yml');
  const step = workflow.split('- name: RBAC_STRICT reaches the api container (unset / false / true)')[1]
    .split('\n      - name:')[0];
  const shell = step.split('        run: |\n')[1].split('\n')
    .map((line) => line.startsWith('          ') ? line.slice(10) : line).join('\n');
  const dir = mkdtempSync(path.join(tmpdir(), 'compose-step-'));
  try {
    const docker = path.join(dir, 'docker');
    const log = path.join(dir, 'calls');
    writeFileSync(docker, `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] !== 'compose') process.exit(2);
const config = args.indexOf('config');
if (config < 0) process.exit(3);
const files = [];
for (let i = 1; i < config; i += 2) {
  if (args[i] !== '-f' || !args[i + 1] || args[i + 1].startsWith('-')) process.exit(4);
  files.push(args[i + 1]);
}
if (!files.length || files[0] !== 'docker-compose.yml') process.exit(5);
fs.appendFileSync(process.env.MOCK_CALLS, JSON.stringify({files, value: process.env.RBAC_STRICT ?? 'unset'}) + '\\n');
console.log(JSON.stringify({services: {api: {environment: {RBAC_STRICT: process.env.RBAC_STRICT || 'false'}}}}));
`, { mode: 0o755 });
    const out = execFileSync('bash', ['-euo', 'pipefail', '-c', shell], {
      encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, MOCK_CALLS: log },
    });
    assert.match(out, /VPS host-true/);
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    // Every render is probed for JSON support, then run with the requested env.
    assert.equal(calls.length, 18);
    for (const [offset, files] of [
      [0, ['docker-compose.yml']],
      [6, ['docker-compose.yml', 'docker-compose.prod.yml']],
      [12, ['docker-compose.yml', 'deploy/docker-compose.vps.yml']],
    ]) {
      for (let i = 0; i < 6; i++) assert.deepEqual(calls[offset + i].files, files);
      assert.deepEqual([calls[offset + 1].value, calls[offset + 3].value, calls[offset + 5].value], ['unset', 'false', 'true']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GAP: the integration encryption key missing from the allowlist', () => {
  const f = fixture({
    base: BASE_FIXTURE.replace('      INTEGRATIONS_ENC_KEY: ${INTEGRATIONS_ENC_KEY:-}\n', ''),
    templates: GOOD_TEMPLATES,
  });
  try {
    const result = checkComposeEnvAllowlist(f.root);
    assert.equal(result.ok, false);
    assert.ok(
      result.gaps.some((g) => g.includes('INTEGRATIONS_ENC_KEY')),
      `expected a gap naming INTEGRATIONS_ENC_KEY, got ${JSON.stringify(result.gaps)}`,
    );
  } finally {
    f.cleanup();
  }
});

test('GAP: PLATFORM_DATABASE_URL missing from the allowlist', () => {
  const f = fixture({
    base: BASE_FIXTURE.replace('      PLATFORM_DATABASE_URL: ${PLATFORM_DATABASE_URL:-}\n', ''),
    templates: GOOD_TEMPLATES,
  });
  try {
    const result = checkComposeEnvAllowlist(f.root);
    assert.equal(result.ok, false);
    assert.ok(
      result.gaps.some((g) => g.includes('PLATFORM_DATABASE_URL')),
      `expected a gap naming PLATFORM_DATABASE_URL, got ${JSON.stringify(result.gaps)}`,
    );
  } finally {
    f.cleanup();
  }
});

test('interpolate: DATABASE_URL supports Phase 2 override while preserving Phase 1 default', () => {
  const expr = repoFile(BASE_COMPOSE)
    .split('\n')
    .find((l) => /^\s+DATABASE_URL:\s/.test(l))
    .replace(/^\s+DATABASE_URL:\s*/, '')
    .trim();
  assert.equal(
    interpolate(expr, { POSTGRES_PASSWORD: 'pw' }),
    'postgresql://flowops:pw@postgres:5432/flowops?schema=public',
  );
  assert.equal(
    interpolate(expr, {
      POSTGRES_PASSWORD: 'pw',
      DATABASE_URL: 'postgresql://flowops_app:app@postgres:5432/flowops?schema=public',
    }),
    'postgresql://flowops_app:app@postgres:5432/flowops?schema=public',
  );
});
