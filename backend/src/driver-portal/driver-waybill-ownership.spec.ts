import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { DriverPortalService } from './driver-portal.service';
import { DriverPortalController } from './driver-portal.controller';
import { tenantAware } from '../testing/tenant-double';

/**
 * P0-02 — driver waybill ownership.
 *
 * A driver may only act on waybills that are theirs: a shipment dispatched to
 * them, or a waybill on a manifest they drive. Tenant scope alone is not enough,
 * because every driver in a company shares the tenant.
 *
 * These tests run the real service and controller against a small in-memory
 * store. The store evaluates the `where` clause the service sends, so a query
 * with the ownership filter removed returns the foreign waybill and fails here.
 */

type Row = Record<string, any>;

/** Evaluates the subset of Prisma `where` used by these queries. */
function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  if (where.OR && !where.OR.some((c: Row) => matches(row, c))) return false;
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR') continue;
    if (cond && typeof cond === 'object' && 'some' in cond) {
      const list: Row[] = row[key] ?? [];
      if (!list.some((item) => matches(item, cond.some))) return false;
    } else if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if (!matches(row[key] ?? {}, cond)) return false;
    } else if (row[key] !== cond) {
      return false;
    }
  }
  return true;
}

function store() {
  const waybills: Row[] = [
    // Company A
    { id: 'wb-own', companyId: 'co-a', shipments: [{ driverId: 'drv-1', companyId: 'co-a' }], manifestWaybills: [] },
    { id: 'wb-foreign', companyId: 'co-a', shipments: [{ driverId: 'drv-2', companyId: 'co-a' }], manifestWaybills: [] },
    {
      id: 'wb-linehaul-own', companyId: 'co-a', shipments: [],
      manifestWaybills: [{ manifest: { driverId: 'drv-1', companyId: 'co-a' } }],
    },
    {
      id: 'wb-linehaul-foreign', companyId: 'co-a', shipments: [],
      manifestWaybills: [{ manifest: { driverId: 'drv-2', companyId: 'co-a' } }],
    },
    { id: 'wb-unassigned', companyId: 'co-a', shipments: [], manifestWaybills: [] },
    // Company B: a waybill that exists, carried by a driver of company B
    { id: 'wb-tenant-b', companyId: 'co-b', shipments: [{ driverId: 'drv-b', companyId: 'co-b' }], manifestWaybills: [] },
  ];
  const drivers: Row[] = [
    { id: 'drv-1', companyId: 'co-a', currentKm: 1000 },
    { id: 'drv-2', companyId: 'co-a', currentKm: 2000 },
  ];
  const tripCostEntries: Row[] = [];

  const tx = {
    waybill: {
      findFirst: jest.fn(async ({ where }: any) => waybills.find((w) => matches(w, where)) ?? null),
    },
    tripCostEntry: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `tce-${tripCostEntries.length + 1}`, ...data };
        tripCostEntries.push(row);
        return row;
      }),
    },
    driver: {
      findFirst: jest.fn(async ({ where }: any) => drivers.find((d) => matches(d, where)) ?? null),
      update: jest.fn(async () => ({})),
    },
  };

  // The repo's tenant double: provides withTenant AND scoped, so a service
  // that calls either one runs against this same store.
  const prisma = tenantAware({} as Record<string, unknown>, tx);

  return { prisma, tx, tripCostEntries };
}

function service(prisma: any) {
  // The collaborators below are not used by logDriverCost.
  return new DriverPortalService(
    prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
}

describe('driver cost logging — waybill ownership (P0-02)', () => {
  it('accepts a cost on a waybill shipped to this driver', async () => {
    const s = store();
    const entry: any = await service(s.prisma).logDriverCost('drv-1', 'co-a', {
      type: 'FUEL', amount: 500, waybillId: 'wb-own',
    });
    expect(entry.waybillId).toBe('wb-own');
    expect(entry.driverId).toBe('drv-1');
    expect(s.tripCostEntries).toHaveLength(1);
  });

  it('refuses a cost on a waybill shipped to another driver, and writes nothing', async () => {
    const s = store();
    await expect(
      service(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'TOLL', amount: 80, waybillId: 'wb-foreign' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('accepts a cost on a waybill on a manifest this driver drives', async () => {
    const s = store();
    const entry: any = await service(s.prisma).logDriverCost('drv-1', 'co-a', {
      type: 'OTHER', amount: 120, waybillId: 'wb-linehaul-own',
    });
    expect(entry.waybillId).toBe('wb-linehaul-own');
  });

  it('refuses a cost on a waybill on another driver\'s manifest', async () => {
    const s = store();
    await expect(
      service(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-linehaul-foreign' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('refuses a cost on a waybill with no driver link at all', async () => {
    const s = store();
    await expect(
      service(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-unassigned' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('refuses a waybill from another company, even with a real id', async () => {
    const s = store();
    await expect(
      service(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-tenant-b' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('refuses an id that does not exist, with the same answer as a foreign id', async () => {
    const s = store();
    await expect(
      service(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-missing' }),
    ).rejects.toThrow('Waybill not found or not assigned to you');
  });

  it('a cost with no waybill attached is still accepted (trip cost, not waybill cost)', async () => {
    const s = store();
    const entry: any = await service(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'TOLL', amount: 45 });
    expect(entry.waybillId).toBeNull();
    expect(s.tripCostEntries).toHaveLength(1);
  });
});

describe('POD route — the driver identity comes from the token, never the body (P0-02)', () => {
  it('ignores a driverId and companyId smuggled into the POD body', async () => {
    const svc = { recordPod: jest.fn(async () => ({ ok: true })) };
    const controller = new DriverPortalController(svc as any, {} as any, {} as any, {} as any);
    await controller.uploadPod(
      { driver: { id: 'drv-1', companyId: 'co-a' } } as any,
      { waybillId: 'wb-foreign', driverId: 'drv-2', companyId: 'co-b' } as any,
    );
    expect(svc.recordPod).toHaveBeenCalledTimes(1);
    const passed = (svc.recordPod.mock.calls[0] as any[])[0];
    expect(passed.driverId).toBe('drv-1');
    expect(passed.companyId).toBe('co-a');
    expect(passed.waybillId).toBe('wb-foreign');
  });
});
