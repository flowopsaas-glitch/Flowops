import { PredictiveDeliveryService } from './predictive-delivery.service';

/**
 * Predictive delivery — the scoring reads.
 *
 * Two things are pinned here.
 *
 * The first is the tenant context on every read. These are analytics queries
 * over a tenant's own delivery history, so each has to run with the tenant
 * established.
 *
 * The second is a defect found while converting: `getDriverAreaScore` looked
 * the driver up by `id` alone. Every other query in the method filtered on
 * companyId, so the score was safe — but the driver name was not, and the
 * method is reachable from intelligence.controller.ts with a driverId taken
 * from the request. One read in an otherwise careful method was enough to
 * name a driver belonging to somebody else.
 */

const COMPANY = 'cmp-a';
const OTHER = 'cmp-b';
const ZONE = 'Sandton';

function makePrisma() {
  const waybills: any[] = [];
  const drivers: any[] = [];
  const tenants: string[] = [];
  const ops: string[] = [];

  const inZone = (w: any, zone: string) =>
    typeof w.recipientAddress === 'string' &&
    w.recipientAddress.toLowerCase().includes(zone.toLowerCase());

  const tx: any = {
    waybill: {
      findMany: jest.fn(async ({ where }: any) => {
        ops.push('waybill.findMany');
        return waybills
          .filter((w) => w.companyId === where.companyId)
          .filter((w) => (where.recipientAddress?.contains ? inZone(w, where.recipientAddress.contains) : true))
          .filter((w) => (where.status?.in ? where.status.in.includes(w.status) : true))
          .filter((w) => (where.shipments?.some?.driverId ? w.driverId === where.shipments.some.driverId : true))
          .filter((w) => (where.id?.in ? where.id.in.includes(w.id) : true))
          .filter((w) => (where.recipientLat?.not === null ? w.recipientLat != null : true))
          .map((w) => ({ ...w }));
      }),
    },
    driver: {
      findUnique: jest.fn(async ({ where }: any) => {
        ops.push('driver.findUnique');
        // The companyId filter is the fix under test: an id-only lookup
        // resolves across tenants, and the double must model that difference.
        return (
          drivers.find(
            (d) => d.id === where.id && (where.companyId === undefined || d.companyId === where.companyId),
          ) ?? null
        );
      }),
      findMany: jest.fn(async ({ where }: any) => {
        ops.push('driver.findMany');
        return drivers
          .filter((d) => d.companyId === where.companyId)
          .filter((d) => (where.isActive === undefined || d.isActive === where.isActive))
          .map((d) => ({ ...d }));
      }),
    },
  };

  const prisma: any = {
    ...tx,
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      tenants.push(companyId);
      return fn(tx);
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (txArg) return fn(txArg);
      tenants.push(companyId);
      return fn(tx);
    }),
    __waybills: waybills,
    __drivers: drivers,
    __tenants: tenants,
    __ops: ops,
  };
  return prisma;
}

const build = (prisma: any) =>
  new PredictiveDeliveryService(prisma, { get: jest.fn() } as any, {} as any);

/** Two delivered and one failed, so the score clears the >= 2 sample floor. */
const seedHistory = (prisma: any, driverId: string, companyId = COMPANY) => {
  const base = { companyId, driverId, recipientAddress: `12 Main Road, ${ZONE}`, recipientLat: -26.1, recipientLng: 28.0 };
  prisma.__waybills.push(
    { ...base, id: 'wb-1', status: 'DELIVERED', customerRating: 5, createdAt: new Date('2026-01-01T09:00:00Z'), updatedAt: new Date('2026-01-01T11:00:00Z') },
    { ...base, id: 'wb-2', status: 'DELIVERED', customerRating: 4, createdAt: new Date('2026-01-02T09:00:00Z'), updatedAt: new Date('2026-01-02T11:00:00Z') },
    { ...base, id: 'wb-3', status: 'FAILED_DELIVERY', createdAt: new Date('2026-01-03T09:00:00Z'), updatedAt: new Date('2026-01-03T11:00:00Z') },
  );
};

