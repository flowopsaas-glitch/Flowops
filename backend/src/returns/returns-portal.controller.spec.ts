import { readFileSync } from 'fs';
import { join } from 'path';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ReturnsPortalController } from './returns-portal.controller';
import { LiveTrackingLinkService } from '../dispatch/live-tracking-link.service';

/**
 * Consumer returns portal.
 *
 * Two things are under test here, and they pull in opposite directions.
 *
 * 1. WHICH reads are scoped. The portal is @Public() — a customer arrives from
 *    a QR code with no login — so three reads genuinely have no tenant
 *    available until the row is in hand. They are bare by necessity and are
 *    recorded as exemptions in tenant-scope-policy.mjs. Everything else must
 *    be scoped, and "everything else" includes the INSERT.
 *
 * 2. WHAT protects the bare reads instead. This is the part that matters most,
 *    because a tracking number is not a capability: it is `FO<yy><6 digits>`
 *    allocated from a per-company count, so every company's first waybill is
 *    FO25000001. The schema's only constraint is
 *    @@unique([trackingNumber, companyId]) — unique within a tenant, reused
 *    across them. An unscoped `findFirst` therefore returns whichever
 *    colliding row Postgres hands back first, which is another tenant's
 *    recipient name, phone number and delivery address, served to anyone who
 *    asks. `resolveWaybillByTracking` refuses when the number is ambiguous;
 *    these tests are what stop that guard from being quietly removed.
 *
 * 3. WHAT AUTHORISES THE WRITE. A tracking number is a label, not a
 *    permission — it is printed on the parcel and readable by everyone who
 *    handles it. `initiate` therefore takes the waybill's
 *    `returnToken`: random, never printed, and self-describing as to
 *    tenant. The tests pin that down from the direction that matters — a
 *    guessed or enumerated number must not be enough to open a return, and a
 *    token must never be re-minted out from under a customer already holding
 *    one.
 */

const COMPANY = 'co-1';
const OTHER = 'co-2';

/** A token WAYBILL already holds. `flw_` + 16 hex, as the service mints them. */
const TOKEN = 'flw-9f3c1a7e04b2d618';

/**
 * Read out of the real schema, so this list cannot drift from the database.
 */
const SCHEMA = readFileSync(join(__dirname, '../../prisma/schema.prisma'), 'utf8');

const WAYBILL = {
  id: 'wb-1',
  companyId: COMPANY,
  trackingNumber: 'FO25000001',
  status: 'DELIVERED',
  returnToken: TOKEN,
  recipientName: 'Thandi Mokoena',
  recipientPhone: '0820000000',
  recipientAddress: '14 Oxford Road, Johannesburg',
  senderName: 'Acme Retail',
  senderAddress: '1 Warehouse Way, Kempton Park',
  description: 'Ceramic lamp',
  weight: 2.5,
  // Relative to now: a literal date would pass the 30-day window once, and then start failing.
  podDeliveredAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
  company: {
    id: COMPANY,
    name: 'Acme Logistics',
    brandName: 'Acme',
    logoUrl: 'https://cdn.example/logo.png',
    primaryColor: '#3b82f6',
    phone: '0110000000',
  },
};

/**
 * Two views, one recorder. `finished` holds, per context, the statements that
 * ran inside it; `unscoped` catches a client call with no context open;
 * `leaked` catches a client call made while a context IS open (the mistake
 * `this.prisma` inside a withTenant closure makes).
 *
 * All three are recorded and all three are asserted. A recorder that missed
 * the `unscoped` case would log nothing at all for a service with no scoping
 * whatsoever and the suite would stay green.
 */
/** Status filter as Prisma reads it: a plain value, or { notIn } / { in }. */
function statusMatches(status: string, filter: any): boolean {
  if (filter === undefined) return true;
  if (typeof filter === 'string') return status === filter;
  if (Array.isArray(filter?.notIn)) return !filter.notIn.includes(status);
  if (Array.isArray(filter?.in)) return filter.in.includes(status);
  throw new Error('statusMatches: unsupported status filter in the fake');
}

