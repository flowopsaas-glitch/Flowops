import { BadRequestException, ConflictException } from '@nestjs/common';
import { CollectionStatus, Prisma } from '@prisma/client';
import { CollectionsService } from './collections.service';

let lastTenantContext: string | null = null;

function makeHarness(status: CollectionStatus = CollectionStatus.PENDING) {
  const collection: any = {
    id: 'collection-1',
    companyId: 'company-1',
    status,
    clientName: 'Test Client',
    clientPhone: '+27123456789',
    clientEmail: null,
    pickupAddress: 'Johannesburg',
    notes: null,
    driverId: status === CollectionStatus.ASSIGNED ? 'driver-1' : null,
    driver: null,
  };
  // The tenant transaction client and the outer client share the SAME updateMany mock, so
  // an assertion about "the write happened" holds whichever client performed it. They are
  // deliberately NOT shared for findFirst: the collect flow overrides tx.collection.findFirst
  // per-test to simulate a lost compare-and-set, and that must not leak into findOne().
  const collectionUpdateMany = jest.fn(async () => ({ count: 1 }));
  lastTenantContext = null;
  const collectionCreate = jest.fn(async ({ data }: any) => ({ id: 'collection-new', ...data }));
  // List and insights read through the transaction client, and the double only
  // ever modelled the write paths — so neither had run in a test before.
  const collectionFindMany = jest.fn(async (): Promise<any> => [collection]);
  const collectionGroupBy = jest.fn(async ({ by }: any = {}) =>
    by?.[0] ? [{ [by[0]]: collection[by[0]], _count: { _all: 1 } }] : [],
  );
  const tx = {
    collection: {
      updateMany: collectionUpdateMany,
      create: collectionCreate,
      findMany: collectionFindMany,
      groupBy: collectionGroupBy,
      // Default to the harness collection so tenant-transaction reads behave like the
      // outer client. The lost-compare-and-set test overrides this per-test.
      findFirst: jest.fn(async (): Promise<any> => collection),
    },
    waybill: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 'waybill-1', trackingNumber: 'FO-TEST', status: 'COLLECTED' }),
    },
    shipment: { create: jest.fn().mockResolvedValue({ id: 'shipment-1' }) },
    trackingEvent: { create: jest.fn().mockResolvedValue({ id: 'event-1' }) },
  };
  const prisma = {
    collection: {
      findFirst: jest.fn(async () => collection),
      updateMany: collectionUpdateMany,
      create: collectionCreate,
    },
    driver: {
      findFirst: jest.fn().mockResolvedValue({ id: 'driver-1', companyId: 'company-1' }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    company: { findUnique: jest.fn().mockResolvedValue({ country: 'ZA' }) },
    waybill: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async (callback: (client: any) => unknown) => callback(tx)),
    // Mirrors PrismaService.withTenant: sets app.company_id, then hands the callback a client.
    withTenant: jest.fn(async (companyId: string, callback: (client: any) => unknown) => {
      // Mirrors PrismaService, which refuses to run at all rather than set no
      // tenant. A double that accepts '' silently matches every company, so a
      // "tenant-scoped" path can be tested green while establishing nothing.
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      lastTenantContext = companyId;
      return callback(tx);
    }),
  };
  // findOne() and assignDriver() reach these through the transaction client too.
  (tx as any).driver = prisma.driver;
  (tx as any).company = prisma.company;
  // Returns a value with the shape the service reads: an address with no
  // coordinates goes down the geocode path, which needs `.point` either way.
  const geo = {
    smartResolve: jest.fn(async () => ({ point: null, canonical: null, confidence: 0 })),
    geocode: jest.fn(async () => null),
  };
  const notifications = { notifyCollectionScheduled: jest.fn() };
  const push = { notifyDriver: jest.fn() };
  // filterDispatchable returns rows wrapped as `{ snapshot }`, which is what
  // the real compliance service hands back. As a bare jest.fn() it returned
  // undefined, so autoSuggest had never actually run end to end in a test.
  const compliance = {
    evaluate: jest.fn().mockResolvedValue({ compliant: true, blockers: [] }),
    filterDispatchable: jest.fn((rows: any[]) => rows.map((r) => ({ snapshot: r }))),
  };
  const service = new CollectionsService(prisma as any, geo as any, notifications as any, push as any, compliance as any);
  return { service, prisma, tx, collection, geo, notifications, push, compliance, collectionCreate };
}

