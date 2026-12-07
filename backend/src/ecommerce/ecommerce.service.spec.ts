import * as crypto from 'crypto';
import { EcommerceService } from './ecommerce.service';

/**
 * E-COMMERCE — Shopify / WooCommerce orders becoming waybills.
 *
 * Two defects, both in order intake, both silent:
 *
 *   1. Idempotency matched on a bare `shopify:<id>` substring. Shopify order
 *      ids are numeric, so order 12 collided with order 123 — a retry of 12
 *      arriving after 123 had landed was skipped as a duplicate and the order
 *      was lost. That is the duplicate check firing exactly when it should not.
 *
 *   2. `trackingNumber` is unique per company but derived from `count() + 1`,
 *      so two orders landing together computed the same number and the second
 *      insert raised P2002. Unhandled, a burst of webhooks became a 500 and a
 *      lost order.
 *
 * The signature verification was already correct — it fails closed when no
 * secret is configured — and that is locked in here too.
 */

const COMPANY = 'co-1';
const VICTIM = 'co-2';
const SECRET = 'whsec_test_secret';

const matches = (row: any, where: any) =>
  Object.entries(where ?? {}).every(([k, v]) => (v === undefined ? true : row[k] === v));

const containsMatch = (value: string | null | undefined, needle: any) =>
  typeof value === 'string' && typeof needle === 'string' && value.includes(needle);

function makeHarness(opts: { entitled?: boolean } = {}) {
  const waybills: any[] = [];
  const tenants: string[] = [];
  const bareOps: string[] = [];
  // Operations grouped by transaction, so a test can assert two statements
  // SHARE one rather than merely that each ran inside one.
  const txOps: string[][] = [];
  let current: string[] | null = null;
  let activeTenant: string | null = null;
  const record = (op: string, isTx: boolean) => {
    if (isTx && current) current.push(op);
    else {
      bareOps.push(op);
      txOps.push([op]);
    }
  };
  let seq = 0;
  let raceHook: (() => void) | null = null;

  const makeWaybillDelegate = (isTx: boolean) => ({
    create: jest.fn(async ({ data }: any) => {
      if (activeTenant === null || data.companyId !== activeTenant) {
        const err: any = new Error('new row violates row-level security policy for table "waybills"');
        err.code = '42501';
        throw err;
      }
      // Mirrors @@unique([trackingNumber, companyId]).
      if (waybills.some((w) => w.trackingNumber === data.trackingNumber && w.companyId === data.companyId)) {
        const err: any = new Error('Unique constraint failed on the fields: (`trackingNumber`,`companyId`)');
        err.code = 'P2002';
        throw err;
      }
      // Simulate a concurrent request winning the same number.
      if (raceHook) {
        const hook = raceHook;
        raceHook = null;
        hook();
        const err: any = new Error('Unique constraint failed');
        err.code = 'P2002';
        throw err;
      }
      record('create', isTx);
      const row = { id: `wb-${++seq}`, ...data };
      waybills.push(row);
      return { ...row };
    }),
    count: jest.fn(async ({ where }: any) => {
      record('count', isTx);
      return waybills.filter((w) => w.companyId === activeTenant && matches(w, where)).length;
    }),
    findFirst: jest.fn(async ({ where }: any) => {
      // `description: { contains }` is an operator object, not a value to
      // compare — strip it before the generic term-by-term match and apply it
      // separately, the way Prisma would.
      const { description, ...rest } = where ?? {};
      record('findFirst', isTx);
      const found = waybills.find((w) => {
        if (w.companyId !== activeTenant) return false;
        if (!matches(w, rest)) return false;
        if (description && typeof description === 'object' && 'contains' in description) {
          return containsMatch(w.description, description.contains);
        }
        return true;
      });
      return found ?? null;
    }),
  });

  const bareWaybill = makeWaybillDelegate(false);
  const txWaybill = makeWaybillDelegate(true);
  const company = { findMany: jest.fn(async () => [{ id: COMPANY }, { id: VICTIM }]) };

  const prisma: any = {
    waybill: bareWaybill,
    company,
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      tenants.push(companyId);
      const prevTenant = activeTenant;
      const prevCurrent = current;
      activeTenant = companyId;
      current = [];
      txOps.push(current);
      const tx = { waybill: txWaybill, company };
      try {
        return await fn(tx);
      } finally {
        activeTenant = prevTenant;
        current = prevCurrent;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('scoped requires a non-empty companyId');
      }
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
    __waybills: waybills,
    __tenants: tenants,
    __txOps: txOps,
    __bareOps: bareOps,
  };
  const config: any = { get: jest.fn((_k: string, d?: any) => d) };
  const billing: any = { hasFeature: jest.fn(async () => opts.entitled !== false) };
  const creds: any = {
    resolveCompanyByRef: jest.fn(async () => null),
    getDecrypted: jest.fn(async () => null),
  };

  return {
    prisma,
    tx: { waybill: txWaybill, company },
    billing,
    creds,
    svc: new EcommerceService(prisma, config, billing, creds, prisma as any),
    /** Make the next create() fail as though another request took the number. */
    collideOnce: (winner?: any) => {
      raceHook = () => {
        if (winner) waybills.push(winner);
      };
    },
  };
}

