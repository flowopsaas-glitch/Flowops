/**
 * The integration harness must expose every tenant-isolation primitive that
 * `PrismaService` adds on top of `PrismaClient`.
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
 * harness supports, so a lagging harness argues — quietly, through red CI —
 * for leaving services unwrapped. That is the harness campaigning against the
 * very isolation it exists to verify.
 *
 * WHAT IT HOLDS
 *
 * Every public method `PrismaService` declares (excluding Nest lifecycle hooks
 * and its constructor) must be implemented by the integration harness. Adding
 * a primitive to the service without adding it to the harness fails here, in
 * seconds, with no database required.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const backend = join(dirname(fileURLToPath(import.meta.url)), '..');
const SERVICE = join(backend, 'src', 'prisma', 'prisma.service.ts');
const HARNESS = join(backend, 'test', 'integration', 'support', 'prisma-client.ts');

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
 */
function serviceMethods(source) {
  const out = [];
  const re = /^ {2}(private |protected |public )?(?:async )?([A-Za-z_$][\w$]*)\s*[(<]/gm;
  for (const m of source.matchAll(re)) {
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
