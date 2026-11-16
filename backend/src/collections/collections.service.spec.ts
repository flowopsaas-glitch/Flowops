import { BadRequestException, ConflictException } from '@nestjs/common';
import { CollectionStatus } from '@prisma/client';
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
  const tx = {
    collection: {
      updateMany: collectionUpdateMany,
      create: collectionCreate,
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
  const compliance = { evaluate: jest.fn().mockResolvedValue({ compliant: true, blockers: [] }), filterDispatchable: jest.fn() };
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
    expect(push.notifyDriver).toHaveBeenCalledWith('driver-1');
    // The whole custody change now runs inside a tenant transaction, so the write is
    // covered by RLS as well as by the explicit companyId filter.
    expect(prisma.withTenant).toHaveBeenCalledWith('company-1', expect.any(Function));
    expect(lastTenantContext).toBe('company-1');
  });

  it('refuses to confirm a cancelled collection before entering a transaction', async () => {
    const { service, prisma } = makeHarness(CollectionStatus.CANCELLED);
    await expect(service.confirmCollected('collection-1', 'company-1', {})).rejects.toThrow(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('claims only eligible source states and creates the waybill in the same transaction', async () => {
    const { service, prisma, tx } = makeHarness(CollectionStatus.PENDING);
    const result = await service.confirmCollected('collection-1', 'company-1', {});
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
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
    tx.collection.updateMany.mockResolvedValue({ count: 0 });
    tx.collection.findFirst.mockResolvedValue({ status: CollectionStatus.CANCELLED });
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