const shopifyOrder = (over: any = {}) => ({
  id: 123, order_number: 1001, total_price: '250.00',
  shipping_address: { first_name: 'Thabo', last_name: 'Mokoena', address1: '1 Main Rd', city: 'Joburg', phone: '0820000000' },
  customer: { first_name: 'Thabo' },
  line_items: [{ grams: 500, quantity: 2 }],
  ...over,
});

const wooOrder = (over: any = {}) => ({
  id: 123, number: 1001, total: '250.00',
  shipping: { first_name: 'Thabo', last_name: 'Mokoena', address_1: '1 Main Rd', city: 'Joburg' },
  billing: { phone: '0820000000' },
  line_items: [{ weight: 1.5, quantity: 2 }],
  ...over,
});

describe('EcommerceService — order intake', () => {
  it('creates a waybill from a Shopify order', async () => {
    const h = makeHarness();
    const out: any = await h.svc.processShopifyOrder(shopifyOrder(), COMPANY);

    expect(out.status).toEqual('created');
    expect(h.prisma.__waybills[0].description).toContain('shopify:123');
    expect(h.prisma.__waybills[0].recipientName).toEqual('Thabo Mokoena');
    expect(h.prisma.__waybills[0].companyId).toEqual(COMPANY);
  });

  it('reports a duplicate when the same order arrives twice', async () => {
    const h = makeHarness();
    await h.svc.processShopifyOrder(shopifyOrder(), COMPANY);

    const out: any = await h.svc.processShopifyOrder(shopifyOrder(), COMPANY);

    expect(out.status).toEqual('duplicate');
    expect(h.prisma.__waybills).toHaveLength(1);
  });

  it('does not mistake a shorter order id for a longer one', async () => {
    // FAILED BEFORE: the marker was a bare `shopify:12`, which is a substring of
    // `shopify:123 #1001`. Order 12 arriving after 123 — a retry, or a backfill
    // processed out of order — was skipped as a duplicate and silently lost.
    const h = makeHarness();
    await h.svc.processShopifyOrder(shopifyOrder({ id: 123 }), COMPANY);

    const out: any = await h.svc.processShopifyOrder(shopifyOrder({ id: 12 }), COMPANY);

    expect(out.status).toEqual('created');
    expect(h.prisma.__waybills).toHaveLength(2);
  });

  it('does not mistake a shorter WooCommerce id for a longer one', async () => {
    const h = makeHarness();
    await h.svc.processWooCommerceOrder(wooOrder({ id: 123 }), COMPANY);

    const out: any = await h.svc.processWooCommerceOrder(wooOrder({ id: 12 }), COMPANY);

    expect(out.status).toEqual('created');
    expect(h.prisma.__waybills).toHaveLength(2);
  });

  it('ignores orders for a tenant without the entitlement', async () => {
    const h = makeHarness({ entitled: false });
    const out: any = await h.svc.processShopifyOrder(shopifyOrder(), COMPANY);
    expect(out.status).toEqual('feature_disabled');
    expect(h.prisma.__waybills).toHaveLength(0);
  });

  it('scopes the duplicate check to the caller', async () => {
    const h = makeHarness();
    h.prisma.__waybills.push({
      id: 'wb-other', companyId: VICTIM, description: 'shopify:123 #1001', trackingNumber: 'x',
    });

    const out: any = await h.svc.processShopifyOrder(shopifyOrder(), COMPANY);

    expect(out.status).toEqual('created');
  });
});

