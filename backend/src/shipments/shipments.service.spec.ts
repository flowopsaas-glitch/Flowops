import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ShipmentsService } from './shipments.service';
import { fakeWaybillLock, matchesWhere } from '../testing/where-matcher';

/**
 * SHIPMENTS — the movement record tying a waybill to a driver.
 *
 * This module is the best-hardened one audited so far: an explicit field
 * allowlist, tenant checks on both references, and the shared compliance policy
 * applied to dispatch. That is worth locking in with tests, because it had none
 * and all of it is easy to undo by accident.
 *
 * The one thing actually wrong was `recalculateRisk` accepting a body with no
 * waybillId.
 */

const COMPANY = 'co-1';
const VICTIM = 'co-2';

// Shared matcher: supports `in` / `not` and throws on anything it does not know.
const matches = (row: any, where: any) => matchesWhere(row, where);

function makeHarness() {
  const shipments: any[] = [];
  const waybills: any[] = [];
  const drivers: any[] = [];
  let seq = 0;

  const shipment = {
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `sh-${++seq}`, status: 'PENDING', ...data };
      shipments.push(row);
      return { ...row };
    }),
    findMany: jest.fn(async ({ where }: any) => shipments.filter((s) => matches(s, where))),
    // A copy, as a database returns: a read made before a concurrent write must not change.
    findFirst: jest.fn(async ({ where }: any) => {
      const row = shipments.find((s) => matches(s, where));
      return row ? { ...row } : null;
    }),
    groupBy: jest.fn(async ({ by, where }: any) => {
      // Minimum viable groupBy: the health view only ever groups by status and
      // reads _count._all, so counting per distinct value is enough — and an
      // unimplemented one throws, which the caller's shape would hide.
      const buckets = new Map<string, number>();
      for (const s of shipments.filter((row) => matches(row, where))) {
        const key = String(s[by[0]]);
        buckets.set(key, (buckets.get(key) ?? 0) + 1);
      }
      return [...buckets.entries()].map(([k, n]) => ({ [by[0]]: k, _count: { _all: n } }));
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const s = shipments.find((x) => x.id === where.id);
      if (!s) throw new Error('not found');
      Object.assign(s, data);
      return { ...s };
    }),
  };

  const waybill = {
    findFirst: jest.fn(async ({ where }: any) => waybills.find((w) => matches(w, where)) ?? null),
    update: jest.fn(async ({ where, data }: any) => {
      const w = waybills.find((x) => x.id === where.id);
      if (!w) throw new Error('not found');
      Object.assign(w, data);
      return { ...w };
    }),
  };

  const driver = {
    findFirst: jest.fn(async ({ where }: any) => drivers.find((d) => matches(d, where)) ?? null),
  };

  const tenants: string[] = [];
  const bareOps: string[] = [];
  const txOps: string[] = [];

  const wrapClient = (sink: string[]) => ({
    shipment: {
      create: jest.fn((args: any) => (sink.push('shipment.create'), shipment.create(args))),
      findMany: jest.fn((args: any) => (sink.push('shipment.findMany'), shipment.findMany(args))),
      findFirst: jest.fn((args: any) => (sink.push('shipment.findFirst'), shipment.findFirst(args))),
      groupBy: jest.fn((args: any) => (sink.push('shipment.groupBy'), shipment.groupBy(args))),
      update: jest.fn((args: any) => (sink.push('shipment.update'), shipment.update(args))),
    },
    waybill: {
      findFirst: jest.fn((args: any) => (sink.push('waybill.findFirst'), waybill.findFirst(args))),
      update: jest.fn((args: any) => (sink.push('waybill.update'), waybill.update(args))),
    },
    driver: {
      findFirst: jest.fn((args: any) => (sink.push('driver.findFirst'), driver.findFirst(args))),
    },
  });

  const txClient: any = {
    ...wrapClient(txOps),
    $queryRaw: fakeWaybillLock(() => waybills, txOps),
  };
  const bareClient = wrapClient(bareOps);
  const prisma: any = {
    ...bareClient,
    shipment,
    waybill,
    driver,
    __shipments: shipments,
    __waybills: waybills,
    __drivers: drivers,
  };
  // Route bare client ops through bareOps while keeping direct spy handles on `prisma.*`
  // or better: attach spies directly on `bareClient`? Keep `prisma.shipment = shipment` on
  // existing assertions by recording bareOps ONLY when bare methods are invoked — make
  // `prisma.shipment` point to `bareClient.shipment`? Existing tests check `prisma.shipment.groupBy`
  // etc., so wrap each spy to delegate to `shipment.*` AND expose `txClient` as distinct object!
  prisma.shipment = bareClient.shipment;
  prisma.waybill = bareClient.waybill;
  prisma.driver = bareClient.driver;

  // withTenant opens a transaction AND sets app.company_id on it. `txClient` is
  // distinct from `prisma` so any bare query bypassing `tx` records into `bareOps`.
  prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      throw new Error('withTenant requires a non-empty companyId');
    }
    tenants.push(companyId);
    return fn(txClient);
  });
  prisma.scoped = jest.fn(async (companyId: string, txArg: any, fn: any) => {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      throw new Error('scoped requires a non-empty companyId');
    }
    if (txArg) return fn(txArg);
    return prisma.withTenant(companyId, fn);
  });
  prisma.__tenants = tenants;
  const gateway: any = { emitShipmentUpdate: jest.fn(), emitRiskScoreUpdated: jest.fn() };
  const compliance: any = { assertDispatchable: jest.fn(async () => undefined) };

  return {
    prisma,
    txClient,
    bareOps,
    txOps,
    rawSpies: { shipment, waybill, driver },
    gateway,
    compliance,
    tenants,
    svc: new ShipmentsService(prisma, gateway, compliance),
  };
}

