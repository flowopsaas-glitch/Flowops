/**
 * Every Prisma double in the repo must expose the tenant-isolation primitives
 * that `PrismaService` adds on top of `PrismaClient`.
 *
 * WHY THIS EXISTS
 *
 * The integration suite builds its client by hand and casts it to
 * `PrismaService`. The cast is only sound while the hand-built client offers
 * everything a service can call. When it lags, a service that establishes
 * tenant context works in production, passes every unit test whose double
 * happens to stub the method, and dies under integration test only, with
 * `withTenant is not a function` — or, since `scoped` was added,
 * `scoped is not a function`.
 *
 * That is the third time this has bitten: twice on unit doubles during the
 * dashboard and warehouse conversions, and once on the integration harness
 * itself, where warehouse-management's put-away path failed all nine goods
 * receipt cases in CI while every other check stayed green. Each time the
 * cause was the same — a new isolation primitive that the doubles had not
 * caught up with — and each time it was invisible locally, because the
 * integration suite needs a real PostgreSQL and a generated engine, neither of
 * which exists on an offline workstation. So the failure only ever surfaced in
 * CI, after the work looked finished.
 *
 * The pressure this creates is the real damage, and it is the reason this is
 * worth a test rather than a note. A service can only use the primitives the
 * doubles support, so a lagging double argues — quietly, through red CI — for
 * leaving services unwrapped. That is the test suite campaigning against the
 * very isolation it exists to verify.
 *
 * WHAT IT HOLDS
 *
 *   1. Every public method `PrismaService` declares (excluding Nest lifecycle
 *      hooks and its constructor) must be implemented by the integration
 *      harness. Adding a primitive to the service without adding it to the
 *      harness fails here, in seconds, with no database required.
 *
 *   2. Every test double that defines `withTenant` must also define `scoped`.
 *      This is a RATCHET: the doubles that predate `scoped` are recorded in
 *      scripts/prisma-double-baseline.json and the list may shrink but never
 *      grow. A new double missing `scoped` fails immediately, with a message
 *      that says what to add — instead of the service failing later with
 *      "scoped is not a function", or, where the call sits inside a try/catch,
 *      not failing at all and merely not working.
 *
 * Fixing all thirty-odd historical doubles at once was considered and not
 * done: their `withTenant` implementations differ enough (tenant-tracking
 * arrays, empty-tenant guards, release callbacks) that a scripted edit could
 * not be trusted, and a wrong `scoped` is worse than a missing one because it
 * silently changes what the test proves. They are being fixed module by
 * module, as each conversion actually needs them, verified by that module's
 * suite.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVICE = join(backend, 'src', 'prisma', 'prisma.service.ts');
const HARNESS = join(backend, 'test', 'integration', 'support', 'prisma-client.ts');
const BASELINE = join(backend, 'scripts', 'prisma-double-baseline.json');

/** Nest calls these; they are not part of what a service reaches for. */
const LIFECYCLE = new Set([
  'constructor',
  'onModuleInit',
  'onModuleDestroy',
  'onApplicationBootstrap',
  'onApplicationShutdown',
  'beforeApplicationShutdown',
  'enableShutdownHooks',
]);

/**
 * Methods declared on the class body of `PrismaService`.
 *
 * Matched at exactly two spaces of indent, which is this file's class-body
 * level, so a nested function or an object method inside one of these bodies
 * is not mistaken for a class member. `private` members are skipped: they are
 * not part of the surface a service can call.
 *
 * WHY IT STARTS AT THE CLASS DECLARATION
 *
 * Indent level alone is not ownership. A module-level helper exported beside
 * the class indents its body to two spaces as well, and an `if (` on the first
 * line of that body matches the pattern below exactly as a method would — the
 * scanner then demanded the integration harness implement a primitive called
 * `if`. Slicing to the class body makes the rule "declared on the class",
 * which is what the comment above always claimed, and means a helper can be
 * extracted out of the class without this guard inventing a method named after
 * a keyword.
 */