describe('CollectionsService state integrity', () => {
  it('does not reopen a cancelled collection', async () => {
    const { service, prisma } = makeHarness(CollectionStatus.CANCELLED);
    await expect(service.update('collection-1', 'company-1', { status: CollectionStatus.PENDING }))
      .rejects.toThrow(BadRequestException);
    expect(prisma.collection.updateMany).not.toHaveBeenCalled();
  });

  it('does not allow the generic update route to mark a collection collected', async () => {
    const { service, prisma } = makeHarness(CollectionStatus.PENDING);
    await expect(service.update('collection-1', 'company-1', { status: CollectionStatus.COLLECTED }))
      .rejects.toThrow(BadRequestException);
    expect(prisma.collection.updateMany).not.toHaveBeenCalled();
  });

  it('does not reopen a failed collection; create a new collection for a new attempt', async () => {
    const { service, prisma } = makeHarness(CollectionStatus.FAILED);
    await expect(service.update('collection-1', 'company-1', { status: CollectionStatus.PENDING }))
      .rejects.toThrow(BadRequestException);
    expect(prisma.collection.updateMany).not.toHaveBeenCalled();
  });

  it('cancels with a status compare-and-set and releases assigned custody', async () => {
    const { service, prisma } = makeHarness(CollectionStatus.ASSIGNED);
    await service.cancel('collection-1', 'company-1');
    expect(prisma.collection.updateMany).toHaveBeenCalledWith({
      where: { id: 'collection-1', companyId: 'company-1', status: CollectionStatus.ASSIGNED, driverId: 'driver-1' },
      data: { status: CollectionStatus.CANCELLED, driverId: null },
    });
  });

  it('assigns only a driver from the collection tenant with an eligible-state CAS', async () => {
    const { service, prisma, push } = makeHarness(CollectionStatus.PENDING);
    await service.assignDriver('collection-1', 'company-1', 'driver-1');
    expect(prisma.driver.findFirst).toHaveBeenCalledWith({ where: { id: 'driver-1', companyId: 'company-1' } });
    expect(prisma.collection.updateMany).toHaveBeenCalledWith({
      where: {
        id: 'collection-1',
        companyId: 'company-1',
        driverId: null,
        status: { in: [CollectionStatus.PENDING, CollectionStatus.ASSIGNED] },
      },
      data: { driverId: 'driver-1', status: CollectionStatus.ASSIGNED },
    });
    expect(push.notifyDriver).toHaveBeenCalledWith('driver-1', 'company-1');
    // The whole custody change now runs inside a tenant transaction, so the write is
    // covered by RLS as well as by the explicit companyId filter.
    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));
    expect(lastTenantContext).toBe('company-1');
  });

  it('refuses to confirm a cancelled collection without writing anything', async () => {
    // A context IS opened now: the ownership read has to happen before the
    // status is known, and it belongs in the same boundary as the writes. What
    // must hold is that a rejected confirmation claims nothing and creates
    // nothing — a write is the part that cannot be taken back.
    const { service, tx } = makeHarness(CollectionStatus.CANCELLED);
    await expect(service.confirmCollected('collection-1', 'company-1', {})).rejects.toThrow(BadRequestException);
    expect(tx.collection.updateMany).not.toHaveBeenCalled();
    expect(tx.waybill.create).not.toHaveBeenCalled();
    expect(tx.trackingEvent.create).not.toHaveBeenCalled();
  });

  it('claims only eligible source states and creates the waybill in the same transaction', async () => {
    const { service, prisma, tx } = makeHarness(CollectionStatus.PENDING);
    const result = await service.confirmCollected('collection-1', 'company-1', {});
    // The claim, the waybill and the custody record must all land in ONE
    // tenant transaction. Asserted on the tenant boundary rather than on
    // `$transaction`: withTenant IS the transaction now, so a test pinned to
    // the old call would pass against code that opens no tenant at all.
    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));
    expect(tx.collection.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: 'collection-1',
        companyId: 'company-1',
        driverId: null,
        status: { in: [CollectionStatus.PENDING, CollectionStatus.ASSIGNED, CollectionStatus.IN_PROGRESS] },
      },
    }));
    expect(tx.waybill.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ sourceCollectionId: 'collection-1', companyId: 'company-1' }),
    }));
    expect(result).toMatchObject({ success: true, awaitingDepotReceive: true });
  });

  it('returns a conflict if a compare-and-set loses to cancellation rather than claiming a replay', async () => {
    const { service, tx } = makeHarness(CollectionStatus.PENDING);
    // findOne and the post-loss re-read now share one mock, since the read
    // runs inside the same context as the writes. Sequence them: confirmable
    // on the way in, cancelled on the way out.
    tx.collection.findFirst
      .mockResolvedValueOnce({ id: 'collection-1', companyId: 'company-1', status: CollectionStatus.PENDING, driverId: null })
      .mockResolvedValueOnce({ status: CollectionStatus.CANCELLED });
    tx.collection.updateMany.mockResolvedValue({ count: 0 });
    tx.waybill.findFirst.mockResolvedValue(null);

    await expect(service.confirmCollected('collection-1', 'company-1', {})).rejects.toThrow(ConflictException);
  });
});

