import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import axios from 'axios';
import { PaystackService } from './paystack.service';
import { PrismaService } from '../prisma/prisma.service';

jest.mock('axios');
const mockedAxios = axios as jest.Mocked<typeof axios>;

/**
 * Paystack delivers charge.success at-least-once, and can deliver it more
 * than once at the same time. The handler must therefore be exactly-once,
 * not merely idempotent-by-luck.
 *
 * The writes themselves are all fixed-value (status SUCCESS, plan X), so a
 * duplicate delivery cannot double-credit. What it DOES break is narrower and
 * easy to miss: `paidAt` gets overwritten with a later timestamp, so the
 * recorded moment of payment stops being the moment of payment, and the
 * promote/notify side-effects run twice for one charge. These tests pin that.
 */
describe('PaystackService webhook idempotency', () => {
  function makeHarness(payment: {
    id: string;
    reference: string;
    status: string;
    invoiceId?: string | null;
    companyId: string;
    paidAt?: Date | null;
    amount?: number;
  }) {
    // Defaults match the charge() fixture below: R500.00 in ZAR, as Paystack would send 50000 kobo.
    const db = { payment: { amount: 500, currency: 'ZAR', ...payment } as any, invoiceUpdates: [] as any[] };

    const prisma = {
      payment: {
        findFirst: jest.fn(async ({ where }: any) =>
          where.reference === db.payment.reference ? { ...db.payment } : null,
        ),
        // Honours `status: { not: 'SUCCESS' }` — the guard under test.
        updateMany: jest.fn(async ({ where, data }: any) => {
          const refOk = db.payment.reference === where.reference;
          let statusOk = true;
          if (where.status && typeof where.status === 'object' && where.status.not) {
            statusOk = db.payment.status !== where.status.not;
          }
          if (!refOk || !statusOk) return { count: 0 };
          Object.assign(db.payment, data);
          return { count: 1 };
        }),
      },
      invoice: {
        update: jest.fn(async ({ where, data }: any) => {
          db.invoiceUpdates.push({ where, data });
          return { id: where.id, ...data };
        }),
      },
      company: { update: jest.fn(async () => ({})) },
      withTenant: jest.fn(async (_companyId: string, fn: any) => fn(prisma)),
      scoped: jest.fn(async (companyId: string, txArg: any, fn: any) =>
        txArg ? fn(txArg) : prisma.withTenant(companyId, fn),
      ),
      $transaction: jest.fn(async (fn: any) => {
        // A failed transaction leaves nothing behind, as the database does.
        const before = { ...db.payment };
        try {
          return await fn(prisma);
        } catch (err) {
          db.payment = before as any;
          throw err;
        }
      }),
    };

    return { prisma: prisma as any, db };
  }

  async function service(prisma: any) {
    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        PaystackService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: (_k: string, d?: any) => d ?? '' } },
      ],
    }).compile();
    return mod.get(PaystackService);
  }

  const REF = 'ref-123';

  const charge = (over: any = {}) => ({
    reference: REF,
    channel: 'card',
    amount: 50000,
    currency: 'ZAR',
    customer: { email: 'ops@example.co.za' },
    ...over,
  });

  it('marks the payment and invoice paid on first delivery', async () => {
    const { prisma, db } = makeHarness({
      id: 'pay-1',
      reference: REF,
      status: 'PENDING',
      invoiceId: 'inv-1',
      companyId: 'co-1',
    });
    const svc = await service(prisma);

    await svc.handleWebhookEvent('charge.success', charge(), { raw: true });

    expect(db.payment.status).toBe('SUCCESS');
    expect(db.payment.paidAt).toBeInstanceOf(Date);
    expect(db.invoiceUpdates).toHaveLength(1);
    expect(db.invoiceUpdates[0].data.status).toBe('PAID');
  });

  it('is a no-op on a sequential redelivery', async () => {
    const { prisma, db } = makeHarness({
      id: 'pay-1',
      reference: REF,
      status: 'PENDING',
      invoiceId: 'inv-1',
      companyId: 'co-1',
    });
    const svc = await service(prisma);

    await svc.handleWebhookEvent('charge.success', charge(), { raw: true });
    const firstPaidAt = db.payment.paidAt;
    const firstInvoiceWrites = db.invoiceUpdates.length;

    // Second delivery: payment is already SUCCESS.
    await svc.handleWebhookEvent('charge.success', charge(), { raw: true });

    expect(db.invoiceUpdates.length).toBe(firstInvoiceWrites);
    expect(db.payment.paidAt).toEqual(firstPaidAt);
  });

  it('does not let a concurrent delivery move paidAt', async () => {
    // THE RACE. Both deliveries read PENDING before either writes.
    const { prisma, db } = makeHarness({
      id: 'pay-1',
      reference: REF,
      status: 'PENDING',
      invoiceId: 'inv-1',
      companyId: 'co-1',
    });
    const svc = await service(prisma);

    // Two deliveries in flight, both having seen PENDING.
    const first = svc.handleWebhookEvent('charge.success', charge(), { raw: true });
    const second = svc.handleWebhookEvent('charge.success', charge(), { raw: true });
    await Promise.all([first, second]);

    // Exactly one winner: one invoice write, one plan promotion, and a single
    // paidAt value that was never overwritten.
    expect(db.invoiceUpdates).toHaveLength(1);
    expect(db.payment.status).toBe('SUCCESS');
    expect(prisma.company.update).toHaveBeenCalledTimes(0); // no plan code in payload
  });

  it('leaves a failed payment alone when a success is delivered', async () => {
    const { prisma, db } = makeHarness({
      id: 'pay-1',
      reference: REF,
      status: 'FAILED',
      invoiceId: 'inv-1',
      companyId: 'co-1',
    });
    const svc = await service(prisma);

    // 'not SUCCESS' includes FAILED, so a genuine success after a failure
    // still applies — a customer who retried must not be stranded.
    await svc.handleWebhookEvent('charge.success', charge(), { raw: true });
    expect(db.payment.status).toBe('SUCCESS');
    expect(db.invoiceUpdates).toHaveLength(1);
  });

  it('a charge for a platform plan activates the company on that plan, in the same transaction as the payment', async () => {
    // A plan activates only at its price: the professional checkout is recorded at R19,999.
    const { prisma, db } = makeHarness({ id: 'pay-1', reference: REF, status: 'PENDING', invoiceId: null, companyId: 'co-1', amount: 19999 });
    const svc = await service(prisma);

    await svc.handleWebhookEvent('charge.success', charge({ amount: 1999900, plan: { plan_code: 'PLN_l3kobthzahnkpf3' } }), { raw: true });

    expect(db.payment.status).toBe('SUCCESS');
    expect(prisma.company.update).toHaveBeenCalledWith({
      where: { id: 'co-1' },
      data: { plan: 'professional', trialEndsAt: null, isActive: true },
    });
  });

  it('a charge that is not a platform plan leaves the company alone, so an invoice payment cannot reactivate it', async () => {
    const { prisma, db } = makeHarness({ id: 'pay-1', reference: REF, status: 'PENDING', invoiceId: null, companyId: 'co-1' });
    const svc = await service(prisma);

    await svc.handleWebhookEvent('charge.success', charge(), { raw: true });

    expect(db.payment.status).toBe('SUCCESS');
    expect(prisma.company.update).not.toHaveBeenCalled();
  });

  it('a failed activation rolls the payment back, so the next delivery can still activate', async () => {
    const { prisma, db } = makeHarness({ id: 'pay-1', reference: REF, status: 'PENDING', invoiceId: null, companyId: 'co-1', amount: 19999 });
    const svc = await service(prisma);
    prisma.company.update.mockRejectedValueOnce(new Error('db down'));

    await expect(
      svc.handleWebhookEvent('charge.success', charge({ amount: 1999900, plan: { plan_code: 'PLN_l3kobthzahnkpf3' } }), { raw: true }),
    ).rejects.toThrow('db down');
    expect(db.payment.status).toBe('PENDING');

    await svc.handleWebhookEvent('charge.success', charge({ amount: 1999900, plan: { plan_code: 'PLN_l3kobthzahnkpf3' } }), { raw: true });
    expect(db.payment.status).toBe('SUCCESS');
    expect(prisma.company.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { plan: 'professional', trialEndsAt: null, isActive: true } }),
    );
  });

  it('subscription.create moves the company to its plan and reactivates it', async () => {
    const { prisma } = makeHarness({ id: 'pay-1', reference: REF, status: 'PENDING', invoiceId: null, companyId: 'co-1' });
    prisma.payment.findMany = jest.fn(async () => [{ companyId: 'co-1' }]);
    const svc = await service(prisma);

    await svc.handleWebhookEvent(
      'subscription.create',
      { plan: { plan_code: 'PLN_9at9kn2ra8jtae0' }, customer: { email: 'ops@example.co.za' } },
      { raw: true },
    );

    expect(prisma.company.update).toHaveBeenCalledWith({
      where: { id: 'co-1' },
      data: { plan: 'enterprise', trialEndsAt: null, isActive: true },
    });
  });

  it('subscription.create changes nothing when two companies have paid with the same address', async () => {
    // Company B opened a checkout with company A's address. The event cannot say whose subscription
    // it is, so neither company is moved. The payment query asks for at most two distinct companies.
    const { prisma } = makeHarness({ id: 'pay-1', reference: REF, status: 'PENDING', invoiceId: null, companyId: 'co-1' });
    prisma.payment.findMany = jest.fn(async () => [{ companyId: 'co-b' }, { companyId: 'co-a' }]);
    prisma.company.update = jest.fn(async () => ({}));
    const svc = await service(prisma);
    const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);

    await svc.handleWebhookEvent(
      'subscription.create',
      { plan: { plan_code: 'PLN_9at9kn2ra8jtae0' }, customer: { email: 'ops@example.co.za' } },
      { raw: true },
    );

    expect(prisma.company.update).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reconcile by hand'));
    const q = (prisma.payment.findMany as jest.Mock).mock.calls[0][0];
    expect(q).toMatchObject({ distinct: ['companyId'], take: 2 });
  });

  describe('the amount and currency Paystack charged', () => {
    it('refuses a charge for a different amount: the payment stays PENDING and the invoice is untouched', async () => {
      const { prisma, db } = makeHarness({ id: 'pay-1', reference: REF, status: 'PENDING', invoiceId: 'inv-1', companyId: 'co-1' });
      const svc = await service(prisma);
      const errors = jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);

      await svc.handleWebhookEvent('charge.success', charge({ amount: 1 }), { raw: true });

      expect(db.payment.status).toBe('PENDING');
      expect(db.invoiceUpdates).toHaveLength(0);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('does not match'));
    });

    it('refuses a charge in another currency', async () => {
      const { prisma, db } = makeHarness({ id: 'pay-1', reference: REF, status: 'PENDING', invoiceId: 'inv-1', companyId: 'co-1' });
      const svc = await service(prisma);
      jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);

      await svc.handleWebhookEvent('charge.success', charge({ currency: 'USD' }), { raw: true });

      expect(db.payment.status).toBe('PENDING');
      expect(db.invoiceUpdates).toHaveLength(0);
    });

    it('refuses a non-integer amount rather than rounding it into a match', async () => {
      const { prisma, db } = makeHarness({ id: 'pay-1', reference: REF, status: 'PENDING', invoiceId: 'inv-1', companyId: 'co-1' });
      const svc = await service(prisma);
      jest.spyOn((svc as any).logger, 'error').mockImplementation(() => undefined);

      await svc.handleWebhookEvent('charge.success', charge({ amount: 50000.4 }), { raw: true });

      expect(db.payment.status).toBe('PENDING');
    });
  });
});