function makeTwoView(over: { waybills?: any[]; returns?: any[]; branches?: any[]; scans?: any[] } = {}) {
  const waybills: any[] = over.waybills ?? [];
  const scans: any[] = over.scans ?? [];
  const returns: any[] = over.returns ?? [];
  const branches: any[] = over.branches ?? [];
  const finished: string[][] = [];
  const unscoped: string[] = [];
  const leaked: string[] = [];
  let current: string[] | null = null;

  const impls: Record<string, Record<string, (...a: any[]) => any>> = {
    waybill: {
      findMany: async ({ where, take }: any = {}) => {
        const hit = waybills.filter((w) => (where?.trackingNumber ? w.trackingNumber === where.trackingNumber : true));
        return take ? hit.slice(0, take) : hit;
      },
      // Matches on every field a caller actually filters by. A fake that only
      // understood `id` would satisfy `ensureToken`'s read with the wrong row
      // and the suite would pass while the real query would not.
      findFirst: async ({ where }: any = {}) =>
        waybills.find((w) =>
          (where?.id === undefined || w.id === where.id) &&
          (where?.companyId === undefined || w.companyId === where.companyId) &&
          (where?.returnToken === undefined || w.returnToken === where.returnToken),
        ) ?? null,
      updateMany: async ({ where, data }: any = {}) => {
        const hits = waybills.filter((w) =>
          (where?.id === undefined || w.id === where.id) &&
          (where?.companyId === undefined || w.companyId === where.companyId) &&
          // `returnToken: null` is a real predicate here — the
          // compare-and-swap that makes concurrent minting safe — not the
          // "no filter" that an undefined field would mean.
          (!('returnToken' in (where ?? {})) ||
            (where.returnToken === null
              ? w.returnToken == null
              : w.returnToken === where.returnToken)),
        );
        for (const w of hits) Object.assign(w, data);
        return { count: hits.length };
      },
    },
    return: {
      findFirst: async ({ where }: any = {}) =>
        returns.find((r) =>
          (where?.id === undefined || r.id === where.id) &&
          (where?.companyId === undefined || r.companyId === where.companyId) &&
          (where?.waybillId === undefined || r.waybillId === where.waybillId) &&
          statusMatches(r.status, where?.status),
        ) ?? null,
      // The RMA allocator reads every number issued for the company and month prefix.
      findMany: async ({ where }: any = {}) =>
        returns.filter((r) =>
          (where?.companyId === undefined || r.companyId === where.companyId) &&
          (where?.rmaNumber === undefined || String(r.rmaNumber ?? '').startsWith(where.rmaNumber.startsWith)),
        ),
      create: async ({ data }: any) => {
        const row = { id: `ret-${returns.length + 1}`, status: 'REQUESTED', ...data };
        returns.push(row);
        return { ...row };
      },
    },
    branch: {
      findMany: async ({ where }: any = {}) =>
        branches.filter((b) => (where?.companyId ? b.companyId === where.companyId : true)),
    },
    // The DELIVERED scans a waybill can fall back on. The earliest one wins, as in the real query.
    trackingEvent: {
      findFirst: async ({ where }: any = {}) =>
        scans
          .filter((e) =>
            (where?.waybillId === undefined || e.waybillId === where.waybillId) &&
            (where?.companyId === undefined || e.companyId === where.companyId) &&
            (where?.event === undefined || e.event === where.event),
          )
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())[0] ?? null,
    },
  };

  const view = (kind: 'client' | 'tx') => {
    const out: any = {};
    for (const model of Object.keys(impls)) {
      out[model] = {};
      for (const op of Object.keys(impls[model])) {
        const impl = impls[model][op]; // bind BEFORE reassigning the slot
        out[model][op] = jest.fn(async (...args: any[]) => {
          if (kind === 'tx') (current ?? unscoped).push(`${model}.${op}`);
          else if (current !== null) leaked.push(`${model}.${op}`);
          else unscoped.push(`${model}.${op}`);
          return impl(...args);
        });
      }
    }
    return out;
  };

  const tx: any = view('tx');
  // The RMA allocator takes an advisory lock with a tagged-template raw query.
  tx.$executeRaw = jest.fn(async () => 0);
  const prisma: any = {
    ...view('client'),
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      const previous = current;
      const opened: string[] = [];
      current = opened;
      try {
        return await fn(tx);
      } finally {
        current = previous;
        finished.push(opened);
      }
    }),
    // Required by the double-parity guard, and required for the same reason it
    // exists: a service that adopts `scoped` must not hit "not a function"
    // against this double.
    scoped: jest.fn(async (companyId: string, existing: any, fn: any) => {
      if (existing) return fn(existing); // join the caller's transaction
      return prisma.withTenant(companyId, fn);
    }),
    __finished: finished,
    __unscoped: unscoped,
    __leaked: leaked,
    __returns: returns,
    __waybills: waybills,
    __tx: tx,
  };
  return prisma;
}

/**
 * The real LiveTrackingLinkService over the same fake prisma.
 *
 * Faking the collaborator would let the token rules — one format, never
 * rotate, compare-and-swap on mint — drift out of the tests entirely. Those
 * rules are the whole point of routing the write through a token, so they are
 * exercised for real here.
 */
/** Entitled by default. The entitlement tests below switch it off. */
const billingFor = (returns = true) => ({ hasFeature: jest.fn(async () => returns) }) as any;

const build = (prisma: any, billing: any = billingFor()) =>
  new ReturnsPortalController(prisma, new LiveTrackingLinkService(prisma, {} as any), billing);

