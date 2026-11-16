import { BadRequestException, NotFoundException } from '@nestjs/common';
import { TripCostType } from '@prisma/client';
import { TripCostsService } from './trip-costs.service';

const makePrisma = () => {
  const prisma: any = {
    driver: {
      findFirst: jest.fn().mockResolvedValue({ id: 'driver-1', currentKm: 100_000 }),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    waybill: { findFirst: jest.fn().mockResolvedValue({ id: 'wb-1' }) },
    manifest: { findFirst: jest.fn().mockResolvedValue({ id: 'mf-1' }) },
    tripCostEntry: {
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'entry-1', ...data })),
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue({ id: 'entry-1' }),
      count: jest.fn().mockResolvedValue(0),
      groupBy: jest.fn().mockResolvedValue([]),
      delete: jest.fn().mockResolvedValue({}),
    },
  };

  // withTenant opens a transaction and sets app.company_id on it. The double
  // hands the same client back so the mocks above stay the ones under test,
  // and refuses an empty tenant the way PrismaService does — otherwise a call
  // that establishes no tenant would silently match every company.
  const tenants: string[] = [];
  prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      throw new Error('withTenant requires a non-empty companyId');
    }
    tenants.push(companyId);
    return fn(prisma);
  });
  prisma.scoped = jest.fn(async (companyId: string, txArg: any, fn: any) => {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      throw new Error('scoped requires a non-empty companyId');
    }
    if (txArg) return fn(txArg);
    return prisma.withTenant(companyId, fn);
  });
  prisma.__tenants = tenants;
  return prisma;
};

const baseDto = { type: TripCostType.FUEL, amount: 850, driverId: 'driver-1' };

