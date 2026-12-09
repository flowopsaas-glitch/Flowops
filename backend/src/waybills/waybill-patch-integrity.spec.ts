import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { WaybillsService } from './waybills.service';
import { fakeWaybillLock } from '../testing/where-matcher';

/**
 * Two separate defects in PATCH /waybills/:id, both found in the same block of
 * code and both the kind that only shows up under conditions you cannot
 * reproduce on a laptop.
 *
 * 1. MASS ASSIGNMENT. The controller takes `@Body() body: any`. With no DTO
 *    class there is no metatype, so the global ValidationPipe — even with
 *    `whitelist: true` — has nothing to whitelist against and passes the raw
 *    JSON straight through. The service then spread it into the Prisma
 *    update. findOne() scoped the LOOKUP to the tenant but the WRITE was
 *    `where: { id }` with an unfiltered data spread, so a tenant could set
 *    `companyId` and move their waybill into another company, or set
 *    `codCollected: true` to forge a cash collection, or set `customerRating`
 *    to file a rating the customer never gave.
 *
 * 2. LOST STATUS UPDATE. guardTransition proves a jump is legal from the
 *    status we READ. It says nothing about whether that status is still
 *    current. A warehouse scan and a driver-app delivery landing on the same
 *    parcel at the same moment would both pass; the later write wins, the
 *    customer is notified twice, and the linked Shipment is synced to
 *    whichever status happened to arrive last.
 *
 * Tests are written so they FAIL against the old implementation. A mass-
 * assignment test that only asserts the happy path would pass either way.
 */

const waybillRow = (over: Record<string, any> = {}) => ({
  id: 'wb-1',
  companyId: 'co-1',
  trackingNumber: 'FO26000001',
  status: 'PENDING',
  attemptCount: 0,
  senderName: 'Sender Co',
  recipientName: 'Acme Holdings',
  ratingToken: null,
  ratingRequestedAt: null,
  customerRating: null,
  codCollected: false,
  codCollectedAmount: null,
  weight: null,
  dimensions: null,
  description: null,
  shipments: [],
  inboxItem: null,
  ...over,
});

/**
 * Harness that records the ACTUAL Prisma arguments rather than just the
 * outcome — the mass-assignment bug lives in what gets written, not in what
 * gets returned.
 */
/** Matches a shipment row against a Prisma where clause for the fields the custody code uses. */
function shipmentMatches(row: Record<string, any>, where: Record<string, any> = {}): boolean {
  if (where.id !== undefined) {
    if (typeof where.id === 'string' ? row.id !== where.id : (where.id.not !== undefined && row.id === where.id.not)) return false;
  }
  if (where.waybillId !== undefined && row.waybillId !== where.waybillId) return false;
  if (where.driverId !== undefined && row.driverId !== where.driverId) return false;
  if (where.companyId !== undefined && row.companyId !== where.companyId) return false;
  if (where.status !== undefined) {
    const ok = typeof where.status === 'string' ? row.status === where.status : (where.status.in ?? []).includes(row.status);
    if (!ok) return false;
  }
  return true;
}

/** Applies a Prisma-style write: a plain value sets the field, `{ increment }` adds to it. */
function applyWrite(row: Record<string, any>, data: Record<string, any>) {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === 'object' && 'increment' in value) row[key] = (row[key] ?? 0) + value.increment;
    else row[key] = value;
  }
}

/**
 * A stateful store: `shipments` is every trip of the parcel, so a test can replace the holder
 * between two steps of the same call. `shipment` is the first of them, kept for the older tests.
 */