const seedWaybill = (h: any, id: string, companyId: string, over: any = {}) => {
  const row = {
    id, companyId, trackingNumber: `TRK-${id}`, codAmount: 0, attemptCount: 0,
    recipientLat: -26.2, recipientLng: 28.0, status: 'PENDING', returnToSender: false,
    createdAt: new Date(), riskScore: 0, riskLevel: 'LOW', riskNotes: '', ...over,
  };
  h.prisma.__waybills.push(row);
  return row;
};

/**
 * Seeds a shipment the way the database holds one: it always has a waybillId,
 * and that waybill belongs to the same tenant. A row without a waybill cannot
 * exist, so a fixture without one tests nothing real.
 */
const seedShipment = (h: any, row: { id: string; companyId: string; status: string; driverId: string | null }) => {
  if (!h.prisma.__waybills.some((w: any) => w.id === 'wb-1' && w.companyId === row.companyId)) {
    seedWaybill(h, 'wb-1', row.companyId);
  }
  h.prisma.__shipments.push({ waybillId: 'wb-1', ...row });
};

const seedDriver = (h: any, id: string, companyId: string, over: any = {}) => {
  const row = {
    id, companyId, currentKm: 1000, nextServiceKm: 20000,
    nextServiceDate: new Date(Date.now() + 30 * 86_400_000), ...over,
  };
  h.prisma.__drivers.push(row);
  return row;
};

describe('ShipmentsService — tenant scoping on the references', () => {
  it('forces the caller’s company onto a new shipment', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);

    const s = await h.svc.create(COMPANY, { waybillId: 'wb-1' });

    expect(s.companyId).toEqual(COMPANY);
  });

  it('refuses a waybill belonging to another tenant', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', VICTIM);

    await expect(h.svc.create(COMPANY, { waybillId: 'wb-1' })).rejects.toThrow(BadRequestException);
    expect(h.prisma.__shipments).toHaveLength(0);
  });

  it('refuses a driver belonging to another tenant', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    seedDriver(h, 'dr-1', VICTIM);

    await expect(h.svc.create(COMPANY, { waybillId: 'wb-1', driverId: 'dr-1' })).rejects.toThrow(
      BadRequestException,
    );
    expect(h.prisma.__shipments).toHaveLength(0);
  });

  it('cannot update another tenant’s shipment', async () => {
    const h = makeHarness();
    seedShipment(h, { id: 'sh-1', companyId: VICTIM, status: 'PENDING', driverId: null });

    await expect(h.svc.update('sh-1', COMPANY, { status: 'DELIVERED' })).rejects.toThrow(NotFoundException);
    expect(h.prisma.__shipments[0].status).toEqual('PENDING');
  });

  it('cannot read risk for another tenant’s waybill', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', VICTIM);
    await expect(h.svc.getRisk('wb-1', COMPANY)).rejects.toThrow(NotFoundException);
  });
});