describe('EcommerceService — tracking-number collisions', () => {
  it('takes a fresh number when another request claimed the first', async () => {
    // FAILED BEFORE: P2002 propagated out of processShopifyOrder, so an
    // ordinary burst of webhooks returned a 500 and lost the order.
    const h = makeHarness();
    h.collideOnce();

    const out: any = await h.svc.processShopifyOrder(shopifyOrder(), COMPANY);

    expect(out.status).toEqual('created');
    expect(h.tx.waybill.create).toHaveBeenCalledTimes(2);
    expect(h.prisma.waybill.create).not.toHaveBeenCalled();
  });

  it('reports a duplicate when the same order won the race', async () => {
    const h = makeHarness();
    // The concurrent winner lands between our insert failing and the re-check.
    h.collideOnce({ id: 'wb-win', companyId: COMPANY, description: 'shopify:123 #1001', trackingNumber: 'FO26000001' });

    const out: any = await h.svc.processShopifyOrder(shopifyOrder(), COMPANY);

    expect(out.status).toEqual('duplicate');
    expect(out.waybillId).toEqual('wb-win');
  });

  it('rethrows anything that is not a unique violation', async () => {
    const h = makeHarness();
    const origWithTenant = h.prisma.withTenant;
    h.prisma.withTenant = jest.fn(async (cid: string, fn: any) =>
      origWithTenant(cid, (tx: any) => {
        tx.waybill.create = jest.fn().mockRejectedValueOnce(new Error('connection lost'));
        return fn(tx);
      }),
    );
    await expect(h.svc.processShopifyOrder(shopifyOrder(), COMPANY)).rejects.toThrow('connection lost');
  });
});

describe('EcommerceService — webhook signature verification', () => {
  const body = Buffer.from('{"id":123}');
  const sign = (secret: string) => crypto.createHmac('sha256', secret).update(body).digest('base64');

  it('accepts a correctly signed Shopify payload', async () => {
    const h = makeHarness();
    h.creds.getDecrypted.mockResolvedValue({ config: {}, secrets: { webhookSecret: SECRET } });
    expect(await h.svc.verifyShopifySignature(body, sign(SECRET), COMPANY)).toBe(true);
  });

  it('rejects a wrongly signed Shopify payload', async () => {
    const h = makeHarness();
    h.creds.getDecrypted.mockResolvedValue({ config: {}, secrets: { webhookSecret: SECRET } });
    expect(await h.svc.verifyShopifySignature(body, sign('other-secret'), COMPANY)).toBe(false);
  });

  it.each([
    ['shopify', 'verifyShopifySignature'],
    ['woocommerce', 'verifyWooCommerceSignature'],
  ])('fails closed for %s when no secret is configured', async (_p, method) => {
    // No secret means no way to trust the payload. This already behaved
    // correctly; it is asserted so it stays that way.
    const h = makeHarness();
    h.creds.getDecrypted.mockResolvedValue(null);
    const out = await (h.svc as any)[method](body, sign(SECRET), COMPANY);
    expect(out).toBe(false);
  });

  it.each([
    ['shopify', 'verifyShopifySignature'],
    ['woocommerce', 'verifyWooCommerceSignature'],
  ])('rejects %s payloads carrying no signature', async (_p, method) => {
    const h = makeHarness();
    h.creds.getDecrypted.mockResolvedValue({ config: {}, secrets: { webhookSecret: SECRET } });
    expect(await (h.svc as any)[method](body, '', COMPANY)).toBe(false);
  });
});