function makeHarness(row: Record<string, any> = {}, shipment: Record<string, any> | null = null) {
  const shipments: Record<string, any>[] = shipment ? [shipment] : [];
  const db: { waybill: Record<string, any>; shipment: Record<string, any> | null; shipments: Record<string, any>[] } = {
    waybill: waybillRow(row),
    shipment,
    shipments,
  };
  const writes: any[] = [];
  const notifications: any[] = [];
  const audits: any[] = [];

  const prisma: any = {
    // The FOR UPDATE lock the reattempt path takes before its custody check.
    $queryRaw: fakeWaybillLock(() => [db.waybill]),
    driver: {
      // The driver record a user is linked to: user-1 is drv-1, user-2 is drv-2.
      findFirst: jest.fn(async ({ where }: any) => {
        const id = where.userId === 'user-1' ? 'drv-1' : where.userId === 'user-2' ? 'drv-2' : null;
        return id ? { id } : null;
      }),
    },
    waybill: {
      findMany: jest.fn(async ({ where }: any) => {
        const inList = (where.id?.in ?? []).includes(db.waybill.id);
        const statusOk = (where.status?.in ?? []).includes(db.waybill.status);
        return inList && statusOk ? [{ ...db.waybill, shipments: undefined }] : [];
      }),
      findFirst: jest.fn(async ({ where }: any) => {
        // By id (update, findOne) or by tracking number (batch scan).
        const keyOk = where.id !== undefined
          ? db.waybill.id === where.id
          : where.trackingNumber === db.waybill.trackingNumber;
        const tenantOk = where.companyId === undefined || db.waybill.companyId === where.companyId;
        // Carries the shipments, as the findOne include does, so findOne names the live trip.
        return keyOk && tenantOk ? { ...db.waybill, shipments: db.shipments.map((s) => ({ ...s })) } : null;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        writes.push({ kind: 'update', where, data });
        Object.assign(db.waybill, data);
        return { ...db.waybill };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const idOk = db.waybill.id === where.id;
        const tenantOk =
          where.companyId === undefined || db.waybill.companyId === where.companyId;
        const statusOk = where.status === undefined || db.waybill.status === where.status;
        const tokenOk = where.ratingToken === undefined || db.waybill.ratingToken === where.ratingToken;
        // The failure version the caller read. A claim that does not pin it is the defect under test.
        const countOk = where.attemptCount === undefined || db.waybill.attemptCount === where.attemptCount;
        if (!idOk || !tenantOk || !statusOk || !tokenOk || !countOk) {
          writes.push({ kind: 'updateMany', where, data, count: 0 });
          return { count: 0 };
        }
        applyWrite(db.waybill, data);
        writes.push({ kind: 'updateMany', where, data, count: 1 });
        return { count: 1 };
      }),
    },
    shipment: {
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hits = db.shipments.filter((s) => shipmentMatches(s, where));
        for (const s of hits) applyWrite(s, data);
        if (hits.length > 0) writes.push({ kind: 'shipment.updateMany', where, data, count: hits.length });
        return { count: hits.length };
      }),
      // The live shipment the custody check reads. Honours id (equal or not), waybillId and status (equal or in).
      findFirst: jest.fn(async ({ where }: any) => {
        const hit = db.shipments.find((s) => shipmentMatches(s, where));
        return hit ? { ...hit } : null;
      }),
      findMany: jest.fn(async ({ where }: any) => db.shipments.filter((s) => shipmentMatches(s, where)).map((s) => ({ ...s }))),
    },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
    // RLS context wrapper. The real one opens a transaction and sets
    // app.company_id; for these tests it just hands back the same client.
    withTenant: jest.fn(async (_companyId: string, fn: any) => fn(prisma)),
  };

  const svc = Object.create(WaybillsService.prototype) as WaybillsService;
  Object.assign(svc as any, {
    prisma,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    notifications: { notifyWaybillStatus: jest.fn(async (w: any) => { notifications.push(w); }) },
    ecommerce: { pushStatusToShopify: jest.fn(async () => undefined) },
    audit: { record: jest.fn(async (a: any) => { audits.push(a); }) },
  });

  return { svc, db, writes, notifications, audits };
}

