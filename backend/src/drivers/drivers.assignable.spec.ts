import 'reflect-metadata';
import { UserRole } from '@prisma/client';
import { PATH_METADATA } from '@nestjs/common/constants';
import { DriversController } from './drivers.controller';
import { DriversService } from './drivers.service';
import { ROLES_KEY } from '../common/decorators/roles.decorator';
import { BillingService } from '../billing/billing.service';
import { FleetMaintenanceService } from '../fleet-maintenance/fleet-maintenance.service';
import { PrismaService } from '../prisma/prisma.service';

// The native bcrypt binding is not built in every install; the service only needs the module to load.
jest.mock('bcrypt', () => ({ hash: jest.fn() }));

/**
 * The driver picker on an exception action. It used to call GET /drivers, which only
 * ADMIN, COMPANY_ADMIN, MANAGER and DISPATCH may read, so a WAREHOUSE user who can act
 * on the exception got an error instead of a list. This narrow route serves them.
 */
describe('GET /drivers/assignable', () => {
  const handler = DriversController.prototype.listAssignable;

  it('is a static route, declared as "assignable"', () => {
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('assignable');
  });

  it('is open to every role that can act on an exception, including WAREHOUSE', () => {
    const roles: UserRole[] = Reflect.getMetadata(ROLES_KEY, handler);
    for (const role of [UserRole.ADMIN, UserRole.COMPANY_ADMIN, UserRole.MANAGER, UserRole.DISPATCH, UserRole.WAREHOUSE]) {
      expect(roles).toContain(role);
    }
    expect(roles).not.toContain(UserRole.VIEWER);
    expect(roles).not.toContain(UserRole.DRIVER);
  });

  it('returns only active drivers, as id and name, with no contact, PIN or status fields', async () => {
    const findMany = jest.fn().mockResolvedValue([{ id: 'drv-1', name: 'Thabo M.' }]);
    const prisma: any = {
      driver: { findMany },
      withTenant: jest.fn((_c: string, fn: any) => fn(prisma)),
      // Mirrors PrismaService.scoped: reuse a threaded-in tx, else open one.
      scoped: jest.fn((_c: string, tx: any, fn: any) => fn(tx ?? prisma)),
    };
    const svc = new DriversService(prisma as PrismaService, {} as BillingService, {} as FleetMaintenanceService);

    const rows = await svc.listAssignable('co-1');

    expect(rows).toEqual([{ id: 'drv-1', name: 'Thabo M.' }]);
    const args = findMany.mock.calls[0][0];
    expect(args.where).toEqual({ companyId: 'co-1', isActive: true });
    expect(args.select).toEqual({ id: true, name: true });
  });
});
