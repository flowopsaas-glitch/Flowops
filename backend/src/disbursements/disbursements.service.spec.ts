import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { DisbursementsService } from './disbursements.service';

const COMPANY_A = 'company-1';
const COMPANY_B = 'company-2';

/**
 * An in-memory disbursement table whose `updateMany` HONOURS its where clause
 * and returns a real count. A double that applied every write would let the
 * tests below pass against the read-then-write code they exist to catch, so
 * the conditional write is modelled, not assumed.
 */
function makeHarness(seed: any = { id: 'disb-1', companyId: COMPANY_A, status: 'OUTSTANDING' }) {
  const rows: any[] = [{ amount: 1000, recoveredAt: null, invoiceId: null, ...seed }];

  const matches = (row: any, where: any) =>
    Object.entries(where ?? {}).every(([field, cond]: [string, any]) => {
      const value = row[field];
      if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
        if ('in' in cond) return cond.in.includes(value);
        if ('not' in cond) return value !== cond.not;
      }
      return value === cond;
    });

  const prisma: any = {
    disbursement: {
      findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const hits = rows.filter((r) => matches(r, where));
        for (const row of hits) Object.assign(row, data);
        return { count: hits.length };
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const keep = rows.filter((r) => !matches(r, where));
        const count = rows.length - keep.length;
        rows.length = 0;
        rows.push(...keep);
        return { count };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = rows.find((r) => matches(r, where));
        if (!row) throw new Error('record not found');
        Object.assign(row, data);
        return row;
      }),
    },
    invoice: { findFirst: jest.fn() },
  };

  // markRecovered claims and links inside one transaction. The double hands the
  // same client back, so the transaction is transparent to the rows it writes.
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));

  return { service: new DisbursementsService(prisma), prisma, rows };
}

describe('DisbursementsService invoice integrity', () => {
  it('refuses a recovery invoice from another company', async () => {
    const { service, prisma } = makeHarness();
    prisma.invoice.findFirst.mockResolvedValue(null);

    await expect(service.markRecovered(COMPANY_A, 'disb-1', 'foreign-invoice')).rejects.toThrow(BadRequestException);
    expect(prisma.invoice.findFirst).toHaveBeenCalledWith({
      where: { id: 'foreign-invoice', companyId: COMPANY_A },
      select: { id: true },
    });
    expect(prisma.disbursement.updateMany).not.toHaveBeenCalled();
  });

  it('links an existing same-company invoice when recovering a disbursement', async () => {
    const { service, prisma, rows } = makeHarness();
    prisma.invoice.findFirst.mockResolvedValue({ id: 'invoice-1' });

    await service.markRecovered(COMPANY_A, 'disb-1', 'invoice-1');

    // The claim carries the status; the invoice link follows on `update`,
    // because Prisma omits relation scalars from UpdateManyMutationInput.
    expect(prisma.disbursement.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'disb-1', companyId: COMPANY_A, status: { in: expect.arrayContaining(['OUTSTANDING']) } },
      data: expect.objectContaining({ status: 'RECOVERED' }),
    }));
    expect(prisma.disbursement.update).toHaveBeenCalledWith({
      where: { id: 'disb-1' },
      data: { invoiceId: 'invoice-1' },
    });
    expect(rows[0].status).toBe('RECOVERED');
    expect(rows[0].invoiceId).toBe('invoice-1');
  });

  it('validates invoiceId through the generic update route too', async () => {
    const { service, prisma } = makeHarness();
    prisma.invoice.findFirst.mockResolvedValue(null);

    await expect(service.update(COMPANY_A, 'disb-1', { invoiceId: 'foreign-invoice' }))
      .rejects.toThrow(BadRequestException);
    expect(prisma.disbursement.updateMany).not.toHaveBeenCalled();
  });
});

/**
 * CONCURRENT STATUS CHANGES ON MONEY.
 *
 * Every write here used to be `get()` (a read) followed by
 * `update({ where: { id } })` (an unconditional write scoped by id alone). Two
 * operators acting on the same disbursement therefore both got a success
 * response and the later write silently decided the ledger.
 *
 * That matters more here than on a job card: these rows are summed into the
 * recovery cockpit, so the loser of the race does not just lose their edit -
 * the totals stop matching what the people who made the entries believe they
 * recorded.
 */