describe('ShipmentsService — what an update is allowed to write', () => {
  it('writes allowlisted fields', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    seedShipment(h, { id: 'sh-1', companyId: COMPANY, status: 'PENDING', driverId: null });

    const out = await h.svc.update('sh-1', COMPANY, { status: 'IN_TRANSIT', driverId: null });

    expect(out.status).toEqual('IN_TRANSIT');
  });

  it('drops fields outside the allowlist', async () => {
    const h = makeHarness();
    seedShipment(h, { id: 'sh-1', companyId: COMPANY, status: 'PENDING', driverId: null });

    await h.svc.update('sh-1', COMPANY, {
      status: 'IN_TRANSIT', companyId: VICTIM, id: 'sh-999', createdAt: new Date(0),
    } as any);

    const row = h.prisma.__shipments[0];
    expect(row.companyId).toEqual(COMPANY);
    expect(row.id).toEqual('sh-1');
  });

  it('applies the compliance check when the driver actually changes', async () => {
    const h = makeHarness();
    seedDriver(h, 'dr-2', COMPANY);
    seedShipment(h, { id: 'sh-1', companyId: COMPANY, status: 'PENDING', driverId: 'dr-1' });

    await h.svc.update('sh-1', COMPANY, { driverId: 'dr-2' });

    expect(h.compliance.assertDispatchable).toHaveBeenCalledWith('dr-2', COMPANY, {}, h.txClient);
    expect(h.bareOps).toEqual([]);
  });

  it('passes tx to compliance during create when a driver is assigned', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    seedDriver(h, 'dr-1', COMPANY);

    await h.svc.create(COMPANY, { waybillId: 'wb-1', driverId: 'dr-1' });

    expect(h.compliance.assertDispatchable).toHaveBeenCalledWith('dr-1', COMPANY, {}, h.txClient);
    expect(h.bareOps).toEqual([]);
  });

  it('does not treat re-setting the same driver as a new dispatch', async () => {
    const h = makeHarness();
    seedDriver(h, 'dr-1', COMPANY);
    seedShipment(h, { id: 'sh-1', companyId: COMPANY, status: 'PENDING', driverId: 'dr-1' });

    await h.svc.update('sh-1', COMPANY, { driverId: 'dr-1' });

    expect(h.compliance.assertDispatchable).not.toHaveBeenCalled();
  });
});

describe('ShipmentsService — a reattempt chain stays on one waybill', () => {
  const seedTwoWaybills = (h: any) => {
    seedWaybill(h, 'wb-1', COMPANY);
    seedWaybill(h, 'wb-2', COMPANY);
  };

  it('refuses to move a reattempt (a shipment with reattemptOfId) to another waybill', async () => {
    const h = makeHarness();
    seedTwoWaybills(h);
    h.prisma.__shipments.push({
      id: 'sh-child', companyId: COMPANY, waybillId: 'wb-1', status: 'IN_TRANSIT', driverId: null, reattemptOfId: 'sh-parent',
    });

    await expect(h.svc.update('sh-child', COMPANY, { waybillId: 'wb-2' })).rejects.toThrow(ConflictException);
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-child').waybillId).toBe('wb-1');
  });

  it('refuses to move a parent that a reattempt still points at', async () => {
    const h = makeHarness();
    seedTwoWaybills(h);
    h.prisma.__shipments.push(
      { id: 'sh-parent', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null },
      { id: 'sh-child', companyId: COMPANY, waybillId: 'wb-1', status: 'IN_TRANSIT', driverId: null, reattemptOfId: 'sh-parent' },
    );

    await expect(h.svc.update('sh-parent', COMPANY, { waybillId: 'wb-2' })).rejects.toThrow(ConflictException);
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-parent').waybillId).toBe('wb-1');
  });

  it('still moves an unlinked shipment to another waybill, as before', async () => {
    const h = makeHarness();
    seedTwoWaybills(h);
    h.prisma.__shipments.push({
      id: 'sh-plain', companyId: COMPANY, waybillId: 'wb-1', status: 'PENDING', driverId: null, reattemptOfId: null,
    });

    await h.svc.update('sh-plain', COMPANY, { waybillId: 'wb-2' });
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-plain').waybillId).toBe('wb-2');
  });
});

