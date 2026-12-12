import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DriverPortalService } from './driver-portal.service';
import { DriverGpsPingDto } from './dto/driver-gps.dto';
import { tenantAware } from '../testing/tenant-double';

/**
 * A driver's live position moves only to a newer GNSS fix. A phone out of coverage sends
 * buffered fixes late, so arrival order is not fix order. These tests run the real
 * updateGps against a stateful driver row whose conditional UPDATE honours the filter, so
 * "older fix does not overwrite newer" is exercised, not assumed.
 */
type Row = { id: string; lastLat: number | null; lastLng: number | null; positionFixedAt: Date | null; lastSeen: Date | null };

const makeStore = (initial: Partial<Row> = {}) => {
  const row: Row = { id: 'drv-1', lastLat: null, lastLng: null, positionFixedAt: null, lastSeen: null, ...initial };

  const matches = (r: Row, where: any): boolean => {
    if (where.id !== undefined && r.id !== where.id) return false;
    if (Array.isArray(where.OR)) {
      return where.OR.some((clause: any) => {
        const f = clause.positionFixedAt;
        if (f === null) return r.positionFixedAt === null;
        if (f && f.lt !== undefined) return r.positionFixedAt !== null && r.positionFixedAt.getTime() < f.lt.getTime();
        return false;
      });
    }
    return true;
  };

  const driver = {
    updateMany: jest.fn(async ({ where, data }: any) => {
      if (!matches(row, where)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    }),
  };
  const prisma = tenantAware({} as any, { driver });
  const safety = { checkPosition: jest.fn().mockResolvedValue(undefined) };
  const svc = Object.create(DriverPortalService.prototype) as DriverPortalService;
  Object.assign(svc as any, { prisma, safety, logger: { warn: jest.fn() } });
  (svc as any).tenantFor = jest.fn().mockResolvedValue('co-1');
  return { svc, row, safety, driver };
};

const at = (ms: number) => new Date(ms).toISOString();
const T0 = Date.now() - 60 * 60 * 1000; // an hour ago, so every fix is in the past

describe('driver GPS: the live position moves only to a newer fix', () => {
  it('a newer fix becomes the live position and records its fix time', async () => {
    const { svc, row, safety } = makeStore({ lastLat: -26.1, lastLng: 28.0, positionFixedAt: new Date(T0) });
    const res = await svc.updateGps('drv-1', { lat: -26.2, lng: 28.1, recordedAt: at(T0 + 60_000) });

    expect(res.applied).toBe(true);
    expect(row.lastLat).toBe(-26.2);
    expect(row.positionFixedAt?.getTime()).toBe(T0 + 60_000);
    expect(safety.checkPosition).toHaveBeenCalledWith('drv-1', 'co-1', -26.2, 28.1, undefined);
  });

  it('passes the speed to the safety check in km/h, since the ping sends m/s', async () => {
    const { svc, safety } = makeStore({ lastLat: -26.1, lastLng: 28.0, positionFixedAt: new Date(T0) });
    await svc.updateGps('drv-1', { lat: -26.2, lng: 28.1, speed: 10, recordedAt: at(T0 + 60_000) });

    // 10 m/s is 36 km/h. The alert row and the admin email show km/h.
    expect(safety.checkPosition).toHaveBeenCalledWith('drv-1', 'co-1', -26.2, 28.1, 36);
  });

  it('a late, buffered fix does not move the live marker, but still counts as the driver being heard from', async () => {
    const { svc, row, safety } = makeStore({ lastLat: -26.2, lastLng: 28.1, positionFixedAt: new Date(T0 + 600_000), lastSeen: null });
    const before = Date.now();
    const res = await svc.updateGps('drv-1', { lat: -26.9, lng: 27.5, recordedAt: at(T0) });

    expect(res.applied).toBe(false);
    expect(row.lastLat).toBe(-26.2);
    expect(row.lastLng).toBe(28.1);
    expect(row.positionFixedAt?.getTime()).toBe(T0 + 600_000);
    expect(row.lastSeen!.getTime()).toBeGreaterThanOrEqual(before);
    // No alert for a place the driver left before this fix was taken.
    expect(safety.checkPosition).not.toHaveBeenCalled();
  });

  it('a fix with the same fix time as the live one does not apply again', async () => {
    const { svc, row } = makeStore({ lastLat: 1, lastLng: 2, positionFixedAt: new Date(T0) });
    const res = await svc.updateGps('drv-1', { lat: 9, lng: 9, recordedAt: at(T0) });
    expect(res.applied).toBe(false);
    expect(row.lastLat).toBe(1);
  });

  it('when a buffered flush arrives newest-first, the newest fix stays and the older one cannot replace it', async () => {
    const { svc, row } = makeStore();
    await svc.updateGps('drv-1', { lat: -26.5, lng: 28.5, recordedAt: at(T0 + 120_000) });
    const late = await svc.updateGps('drv-1', { lat: -26.0, lng: 28.0, recordedAt: at(T0 + 30_000) });

    expect(late.applied).toBe(false);
    expect(row.lastLat).toBe(-26.5);
    expect(row.positionFixedAt?.getTime()).toBe(T0 + 120_000);
  });

  it('a ping with no fix time (an older app) is recorded on arrival, as before', async () => {
    const { svc, row } = makeStore({ lastLat: 1, lastLng: 2, positionFixedAt: new Date(T0) });
    const before = Date.now();
    const res = await svc.updateGps('drv-1', { lat: 3, lng: 4 });

    expect(res.applied).toBe(true);
    expect(row.lastLat).toBe(3);
    expect(row.positionFixedAt!.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('refuses a fix time that is further in the future than a clock can honestly be', async () => {
    const { svc, row, driver } = makeStore({ lastLat: 1, lastLng: 2, positionFixedAt: new Date(T0) });
    await expect(
      svc.updateGps('drv-1', { lat: 3, lng: 4, recordedAt: at(Date.now() + 10 * 60_000) }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(driver.updateMany).not.toHaveBeenCalled();
    expect(row.lastLat).toBe(1);
  });

  it('refuses a fix time that is not a time', async () => {
    const { svc, driver } = makeStore();
    await expect(svc.updateGps('drv-1', { lat: 3, lng: 4, recordedAt: 'yesterday' })).rejects.toBeInstanceOf(BadRequestException);
    expect(driver.updateMany).not.toHaveBeenCalled();
  });

  it('accepts a fix a little ahead of the server, to allow for ordinary clock drift', async () => {
    const { svc, row } = makeStore({ lastLat: 1, lastLng: 2, positionFixedAt: new Date(T0) });
    const res = await svc.updateGps('drv-1', { lat: 3, lng: 4, recordedAt: at(Date.now() + 60_000) });
    expect(res.applied).toBe(true);
    expect(row.lastLat).toBe(3);
  });
});

describe('DriverGpsPingDto: the server checks the ranges, not the browser', () => {
  const check = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(DriverGpsPingDto, body))).length;

  it('accepts a normal ping', async () => {
    expect(await check({ lat: -26.2, lng: 28.1, speed: 12, accuracy: 8, recordedAt: '2026-11-08T09:00:00.000Z' })).toBe(0);
    expect(await check({ lat: -26.2, lng: 28.1 })).toBe(0);
  });

  it('refuses latitude or longitude outside the earth', async () => {
    expect(await check({ lat: 91, lng: 0 })).toBeGreaterThan(0);
    expect(await check({ lat: -90.5, lng: 0 })).toBeGreaterThan(0);
    expect(await check({ lat: 0, lng: 181 })).toBeGreaterThan(0);
    expect(await check({ lat: 0, lng: -180.01 })).toBeGreaterThan(0);
  });

  it('refuses a missing or non-numeric coordinate', async () => {
    expect(await check({ lng: 0 })).toBeGreaterThan(0);
    expect(await check({ lat: '26', lng: 0 })).toBeGreaterThan(0);
  });

  it('refuses a negative or absurd accuracy, and a fix time that is not ISO 8601', async () => {
    expect(await check({ lat: 0, lng: 0, accuracy: -1 })).toBeGreaterThan(0);
    expect(await check({ lat: 0, lng: 0, accuracy: 1e9 })).toBeGreaterThan(0);
    expect(await check({ lat: 0, lng: 0, recordedAt: 'yesterday' })).toBeGreaterThan(0);
  });
});