describe('WaybillsService.update — tenant integrity', () => {
  it('refuses to let a caller move the waybill to another company', async () => {
    const { svc, db, writes } = makeHarness();

    await svc.update('wb-1', 'co-1', { companyId: 'co-2' });

    for (const w of writes) {
      expect(w.data.companyId).toBeUndefined();
    }
    expect(db.waybill.companyId).toBe('co-1');
  });

  it('refuses to let a caller forge a cash collection', async () => {
    const { svc, db, writes } = makeHarness({ status: 'DELIVERED' });

    await svc.update('wb-1', 'co-1', { codCollected: true, codCollectedAmount: 5000 });

    for (const w of writes) {
      expect(w.data.codCollected).toBeUndefined();
      expect(w.data.codCollectedAmount).toBeUndefined();
    }
    expect(db.waybill.codCollected).toBe(false);
  });

  it('refuses to let a caller file a customer rating', async () => {
    const { svc, db, writes } = makeHarness({ status: 'DELIVERED' });

    await svc.update('wb-1', 'co-1', { customerRating: 5, customerRatingNote: 'Great service' });

    for (const w of writes) {
      expect(w.data.customerRating).toBeUndefined();
      expect(w.data.customerRatingNote).toBeUndefined();
    }
    expect(db.waybill.customerRating).toBeNull();
  });

  it('refuses to let a caller set the rating token or identity fields', async () => {
    const { svc, db, writes } = makeHarness();

    await svc.update('wb-1', 'co-1', { ratingToken: 'forged', id: 'other-id', createdAt: new Date(0) });

    for (const w of writes) {
      expect(w.data.ratingToken).toBeUndefined();
      expect(w.data.id).toBeUndefined();
      expect(w.data.createdAt).toBeUndefined();
    }
    expect(db.waybill.ratingToken).toBeNull();
    expect(db.waybill.id).toBe('wb-1');
  });

  it('still applies the fields a caller is allowed to edit', async () => {
    const { svc, db } = makeHarness();

    await svc.update('wb-1', 'co-1', { recipientName: 'New Receiver', weight: 12.5 });

    expect(db.waybill.recipientName).toBe('New Receiver');
    expect(db.waybill.weight).toBe(12.5);
  });

  it('scopes a non-status edit to the tenant', async () => {
    const { svc, writes } = makeHarness();
    await svc.update('wb-1', 'co-1', { recipientName: 'X' });
    const tenantScoped = writes.every((w) => w.where.companyId === 'co-1');
    expect(tenantScoped).toBe(true);
  });
});

describe('WaybillsService.update — lost update', () => {
  it('lets a legal transition through and notifies once', async () => {
    const { svc, db, notifications } = makeHarness();

    await svc.update('wb-1', 'co-1', { status: 'IN_TRANSIT' });

    expect(db.waybill.status).toBe('IN_TRANSIT');
    expect(notifications).toHaveLength(1);
  });

  it('refuses when the parcel moved after we read it', async () => {
    // THE RACE. This call read PENDING and validated PENDING -> IN_TRANSIT.
    // Before it writes, a driver app delivers the parcel.
    const { svc, db, notifications } = makeHarness();

    const p = svc.update('wb-1', 'co-1', { status: 'IN_TRANSIT' });
    db.waybill.status = 'DELIVERED'; // the competing write

    await expect(p).rejects.toBeInstanceOf(ConflictException);

    // The delivery stands; we did not drag it back to IN_TRANSIT.
    expect(db.waybill.status).toBe('DELIVERED');
    // And the customer was not told their parcel is in transit after delivery.
    expect(notifications).toHaveLength(0);
  });

  it('pins the status it validated against in the WHERE clause', async () => {
    const { svc, writes } = makeHarness();
    await svc.update('wb-1', 'co-1', { status: 'IN_TRANSIT' });
    const claim = writes.find((w) => w.kind === 'updateMany' && w.where.status);
    expect(claim).toBeDefined();
    expect(claim!.where.status).toBe('PENDING');
  });
});

describe('WaybillsService.requestRating — one token, one message', () => {
  function makeRatingHarness(row: Record<string, any> = {}) {
    const base = makeHarness({ status: 'DELIVERED', ...row });
    const sent: any[] = [];
    (base.svc as any).notifications.sendRatingRequest = jest.fn(async (w: any) => {
      sent.push(w);
    });
    return { ...base, sent };
  }

  it('sends one rating request', async () => {
    const { svc, db, sent } = makeRatingHarness();
    const res: any = await svc.requestRating('wb-1', 'co-1');
    expect(res.success).toBe(true);
    expect(sent).toHaveLength(1);
    expect(db.waybill.ratingToken).toBeTruthy();
  });

  it('does not send a second SMS when the request is retried', async () => {
    const { svc, sent } = makeRatingHarness();
    await svc.requestRating('wb-1', 'co-1');
    const res: any = await svc.requestRating('wb-1', 'co-1');
    expect(sent).toHaveLength(1);
    expect(res.alreadyRequested).toBe(true);
  });

  it('loses the race when a concurrent request already minted the token', async () => {
    const { svc, db, sent } = makeRatingHarness();
    const p = svc.requestRating('wb-1', 'co-1');
    // The harness seeds `ratingToken: null`, so the inferred literal type was
    // `null`. This line is the whole point of the test — a competing request
    // minted a token — so the column needs its real type.
    (db.waybill as { ratingToken: string | null }).ratingToken = 'someone-elses-token';
    const res: any = await p;
    // Exactly one message, and we hand back the token that actually exists.
    expect(sent).toHaveLength(0);
    expect(res.token).toBe('someone-elses-token');
  });
});

