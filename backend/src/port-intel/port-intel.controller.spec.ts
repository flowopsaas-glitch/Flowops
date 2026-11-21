import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { UserRole } from '@prisma/client';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { PortIntelController } from './port-intel.controller';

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

  it('exposes exactly the two documented routes', () => {
    expect(handlers().map((n) => route(n).path).sort()).toEqual(['congestion', 'ports']);
  });

  it('is mounted under port-intel', () => {
    expect(Reflect.getMetadata(PATH_METADATA, PortIntelController)).toBe('port-intel');
  });
});