describe('ReturnsPortalController — resolving a tracking number to a tenant', () => {
  it('refuses when the tracking number belongs to more than one company', async () => {
    // THE CROSS-TENANT LEAK. Same number, two tenants, because the number is
    // only unique per company and is allocated from a per-company count — so
    // this is the ordinary case, not a collision. Before the guard, findFirst
    // returned whichever row came back first: another company's customer,
    // served to whoever guessed the number.
    const prisma = makeTwoView({
      waybills: [
        { ...WAYBILL, id: 'wb-1', companyId: COMPANY },
        { ...WAYBILL, id: 'wb-2', companyId: OTHER, recipientName: 'Other Tenant Customer' },
      ],
    });

    await expect(build(prisma).getOrderForReturn('FO25000001')).rejects.toThrow(NotFoundException);
    await expect(build(prisma).getOrderForReturn('FO25000001')).rejects.toThrow(
      /more than one company/,
    );
  });

  it('never hands back the other tenant when the number is ambiguous', async () => {
    // The point of the guard is not the status code, it is that the response
    // contains no row at all. Assert the payload never leaks, so a future
    // change that logs a warning and carries on is still caught.
    const prisma = makeTwoView({
      waybills: [
        { ...WAYBILL, companyId: COMPANY },
        { ...WAYBILL, id: 'wb-2', companyId: OTHER, recipientName: 'Other Tenant Customer' },
      ],
    });

    let resolved: any = null;
    try {
      resolved = await build(prisma).getOrderForReturn('FO25000001');
    } catch {
      resolved = null;
    }
    expect(JSON.stringify(resolved ?? {})).not.toContain('Other Tenant Customer');
  });

  it('a tracking-number view carries no phone, no address and no token; the token view keeps them', async () => {
    // Contact details are released by the token, the capability, and not by a number anyone can read.
    const byNumber: any = await build(makeTwoView({ waybills: [{ ...WAYBILL }] })).getOrderForReturn('FO25000001');
    expect(byNumber.recipient).toEqual({ name: 'Thandi Mokoena' });
    expect(byNumber.sender).toEqual({ name: 'Acme Retail' });
    expect(JSON.stringify(byNumber)).not.toContain('0820000000');
    expect(JSON.stringify(byNumber)).not.toContain('Oxford Road');
    expect(byNumber.returnToken).toBeUndefined();

    const byToken: any = await build(makeTwoView({ waybills: [{ ...WAYBILL }] })).getOrderForReturnByToken(TOKEN);
    expect(byToken.recipient).toEqual({ name: 'Thandi Mokoena', phone: '0820000000', address: '14 Oxford Road, Johannesburg' });
    expect(byToken.returnToken).toBe(TOKEN);
  });

  it('serves the order when the number resolves to exactly one company', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    const result: any = await build(prisma).getOrderForReturn('FO25000001');

    expect(result.recipient.name).toBe('Thandi Mokoena');
    expect(result.canReturn).toBe(true);
  });

  it('404s when the number matches nothing', async () => {
    const prisma = makeTwoView({ waybills: [] });
    await expect(build(prisma).getOrderForReturn('FO25999999')).rejects.toThrow(NotFoundException);
  });

  it('applies the same ambiguity guard on the QR endpoint', async () => {
    // getQrData returns the recipient name from the same unscoped lookup, so
    // it needs the same refusal — the guard is only worth having if it is on
    // every route that resolves a tracking number.
    const prisma = makeTwoView({
      waybills: [
        { ...WAYBILL, companyId: COMPANY },
        { ...WAYBILL, id: 'wb-2', companyId: OTHER },
      ],
    });
    await expect(build(prisma).getQrData('FO25000001')).rejects.toThrow(NotFoundException);
  });
});