describe('WaybillsService — a reattempt needs a driver holding the parcel', () => {
  const holder = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'PENDING' };

  it('PATCH to OUT_FOR_DELIVERY from FAILED_DELIVERY is refused with no live shipment, and writes nothing', async () => {
    const { svc, db, writes } = makeHarness({ status: 'FAILED_DELIVERY' }, null);

    await expect(svc.update('wb-1', 'co-1', { status: 'OUT_FOR_DELIVERY' })).rejects.toBeInstanceOf(ConflictException);

    expect(db.waybill.status).toBe('FAILED_DELIVERY');
    expect(writes.filter((w) => w.data?.status === 'OUT_FOR_DELIVERY')).toHaveLength(0);
  });

  it('PATCH to OUT_FOR_DELIVERY from FAILED_DELIVERY goes through when a driver holds the parcel', async () => {
    const { svc, db } = makeHarness({ status: 'FAILED_DELIVERY' }, { ...holder });

    await svc.update('wb-1', 'co-1', { status: 'OUT_FOR_DELIVERY' });

    expect(db.waybill.status).toBe('OUT_FOR_DELIVERY');
  });

  it('batch scan to OUT_FOR_DELIVERY refuses a failed parcel with no holder, reports it, and changes nothing', async () => {
    const { svc, db, audits } = makeHarness({ status: 'FAILED_DELIVERY' }, null);

    const out = await svc.batchScan('co-1', ['FO26000001'], 'OUT_FOR_DELIVERY');

    expect(out.results).toEqual([
      expect.objectContaining({ trackingNumber: 'FO26000001', result: 'refused', reason: expect.stringMatching(/driver/i) }),
    ]);
    expect(out).toMatchObject({ updated: 0, refused: 1 });
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
    expect(audits.map((a: any) => a.action)).toContain('waybill.custody_refused');
    // Tenant attribution: the audit query derives the tenant from metadata.companyId.
    expect(audits.find((a: any) => a.action === 'waybill.custody_refused').metadata.companyId).toBe('co-1');
  });

  it('batch scan to FAILED_DELIVERY closes the LIVE shipment with the waybill, as PATCH does', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY' }, { ...holder, status: 'IN_TRANSIT' });

    const out = await svc.batchScan('co-1', ['FO26000001'], 'FAILED_DELIVERY');

    expect(out).toMatchObject({ updated: 1, refused: 0 });
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
    // The failed trip is history. Left IN_TRANSIT it would block the next reattempt.
    expect(db.shipment!.status).toBe('FAILED');
  });

  it('a refused parcel does not stop the batch: parcels after it are still processed and reported', async () => {
    // FO-MISSING is not in the harness, so it is reported as notFound. Reaching it
    // proves the loop continued past the refusal instead of throwing.
    const { svc, db } = makeHarness({ status: 'FAILED_DELIVERY' }, null);

    const out = await svc.batchScan('co-1', ['FO26000001', 'FO-MISSING'], 'OUT_FOR_DELIVERY');

    expect(out.results.map((r: any) => r.result)).toEqual(['refused', 'notFound']);
    expect(out).toMatchObject({ refused: 1, notFound: 1, updated: 0 });
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
  });

  it('batch scan to OUT_FOR_DELIVERY goes through when a driver holds the parcel', async () => {
    const { svc, db } = makeHarness({ status: 'FAILED_DELIVERY' }, { ...holder });

    const out = await svc.batchScan('co-1', ['FO26000001'], 'OUT_FOR_DELIVERY');

    expect(out.updated).toBe(1);
    expect(db.waybill.status).toBe('OUT_FOR_DELIVERY');
  });
});

/**
 * Runs `mutate` once, right after the call's first tenant read and before its write. That is
 * where a competing request lands in production: after the state was observed, before the claim.
 */