/**
 * Creating a collection — the write that decides row ownership.
 *
 * `create` was invisible to tenant-scope-audit until the scanner learned the
 * operation, so the insert that stamps companyId onto a collection had never
 * been examined. It is the highest-value write in the module to scope: unlike
 * an update, nothing has read the row first, so the application filter and the
 * row's tenant are the same unverified value.
 */
describe('CollectionsService — creating a collection', () => {
  const dto = {
    clientName: 'Thabo Mokoena',
    clientPhone: '0820000000',
    pickupAddress: '12 Main Road, Johannesburg',
  };

  it('writes the collection inside a tenant context', async () => {
    const { service, prisma } = makeHarness();
    await service.create('company-1', dto);

    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));
    expect(lastTenantContext).toBe('company-1');
  });

  it('stamps the row with the tenant the context was opened for', async () => {
    // Scoping and the column are not the same thing, and neither is optional:
    // RLS checks the row against the session, so a row carrying the wrong
    // companyId is rejected rather than merely unfiltered.
    const { service, collectionCreate } = makeHarness();
    await service.create('company-1', dto);

    expect(collectionCreate.mock.calls[0][0].data.companyId).toBe('company-1');
  });

  it('still refuses an incomplete collection before opening a transaction', async () => {
    // Validation order: a rejected payload must not cost a connection.
    const { service, prisma } = makeHarness();

    await expect(service.create('company-1', { clientName: 'No address' })).rejects.toThrow(
      BadRequestException,
    );
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });
});

/**
 * Every read and write enters the tenant.
 *
 * These already filtered on companyId, so scoping does not change a row any
 * behavioural test can see — RLS only ever subtracts. What it changes is
 * whether the database objects when the filter is edited away.
 */
