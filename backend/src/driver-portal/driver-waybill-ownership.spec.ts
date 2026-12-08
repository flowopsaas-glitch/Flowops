import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { DriverPortalService } from './driver-portal.service';
import { DriverPortalController } from './driver-portal.controller';
import { tenantAware } from '../testing/tenant-double';

/**
 * P0-02 — driver waybill and POD ownership.
 *
 * A driver may only act on work that is theirs: a shipment dispatched to them,
 * a waybill on a manifest they drive, a collection assigned to them, or a
 * manifest assigned to them. Tenant scope alone is not enough, because every
 * driver in a company shares the tenant.
 *
 * These tests run the real service and controller against a small in-memory
 * store. The store evaluates the `where` clause the service sends, so a query
 * with an ownership filter removed returns the foreign row and fails here.
 * The store throws on any `where` operator it does not understand, so an
 * unsupported filter cannot pass silently.
 */

type Row = Record<string, any>;

const OPERATORS = ['some', 'in', 'not'];

function isOperatorObject(cond: unknown): cond is Row {
  return (
    !!cond &&
    typeof cond === 'object' &&
    !(cond instanceof Date) &&
    !Array.isArray(cond) &&
    Object.keys(cond as Row).some((k) => OPERATORS.includes(k))
  );
}

/** Evaluates the subset of Prisma `where` used by these queries. */
function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR') {
      if (!(cond as Row[]).some((c) => matches(row, c))) return false;
      continue;
    }
    if (isOperatorObject(cond)) {
      for (const op of Object.keys(cond)) {
        if (op === 'some') {
          const list: Row[] = row[key] ?? [];
          if (!list.some((item) => matches(item, cond.some))) return false;
        } else if (op === 'in') {
          if (!(cond.in as unknown[]).includes(row[key])) return false;
        } else if (op === 'not') {
          if (row[key] === cond.not) return false;
        } else {
          throw new Error(`unsupported where operator "${op}" on "${key}"`);
        }
      }
    } else if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if (!matches(row[key] ?? {}, cond)) return false;
    } else if (row[key] !== cond) {
      return false;
    }
  }
  return true;
}

let seq = 0;
/** A minimal Prisma-like table over an array of rows. */
function table(rows: Row[], prefix: string) {
  return {
    findFirst: jest.fn(async ({ where }: any = {}) => rows.find((r) => matches(r, where)) ?? null),
    findMany: jest.fn(async ({ where }: any = {}) => rows.filter((r) => matches(r, where))),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `${prefix}-new-${++seq}`, ...data };
      rows.push(row);
      return row;
    }),
  };
}

// ── cost logging ────────────────────────────────────────────────────────────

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
    // Trip reassigned away from drv-1 to drv-2. Decision: refused for drv-1.
    // Two shipments on one waybill (the generic shipments API allows this):
    // drv-1 held the earlier one, drv-2 holds the later one. Listed oldest
    // first on purpose, so taking the first row instead of the latest fails.
    {
      id: 'wb-two-shipments', companyId: 'co-a',
      shipments: [
        { driverId: 'drv-1', companyId: 'co-a', createdAt: new Date('2026-01-01T08:00:00Z') },
        { driverId: 'drv-2', companyId: 'co-a', createdAt: new Date('2026-02-01T08:00:00Z') },
      ],
      manifestWaybills: [],
    },
    { id: 'wb-reassigned-away', companyId: 'co-a', shipments: [{ driverId: 'drv-2', companyId: 'co-a' }], manifestWaybills: [] },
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