function interleaveAfterFirstRead(svc: WaybillsService, mutate: () => void) {
  const prisma = (svc as any).prisma;
  const real = prisma.withTenant;
  let fired = false;
  prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
    const out = await real(companyId, fn);
    if (!fired) {
      fired = true;
      mutate();
    }
    return out;
  });
}

describe('WaybillsService — a recorded failure is an attempt, on every path', () => {
  const trip = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT' };

  it('PATCH to FAILED_DELIVERY advances attemptCount in the same claim as the status', async () => {
    const { svc, db, writes } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 }, { ...trip });

    await svc.update('wb-1', 'co-1', { status: 'FAILED_DELIVERY' });

    expect(db.waybill).toMatchObject({ status: 'FAILED_DELIVERY', attemptCount: 1 });
    const claim = writes.find((w) => w.kind === 'updateMany' && w.data.status === 'FAILED_DELIVERY');
    expect(claim).toMatchObject({ count: 1, where: { attemptCount: 0, status: 'OUT_FOR_DELIVERY' } });
  });

  it('PATCH to FAILED_DELIVERY is refused when the failure count moved after it was read, and closes nothing', async () => {
    // The read saw failure count 0 on OUT_FOR_DELIVERY. Only the count moves: the same trip still
    // holds the parcel, so the claim's attemptCount predicate is the check that refuses.
    const { svc, db, writes } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 }, { ...trip });
    interleaveAfterFirstRead(svc, () => {
      db.waybill.attemptCount = 1;
    });

    await expect(svc.update('wb-1', 'co-1', { status: 'FAILED_DELIVERY' })).rejects.toBeInstanceOf(ConflictException);

    expect(db.waybill).toMatchObject({ status: 'OUT_FOR_DELIVERY', attemptCount: 1 });
    expect(db.shipments[0].status).toBe('IN_TRANSIT');
    expect(writes.filter((w) => w.kind === 'shipment.updateMany' && w.data.status === 'FAILED' && w.count === 1)).toHaveLength(0);
  });

  it('batch scan to FAILED_DELIVERY advances attemptCount and closes the trip it observed', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 }, { ...trip });

    const out = await svc.batchScan('co-1', ['FO26000001'], 'FAILED_DELIVERY');

    expect(out.results[0]).toMatchObject({ result: 'updated' });
    expect(db.waybill).toMatchObject({ status: 'FAILED_DELIVERY', attemptCount: 1 });
    expect(db.shipments[0].status).toBe('FAILED');
  });

  it('REGRESSION: a batch failure does not close a reattempt trip that replaced the one it observed (same status, same count)', async () => {
    // The scan read S1 on OUT_FOR_DELIVERY. Before its write, S1 failed and a reattempt opened S2.
    // Status and count match the read, so only the trip identity shows the change.
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 }, { ...trip });
    interleaveAfterFirstRead(svc, () => {
      db.shipments[0].status = 'FAILED';
      db.shipments.push({ id: 'shp-2', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'IN_TRANSIT' });
    });

    const out = await svc.batchScan('co-1', ['FO26000001'], 'FAILED_DELIVERY');

    expect(out.results[0]).toMatchObject({ result: 'conflict' });
    expect(db.shipments.find((s) => s.id === 'shp-2')!.status).toBe('IN_TRANSIT');
    expect(db.waybill).toMatchObject({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
  });

  it('batch scan to FAILED_DELIVERY is a conflict when the failure count moved after it was read, and closes nothing', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 }, { ...trip });
    interleaveAfterFirstRead(svc, () => {
      db.waybill.attemptCount = 1;
    });

    const out = await svc.batchScan('co-1', ['FO26000001'], 'FAILED_DELIVERY');

    expect(out.results[0]).toMatchObject({ result: 'conflict' });
    expect(db.shipments[0].status).toBe('IN_TRANSIT');
    expect(db.waybill).toMatchObject({ status: 'OUT_FOR_DELIVERY', attemptCount: 1 });
  });

  it('batch reattempt is a conflict when a trip appeared after the scan read the failed parcel', async () => {
    const { svc, db } = makeHarness({ status: 'FAILED_DELIVERY', attemptCount: 1 }, null);
    interleaveAfterFirstRead(svc, () => {
      db.shipments.push({ id: 'shp-9', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-9', status: 'IN_TRANSIT' });
    });

    const out = await svc.batchScan('co-1', ['FO26000001'], 'OUT_FOR_DELIVERY');

    expect(out.results[0]).toMatchObject({ result: 'conflict' });
    expect(db.waybill.status).toBe('FAILED_DELIVERY');
  });
});

