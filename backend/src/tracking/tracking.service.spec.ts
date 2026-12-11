import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { TrackingController } from './tracking.controller';
import { TrackingService } from './tracking.service';

/**
 * Public parcel tracking contract:
 *  1. ETA provenance must be disclosed ('osrm' vs 'haversine' fallback).
 *  2. Tracking numbers are only unique per tenant, so cross-tenant collisions
 *     must be refused (take: 2 ambiguity guard) instead of silently serving the
 *     newest company's parcel.
 *  3. Branding + live shipment/driver telemetry reload inside `withTenant(companyId)`
 *     so Phase 2 strict RLS protects tenant data, while OSRM routing HTTP calls
 *     stay strictly outside the DB transaction.
 */
const CO_A = 'co-a';
const CO_B = 'co-b';

const baseWaybill = (over: Record<string, unknown> = {}) => ({
  id: 'wb-1',
  companyId: CO_A,
  trackingNumber: 'FO-1',
  status: 'IN_TRANSIT',
  podDeliveredAt: null,
  recipientName: 'A Customer',
  recipientLat: -26.1,
  recipientLng: 28.0,
  ratingToken: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  company: { brandName: 'Parcel Co', name: 'Parcel Co', logoUrl: null, primaryColor: '#10b981' },
  shipments: [
    {
      currentLat: -26.2,
      currentLng: 28.04,
      estimatedDelivery: null,
      updatedAt: new Date(),
      driver: { name: 'Driver One', vehicleReg: 'ABC 123' },
    },
  ],
  ...over,
});

