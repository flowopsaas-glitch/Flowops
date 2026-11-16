import { NotFoundException } from '@nestjs/common';
import { ReturnsPortalController } from './returns-portal.controller';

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
 */

const COMPANY = 'co-1';
const OTHER = 'co-2';

const WAYBILL = {
  id: 'wb-1',
  companyId: COMPANY,
  trackingNumber: 'FO25000001',
  status: 'DELIVERED',
  recipientName: 'Thandi Mokoena',
  recipientPhone: '0820000000',
  recipientAddress: '14 Oxford Road, Johannesburg',
  senderName: 'Acme Retail',
  senderAddress: '1 Warehouse Way, Kempton Park',
  description: 'Ceramic lamp',
  weight: 2.5,
  podDeliveredAt: new Date('2026-11-01T10:00:00Z'),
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
function makeTwoView(over: { waybills?: any[]; returns?: any[]; branches?: any[] } = {}) {
  const waybills: any[] = over.waybills ?? [];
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
      findFirst: async ({ where }: any = {}) =>
        waybills.find((w) => (where?.id ? w.id === where.id : true)) ?? null,
    },
    return: {
      findFirst: async ({ where }: any = {}) => returns.find((r) => (where?.id ? r.id === where.id : true)) ?? null,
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

  const tx = view('tx');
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
  };
  return prisma;
}

const build = (prisma: any) => new ReturnsPortalController(prisma);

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
  it('scopes the existing-return read to the waybill’s tenant', async () => {
    // The lookup itself is bare by necessity — no companyId until the row is
    // read — so this asserts the shape precisely: exactly one bare statement,
    // and the read that follows it is inside a context.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await build(prisma).getOrderForReturn('FO25000001');

    expect(prisma.__leaked).toEqual([]);
    expect(prisma.__unscoped).toEqual(['waybill.findMany']);
    expect(prisma.__finished).toEqual([['return.findFirst']]);
  });

  it('checks for an open return and inserts it in ONE transaction', async () => {
    // Two things at once. The duplicate check and the INSERT share a context,
    // which is what stops a double-submit creating two open returns for one
    // waybill — nothing in the schema prevents it. And the INSERT carries a
    // companyId, so under strict RLS an unscoped write is rejected outright:
    // this is a latent outage as well as a race.
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    const result: any = await build(prisma).initiateReturn({
      waybillId: 'wb-1',
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    expect(result.success).toBe(true);
    expect(prisma.__leaked).toEqual([]);
    expect(prisma.__unscoped).toEqual(['waybill.findFirst']);
    expect(prisma.__finished).toEqual([['return.findFirst', 'return.create']]);
  });

  it('scopes the insert to the waybill’s company, not a caller-supplied one', async () => {
    const prisma = makeTwoView({ waybills: [{ ...WAYBILL }] });
    await build(prisma).initiateReturn({
      waybillId: 'wb-1',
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
      waybillId: 'wb-1',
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
      waybillId: 'wb-1',
      reason: 'DAMAGED',
      customerPhone: '0820000000',
    } as any);

    expect(result.error).toBe(true);
    // Rejected before any context is opened — nothing to roll back.
    expect(prisma.__finished).toEqual([]);
  });
});