/**
 * Tracking-number allocation — the write that decides row ownership.
 *
 * `create` was invisible to tenant-scope-audit until the scanner learned the
 * operation, which is why the insert that stamps companyId onto a waybill was
 * never examined.
 *
 * What the fix buys is that the COUNT allocating the number and the INSERT
 * consuming it are issued in ONE tenant context, so RLS checks the companyId
 * this method wrote. Note what it does NOT buy: withTenant sets no isolation
 * level, so two concurrent webhooks can still read the same count and be
 * handed the same tracking number even inside separate transactions. That
 * collision is caught by @@unique([trackingNumber, companyId]) and the P2002
 * retry below, not by the transaction — see the collision test.
 */
describe('EcommerceService — tracking-number allocation', () => {
  it('counts and inserts inside a tenant context', async () => {
    const h = makeHarness();
    await h.svc.processShopifyOrder(shopifyOrder(1001), COMPANY);

    expect(h.prisma.__tenants.length).toBeGreaterThan(0);
    expect(h.prisma.__tenants.every((t) => t === COMPANY)).toBe(true);
  });

  it('takes the count and the insert in the SAME transaction', async () => {
    // Pinned for shape, not for atomicity: withTenant sets no isolation level,
    // so these run at read committed and two concurrent callers CAN still be
    // handed the same count. What stops that is @@unique([trackingNumber,
    // companyId]) and the P2002 retry, not the transaction.
    //
    // What the transaction does buy: the insert is issued in the same tenant
    // context the count was taken in, and the pair commits or rolls back
    // together. Asserted so the two statements cannot drift apart.
    //
    const h = makeHarness();
    await h.svc.processShopifyOrder(shopifyOrder(1002), COMPANY);

    const allocation = h.prisma.__txOps.find((ops) => ops.includes('create'));
    expect(allocation).toEqual(['count', 'create']);
  });

  it('stamps the row with the tenant the context was opened for', async () => {
    const h = makeHarness();
    await h.svc.processShopifyOrder(shopifyOrder(1003), COMPANY);

    const created = h.prisma.__waybills.find((w) => w.trackingNumber);
    expect(created.companyId).toBe(COMPANY);
  });

  it('opens a fresh transaction for the retry after a collision', async () => {
    // A Postgres transaction cannot continue after an error, so the recovery
    // read has to run in a new one. Asserted so a future change cannot move it
    // inside the transaction it failed in and quietly stop working.
    const h = makeHarness();
    h.collideOnce({
      id: 'wb-other', companyId: COMPANY, trackingNumber: 'FO26000001',
      description: 'shopify:123 #1001',
    });

    const out = await h.svc.processShopifyOrder(shopifyOrder(), COMPANY);

    expect(out.status).toBe('duplicate');
    // The recovery read is on its own: the transaction that hit the P2002 is
    // aborted and cannot be continued.
    const readBack = h.prisma.__txOps.find(
      (ops) => ops.includes('findFirst') && !ops.includes('create'),
    );
    expect(readBack).toEqual(['findFirst']);
  });

  it('runs Shopify and WooCommerce idempotency reads inside withTenant with zero bare ops', async () => {
    const h = makeHarness();
    const firstShop = await h.svc.processShopifyOrder(shopifyOrder({ id: 501, order_number: 5001 }), COMPANY);
    const dupShop = await h.svc.processShopifyOrder(shopifyOrder({ id: 501, order_number: 5001 }), COMPANY);
    const firstWoo = await h.svc.processWooCommerceOrder(wooOrder({ id: 601, number: 6001 }), COMPANY);
    const dupWoo = await h.svc.processWooCommerceOrder(wooOrder({ id: 601, number: 6001 }), COMPANY);

    expect(firstShop.status).toBe('created');
    expect(dupShop.status).toBe('duplicate');
    expect(firstWoo.status).toBe('created');
    expect(dupWoo.status).toBe('duplicate');
    expect(h.prisma.__bareOps).toEqual([]);
    expect(h.prisma.__tenants).toEqual([
      COMPANY, COMPANY, // shopify create (idempotency check + allocation)
      COMPANY,          // shopify duplicate short-circuit
      COMPANY, COMPANY, // woo create (idempotency check + allocation)
      COMPANY,          // woo duplicate short-circuit
    ]);
  });
});