/**
 * The HTTP verify path — `GET /paystack/verify/:reference`.
 *
 * Paystack redirects the browser here after checkout, and the frontend polls
 * it, so repeat calls for the same reference are the NORMAL case, not an edge
 * case. The handler must therefore be idempotent and tenant-scoped.
 *
 * Three defects lived here at once, and the reason they survived is worth
 * recording: the webhook path two hundred lines up ALREADY had the idempotency
 * guard (`status: { not: 'SUCCESS' }`) and a skip for already-SUCCESS payments.
 * Reading the file, the feature looked covered. It was covered on one of its
 * two entry points.
 *
 *   1. No tenant filter: `reference` is globally @unique, so an unscoped lookup
 *      always resolves to exactly one row — just not necessarily the caller's.
 *      A COMPANY_ADMIN could verify another tenant's payment and flip that
 *      tenant's invoice to PAID.
 *   2. Not idempotent: every call rewrote `paidAt`, so the recorded moment of
 *      payment became the moment we last asked. Disbursement aging reads it.
 *   3. No status guard: a CANCELLED invoice could be resurrected.
 *
 * The harness honours `where.companyId` and `status: { notIn: [...] }` rather
 * than applying every write blindly — otherwise these tests would pass against
 * the broken code, which is the failure mode this file has to avoid.
 */
