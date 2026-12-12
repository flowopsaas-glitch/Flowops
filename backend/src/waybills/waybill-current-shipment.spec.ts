import 'reflect-metadata';
import { WaybillsService } from './waybills.service';

/**
 * GET /waybills/:id names the trip that holds the parcel (`currentShipmentId`). The driver's proof
 * must name that trip, and the proof write refuses any other. The shipments are read in the
 * same order the write path uses, so the first live row is the holder the write path checks.
 */
const makeService = (findFirst: jest.Mock) => {
  const prisma: any = { waybill: { findFirst }, driver: { findFirst: jest.fn() } };
  prisma.withTenant = jest.fn(async (_companyId: string, fn: any) => fn(prisma));
  const svc = Object.create(WaybillsService.prototype) as WaybillsService;
  Object.assign(svc as any, { logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() }, prisma });
  return svc;
};

describe('WaybillsService.findOne — the trip that holds the parcel', () => {
  it('reads the shipments newest first, ties by id, the same order as the proof write', async () => {
    const findFirst = jest.fn().mockResolvedValue({ id: 'wb-1', companyId: 'co-1', shipments: [] });
    await makeService(findFirst).findOne('wb-1', 'co-1');

    expect(findFirst.mock.calls[0][0].include.shipments.orderBy).toEqual([
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);
  });

  it('names the first live trip in that order, not a delivered one', async () => {
    const findFirst = jest.fn().mockResolvedValue({
      id: 'wb-1',
      companyId: 'co-1',
      shipments: [
        { id: 'shp-new', status: 'DELIVERED' },
        { id: 'shp-live', status: 'IN_TRANSIT' },
        { id: 'shp-old', status: 'FAILED' },
      ],
    });
    const one: any = await makeService(findFirst).findOne('wb-1', 'co-1');

    expect(one.currentShipmentId).toBe('shp-live');
  });

  it('is null when no trip is live, so the driver app refuses to capture a proof', async () => {
    const findFirst = jest.fn().mockResolvedValue({
      id: 'wb-1',
      companyId: 'co-1',
      shipments: [{ id: 'shp-done', status: 'DELIVERED' }],
    });
    const one: any = await makeService(findFirst).findOne('wb-1', 'co-1');

    expect(one.currentShipmentId).toBeNull();
  });
});
