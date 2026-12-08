import { ForbiddenException } from '@nestjs/common';
import { WaybillsService } from './waybills.service';
import { tenantAware } from '../testing/tenant-double';

/**
 * Who may write DELIVERED. The driver portal's POST /waybills/:id/deliver ends in
 * recordDelivery. Its check used to accept any driver who appears anywhere in the
 * waybill's shipment history. So a driver whose failed attempt was reattempted by
 * someone else could still deliver the parcel with a recipient name and no proof.
 *
 * These tests run the real sequence on a stateful double: the failed driver, the
 * reattempt to a different driver, and the refusals that follow.
 */

const CO = 'co-1';
const DRIVER_A = 'drv-A';
const DRIVER_B = 'drv-B';

type ShipRow = { id: string; driverId: string | null; status: string; createdAt: Date; waybillId: string; companyId: string; deliveredAt?: Date };

function makeService(initialStatus: string, shipments: ShipRow[]) {
  const waybill: any = { id: 'wb-1', companyId: CO, trackingNumber: 'FO-9', status: initialStatus, podRecipient: null };
  const drivers = [
    { id: DRIVER_A, userId: 'u-A', companyId: CO, isActive: true },
    { id: DRIVER_B, userId: 'u-B', companyId: CO, isActive: true },
  ];
  const withShipments = () => ({ ...waybill, shipments: shipments.map((s) => ({ ...s, driver: null })) });

  const tx: any = {
    $queryRaw: jest.fn(async () => [{ id: 'wb-1' }]),
    waybill: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.id === 'wb-1' && where.companyId === CO ? withShipments() : null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (where.id !== 'wb-1' || where.companyId !== CO) return { count: 0 };
        Object.assign(waybill, data);
        return { count: 1 };
      }),
    },
    driver: {
      findFirst: jest.fn(async ({ where }: any) =>
        drivers.find((d) => d.userId === where.userId && d.companyId === where.companyId) ?? null),
    },
    shipment: {
      findFirst: jest.fn(async ({ where }: any) =>
        shipments.find((s) => s.waybillId === where.waybillId && s.companyId === where.companyId &&
          where.status.in.includes(s.status)) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const s of shipments) {
          if (s.waybillId === where.waybillId && s.companyId === where.companyId && where.status.in.includes(s.status)) {
            Object.assign(s, data);
            count++;
          }
        }
        return { count };
      }),
    },
  };

  // tenantAware adds withTenant and scoped, reusing this same tx inside a context.
  const prisma: any = tenantAware(tx);
  const notifications = { notifyWaybillStatus: jest.fn(async () => undefined) };
  const ecommerce = { pushStatusToShopify: jest.fn(async () => undefined) };

  const svc = Object.create(WaybillsService.prototype) as WaybillsService;
  Object.assign(svc as any, { prisma, notifications, ecommerce, logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  return { svc, waybill, shipments, tx };
}

const deliver = (svc: WaybillsService, userId: string, role = 'DRIVER') =>
  svc.recordDelivery('wb-1', CO, { recipient: 'T. Mokoena' }, undefined, { userId, role });

describe('recordDelivery — only the driver who holds the parcel now may deliver it', () => {
  const failedA: ShipRow = { id: 's-failed', driverId: DRIVER_A, status: 'FAILED', createdAt: new Date(1000), waybillId: 'wb-1', companyId: CO };
  const liveB: ShipRow = { id: 's-new', driverId: DRIVER_B, status: 'IN_TRANSIT', createdAt: new Date(2000), waybillId: 'wb-1', companyId: CO };

  it('refuses the driver whose failed attempt was reattempted by someone else, and writes nothing', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await expect(deliver(h.svc, 'u-A')).rejects.toThrow(ForbiddenException);
    expect(h.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(h.tx.waybill.updateMany).not.toHaveBeenCalled();
    expect(h.shipments[1].status).toBe('IN_TRANSIT');
  });

  it('lets the current holder deliver; the live shipment becomes DELIVERED and the failed one stays history', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await deliver(h.svc, 'u-B');
    expect(h.waybill.status).toBe('DELIVERED');
    expect(h.shipments.find((s) => s.id === 's-new')).toMatchObject({ status: 'DELIVERED' });
    expect(h.shipments.find((s) => s.id === 's-failed')).toMatchObject({ status: 'FAILED' });
  });

  it('refuses a second delivery by the same driver once the parcel is delivered', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }, { ...liveB }]);
    await deliver(h.svc, 'u-B');
    await expect(deliver(h.svc, 'u-B')).rejects.toThrow(ForbiddenException);
    expect(h.tx.waybill.updateMany).toHaveBeenCalledTimes(1);
  });

  it('refuses a driver on a parcel that is failed and has no live holder', async () => {
    const h = makeService('FAILED_DELIVERY', [{ ...failedA, status: 'FAILED' }]);
    await expect(deliver(h.svc, 'u-A')).rejects.toThrow(ForbiddenException);
    expect(h.waybill.status).toBe('FAILED_DELIVERY');
  });

  it('keeps office and ops delivery unchanged: a MANAGER can record it without a driver holding it', async () => {
    const h = makeService('OUT_FOR_DELIVERY', [{ ...failedA }]);
    await deliver(h.svc, 'u-ops', 'MANAGER');
    expect(h.waybill.status).toBe('DELIVERED');
  });
});