function makeHarness(rows: any[] = [baseWaybill()]) {
  let activeTenant: string | null = null;
  let rlsStrict = false;
  let inTx = false;
  const bareOps: string[] = [];
  const txOps: string[] = [];
  const tenantsOpened: string[] = [];
  const findFirstWhereArgs: any[] = [];
  const events: string[] = [];

  const matches = (row: any, where: any = {}) => {
    if (where.id !== undefined && row.id !== where.id) return false;
    if (where.companyId !== undefined && row.companyId !== where.companyId) return false;
    if (where.trackingNumber !== undefined && row.trackingNumber !== where.trackingNumber) return false;
    return true;
  };

  const canSee = (rowCompanyId: string, bare: boolean, isPlatformLookup = false) => {
    if (bare) return isPlatformLookup || !rlsStrict;
    return activeTenant !== null && rowCompanyId === activeTenant;
  };

  const buildClient = (bare: boolean) => {
    const sink = bare ? bareOps : txOps;
    return {
      waybill: {
        findMany: jest.fn(async ({ where, select, take }: any = {}) => {
          sink.push('waybill.findMany');
          // Pre-tenant resolution runs on flowops_platform (only id + companyId).
          const isPlatformLookup =
            Boolean(select?.id && select?.companyId) && !select?.shipments && !select?.company;
          const out = rows.filter((r) => canSee(r.companyId, bare, isPlatformLookup) && matches(r, where));
          return (typeof take === 'number' ? out.slice(0, take) : out).map((r) => ({ ...r }));
        }),
        findFirst: jest.fn(async (args: any = {}) => {
          sink.push('waybill.findFirst');
          if (!bare) findFirstWhereArgs.push(args.where);
          const row = rows.find((r) => canSee(r.companyId, bare, false) && matches(r, args.where));
          return row ? { ...row } : null;
        }),
      },
    };
  };

  const prisma: any = {
    ...buildClient(true),
    withTenant: jest.fn(async (companyId: string, fn: (tx: any) => Promise<any>) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      if (inTx) throw new Error('nested withTenant forbidden');
      tenantsOpened.push(companyId);
      const prev = activeTenant;
      activeTenant = companyId;
      inTx = true;
      events.push(`tx:enter:${companyId}`);
      try {
        return await fn(buildClient(false));
      } finally {
        events.push(`tx:exit:${companyId}`);
        inTx = false;
        activeTenant = prev;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: (db: any) => Promise<any>) => {
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
  };

  const svc = new TrackingService(prisma);
  return {
    svc,
    prisma,
    bareOps,
    txOps,
    tenantsOpened,
    findFirstWhereArgs,
    events,
    isInTx: () => inTx,
    enableRlsStrict: () => {
      rlsStrict = true;
    },
  };
}

describe('TrackingService ETA provenance & Phase 2 isolation', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    delete process.env.OSRM_BASE_URL;
  });

  it('labels the estimate osrm when the routing service responds and fetches strictly outside tx', async () => {
    const h = makeHarness();
    h.enableRlsStrict();
    global.fetch = jest.fn(async () => {
      h.events.push(`osrm:inTx=${h.isInTx()}`);
      return {
        ok: true,
        json: async () => ({ routes: [{ distance: 12000, duration: 1500 }] }),
      };
    }) as any;

    const result: any = await h.svc.track(' FO-1 ');
    expect(result.etaSource).toBe('osrm');
    expect(result.remainingKm).toBe(12);
    expect(result.etaMinutes).toBe(25);
    expect(h.bareOps).toEqual(['waybill.findMany']);
    expect(h.txOps).toEqual(['waybill.findFirst']);
    expect(h.tenantsOpened).toEqual([CO_A]);
    expect(h.findFirstWhereArgs).toEqual([{ id: 'wb-1', companyId: CO_A }]);
    expect(h.events).toEqual([`tx:enter:${CO_A}`, `tx:exit:${CO_A}`, 'osrm:inTx=false']);
  });

  it('labels the estimate haversine when the routing service fails', async () => {
    const h = makeHarness();
    h.enableRlsStrict();
    global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

    const result: any = await h.svc.track('FO-1');
    expect(result.etaSource).toBe('haversine');
    expect(result.etaMinutes).toBeGreaterThan(0);
    expect(result.remainingKm).toBeGreaterThan(0);
  });

  it('returns null ETA fields when no live position exists', async () => {
    const h = makeHarness([
      baseWaybill({
        shipments: [{ ...baseWaybill().shipments[0], currentLat: null, currentLng: null }],
      }),
    ]);
    h.enableRlsStrict();
    const result: any = await h.svc.track('FO-1');
    expect(result.etaMinutes).toBeNull();
    expect(result.remainingKm).toBeNull();
    expect(result.etaSource).toBeNull();
  });

  it('refuses ambiguous tracking numbers colliding across tenants instead of guessing newest', async () => {
    const h = makeHarness([
      baseWaybill({ id: 'wb-a', companyId: CO_A, trackingNumber: 'FO26000001' }),
      baseWaybill({ id: 'wb-b', companyId: CO_B, trackingNumber: 'FO26000001' }),
    ]);
    h.enableRlsStrict();

    await expect(h.svc.track('FO26000001')).rejects.toThrow(NotFoundException);
    expect(h.tenantsOpened).toEqual([]);
    expect(h.txOps).toEqual([]);
  });

  it('never returns the rating token, even for a delivered parcel', async () => {
    // The token unlocks the POD detail (recipient address, signature, images) on the public
    // view, so a tracking number alone must never reveal it.
    const h = makeHarness([
      baseWaybill({
        status: 'DELIVERED',
        podDeliveredAt: new Date(),
        ratingToken: 'rt-secret-token-value',
      }),
    ]);
    h.enableRlsStrict();
    global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

    const result: any = await h.svc.track('FO-1');

    expect(result).not.toHaveProperty('ratingToken');
    expect(JSON.stringify(result)).not.toContain('rt-secret-token-value');
  });

  it('rejects empty or whitespace tracking numbers before querying the database', async () => {
    const h = makeHarness();
    await expect(h.svc.track('   ')).rejects.toThrow(NotFoundException);
    expect(h.bareOps).toEqual([]);
    expect(h.tenantsOpened).toEqual([]);
  });

  it('rate-limits public tracking lookups via @Throttle', () => {
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', TrackingController.prototype.track);
    const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', TrackingController.prototype.track);
    const isPublic = Reflect.getMetadata('isPublic', TrackingController.prototype.track);
    expect(limit).toBeLessThanOrEqual(30);
    expect(ttl).toBeGreaterThanOrEqual(60_000);
    expect(isPublic).toBe(true);
  });
});