describe('ShipmentsService — a failed attempt cannot be revived once a later attempt exists', () => {
  it('refuses to make a predecessor live again when a later attempt points at it', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    h.prisma.__shipments.push(
      { id: 'sh-parent', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null },
      { id: 'sh-child', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: 'sh-parent' },
    );

    await expect(h.svc.update('sh-parent', COMPANY, { status: 'IN_TRANSIT' })).rejects.toThrow(ConflictException);
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-parent').status).toBe('FAILED');
  });

  it('still revives a failed shipment that no later attempt points at', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    h.prisma.__shipments.push(
      { id: 'sh-plain', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null },
    );

    await h.svc.update('sh-plain', COMPANY, { status: 'IN_TRANSIT' });
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-plain').status).toBe('IN_TRANSIT');
  });

  it('REGRESSION: refuses to revive a failed trip that an UNLINKED newer trip has superseded', async () => {
    // S1 failed. Assignment opened S2 with no reattemptOfId, and S2 failed too. Nothing points at S1,
    // so the link check alone would revive it. The newer trip makes S1 history.
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    h.prisma.__shipments.push(
      { id: 'sh-old', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null, createdAt: new Date(1000) },
      { id: 'sh-new', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null, createdAt: new Date(2000) },
    );

    await expect(h.svc.update('sh-old', COMPANY, { status: 'IN_TRANSIT' })).rejects.toThrow(ConflictException);
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-old').status).toBe('FAILED');
  });

  it('still revives the newest failed trip on a waybill, when no trip is newer than it', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    h.prisma.__shipments.push(
      { id: 'sh-old', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null, createdAt: new Date(1000) },
      { id: 'sh-new', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null, createdAt: new Date(2000) },
    );

    await h.svc.update('sh-new', COMPANY, { status: 'IN_TRANSIT' });
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-new').status).toBe('IN_TRANSIT');
  });

  it('refuses to move a superseded failed trip out and back, so it cannot be revived past a newer trip', async () => {
    // S1 failed on wb-1 and S2 (unlinked, newer) is on wb-1. Moving S1 to an empty waybill and back
    // would check the revival only against that empty waybill, so the move itself is refused.
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    seedWaybill(h, 'wb-2', COMPANY);
    h.prisma.__shipments.push(
      { id: 'sh-old', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null, createdAt: new Date(1000) },
      { id: 'sh-new', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null, createdAt: new Date(2000) },
    );

    await expect(h.svc.update('sh-old', COMPANY, { waybillId: 'wb-2' })).rejects.toThrow(ConflictException);
    await expect(h.svc.update('sh-old', COMPANY, { status: 'IN_TRANSIT' })).rejects.toThrow(ConflictException);
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-old')).toMatchObject({ waybillId: 'wb-1', status: 'FAILED' });
  });

  it('refuses to revive S1 when S2 is an unlinked newer trip and S3 is a reattempt of S2', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    h.prisma.__shipments.push(
      { id: 'sh-1', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null, createdAt: new Date(1000) },
      { id: 'sh-2', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: null, createdAt: new Date(2000) },
      { id: 'sh-3', companyId: COMPANY, waybillId: 'wb-1', status: 'FAILED', driverId: null, reattemptOfId: 'sh-2', createdAt: new Date(3000) },
    );

    await expect(h.svc.update('sh-1', COMPANY, { status: 'IN_TRANSIT' })).rejects.toThrow(ConflictException);
    expect(h.prisma.__shipments.find((s: any) => s.id === 'sh-1').status).toBe('FAILED');
  });

  it('refuses when another request moved the shipment after the first read and before the lock', async () => {
    // The first read sees wb-1. A concurrent move commits wb-2 as the lock is taken, so the
    // locked reread sees wb-2. The reread must refuse rather than check the chain against a
    // waybill it did not lock.
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY);
    seedWaybill(h, 'wb-2', COMPANY);
    h.prisma.__shipments.push(
      { id: 'sh-plain', companyId: COMPANY, waybillId: 'wb-1', status: 'PENDING', driverId: null, reattemptOfId: null },
    );
    const realLock = h.txClient.$queryRaw;
    let locked = 0;
    h.txClient.$queryRaw = async (...args: any[]) => {
      locked += 1;
      if (locked === 1) h.prisma.__shipments[0].waybillId = 'wb-2';
      return realLock(...args);
    };

    await expect(h.svc.update('sh-plain', COMPANY, { waybillId: 'wb-2' })).rejects.toThrow(ConflictException);
    expect(h.prisma.__shipments[0].waybillId).toBe('wb-2');
  });
});