describe('ReturnsPortalController — what is scoped and what cannot be', () => {
  it('loads the return context inside the tenant the lookup resolved', async () => {
    // The lookup itself is bare by necessity — no companyId until the row is
    // read — so this asserts the shape precisely: exactly one bare statement,
    // and EVERY read that follows it, including the token mint, is inside that
    // tenant's context rather than on the strength of one row having matched.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await build(prisma).getOrderForReturn('FO25000001');

    expect(prisma.__leaked).toEqual([]);
    expect(prisma.__unscoped).toEqual(['waybill.findMany']);
    // One context, opened once, holding the waybill reload and the duplicate
    // check. The tracking path no longer reads or mints a token (that read was the
    // capability leak), so no third statement. Not three transactions.
    expect(prisma.__finished).toEqual([
      ['waybill.findFirst', 'return.findFirst'],
    ]);
    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
  });

  it('reloads the waybill under RLS rather than trusting the bare lookup', async () => {
    // The unscoped lookup says "a row matches". It does not say the row is in
    // the tenant this request goes on to act as. Here the lookup's answer and
    // the tenant's own answer disagree — the scoped read sees nothing — and
    // the endpoint must return nothing rather than fall back to the unscoped
    // row it already has in hand.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    prisma.withTenant = jest.fn(async (companyId: string, fn: any) =>
      companyId === COMPANY ? fn({ waybill: { findFirst: async () => null } }) : null,
    );

    const result: any = await build(prisma).getOrderForReturn('FO25000001');
    expect(result).toEqual({ error: true, message: 'Order not found.' });
  });

  it('names the tenant in the reload, not just in the context', async () => {
    // Defence in depth, asserted so it cannot be edited away as redundant.
    // `withTenant` sets app.company_id, so RLS enforces the boundary on its
    // own — and `warnIfRlsIsInert` exists precisely because that can be a
    // superuser connection where policies are never consulted. The explicit
    // `companyId` is what still holds if they are not, so it is asserted on
    // the query rather than assumed from the wrapper.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await build(prisma).getOrderForReturn('FO25000001');

    // The FIRST read inside the tenant, specifically. The token mint that
    // follows also carries a companyId, so `toHaveBeenCalledWith` would be
    // satisfied by it alone and would not notice the reload dropping its
    // filter — the trap a looser assertion falls straight into.
    const [reloadArgs] = prisma.__tx.waybill.findFirst.mock.calls[0];
    expect(reloadArgs.where).toEqual(expect.objectContaining({ companyId: COMPANY }));
  });

  it('checks for an open return and inserts it in ONE transaction', async () => {
    // Two things at once. The duplicate check and the INSERT share a context,
    // which is what stops a double-submit creating two open returns for one
    // waybill — nothing in the schema prevents it. And the INSERT carries a
    // companyId, so under strict RLS an unscoped write is rejected outright:
    // this is a latent outage as well as a race.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    const result: any = await build(prisma).initiateReturn({
      returnToken: TOKEN,
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    expect(result.success).toBe(true);
    expect(prisma.__leaked).toEqual([]);
    expect(prisma.__unscoped).toEqual(['waybill.findFirst']);
    // The RMA number is read inside the same transaction, between the check and the insert.
    expect(prisma.__finished).toEqual([['return.findFirst', 'return.findMany', 'return.create']]);
  });

  it('scopes the insert to the waybill’s company, not a caller-supplied one', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await build(prisma).initiateReturn({
      returnToken: TOKEN,
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    expect(prisma.withTenant).toHaveBeenCalledWith(COMPANY, expect.any(Function));
  });

  it('reports an in-progress return instead of creating a second one', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL }],
      returns: [{ id: 'ret-existing', waybillId: 'wb-1', status: 'REQUESTED', companyId: COMPANY }],
    });
    const result: any = await build(prisma).initiateReturn({
      returnToken: TOKEN,
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    expect(result.error).toBe(true);
    expect(result.returnId).toBe('ret-existing');
    // The check short-circuits inside the same context: no insert was attempted.
    expect(prisma.__finished).toEqual([['return.findFirst']]);
  });

  it('scopes drop-off locations to the company in the URL', async () => {
    // The tenant is handed to us here, so there is no exemption and no
    // judgement call: an unscoped read of `branch` returns nothing under
    // strict RLS, and every customer would see an empty drop-off list.
    const prisma = makeTwoView({
      branches: [
        { id: 'br-1', companyId: COMPANY, name: 'Sandton', address: '1 Main St', city: 'JHB', lat: -26.1, lng: 28.0 },
        { id: 'br-2', companyId: OTHER, name: 'Other Co', address: '2 Side St', city: 'CPT', lat: -33.9, lng: 18.4 },
      ],
    });
    const result: any = await build(prisma).getDropoffLocations(COMPANY);

    expect(result.count).toBe(1);
    expect(result.locations[0].name).toBe('Sandton');
    expect(prisma.__leaked).toEqual([]);
    expect(prisma.__unscoped).toEqual([]);
    expect(prisma.__finished).toEqual([['branch.findMany']]);
  });

  it('reads return status by its unguessable id, with no further reads to scope', async () => {
    // The id is a cuid and there is nothing after it — the tracking number and
    // company branding come from the include — so this is the one route where
    // the bare lookup is the whole method. Asserted here so that adding a
    // query to this method forces the exemption to be revisited.
    const prisma = makeTwoView({
      returns: [
        {
          id: 'ret-1',
          companyId: COMPANY,
          status: 'IN_TRANSIT',
          reason: 'DAMAGED',
          customerName: 'Thandi Mokoena',
          createdAt: new Date('2026-11-01T10:00:00Z'),
          waybill: { trackingNumber: 'FO25000001' },
          company: { brandName: 'Acme', name: 'Acme Logistics', logoUrl: null, primaryColor: null },
        },
      ],
    });
    const result: any = await build(prisma).getReturnStatus('ret-1');

    expect(result.status).toBe('IN_TRANSIT');
    expect(prisma.__unscoped).toEqual(['return.findFirst']);
    expect(prisma.__finished).toEqual([]);
  });

  it('refuses to initiate a return on a waybill that was never delivered', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, status: 'IN_TRANSIT' }],
    });
    const result: any = await build(prisma).initiateReturn({
      returnToken: TOKEN,
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    expect(result.error).toBe(true);
    // Rejected before any context is opened — nothing to roll back.
    expect(prisma.__finished).toEqual([]);
  });
});

