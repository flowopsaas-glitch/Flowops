import { CommercialAnalyticsService } from './commercial-analytics.service';
import { tenantAware } from '../testing/tenant-double';

/**
 * The dashboard/reporting queries in this service were, before the tenant
 * conversion, the plainest possible cross-tenant read: `where: { companyId }`
 * was the only thing standing between one logistics company's revenue and the
 * next one's. These tests pin the stronger property the conversion added —
 * every read now runs with app.company_id set, so PostgreSQL filters as well
 * as the application — plus the two behaviours that could silently regress:
 *
 *   - the 12-month revenue sweep opens ONE context, not twelve;
 *   - a blank companyId is refused rather than returning every tenant's rows.
 */

const build = (over: Record<string, unknown> = {}) => {
  const base: any = {
    commercialConfig: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(({ data }: any) => Promise.resolve({ id: 'cfg1', ...data })),
      upsert: jest.fn(({ create }: any) => Promise.resolve({ id: 'cfg1', ...create })),
    },
    waybill: { findMany: jest.fn().mockResolvedValue([]) },
    invoice: {
      findMany: jest.fn().mockResolvedValue([]),
      // _sum must be present: the service reads `agg._sum.total`.
      aggregate: jest.fn().mockResolvedValue({ _sum: { total: 0 }, _count: { id: 0 } }),
    },
    quote: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      aggregate: jest.fn().mockResolvedValue({ _sum: { price: 0 }, _count: { id: 0 } }),
    },
    rateCard: { findMany: jest.fn().mockResolvedValue([]) },
  };

  // Overrides merge per model, so a test that stubs `findUnique` alone still
  // gets the default `create`/`upsert` rather than an undefined method.
  for (const [model, methods] of Object.entries(over)) {
    base[model] = { ...(base[model] ?? {}), ...(methods as object) };
  }

  const prisma: any = tenantAware(base, base);
  const inner = prisma.withTenant;
  let open = 0;
  let maxOpen = 0;
  prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
    open += 1;
    maxOpen = Math.max(maxOpen, open);
    try {
      return await inner(companyId, fn);
    } finally {
      open -= 1;
    }
  });

  const config: any = { get: jest.fn() };
  const lanes: any = {
    aggregate: jest.fn().mockResolvedValue([]),
    periodTotals: jest.fn().mockResolvedValue({ basis: 'MEASURED', measuredCost: 0, estimatedCost: 0 }),
  };
  const clients: any = {
    aggregate: jest.fn().mockResolvedValue([]),
    periodTotals: jest.fn().mockResolvedValue({ basis: 'MEASURED', measuredCost: 0, estimatedCost: 0 }),
  };
  return {
    svc: new CommercialAnalyticsService(prisma, config, lanes, clients),
    prisma,
    contexts: () => (prisma.withTenant as jest.Mock).mock.calls.length,
    maxOpen: () => maxOpen,
  };
};

describe('CommercialAnalyticsService tenant context', () => {
  it('creates the lazily-missing config row inside the company context', async () => {
    const { svc, prisma } = build();
    const cfg = await svc.getConfig('company-a');

    // findUnique and the fallback create share ONE context: the row cannot be
    // created for a company other than the one that was just read.
    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.withTenant).toHaveBeenCalledWith('company-a', expect.any(Function));
    expect(cfg).toMatchObject({ companyId: 'company-a' });
  });

  it('returns the existing config without a create', async () => {
    const { svc, prisma } = build({
      commercialConfig: { findUnique: jest.fn().mockResolvedValue({ id: 'cfg1', companyId: 'company-a' }) },
    });
    const cfg = await svc.getConfig('company-a');

    expect(cfg).toMatchObject({ id: 'cfg1' });
    expect(prisma.commercialConfig.create).not.toHaveBeenCalled();
  });

  it('runs the 12-month revenue sweep as ONE context, not twelve', async () => {
    // Non-zero revenue matters: with an all-zero history the method returns
    // early on "insufficient data" and never reaches the config or pipeline
    // reads, so the test would pass without covering them at all.
    const { svc, prisma, contexts, maxOpen } = build({
      invoice: {
        findMany: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { total: 1000 }, _count: { id: 5 } }),
      },
    });
    await svc.getRevenueForecast('company-a');

    expect(prisma.invoice.aggregate).toHaveBeenCalledTimes(12);
    // Exactly three contexts: the 12-month sweep, the config lookup, the
    // accepted-quote pipeline. Un-hoisting the loop would make this 14 and is
    // what this assertion exists to catch - twelve round trips to set the
    // same RLS variable is the defect, not a style preference.
    expect(contexts()).toBe(3);
    expect(maxOpen()).toBe(1);
    for (const call of (prisma.withTenant as jest.Mock).mock.calls) {
      expect(call[0]).toBe('company-a');
    }
  });

  it('scopes the profitability dashboard fan-out to one company', async () => {
    const { svc, prisma, maxOpen } = build();
    await svc.getProfitabilityDashboard('company-a', '2026-10');

    expect(prisma.withTenant).toHaveBeenCalledWith('company-a', expect.any(Function));
    expect(maxOpen()).toBe(1);
    // The three dashboard reads (waybills + two invoice aggregates) and the
    // config lookup all name the tenant.
    for (const call of (prisma.withTenant as jest.Mock).mock.calls) {
      expect(call[0]).toBe('company-a');
    }
  });

  it('reads rate cards and quotes in the same context', async () => {
    const { svc, prisma } = build({
      rateCard: { findMany: jest.fn().mockResolvedValue([{ id: 'rc1', fromZone: 'JHB', toZone: 'CPT', isActive: true, basePrice: 100, pricePerKg: 2 }]) },
      quote: { findMany: jest.fn().mockResolvedValue([{ price: 500, accepted: true, fromAddress: 'Johannesburg', toAddress: 'Cape Town' }]) },
    });
    const out: any = await svc.getRateCardPerformance('company-a');

    // One context: the cards and the quotes they are scored against must come
    // from the same company or the utilisation figure is meaningless.
    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(out.totalCards).toBe(1);
  });

  it('refuses a blank companyId instead of returning every tenant’s rows', async () => {
    const { svc } = build();
    await expect(svc.getConfig('')).rejects.toThrow(/non-empty companyId/i);
    await expect(svc.getRateCardPerformance('   ')).rejects.toThrow(/non-empty companyId/i);
    await expect(svc.getClientIntelligence('')).rejects.toThrow(/non-empty companyId/i);
    await expect(svc.getQuoteFunnel('', '2026-10')).rejects.toThrow(/non-empty companyId/i);
  });
});