describe('ShipmentsService — recalculateRisk', () => {
  it('refuses to run with no waybillId', async () => {
    // FAILED BEFORE: `dto.waybillId` undefined makes Prisma drop the `id`
    // condition entirely, so `findFirst({ id: undefined, companyId })` returns
    // the company's FIRST waybill and the "not found" guard waves it through.
    // The caller then scores a waybill nobody named. Note the fake here skips
    // undefined terms for the same reason Prisma does — otherwise this test
    // would pass against the broken code.
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY, { riskScore: 0.1, riskLevel: 'LOW' });
    seedWaybill(h, 'wb-2', COMPANY, { riskScore: 0.9, riskLevel: 'CRITICAL' });

    await expect(h.svc.recalculateRisk(COMPANY, {})).rejects.toThrow(BadRequestException);

    // Nothing was scored on our behalf.
    expect(h.prisma.__waybills[0].riskScore).toEqual(0.1);
    expect(h.prisma.__waybills[1].riskScore).toEqual(0.9);
  });

  it('refuses to score another tenant’s waybill', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', VICTIM);
    await expect(h.svc.recalculateRisk(COMPANY, { waybillId: 'wb-1' })).rejects.toThrow(NotFoundException);
  });

  it('scores the named waybill and returns it with the rating token stripped', async () => {
    const h = makeHarness();
    seedWaybill(h, 'wb-1', COMPANY, { codAmount: 9000, attemptCount: 3, returnToSender: true });

    const out: any = await h.svc.recalculateRisk(COMPANY, { waybillId: 'wb-1' });

    expect(out.riskLevel).toEqual('CRITICAL');
    expect(h.prisma.__waybills[0].riskScore).toBeGreaterThan(0.7);
    expect(out.ratingToken).toBeUndefined();
  });
});

/**
 * Every read and write enters the tenant.
 *
 * These methods already filtered on companyId, so scoping does not change a
 * row any behavioural test can see — RLS only ever subtracts. What it changes
 * is whether the database objects when the filter is edited away, which is why
 * these assert the boundary was entered rather than that a number is right.
 */