describe('ReturnsPortalController — the returns entitlement and the 30-day window', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const body = { returnToken: TOKEN, reason: 'DAMAGED', customerPhone: '0820000000' } as any;

  it('refuses to open a return for a tenant without the returns entitlement, and writes nothing', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    const billing = billingFor(false);
    const result: any = await build(prisma, billing).initiateReturn(body);

    expect(result.error).toBe(true);
    expect(billing.hasFeature).toHaveBeenCalledWith(COMPANY, 'returns');
    expect(prisma.__finished).toEqual([]);
  });

  it('shows no return view and no token to a tenant without the entitlement', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    const result: any = await build(prisma, billingFor(false)).getOrderForReturnByToken(TOKEN);

    expect(result.error).toBe(true);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain('Thandi');
  });

  it('refuses a return 31 days after delivery, and writes nothing', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, podDeliveredAt: new Date(Date.now() - 31 * DAY) }],
    });
    const result: any = await build(prisma).initiateReturn(body);

    expect(result.error).toBe(true);
    expect(result.message).toMatch(/30-day return window/);
    expect(prisma.__finished).toEqual([]);
  });

  it('still accepts a return on day 29', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, podDeliveredAt: new Date(Date.now() - 29 * DAY) }],
    });
    const result: any = await build(prisma).initiateReturn(body);

    expect(result.error).toBeUndefined();
  });

  it('refuses the token view after the window closes, without a token or contact details', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, podDeliveredAt: new Date(Date.now() - 31 * DAY) }],
    });
    const result: any = await build(prisma).getOrderForReturnByToken(TOKEN);

    expect(result.error).toBe(true);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain('Thandi');
  });

  it('refuses, with a named reason and no write, when neither the proof of delivery nor a DELIVERED scan is recorded', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL, podDeliveredAt: null }], scans: [] });
    const result: any = await build(prisma).initiateReturn(body);

    expect(result.error).toBe(true);
    expect(result.message).toMatch(/could not find the delivery time/);
    expect(prisma.__finished.flat()).not.toContain('return.create');
  });

  it('accepts a return on day 29 when only the first DELIVERED scan is recorded', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, podDeliveredAt: null }],
      scans: [{ waybillId: WAYBILL.id, companyId: WAYBILL.companyId, event: 'DELIVERED', createdAt: new Date(Date.now() - 29 * DAY) }],
    });
    const result: any = await build(prisma).initiateReturn(body);

    expect(result.error).toBeUndefined();
  });

  it('refuses a return 31 days after the first DELIVERED scan, and writes nothing', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, podDeliveredAt: null }],
      scans: [{ waybillId: WAYBILL.id, companyId: WAYBILL.companyId, event: 'DELIVERED', createdAt: new Date(Date.now() - 31 * DAY) }],
    });
    const result: any = await build(prisma).initiateReturn(body);

    expect(result.error).toBe(true);
    expect(result.message).toMatch(/30-day return window/);
    expect(prisma.__finished.flat()).not.toContain('return.create');
  });

  it('takes the earliest DELIVERED scan, so a later re-scan cannot reopen a closed window', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, podDeliveredAt: null }],
      scans: [
        { waybillId: WAYBILL.id, companyId: WAYBILL.companyId, event: 'DELIVERED', createdAt: new Date(Date.now() - 31 * DAY) },
        { waybillId: WAYBILL.id, companyId: WAYBILL.companyId, event: 'DELIVERED', createdAt: new Date(Date.now() - 1 * DAY) },
      ],
    });
    const result: any = await build(prisma).initiateReturn(body);

    expect(result.error).toBe(true);
    expect(result.message).toMatch(/30-day return window/);
  });

  it('shows the token view a closed window when the anchor is a DELIVERED scan, with no token or contact details', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, podDeliveredAt: null }],
      scans: [{ waybillId: WAYBILL.id, companyId: WAYBILL.companyId, event: 'DELIVERED', createdAt: new Date(Date.now() - 31 * DAY) }],
    });
    const result: any = await build(prisma).getOrderForReturnByToken(TOKEN);

    expect(result.error).toBe(true);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(JSON.stringify(result)).not.toContain('Thandi');
  });
});

describe('ReturnsPortalController — what authorises the write', () => {
  it('refuses a body that names a waybill instead of presenting a token', async () => {
    // THE REGRESSION. `initiate` used to take `waybillId` straight from the
    // request body, which made it a cross-tenant write: name any waybill in
    // any company, open a return against it, and read the recipient's name
    // and phone off the response. A tracking number or an id the caller can
    // supply is not a permission, so neither is accepted any more.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });

    await expect(
      build(prisma).initiateReturn({
        waybillId: 'wb-1',
        reason: 'DAMAGED',
        customerPhone: '0820000000',
      } as any),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.__returns).toEqual([]);
    expect(prisma.__finished).toEqual([]);
  });

  it('does not treat a missing token as "whichever waybill comes first"', async () => {
    // The failure mode this guards is Prisma's, not ours: `where: { field:
    // undefined }` is NO FILTER rather than `IS NULL`, so an absent token
    // would match an arbitrary row and hand the caller a return against a
    // parcel they never named — worse than the raw-id lookup it replaced,
    // which at least required knowing which row to ask for. Same for the
    // empty string and for whitespace, which must not be normalised away.
    for (const token of [undefined, null, '', '   ']) {
      const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
      await expect(
        build(prisma).initiateReturn({
          returnToken: token,
          reason: 'DAMAGED',
          customerPhone: '0820000000',
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.__returns).toEqual([]);
    }
  });

  it("does not resolve a token to another tenant's waybill", async () => {
    // Two tenants, two tokens. `resolveToken` is unscoped by construction —
    // the token is the only way in — so what makes it safe is that the token
    // is looked up globally and is unique. Assert it returns the row whose
    // token it is, not the first row in the table.
    const prisma = makeTwoView({
      waybills: [
        { ...WAYBILL, id: 'wb-1', companyId: COMPANY, returnToken: 'flw-co1token000000a' },
        { ...WAYBILL, id: 'wb-2', companyId: OTHER, returnToken: 'flw-co2token000000b' },
      ],
    });
    const result: any = await build(prisma).getOrderForReturnByToken('flw-co2token000000b');

    expect(result.trackingNumber).toBe('FO25000001');
    expect(prisma.withTenant).toHaveBeenCalledWith(OTHER, expect.any(Function));
    expect(prisma.__waybills.find((w: any) => w.id === 'wb-2').returnToken)
      .toBe('flw-co2token000000b');
  });

  it('404s on a token that matches nothing, and writes nothing', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });

    await expect(
      build(prisma).initiateReturn({
        returnToken: 'flw-notarealtoken',
        reason: 'DAMAGED',
        customerPhone: '0820000000',
      } as any),
    ).rejects.toThrow(NotFoundException);

    expect(prisma.__returns).toEqual([]);
  });

  it('takes the tenant from the token, never from the caller', async () => {
    // The whole point of routing the write through a token: the tenant is
    // derived, not supplied. If a future change reintroduces a body field
    // that can steer the insert, this assertion is what catches it.
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL, companyId: OTHER, returnToken: 'flw-othercotoken1234' }],
    });

    await build(prisma).initiateReturn({
      returnToken: 'flw-othercotoken1234',
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    expect(prisma.withTenant).toHaveBeenCalledWith(OTHER, expect.any(Function));
    expect(prisma.__returns[0].companyId).toBe(OTHER);
  });

  it('refuses when the waybill was not delivered, with nothing to roll back', async () => {
    // A token is permission to act on a parcel; it is not permission to act
    // on it in any state. Returns open against delivered orders only.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL, status: 'IN_TRANSIT' }] });
    const result: any = await build(prisma).initiateReturn({
      returnToken: TOKEN,
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    expect(result.error).toBe(true);
    expect(prisma.__returns).toEqual([]);
  });
});

