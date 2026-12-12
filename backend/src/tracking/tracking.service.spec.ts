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

function makeHarness(rows: any[] = [baseWaybill()], opts: { scans?: any[]; returns?: boolean } = {}) {
  const scans: any[] = opts.scans ?? [];
  const billing = { hasFeature: jest.fn(async () => opts.returns ?? true) };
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
      // The first DELIVERED scan, for a parcel whose proof-of-delivery time is missing.
      trackingEvent: {
        findFirst: jest.fn(async (args: any = {}) => {
          sink.push('trackingEvent.findFirst');
          const hits = scans.filter((e) =>
            (args.where?.waybillId === undefined || e.waybillId === args.where.waybillId) &&
            (args.where?.companyId === undefined || e.companyId === args.where.companyId) &&
            (args.where?.event === undefined || e.event === args.where.event),
          );
          hits.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
          return hits[0] ? { ...hits[0] } : null;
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

  const svc = new TrackingService(prisma, undefined, billing as any);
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

  describe('returns.availableUntil — a date only, never a link', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const delivered = (over: Record<string, unknown> = {}) =>
      baseWaybill({ status: 'DELIVERED', podDeliveredAt: new Date(Date.now() - 2 * DAY), ...over });
    // Day 30 closes at 23:59:59.999 Johannesburg time, which is 21:59:59.999Z on that date.
    const endsAtSastEndOfDay = (iso: string) => /T21:59:59\.999Z$/.test(iso);

    it('shows the close of the window for a delivered parcel, for a tenant that offers returns', async () => {
      const h = makeHarness([delivered()]);
      h.enableRlsStrict();
      global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

      const result: any = await h.svc.track('FO-1');

      expect(result.returns.availableUntil).toEqual(expect.any(String));
      expect(endsAtSastEndOfDay(result.returns.availableUntil)).toBe(true);
    });

    it('shows nothing once the parcel has moved on from DELIVERED, even though podDeliveredAt is still set', async () => {
      // Warn-mode transitions can leave podDeliveredAt on a parcel that is now RETURNED. The return portal refuses
      // that status, so the page must not promise a return.
      const h = makeHarness([delivered({ status: 'RETURNED' })]);
      h.enableRlsStrict();
      global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

      const result: any = await h.svc.track('FO-1');

      expect(result.returns.availableUntil).toBeNull();
    });

    it('shows nothing for a tenant without the returns entitlement', async () => {
      const h = makeHarness([delivered()], { returns: false });
      h.enableRlsStrict();
      global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

      const result: any = await h.svc.track('FO-1');

      expect(result.returns.availableUntil).toBeNull();
    });

    it('shows nothing once the window has closed, and nothing before delivery', async () => {
      const closed = makeHarness([delivered({ podDeliveredAt: new Date(Date.now() - 45 * DAY) })]);
      closed.enableRlsStrict();
      global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;
      expect(((await closed.svc.track('FO-1')) as any).returns.availableUntil).toBeNull();

      const inTransit = makeHarness([baseWaybill({ status: 'IN_TRANSIT' })]);
      inTransit.enableRlsStrict();
      expect(((await inTransit.svc.track('FO-1')) as any).returns.availableUntil).toBeNull();
    });

    it('uses the first DELIVERED scan when the proof-of-delivery time is missing', async () => {
      const h = makeHarness(
        [delivered({ podDeliveredAt: null })],
        { scans: [{ waybillId: 'wb-1', companyId: CO_A, event: 'DELIVERED', createdAt: new Date(Date.now() - 3 * DAY) }] },
      );
      h.enableRlsStrict();
      global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

      const result: any = await h.svc.track('FO-1');

      expect(endsAtSastEndOfDay(result.returns.availableUntil)).toBe(true);
    });

    it('never puts a return token in the public response, even when a window is open', async () => {
      const h = makeHarness([delivered({ returnToken: 'flw_SECRETSECRETSECRETSECRETSECRETSECRETSECRE' })]);
      h.enableRlsStrict();
      global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

      const result: any = await h.svc.track('FO-1');

      expect(result.returns.availableUntil).not.toBeNull();
      expect(JSON.stringify(result)).not.toContain('flw_SECRET');
      expect(JSON.stringify(result)).not.toMatch(/returnToken|\/returns\//);
    });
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
