import { GeocodingService } from './geocoding.service';

/**
 * Unit tests for the pure great-circle distance helper that the routing,
 * tracking-ETA and driver-proximity features all depend on.
 */
describe('GeocodingService.haversineKm', () => {
  it('returns 0 for identical coordinates', () => {
    expect(GeocodingService.haversineKm(-26.2041, 28.0473, -26.2041, 28.0473)).toBe(0);
  });

  it('is symmetric (a->b equals b->a)', () => {
    const ab = GeocodingService.haversineKm(-26.2041, 28.0473, -33.9249, 18.4241);
    const ba = GeocodingService.haversineKm(-33.9249, 18.4241, -26.2041, 28.0473);
    expect(Math.abs(ab - ba)).toBeLessThan(1e-9);
  });

  it('computes ~1 degree of latitude as ~111 km', () => {
    const d = GeocodingService.haversineKm(0, 0, 1, 0);
    expect(d).toBeGreaterThan(110);
    expect(d).toBeLessThan(112);
  });

  it('computes the Johannesburg -> Cape Town distance (~1260 km) within tolerance', () => {
    const d = GeocodingService.haversineKm(-26.2041, 28.0473, -33.9249, 18.4241);
    expect(d).toBeGreaterThan(1200);
    expect(d).toBeLessThan(1320);
  });

  it('computes a short intra-city hop (Johannesburg -> Pretoria, ~50 km)', () => {
    const d = GeocodingService.haversineKm(-26.2041, 28.0473, -25.7479, 28.2293);
    expect(d).toBeGreaterThan(40);
    expect(d).toBeLessThan(60);
  });
});

describe('GeocodingService.smartResolve — tenant isolation & tx boundaries', () => {
  const COMPANY = 'co-1';
  const VICTIM = 'co-victim';

  function makeHarness(entries: any[]) {
    const opened: string[] = [];
    const bareOps: string[] = [];
    const events: string[] = [];
    let activeTenant: string | null = null;

    const visible = (e: any) => activeTenant !== null && e.companyId === activeTenant;
    const matches = (e: any, where: any = {}) =>
      Object.entries(where).every(([k, v]) => (v === undefined ? true : e[k] === v));

    const makeDelegate = (isTx: boolean) => ({
      findMany: jest.fn(async ({ where }: any = {}) => {
        if (isTx) events.push('db:addressBookEntry.findMany');
        else bareOps.push('addressBookEntry.findMany');
        return entries.filter((e) => visible(e) && matches(e, where)).map((e) => ({ ...e }));
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (isTx) events.push('db:addressBookEntry.updateMany');
        else bareOps.push('addressBookEntry.updateMany');
        let count = 0;
        for (const e of entries) {
          if (visible(e) && matches(e, where)) {
            if (data?.usageCount?.increment) e.usageCount += data.usageCount.increment;
            if (data?.lastUsedAt) e.lastUsedAt = data.lastUsedAt;
            count++;
          }
        }
        return { count };
      }),
      update: jest.fn(async ({ where }: any) => {
        if (!isTx) bareOps.push('addressBookEntry.update');
        return entries.find((e) => visible(e) && matches(e, where)) ?? null;
      }),
    });

    const prisma: any = {
      addressBookEntry: makeDelegate(false),
      withTenant: jest.fn(async (companyId: string, fn: any) => {
        if (typeof companyId !== 'string' || companyId.trim() === '') {
          throw new Error('withTenant requires a non-empty companyId');
        }
        opened.push(companyId);
        events.push(`withTenant:enter:${companyId}`);
        const prev = activeTenant;
        activeTenant = companyId;
        try {
          return await fn({ addressBookEntry: makeDelegate(true) });
        } finally {
          activeTenant = prev;
          events.push(`withTenant:exit:${companyId}`);
        }
      }),
      scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
        if (typeof companyId !== 'string' || companyId.trim() === '') {
          throw new Error('scoped requires a non-empty companyId');
        }
        if (txArg) return fn(txArg);
        return prisma.withTenant(companyId, fn);
      }),
      __opened: opened,
      __bareOps: bareOps,
      __events: events,
    };

    const config: any = {
      get: jest.fn((_k: string, def?: string) => def ?? ''),
    };
    return { prisma, entries, svc: new GeocodingService(config, prisma) };
  }

  it('reads addressBookEntry and increments usage inside separate withTenant calls, isolated from other companies', async () => {
    const h = makeHarness([
      {
        id: 'ab-victim',
        companyId: VICTIM,
        label: 'Victim Warehouse',
        address: '100 Rivonia Road, Sandton',
        city: 'Johannesburg',
        lat: -26.1076,
        lng: 28.0567,
        usageCount: 99,
        isActive: true,
      },
      {
        id: 'ab-own',
        companyId: COMPANY,
        label: 'Own Depot',
        address: '100 Rivonia Rd, Sandton, JHB',
        city: 'Johannesburg',
        lat: -26.107,
        lng: 28.056,
        usageCount: 4,
        isActive: true,
      },
    ]);

    const res = await h.svc.smartResolve('100 Rivonia Road, Sandton, Johannesburg', COMPANY);
    await new Promise((r) => setImmediate(r));

    expect(res.source).toBe('addressbook');
    expect(res.point).toMatchObject({ lat: -26.107, lng: 28.056, provider: 'addressbook' });
    expect(h.entries[0].usageCount).toBe(99);
    expect(h.entries[1].usageCount).toBe(5);
    expect(h.prisma.__opened).toEqual([COMPANY, COMPANY]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('releases the addressBook read transaction before calling external geocoder over HTTP', async () => {
    const h = makeHarness([
      {
        id: 'ab-no-coords',
        companyId: COMPANY,
        label: 'Ungeocoded Depot',
        address: '55 Main Street, Cape Town',
        city: 'Cape Town',
        lat: null,
        lng: null,
        usageCount: 1,
        isActive: true,
      },
    ]);
    const origFetch = global.fetch;
    global.fetch = jest.fn(async () => {
      h.prisma.__events.push('fetch');
      return {
        ok: true,
        json: async () => [{ lat: '-33.9249', lon: '18.4241', display_name: '55 Main Street, Cape Town' }],
      } as any;
    }) as any;

    try {
      const res = await h.svc.smartResolve('55 Main St, CPT', COMPANY);
      await new Promise((r) => setImmediate(r));

      expect(res.source).toBe('addressbook');
      expect(res.point).toMatchObject({ lat: -33.9249, lng: 18.4241 });
      expect(h.prisma.__events).toEqual([
        `withTenant:enter:${COMPANY}`,
        'db:addressBookEntry.findMany',
        `withTenant:exit:${COMPANY}`,
        'fetch',
        `withTenant:enter:${COMPANY}`,
        'db:addressBookEntry.updateMany',
        `withTenant:exit:${COMPANY}`,
      ]);
      expect(h.prisma.__bareOps).toEqual([]);
    } finally {
      global.fetch = origFetch;
    }
  });
});