describe('ReturnsPortalController — the token itself', () => {
  it('relies on returnToken being globally unique — and it is', async () => {
    // THE ASSUMPTION THE WHOLE DESIGN RESTS ON.
    //
    // `resolveToken` is deliberately unscoped: the token is the only way in,
    // so there is no companyId to filter on until the read returns one. That
    // is safe only because the token is unique across every tenant — a
    // `findFirst` on it can match exactly one row, belonging to exactly one
    // company.
    //
    // Drop the `@unique` and the same code becomes a silent cross-tenant
    // read: two companies could mint the same token, and whichever row
    // Postgres returned first would decide whose customer data the portal
    // serves. Asserted here, against the schema, because nothing in a unit
    // test with one row in it could ever notice.
    const body = SCHEMA.slice(
      SCHEMA.search(/^model\s+Waybill\s+\{/m),
      SCHEMA.indexOf('\n}', SCHEMA.search(/^model\s+Waybill\s+\{/m)),
    );
    expect(body).toMatch(/^\s{2}returnToken\s+String\?\s+@unique\s*$/m);
  });

  it('a tracking-number lookup mints nothing and returns no token', async () => {
    // A tracking number is a label, printed on the parcel. Minting on that lookup handed the
    // return capability to anyone who could read one. The lookup must write nothing, and the
    // token must not appear in its response.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL, returnToken: undefined }] });
    const controller = build(prisma);

    const first: any = await controller.getOrderForReturn('FO25000001');
    const second: any = await controller.getOrderForReturn('FO25000001');

    expect(first.returnToken).toBeUndefined();
    expect(second.returnToken).toBeUndefined();
    expect(first.returnTokenRequired).toBe(true);
    expect(prisma.__waybills.filter((w) => w.returnToken).length).toBe(0);
  });

  it('a burst of tracking-number lookups writes no token at all', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL, returnToken: undefined }] });
    const controller = build(prisma);

    const results = await Promise.all([
      controller.getOrderForReturn('FO25000001'),
      controller.getOrderForReturn('FO25000001'),
      controller.getOrderForReturn('FO25000001'),
    ]);

    for (const r of results) expect((r as any).returnToken).toBeUndefined();
    expect(prisma.__waybills.filter((w) => w.returnToken).length).toBe(0);
  });

  it('a tracking token does not open the return view or a return', async () => {
    // The tracking SMS carries liveTrackingToken. It is a notification, so it must not
    // act on the parcel. Only returnToken opens a return.
    const trackingOnly = { ...WAYBILL, returnToken: undefined, liveTrackingToken: 'flw-trackingonly0001' };
    const prisma = makeTwoView({ waybills: [trackingOnly] });

    await expect(build(prisma).getOrderForReturnByToken('flw-trackingonly0001')).rejects.toThrow(NotFoundException);
    await expect(
      build(prisma).initiateReturn({ returnToken: 'flw-trackingonly0001', reason: 'DAMAGED', customerPhone: '0820000000' } as any),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.__returns).toEqual([]);
  });

  it('opens the same view from a token as from a tracking number', async () => {
    // The QR and the SMS land here. Same payload, so the client has one
    // shape to render regardless of how the customer arrived.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    const result: any = await build(prisma).getOrderForReturnByToken(TOKEN);

    expect(result.trackingNumber).toBe('FO25000001');
    expect(result.recipient.name).toBe('Thandi Mokoena');
    expect(result.returnToken).toBe(TOKEN);
    expect(prisma.withTenant).toHaveBeenCalledWith(COMPANY, expect.any(Function));
  });

  it('404s on an unknown token without opening a tenant', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await expect(build(prisma).getOrderForReturnByToken('flw-nope')).rejects.toThrow(NotFoundException);
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('the QR endpoint keyed by tracking number carries no token and no return URL', async () => {
    // It used to mint the token and build the return URL from it. Anyone who could read a
    // label could then open a return. The QR on a printed label is issued by an authenticated
    // route instead, so this endpoint returns no capability at all.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL, returnToken: undefined }] });
    const result: any = await build(prisma).getQrData('FO25000001');

    expect(result.returnUrl).toBeUndefined();
    expect(result.qrContent).toBeUndefined();
    expect(result.returnToken).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('flw');
    expect(prisma.__waybills.filter((w) => w.returnToken).length).toBe(0);
  });
});

