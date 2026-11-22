import { RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { UserRole } from '@prisma/client';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { REQUIRE_FEATURE_KEY } from '../billing/require-feature.decorator';
import { PortIntelController } from './port-intel.controller';
import { FeatureGuard as FeatureGuardClass } from '../billing/feature.guard';

/**
 * Route-level contract for port intelligence, written against the ROUTE TABLE
 * and the role enum rather than against prose — the same technique as
 * `rail/rail-truck-window-authority.spec.ts`. RBAC strict mode rejects a route
 * with no access decision, so a `@Roles` removed by a later refactor is a 403 in
 * production; this makes it a red test first.
 *
 * The second property is commercial: this controller is read-only. A booking
 * surface would need a booking API behind it and there is none, so an @Post
 * appearing here would be a promise the integration cannot keep.
 */
const handlers = (): string[] =>
  Object.getOwnPropertyNames(PortIntelController.prototype).filter(
    (name) =>
      name !== 'constructor' && typeof (PortIntelController.prototype as any)[name] === 'function',
  );

const route = (name: string) => ({
  handler: PortIntelController.prototype[name] as any,
  method: Reflect.getMetadata(METHOD_METADATA, PortIntelController.prototype[name]) as RequestMethod,
  path: Reflect.getMetadata(PATH_METADATA, PortIntelController.prototype[name]) as string,
});

describe('PortIntelController — access decisions and no writes', () => {
  it('discovers a meaningful number of routes (the matrix is not vacuous)', () => {
    expect(handlers().length).toBeGreaterThanOrEqual(2);
  });

  it.each(handlers())('%s carries an explicit @Roles decision', (name) => {
    const roles = Reflect.getMetadata(ROLES_KEY, route(name).handler);
    expect(Array.isArray(roles)).toBe(true);
    expect(roles.length).toBeGreaterThan(0);
  });

  it.each(handlers())('%s is not exposed to low-privilege roles', (name) => {
    // VIEWER / USER / DRIVER / AGENT / WAREHOUSE see no port data: it is
    // commercial intelligence about counterparties, not an operator's own file.
    const roles: UserRole[] = Reflect.getMetadata(ROLES_KEY, route(name).handler) ?? [];
    for (const role of [UserRole.VIEWER, UserRole.USER, UserRole.DRIVER, UserRole.AGENT, UserRole.WAREHOUSE]) {
      expect(roles).not.toContain(role);
    }
  });

  it.each(handlers())('%s is a GET — this controller never writes', (name) => {
    expect(route(name).method).toBe(RequestMethod.GET);
  });

  it('exposes exactly the documented routes', () => {
    // Enumerated rather than counted: adding a route to a money-spending
    // controller should require editing the test that says which routes exist.
    expect(handlers().map((n) => route(n).path).sort()).toEqual(['budget', 'congestion', 'ports']);
  });

  it('serves the spend readout without spending anything', async () => {
    // The endpoint exists because `budgetShared` is only useful if an operator
    // during an incident can see it. The failure mode to prevent is ironic:
    // asking "what is my budget?" costing 50 credits.
    const describeBudget = jest.fn(async () => ({ dailyCallBudget: 20, budgetShared: true }));
    const refreshAll = jest.fn();
    const congestionForAll = jest.fn();
    const svc = { describeBudget, refreshAll, congestionForAll } as any;

    const out = await new PortIntelController(svc).budget();

    expect(describeBudget).toHaveBeenCalledTimes(1);
    expect(refreshAll).not.toHaveBeenCalled();
    expect(congestionForAll).not.toHaveBeenCalled();
    expect((out as any).budgetShared).toBe(true);
  });

  it('restricts the spend readout to roles that can act on it', () => {
    // Same ratchet as every other route: no undecided access. ADMIN and
    // COMPANY_ADMIN can change a plan; a MANAGER cannot.
    const roles = Reflect.getMetadata(ROLES_KEY, PortIntelController.prototype.budget);
    expect(roles).toEqual([UserRole.ADMIN, UserRole.COMPANY_ADMIN]);
  });

  it('requires the freightForwarding entitlement, like the forwarding surface it belongs to', () => {
    // Without this the controller was readable by ANY authenticated plan: the
    // entitlement decorator could be deleted and every test still passed, because
    // nothing asserted the metadata. `entitlement-audit.mjs` only checks that the
    // file is classified, not that the runtime gate is attached.
    expect(Reflect.getMetadata(REQUIRE_FEATURE_KEY, PortIntelController)).toBe('freightForwarding');
  });

  it('installs the FeatureGuard', () => {
    // GUARDS_METADATA, not a hand-written key: the guard list is what Nest reads,
    // so asserting anything else would be checking my own string.
    const guards = (Reflect.getMetadata(GUARDS_METADATA, PortIntelController) ?? []) as unknown[];
    expect(guards).toContain(FeatureGuardClass);
  });

  it('is mounted under port-intel', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PortIntelController)).toBe('port-intel');
  });
});
