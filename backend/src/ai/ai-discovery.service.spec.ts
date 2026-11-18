import { AiDiscoveryService } from './ai-discovery.service';

describe('AiDiscoveryService.learnOperations', () => {
  function makeHarness() {
    const groupBy = jest.fn();
    const tx = { waybill: { groupBy } };
    const prisma: any = {
      withTenant: jest.fn(async (_companyId: string, fn: (client: typeof tx) => unknown) => fn(tx)),
      scoped: jest.fn(async (companyId: string, txArg: any, fn: (client: typeof tx) => unknown) =>
        txArg ? fn(txArg) : prisma.withTenant(companyId, fn),
      ),
    };
    const service = new AiDiscoveryService(prisma as any, {} as any);
    return { service, prisma, tx, groupBy };
  }

  it('short-circuits empty or null companyId without querying Prisma', async () => {
    const { service, prisma } = makeHarness();

    for (const blank of ['   ', '', null, undefined]) {
      await expect(service.learnOperations(blank as any)).resolves.toEqual({
        insight: 'Standard operations detected.',
        upgradeAvailable: false,
      });
    }
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('coerces non-string ids cleanly and still queries inside withTenant', async () => {
    const { service, prisma, groupBy } = makeHarness();
    groupBy.mockResolvedValueOnce([]);

    await expect(service.learnOperations(42 as any)).resolves.toEqual({
      insight: 'Standard operations detected.',
      upgradeAvailable: false,
    });
    expect(prisma.withTenant).toHaveBeenCalledWith('42', expect.any(Function));
  });

  it('groups waybills inside withTenant for the trimmed companyId and flags high delivery density', async () => {
    const { service, prisma, groupBy } = makeHarness();
    groupBy.mockResolvedValue([{ status: 'DELIVERED', _count: { id: 12 } }]);

    const res = await service.learnOperations('  cmp_123  ');

    expect(prisma.withTenant).toHaveBeenCalledWith('cmp_123', expect.any(Function));
    expect(groupBy).toHaveBeenCalledWith({
      by: ['status'],
      where: { companyId: 'cmp_123' },
      _count: { id: true },
      having: { id: { _count: { gt: 5 } } },
    });
    expect(res).toEqual({
      insight: 'Detected high delivery density.',
      action: 'Ghost Dispatching recommended.',
      upgradeAvailable: true,
    });
  });

  it('returns standard insight when no cluster exceeds threshold or query degrades', async () => {
    const { service, groupBy } = makeHarness();
    groupBy.mockResolvedValueOnce([]);

    await expect(service.learnOperations('cmp_123')).resolves.toEqual({
      insight: 'Standard operations detected.',
      upgradeAvailable: false,
    });

    groupBy.mockRejectedValueOnce(new Error('transient connection error'));
    await expect(service.learnOperations('cmp_123')).resolves.toEqual({
      insight: 'Standard operations detected.',
      upgradeAvailable: false,
    });
  });
});