describe('WaybillsService — a failure closes the trip it observed, under the lock', () => {
  const trip = { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT' };

  it('PATCH to FAILED_DELIVERY is a conflict when the live trip changed after it was read, and closes nothing', async () => {
    // The read saw S1 live. Before the write, S1 was closed by a shipment edit and a new trip S2 was
    // assigned. Status and count read the same, so only the trip identity shows the change.
    const { svc, db, writes } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 }, { ...trip });
    interleaveAfterFirstRead(svc, () => {
      db.shipments[0].status = 'FAILED';
      db.shipments.push({ id: 'shp-2', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'IN_TRANSIT' });
    });

    await expect(svc.update('wb-1', 'co-1', { status: 'FAILED_DELIVERY' })).rejects.toBeInstanceOf(ConflictException);

    expect(db.waybill).toMatchObject({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 });
    expect(db.shipments.find((s) => s.id === 'shp-2')!.status).toBe('IN_TRANSIT');
    expect(writes.filter((w) => w.kind === 'shipment.updateMany' && w.data.status === 'FAILED' && w.count === 1)).toHaveLength(0);
  });

  it('PATCH to FAILED_DELIVERY closes only the trip it observed, and nothing else', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY', attemptCount: 0 }, { ...trip });
    db.shipments.push({ id: 'shp-old', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-0', status: 'FAILED' });

    await svc.update('wb-1', 'co-1', { status: 'FAILED_DELIVERY' });

    expect(db.waybill).toMatchObject({ status: 'FAILED_DELIVERY', attemptCount: 1 });
    expect(db.shipments.find((s) => s.id === 'shp-1')!.status).toBe('FAILED');
    expect(db.shipments.find((s) => s.id === 'shp-old')!.status).toBe('FAILED');
  });

  it('batch scan is a conflict, not a custody refusal, when the parcel was cancelled after it was read', async () => {
    // A failed parcel with no holder is refused for a reattempt. Cancelled after the read, it is a
    // conflict: the operator cannot follow the refusal's advice (assign a driver) on a cancelled parcel.
    const { svc, db } = makeHarness({ status: 'FAILED_DELIVERY', attemptCount: 1 }, null);
    interleaveAfterFirstRead(svc, () => {
      db.waybill.status = 'CANCELLED';
    });

    const out = await svc.batchScan('co-1', ['FO26000001'], 'OUT_FOR_DELIVERY');

    expect(out.results[0]).toMatchObject({ result: 'conflict' });
    expect(db.waybill.status).toBe('CANCELLED');
  });

  it('a scan takes the waybill lock before it reads the row it decides on', async () => {
    const { svc } = makeHarness({ status: 'PENDING', attemptCount: 0 }, null);
    const prisma = (svc as any).prisma;

    await svc.batchScan('co-1', ['FO26000001'], 'COLLECTED');

    expect(prisma.$queryRaw).toHaveBeenCalled();
    // findFirst #0 finds the id by tracking number; #1 is the row read under the lock.
    expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.waybill.findFirst.mock.invocationCallOrder[1]);
  });

  it('a scan to a status that uses no trip does not read the shipments', async () => {
    const { svc, db } = makeHarness({ status: 'PENDING', attemptCount: 0 }, { ...trip });
    const prisma = (svc as any).prisma;

    const out = await svc.batchScan('co-1', ['FO26000001'], 'COLLECTED');

    expect(out.results[0]).toMatchObject({ result: 'updated' });
    expect(db.waybill.status).toBe('COLLECTED');
    expect(prisma.shipment.findMany).not.toHaveBeenCalled();
  });
});