describe('ReturnsPortalController — rate limits', () => {
  // The limit that actually applies: a method's own `@Throttle` when it has
  // one, otherwise the class-level default it inherits. Reading only the
  // method would report `undefined` for every route that relies on the class
  // default — and would quietly pass a comparison against it.
  const limitOn = (proto: any, method: string) =>
    (Reflect.getMetadata('THROTTLER:LIMITdefault', proto[method]) ??
      Reflect.getMetadata('THROTTLER:LIMITdefault', ReturnsPortalController)) as number;

  it('throttles the enumerable lookups tighter than the token lookup', async () => {
    // The limits differ because the keys differ. A tracking number is
    // `FO<yy><6 digits>` off a per-company counter and can be walked; a token
    // is 16 random hex characters and cannot. Asserting the relationship
    // rather than the constants means tightening one does not silently make
    // it the looser of the two.
    const proto = ReturnsPortalController.prototype as any;

    expect(limitOn(proto, 'getOrderForReturn')).toBeLessThan(limitOn(proto, 'getOrderForReturnByToken')!);
    expect(limitOn(proto, 'getQrData')).toBeLessThan(limitOn(proto, 'getOrderForReturnByToken')!);
  });

  it('gives the write the tightest limit of all', async () => {
    // A return is a real-world consequence: a truck is dispatched. It should
    // be the hardest thing on this controller to do repeatedly.
    const proto = ReturnsPortalController.prototype as any;
    expect(limitOn(proto, 'initiateReturn')).toBeLessThan(limitOn(proto, 'getOrderForReturn')!);
  });

  it('registers the token route before the wildcard that would swallow it', async () => {
    // Nest matches routes in DECLARATION order, so `@Get(':trackingNumber')`
    // declared first answers `/returns-portal/return/flw-...` — the token is
    // read as a tracking number, the lookup finds nothing, and every QR code
    // and return link 404s. Nothing in a unit test that calls the method
    // directly can see this, so assert the registration order itself.
    const proto = ReturnsPortalController.prototype as any;
    const paths = Object.getOwnPropertyNames(proto)
      .filter((m) => m !== 'constructor' && typeof proto[m] === 'function')
      .map((m) => Reflect.getMetadata('path', proto[m]) as string | undefined)
      .filter((p): p is string => typeof p === 'string');

    const tokenRoute = paths.indexOf('return/:returnToken');
    const wildcard = paths.indexOf(':trackingNumber');

    expect(tokenRoute).toBeGreaterThanOrEqual(0);
    expect(tokenRoute).toBeLessThan(wildcard);
  });

  it('leaves no public route on this controller unthrottled', async () => {
    // The class-level default catches routes added later. This asserts the
    // default exists, so a new endpoint inherits a limit instead of the
    // 600/min global one, which is far too generous for an unauthenticated
    // surface.
    const cls = Reflect.getMetadata('THROTTLER:LIMITdefault', ReturnsPortalController);
    expect(typeof cls).toBe('number');
    expect(cls).toBeLessThan(600);
  });
});

describe('ReturnsPortalController — the initiate body is validated before any write', () => {
  it('rejects an unknown reason without opening a tenant transaction', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await expect(
      build(prisma).initiateReturn({
        returnToken: TOKEN,
        reason: 'DROP TABLE',
        customerPhone: '0820000000',
      } as any),
    ).rejects.toThrow(/Choose a reason/);
    expect(prisma.withTenant).not.toHaveBeenCalled();
  });

  it('stores the validated description as reasonNote and the trimmed contact details', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await build(prisma).initiateReturn({
      returnToken: TOKEN,
      reason: 'DAMAGED',
      customerPhone: ' 0820000000 ',
      customerEmail: ' buyer@example.com ',
      description: '  Cracked lid  ',
    } as any);

    const created = prisma.__tx.return.create.mock.calls[0][0].data;
    expect(created).toEqual(expect.objectContaining({
      reason: 'DAMAGED',
      reasonNote: 'Cracked lid',
      customerPhone: '0820000000',
      customerEmail: 'buyer@example.com',
    }));
  });
});

describe('ReturnsPortalController — a token rotated during the lookup', () => {
  it('does not disclose the replacement token to the holder of the revoked one', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    // The revoke commits after the lookup resolved the presented token and before the tenant read.
    const billing = {
      hasFeature: jest.fn(async () => {
        prisma.__waybills[0].returnToken = 'flw-rotated00000001';
        return true;
      }),
    } as any;
    await expect(build(prisma, billing).getOrderForReturnByToken(TOKEN)).rejects.toThrow(NotFoundException);
  });

  it('returns the presented token when it is still the stored one', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    const result: any = await build(prisma).getOrderForReturnByToken(TOKEN);
    expect(result.returnToken).toBe(TOKEN);
  });
});

