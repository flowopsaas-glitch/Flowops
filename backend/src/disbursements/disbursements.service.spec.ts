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

  const tenants: string[] = [];

  const prisma: any = {
    disbursement: {
      findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
      findMany: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where))),
      count: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where)).length),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `disb-${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      }),
      aggregate: jest.fn(async ({ where, _sum }: any) => {
        const hits = rows.filter((r) => matches(r, where));
        const sums: any = {};
        for (const field of Object.keys(_sum ?? {})) {
          sums[field] = hits.reduce((t, r) => t + (r[field] ?? 0), 0);
        }
        return { _sum: sums, _count: { _all: hits.length } };
      }),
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

  // withTenant is what the real PrismaService uses to enter a tenant: it opens
  // a transaction AND sets app.company_id on it. The double does the second
  // half only in the sense that matters to a unit test — it records that the
  // boundary was entered, and refuses an empty tenant the way the real one
  // does, so a call that establishes no tenant fails loudly instead of
  // silently matching everything.
  prisma.withTenant = jest.fn(async (companyId: string, fn: any) => {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      throw new Error('withTenant requires a non-empty companyId');
    }
    tenants.push(companyId);
    return fn(prisma);
  });
  prisma.scoped = jest.fn(async (companyId: string, txArg: any, fn: any) => {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      throw new Error('scoped requires a non-empty companyId');
    }
    if (txArg) return fn(txArg);
    return prisma.withTenant(companyId, fn);
  });
  prisma.__tenants = tenants;

  return { service: new DisbursementsService(prisma), prisma, rows, tenants };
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

/**
 * Every read and write enters the tenant.
 *
 * Each of these methods already filtered on companyId, so scoping does not
 * change a single row any test can observe — RLS only ever SUBTRACTS. What it
 * changes is whether the database OBJECTS when the filter is edited away,
 * which is why these tests assert that the boundary was entered rather than
 * that the answer was correct.
 */
describe('DisbursementsService — tenant context on every operation', () => {
  const dto = { clientName: 'Thabo Mokoena', authority: 'SARS', amount: 500 };

  it('creates inside a tenant context', async () => {
    // The insert decides which company the money belongs to. Nothing has read
    // the row first, so the application filter and the row's tenant are the
    // same unverified value.
    const { service, prisma } = makeHarness();
    await service.create(COMPANY_A, dto);

    expect(prisma.withTenant).toHaveBeenCalledWith(COMPANY_A, expect.any(Function));
  });

  it('stamps the created row with the tenant the context was opened for', async () => {
    const { service, rows } = makeHarness();
    const created: any = await service.create(COMPANY_A, dto);

    expect(created.companyId).toBe(COMPANY_A);
    expect(rows[1].companyId).toBe(COMPANY_A);
  });

  it('lists inside a tenant context', async () => {
    const { service, prisma } = makeHarness();
    await service.list(COMPANY_A);
    expect(prisma.__tenants).toEqual([COMPANY_A]);
  });

  it('reads one disbursement inside a tenant context', async () => {
    const { service, prisma } = makeHarness();
    await service.get(COMPANY_A, 'disb-1');
    expect(prisma.__tenants).toEqual([COMPANY_A]);
  });

  it('takes the claim and the re-read in the SAME context', async () => {
    // A compare-and-set pair: the row returned must be the row the CAS moved.
    // Two contexts would be two independent chances to establish the wrong
    // boundary on the one query whose result the caller displays.
    const { service, prisma } = makeHarness();
    await service.setStatus(COMPANY_A, 'disb-1', 'INVOICED');

    // get() opens one, claimStatus() opens another — but the claim and the
    // re-read after it share the second.
    expect(prisma.__tenants.filter((t) => t === COMPANY_A).length).toBeGreaterThanOrEqual(2);
    expect(prisma.__tenants.every((t) => t === COMPANY_A)).toBe(true);
  });

  it('deletes inside a tenant context', async () => {
    const { service, prisma } = makeHarness();
    await service.remove(COMPANY_A, 'disb-1');

    // Exactly two: one for the ownership read, one for the delete. `toContain`
    // could not tell the difference — drop either boundary and it still passed,
    // so a delete with no tenant context at all still looked tested.
    expect(prisma.__tenants).toEqual([COMPANY_A, COMPANY_A]);
    expect(prisma.disbursement.deleteMany).toHaveBeenCalledWith({
      where: { id: 'disb-1', companyId: COMPANY_A },
    });
  });

  it('assembles the whole metrics dashboard in ONE context', async () => {
    // Four reads, one answer. Four separately established tenants would be
    // four chances to get one wrong, with no symptom when it happens.
    const { service, prisma } = makeHarness();
    await service.metrics(COMPANY_A);

    expect(prisma.__tenants).toEqual([COMPANY_A]);
  });

  it('reads the recovery cockpit inside a tenant context', async () => {
    const { service, prisma } = makeHarness();
    await service.recoveryCockpit(COMPANY_A);
    expect(prisma.__tenants).toEqual([COMPANY_A]);
  });

  it('validates the invoice inside a tenant context', async () => {
    const { service, prisma } = makeHarness();
    prisma.invoice.findFirst.mockResolvedValue({ id: 'invoice-1' });

    await service.markRecovered(COMPANY_A, 'disb-1', 'invoice-1');

    // Every tenant entered is this one — and at least one WAS entered. The
    // `length` guard is not decoration: `[].every(...)` is true, so without it
    // this assertion passes against a service that opens no context at all,
    // which is precisely the state it exists to detect.
    // Three, not merely "at least one": the claim, the invoice ownership read
    // and the re-read each open their own. A `length > 0` guard passed with any
    // one of them removed, so the ownership read — the one that decides whether
    // a disbursement may be tied to another tenant's invoice — was uncovered.
    expect(prisma.__tenants).toEqual([COMPANY_A, COMPANY_A, COMPANY_A]);
    expect(prisma.invoice.findFirst).toHaveBeenCalledWith({
      where: { id: 'invoice-1', companyId: COMPANY_A },
      select: { id: true },
    });
  });

  it('never opens a context for another tenant', async () => {
    const { service, prisma } = makeHarness();
    await service.list(COMPANY_A);
    await service.get(COMPANY_A, 'disb-1');
    await service.metrics(COMPANY_A);
    await service.recoveryCockpit(COMPANY_A);
    await service.create(COMPANY_A, dto);

    expect(prisma.__tenants.length).toBeGreaterThan(0);
    expect(prisma.__tenants.every((t) => t === COMPANY_A)).toBe(true);
    expect(prisma.__tenants).not.toContain(COMPANY_B);
  });

  it('refuses an empty tenant instead of matching every company', async () => {
    // The dangerous failure is a blank companyId that widens a query rather
    // than failing it. PrismaService throws; the double must too, or these
    // tests would pass against a call that establishes nothing.
    const { service } = makeHarness();
    await expect(service.list('')).rejects.toThrow(/non-empty companyId/);
    await expect(service.get('', 'disb-1')).rejects.toThrow(/non-empty companyId/);
    await expect(service.metrics('')).rejects.toThrow(/non-empty companyId/);
  });
});
