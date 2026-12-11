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
  const prefix = `RMA-${yy}${mm}-`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rma:${companyId}:${yy}${mm}`}))`;
  // Next after the highest number already issued, not the row count. A count
  // breaks once a return is deleted: count-plus-one can name a number that
  // still exists, and the unique constraint then rejects the insert on every
  // retry. Numbers are zero-padded to four digits, so string order is numeric order.
  const last = await tx.return.findFirst({
    where: { companyId, rmaNumber: { startsWith: prefix } },
    orderBy: { rmaNumber: 'desc' },
    select: { rmaNumber: true },
  });
  const seq = last ? Number(last.rmaNumber.slice(prefix.length)) : 0;
  return `${prefix}${String(seq + 1).padStart(4, '0')}`;
}