describe('ReturnsPortalController — the return page agrees with the POST about what is open', () => {
  it('a COMPLETED return does not block a new request', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL }],
      returns: [{ id: 'ret-done', waybillId: 'wb-1', status: 'COMPLETED', companyId: COMPANY }],
    });
    const result: any = await build(prisma).getOrderForReturnByToken(TOKEN);
    expect(result.existingReturn).toBeNull();
    expect(result.canReturn).toBe(true);
  });

  it('a REJECTED return does not block a new request', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL }],
      returns: [{ id: 'ret-rej', waybillId: 'wb-1', status: 'REJECTED', companyId: COMPANY }],
    });
    const result: any = await build(prisma).getOrderForReturnByToken(TOKEN);
    expect(result.existingReturn).toBeNull();
    expect(result.canReturn).toBe(true);
  });

  it('a CANCELLED return does not block a new request', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL }],
      returns: [{ id: 'ret-cx', waybillId: 'wb-1', status: 'CANCELLED', companyId: COMPANY }],
    });
    const result: any = await build(prisma).getOrderForReturnByToken(TOKEN);
    expect(result.existingReturn).toBeNull();
    expect(result.canReturn).toBe(true);
  });

  it('an open return is shown and blocks a new request, as the POST refuses it', async () => {
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL }],
      returns: [{ id: 'ret-open', waybillId: 'wb-1', status: 'COLLECTION_SCHEDULED', companyId: COMPANY, createdAt: new Date('2026-11-03T08:00:00Z') }],
    });
    const result: any = await build(prisma).getOrderForReturnByToken(TOKEN);
    expect(result.canReturn).toBe(false);
    expect(result.existingReturn).toEqual(expect.objectContaining({ status: 'COLLECTION_SCHEDULED' }));
  });
});

describe('ReturnsPortalController — the public insert always carries an RMA number', () => {
  it('allocates an RMA reference and the tracking number in the same write', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    const result: any = await build(prisma).initiateReturn({
      returnToken: TOKEN,
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    const created = prisma.__tx.return.create.mock.calls[0][0].data;
    expect(created.rmaNumber).toMatch(/^RMA-\d{4}-0001$/);
    expect(created.trackingNumber).toBe(WAYBILL.trackingNumber);
    expect(result.success).toBe(true);
  });

  it('numbers the next return after the highest one issued for the company and month', async () => {
    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL }],
      returns: [
        { id: 'ret-a', waybillId: 'wb-x', status: 'COMPLETED', companyId: COMPANY, rmaNumber: `RMA-${yy}${mm}-0002` },
        { id: 'ret-b', waybillId: 'wb-y', status: 'CANCELLED', companyId: COMPANY, rmaNumber: `RMA-${yy}${mm}-0007` },
      ],
    });
    await build(prisma).initiateReturn({ returnToken: TOKEN, reason: 'DAMAGED', customerPhone: '0820000000' } as any);

    const created = prisma.__tx.return.create.mock.calls[0][0].data;
    expect(created.rmaNumber).toBe(`RMA-${yy}${mm}-0008`);
  });

  it('keeps counting numerically past four digits: after 9999 and 10000 exist, 10001 is next', async () => {
    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    // A text sort would rank 9999 above 10000 and name 10000 again.
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL }],
      returns: [
        { id: 'ret-a', waybillId: 'wb-x', status: 'COMPLETED', companyId: COMPANY, rmaNumber: `RMA-${yy}${mm}-9999` },
        { id: 'ret-b', waybillId: 'wb-y', status: 'COMPLETED', companyId: COMPANY, rmaNumber: `RMA-${yy}${mm}-10000` },
      ],
    });
    await build(prisma).initiateReturn({ returnToken: TOKEN, reason: 'DAMAGED', customerPhone: '0820000000' } as any);

    const created = prisma.__tx.return.create.mock.calls[0][0].data;
    expect(created.rmaNumber).toBe(`RMA-${yy}${mm}-10001`);
  });

  it('does not reuse a number after the newest return is deleted: the next one is above the survivors', async () => {
    const now = new Date();
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    // 0002 and 0003 exist; 0003 is the newest. A count (2) would have named 0003 again.
    const prisma = makeTwoView({
      waybills: [{ ...WAYBILL }],
      returns: [
        { id: 'ret-a', waybillId: 'wb-x', status: 'COMPLETED', companyId: COMPANY, rmaNumber: `RMA-${yy}${mm}-0002` },
      ],
    });
    await build(prisma).initiateReturn({ returnToken: TOKEN, reason: 'DAMAGED', customerPhone: '0820000000' } as any);

    const created = prisma.__tx.return.create.mock.calls[0][0].data;
    expect(created.rmaNumber).toBe(`RMA-${yy}${mm}-0003`);
  });
});

describe('ReturnsPortalController — two submissions for one parcel', () => {
  it('takes the per-parcel lock before it checks for an open return', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await build(prisma).initiateReturn({ returnToken: TOKEN, reason: 'DAMAGED', customerPhone: '0820000000' } as any);

    const lock = prisma.__tx.$executeRaw as jest.Mock;
    expect(lock).toHaveBeenCalled();
    const lockOrder = lock.mock.invocationCallOrder[0];
    const checkOrder = prisma.__tx.return.findFirst.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(checkOrder);
    // The key names the parcel, so two different parcels never wait on each other.
    const keyParts = lock.mock.calls[0].slice(1).join('');
    expect(keyParts).toContain(`return-open:${WAYBILL.id}`);
  });
});