describe('ShipmentsService — tenant context on every operation', () => {
  const seed = (h: any, id = 'sh-1', companyId = COMPANY) => {
    seedShipment(h, { id, companyId, status: 'PENDING', driverId: null });
    return h.prisma.__shipments[h.prisma.__shipments.length - 1];
  };

  it('lists inside a tenant context', async () => {
    const h = makeHarness();
    const { svc, prisma } = h;
    await svc.findAll(COMPANY);
    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('reads live shipments inside a tenant context', async () => {
    const h = makeHarness();
    const { svc, prisma } = h;
    await svc.findLive(COMPANY);
    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('reads one shipment inside a tenant context', async () => {
    const h = makeHarness();
    const { svc, prisma } = h;
    seed(h);
    await svc.findOne('sh-1', COMPANY);
    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('assembles the whole health view in ONE context', async () => {
    // Three reads, one answer. Three separately established boundaries would
    // be three chances to get one wrong, and RLS only ever subtracts rows — so
    // a mistake shows up as a number that is quietly too small.
    const h = makeHarness();
    const { svc, prisma } = h;
    await svc.health(COMPANY);

    expect(h.rawSpies.shipment.groupBy).toHaveBeenCalled();
    expect(h.bareOps).toEqual([]);
    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('validates the references and creates in the SAME context', async () => {
    // The insert decides which tenant this shipment belongs to, and the checks
    // before it decide whether another tenant's waybill or driver may be
    // attached to it. One boundary for the decision and the record of it.
    const h = makeHarness();
    const { svc, prisma } = h;
    seedWaybill(h, 'wb-1', COMPANY);

    await svc.create(COMPANY, { waybillId: 'wb-1' });

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(h.rawSpies.shipment.create).toHaveBeenCalled();
    expect(h.bareOps).toEqual([]);
  });

  it('stamps the created shipment with the tenant the context was opened for', async () => {
    const h = makeHarness();
    const { svc } = h;

    await svc.create(COMPANY, { status: 'PENDING' });

    expect(h.rawSpies.shipment.create.mock.calls[0][0].data.companyId).toBe(COMPANY);
  });

  it('takes the ownership check and the write in the SAME context', async () => {
    // The update targets `id` alone, so it is safe only because of the context
    // it runs in — not because of anything in its own WHERE clause.
    const h = makeHarness();
    const { svc, prisma } = h;
    seed(h);

    await svc.update('sh-1', COMPANY, { status: 'IN_TRANSIT' });

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(h.rawSpies.shipment.update).toHaveBeenCalled();
    expect(h.bareOps).toEqual([]);
  });

  it('emits the socket event only after the write is committed', async () => {
    // A socket event describing a write that could still roll back would tell
    // the dashboard about a change that never happened.
    const h = makeHarness();
    const { svc, prisma, gateway } = h;
    seed(h);
    let committedWhenEmitted = false;
    prisma.withTenant.mockImplementation(async (companyId: string, fn: any) => {
      const out = await fn(h.txClient);
      committedWhenEmitted = true;
      return out;
    });

    await svc.update('sh-1', COMPANY, { status: 'IN_TRANSIT' });

    expect(gateway.emitShipmentUpdate).toHaveBeenCalled();
    expect(committedWhenEmitted).toBe(true);
  });

  it('scores risk and writes it back in ONE context', async () => {
    // A read-modify-write of a single row. Split, the update targets `id`
    // alone and is correct only because of what the read returned.
    const h = makeHarness();
    const { svc, prisma } = h;
    seedWaybill(h, 'wb-9', COMPANY);

    await svc.recalculateRisk(COMPANY, { waybillId: 'wb-9' });

    expect(prisma.__tenants).toEqual([COMPANY]);
    expect(h.rawSpies.waybill.update).toHaveBeenCalled();
    expect(h.bareOps).toEqual([]);
  });

  it('reads risk inside a tenant context', async () => {
    const h = makeHarness();
    const { svc, prisma } = h;
    seedWaybill(h, 'wb-3', COMPANY);
    await svc.getRisk('wb-3', COMPANY);
    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('never opens a context for another tenant', async () => {
    const h = makeHarness();
    const { svc, prisma } = h;
    seedWaybill(h, 'wb-1', COMPANY);
    seed(h, 'sh-1', COMPANY);

    await svc.findAll(COMPANY);
    await svc.findLive(COMPANY);
    await svc.health(COMPANY);
    await svc.findOne('sh-1', COMPANY);
    // A second LIVE shipment on wb-1 is refused now (one live per waybill), so
    // this create targets a waybill that has none.
    seedWaybill(h, 'wb-2', COMPANY);
    await svc.create(COMPANY, { waybillId: 'wb-2' });
    await svc.update('sh-1', COMPANY, { status: 'IN_TRANSIT' });
    await svc.getRisk('wb-1', COMPANY);

    expect(prisma.__tenants.length).toBeGreaterThan(0);
    expect(prisma.__tenants.every((t: string) => t === COMPANY)).toBe(true);
    expect(prisma.__tenants).not.toContain(VICTIM);
  });

  it('refuses an empty tenant instead of matching every company', async () => {
    // The dangerous failure is a blank companyId that widens a query rather
    // than failing it.
    const h = makeHarness();
    const { svc } = h;
    await expect(svc.findAll('')).rejects.toThrow(/non-empty companyId/);
    await expect(svc.health('')).rejects.toThrow(/non-empty companyId/);
    await expect(svc.findOne('sh-1', '')).rejects.toThrow(/non-empty companyId/);
  });
});