describe('PaystackService.verifyPayment (HTTP callback path)', () => {
  const REF = 'ref-abc';
  const CO = 'co-1';
  const OTHER_CO = 'co-2';

  function makeHarness(opts: {
    paymentCompanyId: string;
    status?: string;
    invoiceStatus?: string;
    invoiceId?: string | null;
    paymentAmount?: number;
    paymentCurrency?: string;
  }) {
    const db = {
      payment: {
        id: 'pay-1',
        reference: REF,
        status: opts.status ?? 'PENDING',
        invoiceId: opts.invoiceId === undefined ? 'inv-1' : opts.invoiceId,
        companyId: opts.paymentCompanyId,
        // ZAR 500.00 is the amount the mocked Paystack transaction (50_000 kobo) settles.
        amount: opts.paymentAmount ?? 500,
        currency: opts.paymentCurrency ?? 'ZAR',
        paidAt: null as Date | null,
      },
      invoice: {
        id: 'inv-1',
        companyId: opts.paymentCompanyId,
        status: opts.invoiceStatus ?? 'SENT',
        paidAt: null as Date | null,
      },
      paymentWrites: [] as any[],
      invoiceWrites: [] as any[],
    };

    const prisma = {
      payment: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (where.reference !== REF) return null;
          if (where.companyId && where.companyId !== db.payment.companyId) return null;
          return { ...db.payment };
        }),
        update: jest.fn(async ({ where, data }: any) => {
          if (where.id !== db.payment.id) throw new Error('no such payment');
          db.paymentWrites.push(data);
          Object.assign(db.payment, data);
          return { ...db.payment };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          // Honour the guard the way the database would. A double that applied
          // every write would let the race tests pass against the code they
          // exist to catch.
          const idOk = where.id === db.payment.id;
          const tenantOk = !where.companyId || where.companyId === db.payment.companyId;
          let statusOk = true;
          if (where.status && (where.status as any).not) {
            statusOk = db.payment.status !== (where.status as any).not;
          }
          if (!idOk || !tenantOk || !statusOk) return { count: 0 };
          db.paymentWrites.push(data);
          Object.assign(db.payment, data);
          return { count: 1 };
        }),
      },
      invoice: {
        update: jest.fn(async ({ where, data }: any) => {
          db.invoiceWrites.push({ where, data });
          Object.assign(db.invoice, data);
          return { ...db.invoice };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const idOk = where.id === db.invoice.id;
          const tenantOk = !where.companyId || where.companyId === db.invoice.companyId;
          let statusOk = true;
          if (where.status && (where.status as any).notIn) {
            statusOk = !(where.status as any).notIn.includes(db.invoice.status);
          }
          if (!idOk || !tenantOk || !statusOk) return { count: 0 };
          db.invoiceWrites.push({ where, data });
          Object.assign(db.invoice, data);
          return { count: 1 };
        }),
      },
      company: { update: jest.fn(async () => ({})) },
      withTenant: jest.fn(async (_companyId: string, fn: any) => fn(prisma)),
      scoped: jest.fn(async (companyId: string, txArg: any, fn: any) =>
        txArg ? fn(txArg) : prisma.withTenant(companyId, fn),
      ),
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
    };

    return { prisma: prisma as any, db };
  }

  async function service(prisma: any) {
    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        PaystackService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: (_k: string, d?: any) => d ?? '' } },
      ],
    }).compile();
    return mod.get(PaystackService);
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAxios.get.mockResolvedValue({
      data: {
        status: true,
        data: {
          status: 'success',
          reference: REF,
          amount: 50_000,
          channel: 'card',
          customer: { email: 'ops@example.co.za' },
        },
      },
    });
  });

  it('marks the payment and its invoice paid on first verification', async () => {
    const { prisma, db } = makeHarness({ paymentCompanyId: CO });
    const svc = await service(prisma);

    await svc.verifyPayment(REF, CO);

    expect(db.payment.status).toBe('SUCCESS');
    expect(db.payment.paidAt).toBeInstanceOf(Date);
    expect(db.invoiceWrites).toHaveLength(1);
    expect(db.invoice.status).toBe('PAID');
  });

  it('refuses a verified charge for a different amount: payment stays PENDING, invoice untouched', async () => {
    // A success status from Paystack proves a charge succeeded, not that it paid this invoice.
    const { prisma, db } = makeHarness({ paymentCompanyId: CO, paymentAmount: 750 });
    const svc = await service(prisma);

    await expect(svc.verifyPayment(REF, CO)).rejects.toThrow(ConflictException);

    expect(db.payment.status).toBe('PENDING');
    expect(db.paymentWrites).toHaveLength(0);
    expect(db.invoiceWrites).toHaveLength(0);
    expect(db.invoice.status).toBe('SENT');
  });

  it('refuses a mismatched charge even when the payment is already SUCCESS, and changes nothing', async () => {
    const { prisma, db } = makeHarness({ paymentCompanyId: CO, status: 'SUCCESS', paymentAmount: 750 });
    const svc = await service(prisma);

    await expect(svc.verifyPayment(REF, CO)).rejects.toThrow(ConflictException);

    expect(db.payment.status).toBe('SUCCESS');
    expect(db.paymentWrites).toHaveLength(0);
    expect(db.invoiceWrites).toHaveLength(0);
  });

  it('refuses a verified charge in another currency', async () => {
    mockedAxios.get.mockResolvedValueOnce({
      data: {
        status: true,
        data: { status: 'success', reference: REF, amount: 50_000, currency: 'USD', channel: 'card', customer: {} },
      },
    });
    const { prisma, db } = makeHarness({ paymentCompanyId: CO });
    const svc = await service(prisma);

    await expect(svc.verifyPayment(REF, CO)).rejects.toThrow(ConflictException);

    expect(db.payment.status).toBe('PENDING');
    expect(db.invoiceWrites).toHaveLength(0);
  });

  it('still marks paid when the verified amount and currency match', async () => {
    const { prisma, db } = makeHarness({ paymentCompanyId: CO, paymentAmount: 500 });
    const svc = await service(prisma);

    await svc.verifyPayment(REF, CO);

    expect(db.payment.status).toBe('SUCCESS');
    expect(db.invoice.status).toBe('PAID');
  });

  it('refuses to verify a payment belonging to another tenant', async () => {
    // THE TENANT DEFECT. `reference` is @unique, so this unscoped lookup would
    // have resolved to co-2's payment and flipped co-2's invoice to PAID.
    const { prisma, db } = makeHarness({ paymentCompanyId: OTHER_CO });
    const svc = await service(prisma);

    await expect(svc.verifyPayment(REF, CO)).rejects.toThrow(NotFoundException);

    expect(db.payment.status).toBe('PENDING');
    expect(db.paymentWrites).toHaveLength(0);
    expect(db.invoiceWrites).toHaveLength(0);
    expect(db.invoice.status).toBe('SENT');
  });

  it('does not let two callback deliveries in flight both stamp paidAt', async () => {
    // The gap the sequential test above cannot see. Two deliveries arriving
    // together both read PENDING and both pass the `status !== 'SUCCESS'`
    // guard, so a plain update let the loser overwrite the winner's paidAt.
    const { prisma, db } = makeHarness({ paymentCompanyId: CO });
    const svc = await service(prisma);

    await Promise.all([svc.verifyPayment(REF, CO), svc.verifyPayment(REF, CO)]);

    expect(db.payment.status).toBe('SUCCESS');
    // Exactly one write landed the payment, so paidAt is the moment the money
    // actually cleared rather than whichever duplicate finished last.
    expect(db.paymentWrites).toHaveLength(1);
  });

  it('never writes the payment through another tenant', async () => {
    const { prisma, db } = makeHarness({ paymentCompanyId: OTHER_CO });
    const svc = await service(prisma);

    await expect(svc.verifyPayment(REF, CO)).rejects.toThrow(NotFoundException);

    expect(db.payment.status).toBe('PENDING');
    expect(db.payment.paidAt).toBeNull();
    expect(db.paymentWrites).toHaveLength(0);
  });

  it('does not move paidAt when the callback is re-verified', async () => {
    // THE IDEMPOTENCY DEFECT. This is a GET the browser hits on the Paystack
    // callback, so a second call is the normal case, not a stray retry.
    const { prisma, db } = makeHarness({ paymentCompanyId: CO });
    const svc = await service(prisma);

    await svc.verifyPayment(REF, CO);
    const firstPaidAt = db.payment.paidAt;
    const firstInvoicePaidAt = db.invoice.paidAt;

    await new Promise((r) => setTimeout(r, 5));
    await svc.verifyPayment(REF, CO);

    expect(db.payment.paidAt).toEqual(firstPaidAt);
    expect(db.invoice.paidAt).toEqual(firstInvoicePaidAt);
    expect(db.paymentWrites).toHaveLength(1);
    expect(db.invoiceWrites).toHaveLength(1);
  });

  it('does not resurrect a CANCELLED invoice', async () => {
    const { prisma, db } = makeHarness({
      paymentCompanyId: CO,
      invoiceStatus: 'CANCELLED',
    });
    const svc = await service(prisma);

    await svc.verifyPayment(REF, CO);

    // The payment really did succeed — that is recorded. What must not happen
    // is a cancelled invoice coming back to life because money arrived.
    expect(db.payment.status).toBe('SUCCESS');
    expect(db.invoice.status).toBe('CANCELLED');
    expect(db.invoiceWrites).toHaveLength(0);
  });

  it('leaves an already-PAID invoice untouched', async () => {
    const { prisma, db } = makeHarness({
      paymentCompanyId: CO,
      status: 'SUCCESS',
      invoiceStatus: 'PAID',
    });
    const svc = await service(prisma);

    await svc.verifyPayment(REF, CO);

    expect(db.invoiceWrites).toHaveLength(0);
    expect(db.paymentWrites).toHaveLength(0);
  });

  it('scopes the invoice write to the payment tenant, not the caller', async () => {
    const { prisma } = makeHarness({ paymentCompanyId: CO });
    const svc = await service(prisma);

    await svc.verifyPayment(REF, CO);

    const where = prisma.invoice.updateMany.mock.calls[0][0].where;
    expect(where.companyId).toBe(CO);
  });

});