function costService(prisma: any) {
  // The collaborators below are not used by logDriverCost.
  return new DriverPortalService(
    prisma, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
}

describe('driver cost logging — waybill ownership (P0-02)', () => {
  it('accepts a cost on a waybill shipped to this driver', async () => {
    const s = store();
    const entry: any = await costService(s.prisma).logDriverCost('drv-1', 'co-a', {
      type: 'FUEL', amount: 500, waybillId: 'wb-own',
    });
    expect(entry.waybillId).toBe('wb-own');
    expect(entry.driverId).toBe('drv-1');
    expect(s.tripCostEntries).toHaveLength(1);
  });

  it('refuses a cost on a waybill shipped to another driver, and writes nothing', async () => {
    const s = store();
    await expect(
      costService(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'TOLL', amount: 80, waybillId: 'wb-foreign' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('accepts a cost on a waybill on a manifest this driver drives', async () => {
    const s = store();
    const entry: any = await costService(s.prisma).logDriverCost('drv-1', 'co-a', {
      type: 'OTHER', amount: 120, waybillId: 'wb-linehaul-own',
    });
    expect(entry.waybillId).toBe('wb-linehaul-own');
  });

  it('refuses a cost on a waybill on another driver\'s manifest', async () => {
    const s = store();
    await expect(
      costService(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-linehaul-foreign' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('refuses a cost on a waybill with no driver link at all', async () => {
    const s = store();
    await expect(
      costService(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-unassigned' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('refuses a cost after the trip has been reassigned away (current assignment only, by decision)', async () => {
    const s = store();
    await expect(
      costService(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-reassigned-away' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('refuses a driver who held only an earlier shipment on the waybill', async () => {
    const s = store();
    await expect(
      costService(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-two-shipments' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('accepts a cost from the driver who holds the latest shipment on the waybill', async () => {
    const s = store();
    const entry: any = await costService(s.prisma).logDriverCost('drv-2', 'co-a', {
      type: 'FUEL', amount: 300, waybillId: 'wb-two-shipments',
    });
    expect(entry.waybillId).toBe('wb-two-shipments');
  });

  it('refuses a waybill from another company, even with a real id', async () => {
    const s = store();
    await expect(
      costService(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-tenant-b' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tripCostEntries).toHaveLength(0);
  });

  it('refuses an id that does not exist, with the same answer as a foreign id', async () => {
    const s = store();
    await expect(
      costService(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'FUEL', amount: 300, waybillId: 'wb-missing' }),
    ).rejects.toThrow('Waybill not found or not assigned to you');
  });

  it('a cost with no waybill attached is still accepted (trip cost, not waybill cost)', async () => {
    const s = store();
    const entry: any = await costService(s.prisma).logDriverCost('drv-1', 'co-a', { type: 'TOLL', amount: 45 });
    expect(entry.waybillId).toBeNull();
    expect(s.tripCostEntries).toHaveLength(1);
  });
});

// ── collection and linehaul ─────────────────────────────────────────────────

function fieldStore() {
  const collections: Row[] = [
    { id: 'col-own', companyId: 'co-a', driverId: 'drv-1', status: 'ASSIGNED', clientName: 'Acme', clientPhone: '0110000001', pickupAddress: '1 Main Rd', notes: null },
    { id: 'col-b', companyId: 'co-a', driverId: 'drv-2', status: 'ASSIGNED', clientName: 'Beta', clientPhone: '0110000002', pickupAddress: '2 Main Rd', notes: null },
    { id: 'col-unassigned', companyId: 'co-a', driverId: null, status: 'PENDING', clientName: 'Gamma', clientPhone: '0110000003', pickupAddress: '3 Main Rd', notes: null },
    // Already confirmed by drv-2; the waybill carries a tracking number.
    { id: 'col-b-done', companyId: 'co-a', driverId: 'drv-2', status: 'COLLECTED', clientName: 'Delta', clientPhone: '0110000004', pickupAddress: '4 Main Rd', notes: null },
    // Same driver id as drv-1, but a different tenant.
    { id: 'col-tenant-b', companyId: 'co-b', driverId: 'drv-1', status: 'ASSIGNED', clientName: 'Eps', clientPhone: '0110000005', pickupAddress: '5 Main Rd', notes: null },
  ];
  const waybills: Row[] = [
    { id: 'wb-b-done', companyId: 'co-a', sourceCollectionId: 'col-b-done', trackingNumber: 'FOBDONE001', status: 'COLLECTED' },
    { id: 'wb-lh-own', companyId: 'co-a', status: 'AT_ORIGIN_HUB', trackingNumber: 'FOLHOWN01' },
    { id: 'wb-lh-b', companyId: 'co-a', status: 'AT_ORIGIN_HUB', trackingNumber: 'FOLHB0001' },
    { id: 'wb-lh-unassigned', companyId: 'co-a', status: 'AT_ORIGIN_HUB', trackingNumber: 'FOLHU0001' },
    { id: 'wb-lh-done', companyId: 'co-a', status: 'AT_ORIGIN_HUB', trackingNumber: 'FOLHD0001' },
    { id: 'wb-lh-tb', companyId: 'co-b', status: 'AT_ORIGIN_HUB', trackingNumber: 'FOLHTB001' },
  ];
  const manifests: Row[] = [
    { id: 'man-own', companyId: 'co-a', driverId: 'drv-1', code: 'LH-1', dispatched: false, branch: { name: 'Durban Hub' }, waybills: [{ waybillId: 'wb-lh-own' }] },
    { id: 'man-b', companyId: 'co-a', driverId: 'drv-2', code: 'LH-2', dispatched: false, branch: { name: 'Cape Hub' }, waybills: [{ waybillId: 'wb-lh-b' }] },
    { id: 'man-unassigned', companyId: 'co-a', driverId: null, code: 'LH-3', dispatched: false, branch: { name: 'PE Hub' }, waybills: [{ waybillId: 'wb-lh-unassigned' }] },
    { id: 'man-done', companyId: 'co-a', driverId: 'drv-1', code: 'LH-4', dispatched: true, branch: { name: 'JHB Hub' }, waybills: [{ waybillId: 'wb-lh-done' }] },
    { id: 'man-tenant-b', companyId: 'co-b', driverId: 'drv-1', code: 'LH-9', dispatched: false, branch: { name: 'Other' }, waybills: [{ waybillId: 'wb-lh-tb' }] },
  ];
  const shipments: Row[] = [];
  const trackingEvents: Row[] = [];

  const tx = {
    collection: table(collections, 'col'),
    waybill: table(waybills, 'wb'),
    shipment: table(shipments, 'sh'),
    trackingEvent: table(trackingEvents, 'te'),
    manifest: table(manifests, 'man'),
    driver: { findMany: jest.fn(async () => []) },
  };
  const prisma = tenantAware({} as Record<string, unknown>, tx);
  return { prisma, tx, collections, waybills, shipments, trackingEvents, manifests };
}

function fieldService(prisma: any, audit = { record: jest.fn(async () => undefined) }) {
  const compliance = { filterDispatchable: jest.fn(() => []) };
  const gateway = { emitToCompany: jest.fn() };
  // Positional: prisma, notifications, gateway, safety, epod, compliance, audit, outbox.
  const svc = new DriverPortalService(
    prisma, {} as any, gateway as any, {} as any, {} as any, compliance as any, audit as any, {} as any,
  );
  return { svc, audit };
}

/** Asserts that none of the named write methods were called on the store. */
function expectNoWrites(tx: any, methods: Array<[string, string]>) {
  for (const [model, method] of methods) {
    expect(tx[model][method]).not.toHaveBeenCalled();
  }
}

describe('collect/:id — collection ownership (P0-02)', () => {
  const COLLECT_WRITES: Array<[string, string]> = [
    ['collection', 'updateMany'],
    ['waybill', 'create'],
    ['shipment', 'create'],
    ['trackingEvent', 'create'],
  ];

  it('driver A confirms their own collection: waybill and custody are created for A', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    const res: any = await svc.confirmCollection('col-own', 'drv-1', 'co-a', { parcelCount: 2 });
    expect(res.success).toBe(true);
    expect(s.collections.find((c) => c.id === 'col-own')!.status).toBe('COLLECTED');
    const wb = s.waybills.find((w) => w.sourceCollectionId === 'col-own');
    expect(wb).toBeDefined();
    expect(wb!.status).toBe('COLLECTED');
    expect(s.shipments).toEqual([expect.objectContaining({ waybillId: wb!.id, driverId: 'drv-1', companyId: 'co-a' })]);
  });

  it('driver B cannot confirm driver A\'s collection, and nothing is written', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    // drv-2 calling on a drv-1 collection: the same check, the other direction.
    await expect(svc.confirmCollection('col-own', 'drv-2', 'co-a', {})).rejects.toBeInstanceOf(NotFoundException);
    expect(s.collections.find((c) => c.id === 'col-own')!.status).toBe('ASSIGNED');
    expectNoWrites(s.tx, COLLECT_WRITES);
  });

  it('driver A cannot confirm driver B\'s collection, and nothing is written', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    await expect(svc.confirmCollection('col-b', 'drv-1', 'co-a', {})).rejects.toBeInstanceOf(NotFoundException);
    expect(s.collections.find((c) => c.id === 'col-b')!.status).toBe('ASSIGNED');
    expectNoWrites(s.tx, COLLECT_WRITES);
  });

  it('an unassigned collection cannot be confirmed by any driver', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    await expect(svc.confirmCollection('col-unassigned', 'drv-1', 'co-a', {})).rejects.toBeInstanceOf(NotFoundException);
    expectNoWrites(s.tx, COLLECT_WRITES);
  });

  it('a foreign-tenant collection is refused even when the driver id matches', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    // col-tenant-b carries driverId drv-1, but belongs to co-b. Called in co-a.
    await expect(svc.confirmCollection('col-tenant-b', 'drv-1', 'co-a', {})).rejects.toBeInstanceOf(NotFoundException);
    expectNoWrites(s.tx, COLLECT_WRITES);
  });

  it('a driver who replays an already-confirmed collection of another driver learns nothing about its waybill', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    const err = await svc.confirmCollection('col-b-done', 'drv-1', 'co-a', {}).catch((e) => e);
    expect(err).toBeInstanceOf(NotFoundException);
    expect(String(err.message)).not.toContain('FOBDONE001');
    expectNoWrites(s.tx, COLLECT_WRITES);
  });

  it('a missing id and another driver\'s id get the same answer', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    const foreign = await svc.confirmCollection('col-b', 'drv-1', 'co-a', {}).catch((e) => e);
    const missing = await svc.confirmCollection('col-nope', 'drv-1', 'co-a', {}).catch((e) => e);
    expect(foreign).toBeInstanceOf(NotFoundException);
    expect(missing).toBeInstanceOf(NotFoundException);
    expect(foreign.message).toBe(missing.message);
  });

  it('the owner replaying their own confirmation gets the existing waybill, not a second one', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    await svc.confirmCollection('col-own', 'drv-1', 'co-a', {});
    const replay: any = await svc.confirmCollection('col-own', 'drv-1', 'co-a', {});
    expect(replay.alreadyConfirmed).toBe(true);
    expect(s.tx.waybill.create).toHaveBeenCalledTimes(1);
    expect(s.waybills.filter((w) => w.sourceCollectionId === 'col-own')).toHaveLength(1);
  });
});

describe('manifest/:id/deliver — linehaul ownership (P0-02)', () => {
  const DELIVER_WRITES: Array<[string, string]> = [
    ['manifest', 'updateMany'],
    ['waybill', 'updateMany'],
    ['trackingEvent', 'create'],
  ];

  it('driver A delivers their own manifest: its parcel arrives at the destination hub', async () => {
    const s = fieldStore();
    const { svc, audit } = fieldService(s.prisma);
    const res: any = await svc.confirmLinehaulDelivery('man-own', 'drv-1', 'co-a');
    expect(res.success).toBe(true);
    expect(res.waybillsDelivered).toBe(1);
    expect(s.waybills.find((w) => w.id === 'wb-lh-own')!.status).toBe('AT_DESTINATION_HUB');
    expect(s.manifests.find((m) => m.id === 'man-own')!.dispatched).toBe(true);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('driver B cannot deliver driver A\'s manifest, and nothing is written', async () => {
    const s = fieldStore();
    const { svc, audit } = fieldService(s.prisma);
    await expect(svc.confirmLinehaulDelivery('man-own', 'drv-2', 'co-a')).rejects.toBeInstanceOf(NotFoundException);
    expect(s.manifests.find((m) => m.id === 'man-own')!.dispatched).toBe(false);
    expect(s.waybills.find((w) => w.id === 'wb-lh-own')!.status).toBe('AT_ORIGIN_HUB');
    expectNoWrites(s.tx, DELIVER_WRITES);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('driver A cannot deliver driver B\'s manifest, and nothing is written', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    await expect(svc.confirmLinehaulDelivery('man-b', 'drv-1', 'co-a')).rejects.toBeInstanceOf(NotFoundException);
    expect(s.manifests.find((m) => m.id === 'man-b')!.dispatched).toBe(false);
    expect(s.waybills.find((w) => w.id === 'wb-lh-b')!.status).toBe('AT_ORIGIN_HUB');
    expectNoWrites(s.tx, DELIVER_WRITES);
  });

  it('an unassigned manifest cannot be delivered by any driver', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    await expect(svc.confirmLinehaulDelivery('man-unassigned', 'drv-1', 'co-a')).rejects.toBeInstanceOf(NotFoundException);
    expectNoWrites(s.tx, DELIVER_WRITES);
  });

  it('a foreign-tenant manifest is refused even when the driver id matches', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    // man-tenant-b carries driverId drv-1, but belongs to co-b. Called in co-a.
    await expect(svc.confirmLinehaulDelivery('man-tenant-b', 'drv-1', 'co-a')).rejects.toBeInstanceOf(NotFoundException);
    expect(s.waybills.find((w) => w.id === 'wb-lh-tb')!.status).toBe('AT_ORIGIN_HUB');
    expectNoWrites(s.tx, DELIVER_WRITES);
  });

  it('a manifest that is already delivered cannot be delivered again by its driver', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    await expect(svc.confirmLinehaulDelivery('man-done', 'drv-1', 'co-a')).rejects.toBeInstanceOf(NotFoundException);
    expect(s.waybills.find((w) => w.id === 'wb-lh-done')!.status).toBe('AT_ORIGIN_HUB');
    expectNoWrites(s.tx, DELIVER_WRITES);
  });

  it('a replayed delivery by the same driver is refused once the first has succeeded', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    await svc.confirmLinehaulDelivery('man-own', 'drv-1', 'co-a');
    await expect(svc.confirmLinehaulDelivery('man-own', 'drv-1', 'co-a')).rejects.toBeInstanceOf(NotFoundException);
    expect(s.tx.trackingEvent.create).toHaveBeenCalledTimes(1);
  });

  it('a missing id and another driver\'s id get the same answer', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    const foreign = await svc.confirmLinehaulDelivery('man-b', 'drv-1', 'co-a').catch((e) => e);
    const missing = await svc.confirmLinehaulDelivery('man-nope', 'drv-1', 'co-a').catch((e) => e);
    expect(foreign).toBeInstanceOf(NotFoundException);
    expect(missing).toBeInstanceOf(NotFoundException);
    expect(foreign.message).toBe(missing.message);
  });

  it('the manifest claim is itself scoped to the tenant, not only to the driver', async () => {
    const s = fieldStore();
    const { svc } = fieldService(s.prisma);
    await svc.confirmLinehaulDelivery('man-own', 'drv-1', 'co-a');
    expect(s.tx.manifest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'man-own', driverId: 'drv-1', companyId: 'co-a', dispatched: false }),
      }),
    );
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
