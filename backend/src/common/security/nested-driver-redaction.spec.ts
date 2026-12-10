import 'reflect-metadata';
import { DashboardService } from '../../dashboard/dashboard.service';
import { CollectionsService } from '../../collections/collections.service';
import { ManifestsService } from '../../manifests/manifests.service';
import { ShipmentsService } from '../../shipments/shipments.service';
import { withoutDriverSecrets, withRedactedDriver, DRIVER_SECRET_FIELDS } from './driver-redaction.util';

/**
 * A driver reached through a relation (`include: { driver: true }`) is the whole row, so the
 * PIN hash, rating token and session state ride out with a shipment, manifest or collection.
 * These tests call the real service methods and check the nested driver the route serialises.
 */
const PIN_HASH = '$2b$12$storedpinhashstoredpinhashstoredp';
const driver = (over: Record<string, unknown> = {}) => ({
  id: 'drv-1',
  companyId: 'co-1',
  name: 'Sipho Dlamini',
  phone: '+27821234567',
  vehicleReg: 'BBZ 123-456',
  status: 'ACTIVE',
  isActive: true,
  driverPin: PIN_HASH,
  ratingToken: 'rating-bearer-token',
  activeSessionId: 'sid-live',
  failedPinAttempts: 2,
  pinLockedUntil: new Date('2026-11-08T10:00:00Z'),
  lastLoginIp: '196.25.1.9',
  lastLoginUserAgent: 'Mozilla/5.0 (Linux; Android 14)',
  lastLoginAt: new Date('2026-11-07T08:00:00Z'),
  ...over,
});

const expectNoSecrets = (row: Record<string, unknown>) => {
  for (const field of DRIVER_SECRET_FIELDS) expect(row).not.toHaveProperty(field);
  expect(JSON.stringify(row)).not.toContain(PIN_HASH);
};

describe('nested driver rows do not carry PIN, rating or session state', () => {
  describe('helpers', () => {
    it('withoutDriverSecrets drops every secret field, keeps the rest, reports hasPinSet', () => {
      const out = withoutDriverSecrets(driver()) as unknown as Record<string, unknown>;
      expectNoSecrets(out);
      expect(out.name).toBe('Sipho Dlamini');
      expect(out.vehicleReg).toBe('BBZ 123-456');
      expect(out.hasPinSet).toBe(true);
      expect(out.lastLoginAt).toEqual(new Date('2026-11-07T08:00:00Z'));
      // Lockout state stays visible: dispatch must see a locked driver.
      expect(out.failedPinAttempts).toBe(2);
      expect(out.pinLockedUntil).toEqual(new Date('2026-11-08T10:00:00Z'));
    });

    it('withRedactedDriver redacts only the driver relation and leaves a row without one alone', () => {
      const row = { id: 'sh-1', driver: driver(), waybill: { id: 'wb-1' } };
      const out = withRedactedDriver(row) as any;
      expectNoSecrets(out.driver);
      expect(out.waybill).toEqual({ id: 'wb-1' });
      expect(row.driver.driverPin).toBe(PIN_HASH);

      expect(withRedactedDriver({ id: 'sh-2', driver: null })).toEqual({ id: 'sh-2', driver: null });
    });
  });

  it('GET /shipments/:id: the nested driver is redacted', async () => {
    const tx = { shipment: { findFirst: jest.fn().mockResolvedValue({ id: 'sh-1', status: 'IN_TRANSIT', waybill: null, driver: driver() }) } };
    const svc = Object.create(ShipmentsService.prototype) as ShipmentsService;
    Object.assign(svc as any, { prisma: { withTenant: jest.fn(async (_c: string, fn: any) => fn(tx)) } });

    const out: any = await svc.findOne('sh-1', 'co-1');
    expect(out.driver.name).toBe('Sipho Dlamini');
    expectNoSecrets(out.driver);
  });

  it('GET /manifests/:id: the nested driver is redacted', async () => {
    const tx = { manifest: { findFirst: jest.fn().mockResolvedValue({ id: 'man-1', waybills: [], driver: driver(), branch: null }) } };
    const svc = Object.create(ManifestsService.prototype) as ManifestsService;
    Object.assign(svc as any, { prisma: { scoped: jest.fn(async (_c: string, _db: unknown, fn: any) => fn(tx)) } });

    const out: any = await svc.findOne('man-1', 'co-1');
    expect(out.driver.phone).toBe('+27821234567');
    expectNoSecrets(out.driver);
  });

  it('GET /collections and /collections/:id: the nested driver is redacted in both', async () => {
    const rows = [{ id: 'col-1', driver: driver() }];
    const tx = {
      collection: {
        findMany: jest.fn().mockResolvedValue(rows),
        findFirst: jest.fn().mockResolvedValue({ id: 'col-1', driver: driver() }),
      },
    };
    const svc = Object.create(CollectionsService.prototype) as CollectionsService;
    Object.assign(svc as any, { prisma: { withTenant: jest.fn(async (_c: string, fn: any) => fn(tx)) } });

    const list: any[] = await svc.findAll('co-1');
    expect(list).toHaveLength(1);
    expectNoSecrets(list[0].driver);
    expect(list[0].driver.name).toBe('Sipho Dlamini');

    const one: any = await svc.findOne('col-1', 'co-1');
    expectNoSecrets(one.driver);
  });

  it('GET /collections-state-sync/records: the nested driver is redacted', async () => {
    const tx = { collection: { findMany: jest.fn().mockResolvedValue([{ id: 'col-1', driver: driver() }]) } };
    const svc = Object.create(DashboardService.prototype) as DashboardService;
    Object.assign(svc as any, { prisma: { withTenant: jest.fn(async (_c: string, fn: any) => fn(tx)) } });

    const out: any[] = await svc.getCollectionsSyncRecords('co-1');
    expect(out).toHaveLength(1);
    expectNoSecrets(out[0].driver);
  });
});