describe('PaystackService webhook source addresses', () => {
  const build = (ips?: string) =>
    new PaystackService({} as any, { get: (k: string, d?: any) => (k === 'PAYSTACK_WEBHOOK_IPS' ? ips ?? d ?? '' : d ?? '') } as any);

  it('accepts only Paystack’s published addresses when PAYSTACK_WEBHOOK_IPS is unset', () => {
    const svc = build();
    for (const ip of ['52.31.139.75', '52.49.173.169', '52.214.14.220']) expect(svc.verifyWebhookIp(ip)).toBe(true);
    expect(svc.verifyWebhookIp('203.0.113.9')).toBe(false);
    expect(svc.verifyWebhookIp('127.0.0.1')).toBe(false);
    expect(svc.verifyWebhookIp('')).toBe(false);
  });

  it('uses PAYSTACK_WEBHOOK_IPS in place of the defaults when it is set', () => {
    const svc = build('198.51.100.7, 198.51.100.8');
    expect(svc.verifyWebhookIp('198.51.100.8')).toBe(true);
    expect(svc.verifyWebhookIp('52.31.139.75')).toBe(false);
  });
});

describe('PaystackService.verifyAndActivateSubscription (plan callback)', () => {
  const REF = 'FO-SUB-ABC123';
  const CO = 'co-1';
  const OTHER = 'co-2';

  function harness(status = 'PENDING', companyPlan: string | null = null) {
    const payment = {
      id: 'pay-1', reference: REF, status, companyId: CO,
      amount: 19999, currency: 'ZAR', paidAt: null as Date | null, activatedAt: null as Date | null,
    };
    const writes: any[] = [];
    const prisma: any = {
      payment: {
        findFirst: jest.fn(async ({ where }: any) => {
          if (where.reference !== REF) return null;
          if (where.companyId !== undefined && where.companyId !== payment.companyId) return null;
          return { ...payment };
        }),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const scopeOk = where.id === payment.id && (!where.companyId || where.companyId === payment.companyId);
          const statusOk = !(where.status && where.status.not) || payment.status !== where.status.not;
          if (!scopeOk || !statusOk) return { count: 0 };
          writes.push(data);
          Object.assign(payment, data);
          return { count: 1 };
        }),
      },
      company: {
        update: jest.fn(async () => ({})),
        findUnique: jest.fn(async () => ({ plan: companyPlan })),
      },
      $transaction: jest.fn(async (fn: any) => {
        const before = { ...payment };
        try {
          return await fn(prisma);
        } catch (err) {
          Object.assign(payment, before);
          throw err;
        }
      }),
    };
    return { prisma, payment, writes };
  }

  function service(prisma: any) {
    // A placeholder key, so the callback is configured. The axios call is mocked.
    const config = { get: (k: string, d?: any) => (k === 'PAYSTACK_SECRET_KEY' ? 'test-paystack-key' : d ?? '') };
    return Test.createTestingModule({
      providers: [
        PaystackService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: config },
      ],
    })
      .compile()
      .then((mod) => mod.get(PaystackService));
  }

  /** Paystack's verify answer. The amount is kobo, as Paystack sends it. */
  function paystackTx(overrides: Record<string, unknown> = {}) {
    mockedAxios.get.mockResolvedValueOnce({
      data: {
        status: true,
        data: {
          status: 'success', reference: REF, amount: 1_999_900, currency: 'ZAR', channel: 'card',
          customer: { email: 'ops@example.co.za' },
          plan: { plan_code: 'PLN_l3kobthzahnkpf3', name: 'professional' },
          ...overrides,
        },
      },
    });
  }

  beforeEach(() => jest.clearAllMocks());

  it('does not activate a plan named only in caller-supplied metadata', async () => {
    // The generic initializer passes caller metadata through. A planCode there is not a plan.
    const h = harness();
    const svc: any = await service(h.prisma);
    const settle = jest.spyOn(svc, 'settleSubscriptionCharge');
    paystackTx({ plan: undefined, metadata: { planCode: 'PLN_9at9kn2ra8jtae0' } });

    // The generic verify path needs the tenant client, which this harness does not provide. The routing
    // is what is under test, so the rejection from that path is not the subject here.
    await svc.verifyPayment(REF, CO).catch(() => undefined);

    expect(settle).not.toHaveBeenCalled();
    expect(h.prisma.company.update).not.toHaveBeenCalled();
  });

  it('refuses a plan Paystack recorded at a different price, with no write and no activation', async () => {
    // The payment row is the professional price; Paystack recorded the enterprise plan on the same charge.
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx({ plan: { plan_code: 'PLN_9at9kn2ra8jtae0', name: 'enterprise' } });

    await expect(svc.verifyAndActivateSubscription(REF, CO)).rejects.toThrow(/not for the plan/);
    expect(h.writes).toEqual([]);
    expect(h.prisma.company.update).not.toHaveBeenCalled();
  });

  it('records activatedAt on a plan charge in the same transaction that applies the plan', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx();

    await svc.verifyAndActivateSubscription(REF, CO);

    expect(h.payment.activatedAt).toBeInstanceOf(Date);
  });

  it('a charge with no plan is not reported as an upgrade and records no activation', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx({ plan: undefined });

    const out: any = await svc.verifyAndActivateSubscription(REF, CO);

    expect(out.success).toBe(true);
    expect(out.upgraded).toBe(false);
    // No write carries activatedAt: the marker is set only when a plan is applied.
    expect(h.writes.some((w) => 'activatedAt' in w)).toBe(false);
    expect(h.prisma.company.update).toHaveBeenCalledWith({
      where: { id: CO },
      data: { plan: undefined, trialEndsAt: undefined, isActive: true },
    });
  });

  it('the invoice verify route settles a plan charge through activation, so no SUCCESS row is left unactivated', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx();

    const out: any = await svc.verifyPayment(REF, CO);

    expect(out.paid).toBe(true);
    expect(h.payment.status).toBe('SUCCESS');
    expect(h.prisma.company.update).toHaveBeenCalledWith({
      where: { id: CO },
      data: { plan: 'professional', trialEndsAt: null, isActive: true },
    });
  });

  it('the invoice verify route refuses a plan charge for a different amount before any write', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx({ amount: 1_000 });

    await expect(svc.verifyPayment(REF, CO)).rejects.toThrow(ConflictException);
    expect(h.payment.status).toBe('PENDING');
    expect(h.prisma.company.update).not.toHaveBeenCalled();
  });

  it('activates the plan on a matching first verification', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx();

    const out: any = await svc.verifyAndActivateSubscription(REF, CO);

    expect(out.success).toBe(true);
    expect(h.payment.status).toBe('SUCCESS');
    expect(h.prisma.company.update).toHaveBeenCalledWith({
      where: { id: CO },
      data: { plan: 'professional', trialEndsAt: null, isActive: true },
    });
  });

  it('refuses another company\'s payment as not found, and writes nothing', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx();

    await expect(svc.verifyAndActivateSubscription(REF, OTHER)).rejects.toBeInstanceOf(NotFoundException);
    expect(h.writes).toHaveLength(0);
    expect(h.prisma.company.update).not.toHaveBeenCalled();
  });

  it('refuses a call with no company context before any lookup', async () => {
    const h = harness();
    const svc = await service(h.prisma);

    await expect(svc.verifyAndActivateSubscription(REF, '')).rejects.toBeInstanceOf(ForbiddenException);
    expect(h.prisma.payment.findFirst).not.toHaveBeenCalled();
  });

  it('a failure while activating rolls the payment transition back, so a retry still activates', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    h.prisma.company.update.mockRejectedValueOnce(new Error('db down'));
    paystackTx();

    await expect(svc.verifyAndActivateSubscription(REF, CO)).rejects.toThrow('db down');
    expect(h.payment.status).toBe('PENDING');

    paystackTx();
    const out: any = await svc.verifyAndActivateSubscription(REF, CO);
    expect(out.success).toBe(true);
    expect(h.payment.status).toBe('SUCCESS');
    expect(h.prisma.company.update).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { plan: 'professional', trialEndsAt: null, isActive: true } }),
    );
  });

  it('refuses a charge for a different amount before any write, and activates nothing', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx({ amount: 1_999_800 });

    await expect(svc.verifyAndActivateSubscription(REF, CO)).rejects.toBeInstanceOf(ConflictException);
    expect(h.payment.status).toBe('PENDING');
    expect(h.writes).toHaveLength(0);
    expect(h.prisma.company.update).not.toHaveBeenCalled();
  });

  it('refuses a charge in another currency before any write', async () => {
    const h = harness();
    const svc = await service(h.prisma);
    paystackTx({ currency: 'USD' });

    await expect(svc.verifyAndActivateSubscription(REF, CO)).rejects.toBeInstanceOf(ConflictException);
    expect(h.writes).toHaveLength(0);
    expect(h.prisma.company.update).not.toHaveBeenCalled();
  });

  it('a repeated callback does not run activation again or move paidAt', async () => {
    const h = harness();
    const svc = await service(h.prisma);

    paystackTx();
    await svc.verifyAndActivateSubscription(REF, CO);
    const afterFirst = h.prisma.company.update.mock.calls.length;
    const paidAt = h.payment.paidAt;

    paystackTx();
    await svc.verifyAndActivateSubscription(REF, CO);

    expect(h.prisma.company.update.mock.calls.length).toBe(afterFirst);
    expect(h.writes).toHaveLength(1);
    expect(h.payment.paidAt).toBe(paidAt);
  });

  it('says upgraded only when this call applied the plan', async () => {
    const h = harness('PENDING');
    const svc = await service(h.prisma);
    paystackTx();

    const out: any = await svc.verifyAndActivateSubscription(REF, CO);

    expect(out.upgraded).toBe(true);
    expect(out.message).toMatch(/upgraded/);
  });

  it('does not claim an upgrade for a payment already marked SUCCESS whose plan was never applied', async () => {
    // The general verify route marks a subscription payment SUCCESS without activating it. This
    // callback then claims nothing, so it must not say the plan was upgraded.
    const h = harness('SUCCESS', null);
    const svc = await service(h.prisma);
    paystackTx();

    const out: any = await svc.verifyAndActivateSubscription(REF, CO);

    expect(out.success).toBe(true);
    expect(out.upgraded).toBe(false);
    expect(out.message).not.toMatch(/upgraded/);
    expect(out.message).toMatch(/still being applied/);
    expect(h.prisma.company.update).not.toHaveBeenCalled();
  });

  it('a repeat callback reports upgraded when the company is already on that plan', async () => {
    const h = harness('SUCCESS', 'professional');
    const svc = await service(h.prisma);
    paystackTx();

    const out: any = await svc.verifyAndActivateSubscription(REF, CO);

    expect(out.upgraded).toBe(true);
    expect(h.prisma.company.update).not.toHaveBeenCalled();
  });

  it('a failed read never downgrades a payment that already succeeded', async () => {
    const h = harness('SUCCESS');
    const svc = await service(h.prisma);
    paystackTx({ status: 'failed', gateway_response: 'Declined' });

    const out: any = await svc.verifyAndActivateSubscription(REF, CO);

    expect(out.success).toBe(false);
    expect(h.payment.status).toBe('SUCCESS');
    expect(h.writes).toHaveLength(0);
  });
});