describe('CollectionsService — tenant context on every operation', () => {
  it('lists inside a tenant context', async () => {
    const { service, prisma } = makeHarness();
    await service.findAll('company-1');
    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));
  });

  it('reads one collection inside a tenant context when called standalone', async () => {
    // findOne takes an optional client. Called on its own it must open its own
    // context rather than reading outside one — it is a public read path.
    const { service, prisma } = makeHarness();
    await service.findOne('collection-1', 'company-1');

    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));
    expect(lastTenantContext).toBe('company-1');
  });

  it('reads one collection through the caller’s client when handed one', async () => {
    // Handed a client, it must join that context rather than opening a second
    // transaction inside the caller's.
    const { service, prisma, tx } = makeHarness();
    // The harness's client is a hand-built mock; the service's parameter is
    // Prisma's real transaction client. The double is what the production
    // code is handed at runtime, so the cast is the test's, not the code's.
    await service.findOne('collection-1', 'company-1', tx as unknown as Prisma.TransactionClient);

    expect(prisma.withTenant).not.toHaveBeenCalled();
    expect(tx.collection.findFirst).toHaveBeenCalled();
  });

  it('assembles the whole insights view in ONE context', async () => {
    // Three reads, one dispatch-desk answer.
    const { service, prisma } = makeHarness();
    await service.insights('company-1');

    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));
  });

  it('suggests drivers inside a tenant context', async () => {
    const { service, prisma } = makeHarness();
    await service.autoSuggest('collection-1', 'company-1');
    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));
  });

  it('confirms a collection in ONE context, from the read to the custody record', async () => {
    // The claim decides from a row read in the same boundary the writes are
    // made under. Two contexts would each be correct and would still leave the
    // write justified by a read taken outside its boundary.
    const { service, prisma, tx } = makeHarness(CollectionStatus.PENDING);
    await service.confirmCollected('collection-1', 'company-1', {});

    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(tx.collection.updateMany).toHaveBeenCalled();
    expect(tx.waybill.create).toHaveBeenCalled();
  });

  it('passes tx into compliance.evaluate when recording custody for an assigned driver', async () => {
    const { service, prisma, tx, compliance } = makeHarness(CollectionStatus.ASSIGNED);
    await service.confirmCollected('collection-1', 'company-1', {});

    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(compliance.evaluate).toHaveBeenCalledWith('driver-1', 'company-1', {}, tx);
  });

  it('never opens a context for another tenant', async () => {
    const { service, prisma } = makeHarness();
    await service.findAll('company-1');
    await service.findOne('collection-1', 'company-1');
    await service.insights('company-1');
    await service.autoSuggest('collection-1', 'company-1');

    expect(prisma.withTenant.mock.calls.length).toBeGreaterThan(0);
    for (const call of prisma.withTenant.mock.calls) expect(call[0]).toBe('company-1');
  });

  it('refuses an empty tenant instead of matching every company', async () => {
    const { service } = makeHarness();
    await expect(service.findAll('')).rejects.toThrow();
    await expect(service.findOne('collection-1', '')).rejects.toThrow();
    await expect(service.insights('')).rejects.toThrow();
  });
});

describe('CollectionsService — the two paths that had no test at all', () => {
  it('updates in TWO contexts: the guard read, then the write that re-reads', async () => {
    // `update` had no test. It opens one context for the ownership read and a
    // second for the write; asserting "at least one" cannot tell the two apart,
    // so the write could lose its boundary without a single assertion noticing.
    const { service, prisma, tx } = makeHarness(CollectionStatus.PENDING);
    await service.update('collection-1', 'company-1', { notes: 'gate code 4410' });

    expect(prisma.withTenant).toHaveBeenCalledTimes(2);
    for (const call of prisma.withTenant.mock.calls) expect(call[0]).toBe('company-1');

    // The compare-and-set on the status the guard saw — not a shared snapshot —
    // is what stops a concurrent edit from being clobbered.
    expect(tx.collection.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'collection-1', companyId: 'company-1', status: CollectionStatus.PENDING },
    }));
  });

  it('releases a driver inside ONE context, from the read through the re-read', async () => {
    // releaseDriver had no test at all, so the single tenant boundary it opens
    // was removable without anything failing.
    const { service, prisma, tx } = makeHarness(CollectionStatus.ASSIGNED);
    await service.releaseDriver('collection-1', 'company-1');

    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));

    // Scoped, and pinned to the driver and status the read saw: another
    // tenant's collection cannot be released here, and neither can one whose
    // assignment changed underneath this call.
    expect(tx.collection.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: 'collection-1',
        companyId: 'company-1',
        driverId: 'driver-1',
        status: CollectionStatus.ASSIGNED,
      },
      data: { driverId: null, status: CollectionStatus.PENDING },
    }));
    // Guard read and re-read both joined this context rather than opening more.
    expect(tx.collection.findFirst).toHaveBeenCalledTimes(2);
  });

  it('refuses to release a collection that is not assigned', async () => {
    const { service, tx } = makeHarness(CollectionStatus.PENDING);
    await expect(service.releaseDriver('collection-1', 'company-1')).rejects.toThrow(BadRequestException);
    expect(tx.collection.updateMany).not.toHaveBeenCalled();
  });
});