describe('TripCostsService', () => {
  it('creates an entry scoped to the caller company and stamps the actor', async () => {
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);
    const entry = await svc.create('company-a', baseDto as any, undefined, { id: 'user-1' });
    expect(entry.companyId).toBe('company-a');
    expect(entry.createdBy).toBe('user-1');
    expect(entry.source).toBe('OFFICE');
    expect(prisma.driver.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'driver-1', companyId: 'company-a' } }),
    );
  });

  it('rejects a driver from another tenant', async () => {
    const prisma = makePrisma();
    prisma.driver.findFirst.mockResolvedValue(null);
    const svc = new TripCostsService(prisma as any);
    await expect(svc.create('company-a', baseDto as any)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.tripCostEntry.create).not.toHaveBeenCalled();
  });

  it('rejects waybill and manifest links from another tenant', async () => {
    const prisma = makePrisma();
    prisma.waybill.findFirst.mockResolvedValue(null);
    const svc = new TripCostsService(prisma as any);
    await expect(
      svc.create('company-a', { ...baseDto, waybillId: 'wb-other' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);

    const prisma2 = makePrisma();
    prisma2.manifest.findFirst.mockResolvedValue(null);
    const svc2 = new TripCostsService(prisma2 as any);
    await expect(
      svc2.create('company-a', { ...baseDto, manifestId: 'mf-other' } as any),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('stores litres only for fuel and never rewinds the odometer', async () => {
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);

    const toll = await svc.create('company-a', {
      type: TripCostType.TOLL, amount: 120, driverId: 'driver-1', litres: 40, odometerKm: 90_000,
    } as any);
    expect(toll.litres).toBeNull();
    expect(prisma.driver.update).not.toHaveBeenCalled();

    const fuel = await svc.create('company-a', { ...baseDto, litres: 38.5, odometerKm: 101_250 } as any);
    expect(fuel.litres).toBe(38.5);
    expect(prisma.driver.update).toHaveBeenCalledWith({
      where: { id: 'driver-1' },
      data: { currentKm: 101_250 },
    });
  });

  it('rejects future-dated costs beyond clock-skew tolerance', async () => {
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);
    const future = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    await expect(
      svc.create('company-a', { ...baseDto, occurredAt: future } as any),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('lists with filter totals and reports summary counts honestly', async () => {
    const prisma = makePrisma();
    prisma.tripCostEntry.count.mockResolvedValue(3);
    // Argument-aware (not call-order): list() and summary() share this mock.
    prisma.tripCostEntry.groupBy.mockImplementation(({ by }: any) =>
      Promise.resolve(
        by[0] === 'driverId'
          ? [{ driverId: 'driver-1', _sum: { amount: 1820 }, _count: { _all: 3 } }]
          : [
              { type: 'FUEL', _sum: { amount: 1700 }, _count: { _all: 2 } },
              { type: 'TOLL', _sum: { amount: 120 }, _count: { _all: 1 } },
            ],
      ),
    );
    prisma.driver.findMany.mockResolvedValue([
      { id: 'driver-1', name: 'Sam Driver', vehicleReg: 'CA 123' } as any,
    ]);
    const svc = new TripCostsService(prisma as any);

    const list = await svc.list('company-a', {});
    expect(list.totals).toEqual({
      byType: { FUEL: { total: 1700, count: 2 }, TOLL: { total: 120, count: 1 } },
      total: 1820,
      count: 3,
    });

    const summary = await svc.summary('company-a');
    expect(summary.entryCount).toBe(3);
    expect(summary.byDriver[0]).toMatchObject({ driverName: 'Sam Driver', total: 1820, count: 3 });
  });

  it('remove is tenant-scoped: another tenant entry is not found, not deleted', async () => {
    const prisma = makePrisma();
    prisma.tripCostEntry.findFirst.mockResolvedValue(null);
    const svc = new TripCostsService(prisma as any);
    await expect(svc.remove('company-a', 'entry-other')).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.tripCostEntry.delete).not.toHaveBeenCalled();
  });
});

/**
 * Every read and write enters the tenant.
 *
 * All of these already filtered on companyId, so scoping does not change a row
 * any behavioural test can see — RLS only ever subtracts. What it changes is
 * whether the database objects when the filter is edited away.
 */
describe('TripCostsService — tenant context on every operation', () => {
  it('captures a cost inside a tenant context', async () => {
    // The insert decides which company this cost belongs to, and the checks
    // before it decide whether another tenant's driver, waybill or manifest
    // may be named on it.
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);

    await svc.create('company-a', baseDto as any);

    expect(prisma.__tenants).toEqual(['company-a']);
  });

  it('advances the odometer in the SAME context as the entry it belongs to', async () => {
    // A cost whose reading never reached the vehicle is a maintenance schedule
    // waiting to be wrong. One context, so they commit or fail together.
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);

    await svc.create('company-a', { ...baseDto, odometerKm: 100_500 } as any);

    expect(prisma.driver.update).toHaveBeenCalled();
    expect(prisma.__tenants).toEqual(['company-a']);
  });

  it('lists, counts and totals in ONE context', async () => {
    // Three reads, one page of results. Three boundaries would be three
    // chances to establish the wrong one, and RLS only ever subtracts rows —
    // so the symptom is a total that is quietly too small.
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);

    await svc.list('company-a', {});

    expect(prisma.tripCostEntry.groupBy).toHaveBeenCalled();
    expect(prisma.__tenants).toEqual(['company-a']);
  });

  it('reads the summary roll-ups and the driver names in ONE context', async () => {
    // The name lookup is keyed on ids the grouping returned. Read apart it is
    // safe only because of what the grouping happened to produce.
    const prisma = makePrisma();
    prisma.tripCostEntry.groupBy
      .mockResolvedValueOnce([{ type: 'FUEL', _sum: { amount: 100 }, _count: { _all: 1 } }])
      .mockResolvedValueOnce([{ driverId: 'driver-1', _sum: { amount: 100 }, _count: { _all: 1 } }]);
    prisma.driver.findMany.mockResolvedValue([{ id: 'driver-1', name: 'Thabo', vehicleReg: 'CA 123' }]);
    const svc = new TripCostsService(prisma as any);

    const out: any = await svc.summary('company-a');

    expect(prisma.driver.findMany).toHaveBeenCalled();
    expect(out.byDriver[0].driverName).toBe('Thabo');
    expect(prisma.__tenants).toEqual(['company-a']);
  });

  it('verifies ownership and deletes in the SAME context', async () => {
    // The delete targets `id` alone: it does not restate the company. It is
    // safe because of the context it runs in, so the check and the delete
    // must share one.
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);

    await svc.remove('company-a', 'entry-1');

    expect(prisma.tripCostEntry.delete).toHaveBeenCalledWith({ where: { id: 'entry-1' } });
    expect(prisma.__tenants).toEqual(['company-a']);
  });

  it('never opens a context for another tenant', async () => {
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);

    await svc.create('company-a', baseDto as any);
    await svc.list('company-a', {});
    await svc.summary('company-a');
    await svc.remove('company-a', 'entry-1');

    expect(prisma.__tenants.length).toBeGreaterThan(0);
    expect(prisma.__tenants.every((t: string) => t === 'company-a')).toBe(true);
  });

  it('refuses an empty tenant instead of matching every company', async () => {
    const prisma = makePrisma();
    const svc = new TripCostsService(prisma as any);

    await expect(svc.list('', {})).rejects.toThrow(/non-empty companyId/);
    await expect(svc.summary('')).rejects.toThrow(/non-empty companyId/);
    await expect(svc.remove('', 'entry-1')).rejects.toThrow(/non-empty companyId/);
    await expect(svc.create('', baseDto as any)).rejects.toThrow(/non-empty companyId/);
  });
});