describe('WaybillsService.findOne — the holder', () => {
  it('names the holder only when exactly one trip is LIVE; with two, no trip is offered for a proof', async () => {
    const { svc, db } = makeHarness(
      { status: 'OUT_FOR_DELIVERY' },
      { id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT' },
    );
    expect((await svc.findOne('wb-1', 'co-1')).currentShipmentId).toBe('shp-1');

    db.shipments.push({ id: 'shp-2', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'IN_TRANSIT' });
    expect((await svc.findOne('wb-1', 'co-1')).currentShipmentId).toBeNull();
  });
});

describe('WaybillsService.findOne — a driver is offered only the trip they hold', () => {
  const failedA = { id: 'shp-A', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'FAILED', createdAt: new Date(1000) };
  const liveB = { id: 'shp-B', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'IN_TRANSIT', createdAt: new Date(2000) };

  it('the driver whose failed trip was reattempted by another driver is not offered that trip for a proof', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY' }, { ...failedA });
    db.shipments.push({ ...liveB });

    expect((await svc.findOne('wb-1', 'co-1', { userId: 'user-1', role: 'DRIVER' })).currentShipmentId).toBeNull();
    expect((await svc.findOne('wb-1', 'co-1', { userId: 'user-2', role: 'DRIVER' })).currentShipmentId).toBe('shp-B');
    expect((await svc.findOne('wb-1', 'co-1', { userId: 'mgr', role: 'MANAGER' })).currentShipmentId).toBe('shp-B');
  });
});

describe('WaybillsService.findMyDeliveries — a driver\'s list shows only waybills on a trip they hold', () => {
  it('does not list a waybill through a failed trip the driver once held, after another driver took it on a new trip', async () => {
    const { svc, db } = makeHarness({ status: 'OUT_FOR_DELIVERY' }, {
      id: 'shp-A', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'FAILED', createdAt: new Date(1000),
    });
    db.shipments.push({ id: 'shp-B', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'IN_TRANSIT', createdAt: new Date(2000) });

    expect(await svc.findMyDeliveries('user-1', 'co-1')).toEqual([]);
    expect((await svc.findMyDeliveries('user-2', 'co-1')).map((w: any) => w.id)).toEqual(['wb-1']);
  });
});

describe('WaybillsService — a PATCH never writes a status it did not change, and a duplicate LIVE trip is refused', () => {
  it('repeating the status the parcel has does not restore it over a concurrent transition', async () => {
    const { svc, db, writes } = makeHarness({ status: 'FAILED_DELIVERY', attemptCount: 1 }, null);
    interleaveAfterFirstRead(svc, () => {
      db.waybill.status = 'OUT_FOR_DELIVERY';
    });

    await svc.update('wb-1', 'co-1', { status: 'FAILED_DELIVERY', description: 'Gate closed' });

    expect(db.waybill.status).toBe('OUT_FOR_DELIVERY');
    expect(writes.some((w) => w.kind === 'updateMany' && 'status' in w.data)).toBe(false);
  });

  it('a failed parcel with two LIVE trips is not sent out, with its own refusal, and nothing is written', async () => {
    const { svc, db, writes } = makeHarness({ status: 'FAILED_DELIVERY', attemptCount: 1 }, {
      id: 'shp-1', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-1', status: 'IN_TRANSIT', createdAt: new Date(1000),
    });
    db.shipments.push({ id: 'shp-2', waybillId: 'wb-1', companyId: 'co-1', driverId: 'drv-2', status: 'PENDING', createdAt: new Date(2000) });

    await expect(svc.update('wb-1', 'co-1', { status: 'OUT_FOR_DELIVERY' })).rejects.toThrow(/more than one live trip/);

    expect(db.waybill.status).toBe('FAILED_DELIVERY');
    expect(writes.filter((w) => w.data?.status === 'OUT_FOR_DELIVERY')).toHaveLength(0);
  });
});

describe('WaybillsService.findOne — the driver view', () => {
  it('names only the driver fields a waybill view needs, never the PIN hash or session', async () => {
    const { svc } = makeHarness({ status: 'PENDING' });
    await svc.findOne('wb-1', 'co-1');

    const args = (svc as any).prisma.waybill.findFirst.mock.calls[0][0];
    const select = args.include.shipments.include.driver.select;
    expect(Object.keys(select).sort()).toEqual(
      ['email', 'id', 'isActive', 'name', 'phone', 'status', 'vehicleReg', 'vehicleType'],
    );
    expect(select).not.toHaveProperty('driverPin');
    expect(select).not.toHaveProperty('activeSessionId');
  });
});
