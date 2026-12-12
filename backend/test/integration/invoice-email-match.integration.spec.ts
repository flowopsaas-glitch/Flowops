/**
 * Invoice address match, on PostgreSQL.
 *
 * The customer portal finds a customer's invoices by their address. Prisma's insensitive
 * `equals` compiles to ILIKE, where `_` matches any character. Candidates are taken newest
 * first and capped, so look-alike addresses could fill the cap and push the real address out.
 * invoiceIdsForAddress compares lower(trim()) instead. This suite runs the production helper
 * against real rows, and it includes a control that the old ILIKE query misses the address
 * with the same data.
 */
import { PrismaClient } from '@prisma/client';
import { CANDIDATE_LIMIT, invoiceIdsForAddress } from '../../src/customer-portal/invoice-access.service';
import { createIntegrationDatabase, type IntegrationDatabase } from './support/prisma-client';
import { seedTenant, truncateAll } from './support/db';

jest.setTimeout(90_000);

describe('invoiceIdsForAddress (PostgreSQL)', () => {
  let db: IntegrationDatabase;
  let prisma: PrismaClient;

  beforeEach(async () => {
    db = await createIntegrationDatabase();
    prisma = db.prisma;
    await truncateAll(prisma);
  });

  afterEach(async () => {
    await db.shutdown();
  });

  it('finds the real address even when look-alike addresses fill the candidate window', async () => {
    const { companyId } = await seedTenant(prisma, 'Acme Logistics');

    // The real address is the OLDEST row, so newest-first ordering would cut it off.
    const real = await prisma.invoice.create({
      data: {
        invoiceNumber: 'INV-REAL',
        clientName: 'Real Client',
        clientEmail: 'A_B@example.com',
        companyId,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        total: 100,
      },
    });

    // `_` matches any character under ILIKE, so these match the pattern but are not the address.
    const lookalikes = Array.from({ length: CANDIDATE_LIMIT + 5 }, (_, i) => ({
      invoiceNumber: `INV-LK-${i}`,
      clientName: 'Other Client',
      clientEmail: 'axb@example.com',
      companyId,
      createdAt: new Date(Date.UTC(2026, 5, 1) + i * 60_000),
      total: 1,
    }));
    await prisma.invoice.createMany({ data: lookalikes });

    // Control: the old ILIKE query, with the same data and the same cap, does not return the real row.
    const oldCandidates = await prisma.invoice.findMany({
      where: { companyId, clientEmail: { equals: 'a_b@example.com', mode: 'insensitive' } },
      select: { id: true },
      orderBy: { createdAt: 'desc' },
      take: CANDIDATE_LIMIT,
    });
    expect(oldCandidates.map((r) => r.id)).not.toContain(real.id);

    // The new match returns the real row.
    expect(await invoiceIdsForAddress(prisma, companyId, 'a_b@example.com')).toEqual([real.id]);
  });

  it('matches case and surrounding spaces, as sameAddress does', async () => {
    const { companyId } = await seedTenant(prisma, 'Acme Logistics');
    const padded = await prisma.invoice.create({
      data: {
        invoiceNumber: 'INV-PAD',
        clientName: 'Padded',
        clientEmail: '  Client.Name@Example.COM ',
        companyId,
        total: 10,
      },
    });

    expect(await invoiceIdsForAddress(prisma, companyId, 'client.name@example.com')).toEqual([padded.id]);
    expect(await invoiceIdsForAddress(prisma, companyId, '  CLIENT.NAME@example.com  ')).toEqual([padded.id]);
  });

  it('never returns another tenant’s invoice for the same address', async () => {
    const { companyId: acme } = await seedTenant(prisma, 'Acme Logistics');
    const { companyId: other } = await seedTenant(prisma, 'Other Co');
    await prisma.invoice.create({
      data: { invoiceNumber: 'INV-OTHER', clientName: 'Shared', clientEmail: 'shared@example.com', companyId: other, total: 5 },
    });

    expect(await invoiceIdsForAddress(prisma, acme, 'shared@example.com')).toEqual([]);
  });

  it('ignores invoices with no address on file', async () => {
    const { companyId } = await seedTenant(prisma, 'Acme Logistics');
    await prisma.invoice.create({
      data: { invoiceNumber: 'INV-NULL', clientName: 'No Email', clientEmail: null, companyId, total: 5 },
    });

    expect(await invoiceIdsForAddress(prisma, companyId, 'anyone@example.com')).toEqual([]);
  });
});
