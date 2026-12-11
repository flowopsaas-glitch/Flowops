import { Prisma } from '@prisma/client';

/**
 * Allocates the next RMA reference for a company in the given month.
 *
 * `Return.rmaNumber` is required and has no database default, so every insert
 * must allocate one inside its own transaction. The advisory lock serialises
 * allocation per company and month, so two concurrent inserts cannot take the
 * same count. Shared by ReturnsService (staff) and ReturnsPortalController
 * (customer), so the two cannot number differently.
 */
export async function allocateRmaNumber(
  tx: Prisma.TransactionClient,
  companyId: string,
  now: Date,
): Promise<string> {
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rma:${companyId}:${yy}${mm}`}))`;
  const seq = await tx.return.count({
    where: { companyId, createdAt: { gte: monthStart } },
  });
  return `RMA-${yy}${mm}-${String(seq + 1).padStart(4, '0')}`;
}