describe('DisbursementsService — concurrent status changes', () => {
  it('lets two operators agree: a repeated recovery is a no-op, not a conflict', async () => {
    const { service, rows } = makeHarness();

    // Two people marking the same disbursement recovered are making the SAME
    // decision. Re-asserting the status a row already holds is legal, so both
    // succeed and the outcome is identical - this must not be turned into a
    // 409 by over-tightening the guard.
    const settled = await Promise.allSettled([
      service.markRecovered(COMPANY_A, 'disb-1'),
      service.markRecovered(COMPANY_A, 'disb-1'),
    ]);

    expect(settled.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(rows[0].status).toBe('RECOVERED');
  });

  it('refuses the loser when a recovery and a write-off race', async () => {
    const { service, rows } = makeHarness();

    // THE money race: one operator records the client paid us back, another
    // writes the same money off as unrecoverable. Both read OUTSTANDING, both
    // are legal from there, and only one can be true. Under read-then-write
    // both returned success and the last write decided the ledger; now the
    // second caller is told it lost instead of being handed a false success.
    const settled = await Promise.allSettled([
      service.markRecovered(COMPANY_A, 'disb-1', undefined),
      service.setStatus(COMPANY_A, 'disb-1', 'WRITTEN_OFF'),
    ]);

    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const loser = settled.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(ConflictException);
    // The winner's decision is the one that stands.
    expect(rows[0].status).not.toBe('OUTSTANDING');
  });

  it('will not let a write-off land on a disbursement that was just recovered', async () => {
    const { service, rows } = makeHarness({ id: 'disb-1', companyId: COMPANY_A, status: 'RECOVERED' });

    // WRITTEN_OFF is only reachable from OUTSTANDING or INVOICED, so a
    // write-off racing a recovery must fail rather than overwrite it.
    await expect(service.setStatus(COMPANY_A, 'disb-1', 'WRITTEN_OFF'))
      .rejects.toBeInstanceOf(ConflictException);
    expect(rows[0].status).toBe('RECOVERED');
  });

  it('refuses to move a recovered disbursement straight to INVOICED', async () => {
    const { service, rows } = makeHarness({ id: 'disb-1', companyId: COMPANY_A, status: 'RECOVERED' });

    await expect(service.setStatus(COMPANY_A, 'disb-1', 'INVOICED'))
      .rejects.toBeInstanceOf(ConflictException);
    expect(rows[0].status).toBe('RECOVERED');
  });

  it('rejects an unknown status with a 400, not a 404', async () => {
    const { service } = makeHarness();
    await expect(service.setStatus(COMPANY_A, 'disb-1', 'TELEPORTED'))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('scopes the write by company, so another tenant cannot move the row', async () => {
    const { service, rows } = makeHarness();
    await expect(service.setStatus(COMPANY_B, 'disb-1', 'RECOVERED'))
      .rejects.toBeInstanceOf(NotFoundException);
    expect(rows[0].status).toBe('OUTSTANDING');
  });

  it('clears recoveredAt when a recovered disbursement is re-opened via PATCH', async () => {
    const { service, rows } = makeHarness({
      id: 'disb-1',
      companyId: COMPANY_A,
      status: 'RECOVERED',
      recoveredAt: new Date('2026-01-01'),
    });

    await service.update(COMPANY_A, 'disb-1', { status: 'OUTSTANDING' });

    expect(rows[0].status).toBe('OUTSTANDING');
    // The recovery date must not survive: a row that says OUTSTANDING while
    // carrying a recovery date claims the money came back when it did not.
    expect(rows[0].recoveredAt).toBeNull();
  });

  it('stamps recoveredAt when a PATCH moves a disbursement into RECOVERED', async () => {
    const { service, rows } = makeHarness();

    await service.update(COMPANY_A, 'disb-1', { status: 'RECOVERED' });

    expect(rows[0].status).toBe('RECOVERED');
    expect(rows[0].recoveredAt).toBeInstanceOf(Date);
  });

  it('attaches no invoice when the recovery itself loses the race', async () => {
    const { service, prisma, rows } = makeHarness({
      id: 'disb-1',
      companyId: COMPANY_A,
      status: 'WRITTEN_OFF',
    });
    prisma.invoice.findFirst.mockResolvedValue({ id: 'invoice-1' });

    // The invoice link is the side effect, so it must not outlive a claim that
    // failed. If it did, a disbursement written off as unrecoverable would
    // still be pointing at a recovery invoice that was raised for it.
    await expect(service.markRecovered(COMPANY_A, 'disb-1', 'invoice-1'))
      .rejects.toBeInstanceOf(ConflictException);
    expect(prisma.disbursement.update).not.toHaveBeenCalled();
    expect(rows[0].status).toBe('WRITTEN_OFF');
    expect(rows[0].invoiceId).toBeNull();
  });

  it('refuses an illegal status arriving on an ordinary PATCH', async () => {
    const { service, rows } = makeHarness({ id: 'disb-1', companyId: COMPANY_A, status: 'RECOVERED' });

    await expect(service.update(COMPANY_A, 'disb-1', { status: 'INVOICED' }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(rows[0].status).toBe('RECOVERED');
  });
});