function serviceMethods(source) {
  const start = source.search(/^export class PrismaService/m);
  assert.notEqual(start, -1, `no \`export class PrismaService\` found in ${SERVICE}`);
  // The class runs to the end of the file; slicing from its declaration is what
  // keeps module-level functions out of the scan.
  const body = source.slice(start);
  const out = [];
  const re = /^ {2}(private |protected |public )?(?:async )?([A-Za-z_$][\w$]*)\s*[(<]/gm;
  for (const m of body.matchAll(re)) {
    const modifier = (m[1] ?? '').trim();
    const name = m[2];
    // Not part of what a service can call: `warnIfRlsIsInert` and friends are
    // internal. Only the public surface has to be mirrored by the harness.
    if (modifier === 'private' || modifier === 'protected') continue;
    if (LIFECYCLE.has(name)) continue;
    out.push(name);
  }
  return out;
}

const service = readFileSync(SERVICE, 'utf8');
const harness = readFileSync(HARNESS, 'utf8');

const methods = serviceMethods(service);

test('PrismaService declares the isolation primitives this guard expects', () => {
  // A sanity check on the guard itself. If the parser stops finding them, the
  // test below would pass vacuously on an empty set — the one failure mode a
  // ratchet must never have.
  assert.ok(
    methods.includes('withTenant'),
    `expected withTenant among the methods found in prisma.service.ts, got ${JSON.stringify(methods)}`,
  );
});

test('the integration harness implements every PrismaService primitive', () => {
  const missing = methods.filter((name) => {
    // The harness attaches them to the client it decorates.
    const assigned = new RegExp(`client\\.${name}\\s*=`).test(harness);
    const inType = new RegExp(`^\\s{2}${name}<`, 'm').test(harness);
    return !assigned || !inType;
  });

  assert.equal(
    missing.length,
    0,
    `${HARNESS} is missing ${missing.join(', ')}.\n\n` +
      'A service calling a method the harness does not implement passes every\n' +
      'unit test and fails only under integration test, which cannot be run\n' +
      'offline. Add it to both the TenantAwarePrismaClient type and\n' +
      'withTenantContext, implemented the same way the service does.',
  );
});

test('each harness primitive is implemented, not just declared', () => {
  // Declaring the type without the implementation type-checks and still throws
  // at runtime, so require a real body for every one of them.
  for (const name of methods) {
    const body = new RegExp(`client\\.${name}\\s*=\\s*(?:async\\s+)?function`).exec(harness);
    assert.ok(
      body,
      `${name} is typed in the harness but has no implementation assigned to it`,
    );
  }
});

// ── Every test double that defines withTenant must also define scoped ───────

/** Files under src/ and test/ that declare a `withTenant:` property. */
function filesDefiningWithTenant() {
  const out = execFileSync(
    'grep',
    ['-rl', '--include=*.ts', 'withTenant\\s*:', 'src', 'test'],
    { cwd: backend, encoding: 'utf8' },
  );
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((f) => f.split(sep).join('/'))
    .sort();
}

const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
const knownMissing = new Set(baseline.missingScoped ?? []);
const defining = filesDefiningWithTenant();

test('the double-parity baseline itself is not stale', () => {
  // A baseline entry for a file that no longer defines withTenant, or that has
  // since gained scoped, is dead weight hiding progress — the same headroom
  // problem the other baselines in this repo guard against.
  const stale = [...knownMissing].filter(
    (f) => !defining.includes(f) || readFileSync(join(backend, f), 'utf8').includes('scoped:'),
  );
  assert.equal(
    stale.length,
    0,
    `baseline entries that no longer need to be there — remove them:\\n  ${stale.join('\\n  ')}`,
  );
});

test('no NEW test double defines withTenant without also defining scoped', () => {
  const missing = defining.filter(
    (f) => !readFileSync(join(backend, f), 'utf8').includes('scoped:'),
  );
  const unexpected = missing.filter((f) => !knownMissing.has(f));

  assert.equal(
    unexpected.length,
    0,
    `these doubles define withTenant but not scoped:\\n  ${unexpected.join('\\n  ')}\\n\\n` +
      'A service that calls scoped against one of them throws "scoped is not a\\n' +
      'function" — and where the call sits inside a try/catch (the process-control\\n' +
      'audit trail, for one) it does not even throw: the effect simply never\\n' +
      'happens and the test reports a domain bug instead of a missing stub.\\n\\n' +
      'Add it next to withTenant: reuse the tx when one is given, otherwise\\n' +
      'delegate to the double\'s own withTenant. See src/testing/fake-prisma.ts.\\n' +
      'If you are fixing one of the known gaps, remove it from\\n' +
      'scripts/prisma-double-baseline.json — the list must shrink.',
  );
});

test('the known gaps are shrinking, never growing', () => {
  const missing = defining.filter(
    (f) => !readFileSync(join(backend, f), 'utf8').includes('scoped:'),
  );
  assert.ok(
    missing.length <= knownMissing.size,
    `doubles missing scoped rose from ${knownMissing.size} to ${missing.length}. ` +
      'Re-record scripts/prisma-double-baseline.json only if this genuinely grew.',
  );
});
