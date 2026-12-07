import { GeocodingController } from './geocoding.controller';

const COMPANY = 'co-1';
const VICTIM = 'co-victim';

function makeHarness() {
  const collections: any[] = [];
  const waybills: any[] = [];
  const opened: string[] = [];
  const bareOps: string[] = [];
  const events: string[] = [];
  let activeTenant: string | null = null;

  const visible = (row: any) => activeTenant !== null && row.companyId === activeTenant;

  const matches = (row: any, where: any = {}) =>
    Object.entries(where).every(([k, v]) => {
      if (v === undefined) return true;
      if (k === 'OR' && Array.isArray(v)) return v.some((sub) => matches(row, sub));
      if (k === 'NOT' && v && typeof v === 'object') return !matches(row, v);
      return row[k] === v;
    });

  const makeModel = (name: 'collection' | 'waybill', store: any[], isTx: boolean) => ({
    findMany: jest.fn(async ({ where, take }: any = {}) => {
      if (isTx) events.push(`${name}.findMany`);
      else bareOps.push(`${name}.findMany`);
      const rows = store.filter((r) => visible(r) && matches(r, where)).map((r) => ({ ...r }));
      return typeof take === 'number' ? rows.slice(0, take) : rows;
    }),
    update: jest.fn(async ({ where, data }: any) => {
      if (isTx) events.push(`${name}.update`);
      else bareOps.push(`${name}.update`);
      const row = store.find((r) => visible(r) && matches(r, where));
      if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      Object.assign(row, data);
      return { ...row };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      if (isTx) events.push(`${name}.updateMany`);
      else bareOps.push(`${name}.updateMany`);
      let count = 0;
      for (const r of store) {
        if (visible(r) && matches(r, where)) {
          Object.assign(r, data);
          count++;
        }
      }
      return { count };
    }),
  });

  const prisma: any = {
    collection: makeModel('collection', collections, false),
    waybill: makeModel('waybill', waybills, false),
    company: { findUnique: jest.fn(async () => ({ country: 'za' })) },
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      opened.push(companyId);
      events.push(`withTenant:enter:${companyId}`);
      const prev = activeTenant;
      activeTenant = companyId;
      const tx = {
        collection: makeModel('collection', collections, true),
        waybill: makeModel('waybill', waybills, true),
        company: { findUnique: jest.fn(async () => { events.push('company.findUnique'); return { country: 'za' }; }) },
      };
      try {
        return await fn(tx);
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
    __collections: collections,
    __waybills: waybills,
    __opened: opened,
    __bareOps: bareOps,
    __events: events,
  };

  const geo: any = {
    geocode: jest.fn(async (addr: string) => {
      events.push(`geocode:${addr}`);
      return { lat: -26.2041, lng: 28.0473, provider: 'nominatim' };
    }),
  };

  const controller = new GeocodingController(geo, prisma);
  // Skip 1.1s external rate-limit wait in unit tests while preserving sequence order.
  (controller as any).sleep = jest.fn(async () => {
    events.push('sleep');
  });

  return { controller, prisma, geo };
}

describe('GeocodingController — backfill tenant isolation & tx lifecycle', () => {
  it('backfillCollections releases read tx before geocoding and wraps each update in its own withTenant', async () => {
    const h = makeHarness();
    h.prisma.__collections.push(
      { id: 'c-own', companyId: COMPANY, pickupAddress: '1 Main Rd, JHB', pickupLat: null, pickupLng: null },
      { id: 'c-victim', companyId: VICTIM, pickupAddress: '2 Secret Rd, CPT', pickupLat: null, pickupLng: null },
    );

    const out = await h.controller.backfillCollections({ companyId: COMPANY }, '-5');

    expect(out).toEqual({ scanned: 1, updated: 1 });
    expect(h.prisma.__collections[0]).toMatchObject({ pickupLat: -26.2041, pickupLng: 28.0473 });
    expect(h.prisma.__collections[1]).toMatchObject({ pickupLat: null, pickupLng: null });
    expect(h.prisma.__opened).toEqual([COMPANY, COMPANY, COMPANY]);
    expect(h.prisma.__bareOps).toEqual([]);
    expect(h.prisma.__events).toEqual([
      `withTenant:enter:${COMPANY}`,
      'company.findUnique',
      `withTenant:exit:${COMPANY}`,
      `withTenant:enter:${COMPANY}`,
      'collection.findMany',
      `withTenant:exit:${COMPANY}`,
      'geocode:1 Main Rd, JHB',
      `withTenant:enter:${COMPANY}`,
      'collection.updateMany',
      `withTenant:exit:${COMPANY}`,
      'sleep',
    ]);
  });

  it('backfillWaybills isolates tenants, respects positive clamped limit, and survives concurrent row deletion', async () => {
    const h = makeHarness();
    h.prisma.__waybills.push(
      { id: 'w-own-1', companyId: COMPANY, recipientAddress: '10 Commissioner St, JHB', recipientLat: null, recipientLng: null },
      { id: 'w-own-2', companyId: COMPANY, recipientAddress: '20 West St, DBN', recipientLat: null, recipientLng: null },
      { id: 'w-victim', companyId: VICTIM, recipientAddress: '30 Long St, CPT', recipientLat: null, recipientLng: null },
    );

    const origGeocode = h.geo.geocode;
    h.geo.geocode = jest.fn(async (addr: string) => {
      const res = await origGeocode(addr);
      // Simulate w-own-1 deleted concurrently before coordinate writeback lands.
      h.prisma.__waybills.shift();
      return res;
    });

    const out = await h.controller.backfillWaybills({ companyId: COMPANY }, '1');

    expect(out).toEqual({ scanned: 1, updated: 0 });
    expect(h.prisma.__opened).toEqual([COMPANY, COMPANY, COMPANY]);
    expect(h.prisma.__bareOps).toEqual([]);
    expect(h.prisma.__waybills.find((w: any) => w.id === 'w-victim')?.recipientLat).toBeNull();
  });
});