describe('PredictiveDeliveryService — tenant context', () => {
  it.each([
    ['getAddressIntelligence', (svc: PredictiveDeliveryService) => svc.getAddressIntelligence(COMPANY, '12 Main Road', ZONE)],
    ['analyzeTimeWindow', (svc: PredictiveDeliveryService) => svc.analyzeTimeWindow(COMPANY, ZONE, 9)],
    ['getZoneHeatmap', (svc: PredictiveDeliveryService) => svc.getZoneHeatmap(COMPANY)],
    ['predictManifest', (svc: PredictiveDeliveryService) => svc.predictManifest(COMPANY, ['wb-1'])],
  ])('runs %s inside a tenant context', async (_name, act) => {
    const prisma = makePrisma();
    seedHistory(prisma, 'drv-1');

    await act(build(prisma));

    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('scores a driver inside a tenant context', async () => {
    const prisma = makePrisma();
    seedHistory(prisma, 'drv-1');
    prisma.__drivers.push({ id: 'drv-1', companyId: COMPANY, name: 'Sipho', isActive: true });

    await build(prisma).getDriverAreaScore(COMPANY, 'drv-1', ZONE);

    expect(prisma.__tenants).toEqual([COMPANY]);
  });
});

describe('PredictiveDeliveryService — the driver lookup', () => {
  it('names the tenant boundary in the lookup, not just in the deliveries', async () => {
    // The deliveries were always filtered by companyId, so the score was never
    // wrong. The name lookup was not filtered at all — which is invisible in
    // the return value and only visible in the query. Assert the query.
    const prisma = makePrisma();
    seedHistory(prisma, 'drv-1', COMPANY);
    prisma.__drivers.push({ id: 'drv-1', companyId: COMPANY, name: 'Sipho', isActive: true });

    await build(prisma).getDriverAreaScore(COMPANY, 'drv-1', ZONE);

    const lookup = (prisma.driver.findUnique as jest.Mock).mock.calls.at(-1)?.[0];
    expect(lookup.where).toEqual({ id: 'drv-1', companyId: COMPANY });
  });

  it('still names a driver the tenant does own', async () => {
    const prisma = makePrisma();
    seedHistory(prisma, 'drv-1', COMPANY);
    prisma.__drivers.push({ id: 'drv-1', companyId: COMPANY, name: 'Sipho', isActive: true });

    const score = await build(prisma).getDriverAreaScore(COMPANY, 'drv-1', ZONE);

    expect(score?.driverName).toBe('Sipho');
  });

  it('falls back to "Unknown" rather than leaking a name from another tenant', async () => {
    // The same driver id exists in both tenants — the realistic collision:
    // ids are cuids, but a guessed or misrouted one is exactly the case the
    // missing filter let through.
    const prisma = makePrisma();
    seedHistory(prisma, 'drv-1', COMPANY);
    prisma.__drivers.push({ id: 'drv-1', companyId: OTHER, name: 'Lerato', isActive: true });

    const score = await build(prisma).getDriverAreaScore(COMPANY, 'drv-1', ZONE);

    expect(score?.driverName).toBe('Unknown');
  });
});

describe('PredictiveDeliveryService — ranking a zone', () => {
  it('opens ONE transaction for the whole ranking, not one per driver', async () => {
    // Twenty drivers scored individually would be twenty-one transactions and
    // twenty-one pooled connections, which is how a read-only analytics
    // endpoint exhausts a connection pool.
    const prisma = makePrisma();
    for (let i = 1; i <= 6; i += 1) {
      const id = `drv-${i}`;
      seedHistory(prisma, id);
      prisma.__drivers.push({ id, companyId: COMPANY, name: `Driver ${i}`, isActive: true });
    }

    await build(prisma).getBestDriversForZone(COMPANY, ZONE);

    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('ranks drivers by success rate and honours the limit', async () => {
    const prisma = makePrisma();
    // Three drivers with three deliveries each and deliberately different
    // records, so the ordering is determined and not an artefact of seeding.
    const seed = (driverId: string, statuses: string[]) => {
      statuses.forEach((status, i) => {
        prisma.__waybills.push({
          id: `${driverId}-wb-${i}`, companyId: COMPANY, driverId, status,
          recipientAddress: `12 Main Road, ${ZONE}`,
          recipientLat: -26.1, recipientLng: 28.0,
          customerRating: status === 'DELIVERED' ? 5 : 2,
          createdAt: new Date('2026-01-01T09:00:00Z'), updatedAt: new Date('2026-01-01T11:00:00Z'),
        });
      });
      prisma.__drivers.push({ id: driverId, companyId: COMPANY, name: driverId, isActive: true });
    };

    seed('drv-1', ['DELIVERED', 'DELIVERED', 'DELIVERED']); // 100%
    seed('drv-2', ['DELIVERED', 'DELIVERED', 'FAILED_DELIVERY']); // 67%
    seed('drv-3', ['DELIVERED', 'FAILED_DELIVERY', 'FAILED_DELIVERY']); // 33%

    const top = await build(prisma).getBestDriversForZone(COMPANY, ZONE, 2);

    expect(top).toHaveLength(2);
    expect(top.map((s) => s.driverId)).toEqual(['drv-1', 'drv-2']);
    expect(top[0].successRate).toBe(100);
    expect(top[1].successRate).toBe(67);
  });

  it('scores only the tenant’s own deliveries', async () => {
    const prisma = makePrisma();
    seedHistory(prisma, 'drv-1', COMPANY);
    seedHistory(prisma, 'drv-1', OTHER);
    prisma.__drivers.push({ id: 'drv-1', companyId: COMPANY, name: 'Sipho', isActive: true });

    const score = await build(prisma).getDriverAreaScore(COMPANY, 'drv-1', ZONE);

    expect(score?.totalDeliveries).toBe(3);
  });

  it('rebuildIntelligence sweeps active companies via PlatformPrismaService and persists stats inside withTenant', async () => {
    const statCreates: any[] = [];
    const prisma = makePrisma();
    const origWithTenant = prisma.withTenant;
    const groupBy = jest
      .fn()
      .mockResolvedValueOnce([
        { status: 'DELIVERED', _count: { _all: 3 } },
        { status: 'FAILED_DELIVERY', _count: { _all: 1 } },
        { status: 'RETURNED', _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('tenant db glitch'));

    const txAug = {
      waybill: { groupBy },
      deliveryIntelligenceStat: {
        create: jest.fn(async (args: any) => {
          statCreates.push(args.data);
          return args.data;
        }),
      },
    };
    prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
      prisma.__tenants.push(companyId);
      return fn({ ...prisma, ...txAug });
    });

    const platformFindMany = jest.fn().mockResolvedValueOnce([
      { id: 'cmp-active-1' },
      { id: 'cmp-empty-2' },
      { id: 'cmp-err-3' },
    ]);

    const cronLock = { run: jest.fn(async (_k: string, _ttl: number, fn: () => unknown) => fn()) };
    const service = new PredictiveDeliveryService(
      prisma,
      { get: jest.fn() } as any,
      cronLock as any,
      { company: { findMany: platformFindMany } } as any,
    );

    await service.rebuildIntelligence();

    expect(cronLock.run).toHaveBeenCalledWith('intel:rebuild', 3600 * 1000, expect.any(Function));
    expect(platformFindMany).toHaveBeenCalledWith({
      where: { isActive: true },
      select: { id: true },
    });
    expect(prisma.__tenants).toEqual(['cmp-active-1', 'cmp-empty-2', 'cmp-err-3']);
    expect(statCreates).toEqual([
      {
        companyId: 'cmp-active-1',
        windowDays: 90,
        totalDeliveries: 5,
        delivered: 3,
        failed: 1,
        returned: 1,
        successRate: 60,
      },
    ]);
    prisma.withTenant = origWithTenant;
  });

  // ── Sweep isolation ────────────────────────────────────────────────────────
  //
  // The per-company try/catch is the only thing standing between one tenant's
  // database trouble and a sweep that stops halfway. The existing test puts the
  // failing tenant LAST, which a `break` or an outer rethrow would still pass.
  // This one puts it FIRST so a regression cannot hide behind ordering.

  it('keeps sweeping after a tenant fails, and persists the tenants that came after it', async () => {
    const statCreates: any[] = [];
    const prisma = makePrisma();
    const origWithTenant = prisma.withTenant;

    const groupBy = jest
      .fn()
      // 1st company: blows up before any stat is written.
      .mockRejectedValueOnce(new Error('tenant db glitch'))
      // 2nd company: healthy, 2 delivered / 0 failed.
      .mockResolvedValueOnce([{ status: 'DELIVERED', _count: { _all: 2 } }]);

    const txAug = {
      waybill: { groupBy },
      deliveryIntelligenceStat: {
        create: jest.fn(async (args: any) => {
          statCreates.push(args.data);
          return args.data;
        }),
      },
    };
    prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
      prisma.__tenants.push(companyId);
      return fn({ ...prisma, ...txAug });
    });

    const cronLock = { run: jest.fn(async (_k: string, _ttl: number, fn: () => unknown) => fn()) };
    const service = new PredictiveDeliveryService(
      prisma,
      { get: jest.fn() } as any,
      cronLock as any,
      { company: { findMany: jest.fn().mockResolvedValue([{ id: 'cmp-broken' }, { id: 'cmp-healthy' }]) } } as any,
    );

    await service.rebuildIntelligence();

    // Both tenants were attempted — the failure did not end the sweep.
    expect(prisma.__tenants).toEqual(['cmp-broken', 'cmp-healthy']);
    // ...and the healthy tenant after the broken one still got its snapshot.
    expect(statCreates).toEqual([
      {
        companyId: 'cmp-healthy',
        windowDays: 90,
        totalDeliveries: 2,
        delivered: 2,
        failed: 0,
        returned: 0,
        successRate: 100,
      },
    ]);

    prisma.withTenant = origWithTenant;
  });
});
