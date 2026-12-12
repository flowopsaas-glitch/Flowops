import 'reflect-metadata';
import { BadRequestException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { CustomerPortalController } from './customer-portal.controller';
import { InvoiceAccessService } from './invoice-access.service';
import { makeInvoiceAccessRedis } from '../testing/invoice-access-redis-double';

const CO_A = 'co-a';
const CO_B = 'co-b';

function makeHarness(seed: {
  companies?: any[];
  waybills?: any[];
  invoices?: any[];
  collections?: any[];
} = {}) {
  const companies = (seed.companies ?? [{ id: CO_A, name: 'Acme', country: 'ZA', isActive: true }]).map(
    (c) => ({ ...c }),
  );
  const waybills = (seed.waybills ?? []).map((w) => ({ ...w }));
  const invoices = (seed.invoices ?? []).map((inv) => ({ ...inv }));
  const collections = (seed.collections ?? []).map((col) => ({ ...col }));

  let activeTenant: string | null = null;
  let rlsStrict = false;
  let inTx = false;
  const bareOps: string[] = [];
  const txOps: string[] = [];
  const tenantsOpened: string[] = [];
  const events: string[] = [];

  const canSee = (rowCompanyId: string, bare: boolean) => {
    if (bare) return !rlsStrict;
    return activeTenant !== null && rowCompanyId === activeTenant;
  };

  const matchStr = (actual: any, filter: any) => {
    if (filter === undefined) return true;
    if (typeof filter === 'string') return actual === filter;
    if (filter && typeof filter === 'object' && 'equals' in filter) {
      if (filter.mode === 'insensitive') {
        // ILIKE as PostgreSQL runs it: _ and % are wildcards. The exact check lives in the code under test.
        let source = '^';
        for (const c of String(filter.equals)) {
          if (c === '_') source += '.';
          else if (c === '%') source += '.*';
          else source += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
        return new RegExp(`${source}$`, 'i').test(String(actual ?? ''));
      }
      return actual === filter.equals;
    }
    if (filter && typeof filter === 'object' && 'contains' in filter) {
      return String(actual ?? '').includes(String(filter.contains));
    }
    return true;
  };

  const buildClient = (bare: boolean) => {
    const sink = bare ? bareOps : txOps;
    return {
      // Emulates invoiceIdsForAddress: same tenant, lower(trim()) equal, newest first, limited.
      $queryRaw: jest.fn(async (_strings: TemplateStringsArray, companyId: string, email: string, limit: number) => {
        sink.push('invoice.$queryRaw');
        return invoices
          .filter((inv) => canSee(inv.companyId, bare) && inv.companyId === companyId)
          .filter((inv) => typeof inv.clientEmail === 'string' && inv.clientEmail.trim().toLowerCase() === email.trim().toLowerCase())
          .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
          .slice(0, limit)
          .map((inv) => ({ id: inv.id }));
      }),
      company: {
        findUnique: jest.fn(async ({ where }: any) => {
          sink.push('company.findUnique');
          return companies.find((c) => c.id === where?.id) ?? null;
        }),
      },
      waybill: {
        findMany: jest.fn(async ({ where, select }: any = {}) => {
          sink.push('waybill.findMany');
          return waybills.filter((w) => {
            if (!canSee(w.companyId, bare)) return false;
            if (where?.companyId && w.companyId !== where.companyId) return false;
            if (where?.trackingNumber && w.trackingNumber !== where.trackingNumber) return false;
            if (where?.OR) {
              return where.OR.some((clause: any) =>
                Object.entries(clause).every(([k, v]) => matchStr(w[k], v)),
              );
            }
            return true;
          }).map((w) => project(w, select));
        }),
      },
      invoice: {
        findMany: jest.fn(async ({ where, select }: any = {}) => {
          sink.push('invoice.findMany');
          return invoices.filter((inv) => {
            if (!canSee(inv.companyId, bare)) return false;
            if (where?.companyId && inv.companyId !== where.companyId) return false;
            if (where?.id?.in && !where.id.in.includes(inv.id)) return false;
            return where?.clientEmail ? matchStr(inv.clientEmail, where.clientEmail) : true;
          }).map((inv) => project(inv, select));
        }),
      },
      collection: {
        create: jest.fn(async ({ data }: any) => {
          sink.push('collection.create');
          if (!canSee(data.companyId, bare)) {
            throw new Error('RLS policy violated on collection.create');
          }
          const row = { id: `col-${collections.length + 1}`, ...data };
          collections.push(row);
          return { ...row };
        }),
      },
    };
  };

  const prisma: any = {
    ...buildClient(true),
    withTenant: jest.fn(async (companyId: string, fn: (tx: any) => Promise<any>) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      if (inTx) throw new Error('nested withTenant forbidden');
      tenantsOpened.push(companyId);
      const prev = activeTenant;
      activeTenant = companyId;
      inTx = true;
      events.push(`tx:enter:${companyId}`);
      try {
        return await fn(buildClient(false));
      } finally {
        events.push(`tx:exit:${companyId}`);
        inTx = false;
        activeTenant = prev;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: (db: any) => Promise<any>) => {
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
  };

  const geo = {
    geocode: jest.fn(async () => {
      events.push(`geo:inTx=${inTx}`);
      return { lat: -26.2041, lng: 28.0473 };
    }),
  };

  const email = { send: jest.fn(async (_params: any) => true), isConfigured: true };
  const config: any = { get: (key: string) => (key === 'OTP_HMAC_SECRET' ? 'x'.repeat(40) : undefined) };
  // The invoice-access helper reads through scoped(); give the harness the same tenant read.
  const scopedPrisma = {
    ...prisma,
    scoped: async (companyId: string, _tx: unknown, fn: (db: any) => Promise<any>) => prisma.withTenant(companyId, fn),
  };
  const invoiceAccess = new InvoiceAccessService(config, email as any, scopedPrisma as any, makeInvoiceAccessRedis().redis);
  const controller = new CustomerPortalController(prisma, geo as any, invoiceAccess);
  return {
    controller,
    prisma,
    geo,
    email,
    collections,
    bareOps,
    txOps,
    tenantsOpened,
    events,
    enableRlsStrict: () => {
      rlsStrict = true;
    },
  };
}

/**
 * Honour `select` the way Prisma does. A fake that returns the whole row lets a
 * response leak a column the real query would never return, and the test passes.
 */
function project(row: any, select?: Record<string, unknown>) {
  if (!select) return row;
  const out: any = {};
  for (const key of Object.keys(select)) {
    if (select[key]) out[key] = row[key];
  }
  return out;
}

/** Requests a code, reads it from the mail mock and exchanges it for a session. */
async function verifiedSession(h: ReturnType<typeof makeHarness>, companyId: string, email: string): Promise<string> {
  await h.controller.requestInvoiceCode(companyId, { email });
  await new Promise((resolve) => setImmediate(resolve));
  const sent = h.email.send.mock.calls;
  const text: string = sent[sent.length - 1][0].text;
  const code = text.match(/is: (\d{6})\n/)![1];
  const res = await h.controller.verifyInvoiceCode(companyId, { email, code });
  return res.sessionToken;
}

describe('CustomerPortalController — Phase 2 RLS + public boundary', () => {
  it('reads waybills inside withTenant under Phase 2 strict RLS and isolates tenants', async () => {
    const h = makeHarness({
      waybills: [
        { id: 'w1', companyId: CO_A, trackingNumber: 'FO-100', recipientEmail: 'a@x.com' },
        { id: 'w2', companyId: CO_B, trackingNumber: 'FO-200', recipientEmail: 'a@x.com' },
      ],
    });
    h.enableRlsStrict();

    const res = await h.controller.trackShipments(CO_A, undefined, 'a@x.com');

    expect(res.count).toBe(1);
    expect(res.waybills[0].id).toBe('w1');
    expect(h.bareOps).toEqual([]);
    expect(h.txOps).toEqual(['waybill.findMany']);
    expect(h.tenantsOpened).toEqual([CO_A]);
  });

  it('never hits DB for whitespace-only phone filters or blank companyId', async () => {
    const h = makeHarness({
      waybills: [{ id: 'w1', companyId: CO_A, senderPhone: '082', recipientPhone: '082' }],
    });
    h.enableRlsStrict();

    const emptyPhone = await h.controller.trackShipments(CO_A, '   ');
    expect(emptyPhone.waybills).toEqual([]);
    expect(h.tenantsOpened).toEqual([]);

    await expect(h.controller.trackShipments('   ', undefined, 'a@x.com')).rejects.toThrow(
      NotFoundException,
    );
    expect(h.tenantsOpened).toEqual([]);
  });

  it('a public track response carries progress and names only, never addresses, weight or COD', async () => {
    const h = makeHarness({
      waybills: [
        {
          id: 'w1', companyId: CO_A, trackingNumber: 'FO-100', recipientEmail: 'a@x.com',
          senderName: 'Acme', recipientName: 'Thandi', senderAddress: '1 Warehouse Way',
          recipientAddress: '14 Oxford Road', weight: 2.5, description: 'Ceramic lamp', codAmount: 900,
          status: 'IN_TRANSIT',
        },
      ],
    });
    h.enableRlsStrict();

    const res: any = await h.controller.trackShipments(CO_A, undefined, 'a@x.com');
    const wb = res.waybills[0];

    expect(wb.trackingNumber).toBe('FO-100');
    expect(wb.status).toBe('IN_TRANSIT');
    expect(wb.recipientName).toBe('Thandi');
    expect(JSON.stringify(res)).not.toContain('Oxford Road');
    expect(JSON.stringify(res)).not.toContain('Warehouse Way');
    expect(wb).not.toHaveProperty('weight');
    expect(wb).not.toHaveProperty('description');
    expect(wb).not.toHaveProperty('codAmount');
  });

  it('a phone lookup under nine digits never reaches the database', async () => {
    const h = makeHarness({
      waybills: [{ id: 'w1', companyId: CO_A, senderPhone: '0825551234', recipientPhone: '0825551234' }],
    });
    h.enableRlsStrict();

    const partial = await h.controller.trackShipments(CO_A, '0825');
    expect(partial.waybills).toEqual([]);
    expect(h.tenantsOpened).toEqual([]);
  });

  it('an invoice response does not echo the client name or email', async () => {
    const h = makeHarness({
      invoices: [{ id: 'i1', companyId: CO_A, clientEmail: 'client@example.com', clientName: 'Thandi M', invoiceNumber: 'INV-1', total: 100 }],
    });
    h.enableRlsStrict();

    const token = await verifiedSession(h, CO_A, 'client@example.com');
    const res: any = await h.controller.getInvoices(CO_A, token);
    expect(res.invoices[0].invoiceNumber).toBe('INV-1');
    expect(res.invoices[0]).not.toHaveProperty('clientEmail');
    expect(res.invoices[0]).not.toHaveProperty('clientName');
  });

  it('an invoice list needs a verified session; an email alone opens nothing', async () => {
    const h = makeHarness({
      invoices: [{ id: 'i1', companyId: CO_A, clientEmail: 'client@example.com', invoiceNumber: 'INV-1' }],
    });
    h.enableRlsStrict();

    await expect(h.controller.getInvoices(CO_A, undefined)).rejects.toThrow(UnauthorizedException);
    // The old query-string email is not a credential.
    await expect(h.controller.getInvoices(CO_A, 'client@example.com')).rejects.toThrow(UnauthorizedException);
    expect(h.txOps).toEqual([]);
    expect(h.tenantsOpened).toEqual([]);
  });

  it('lists only the verified email invoices in the tenant, with exact insensitive match', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'i1', companyId: CO_A, clientEmail: 'Client@Example.com' },
        { id: 'i2', companyId: CO_A, clientEmail: 'other@example.com' },
        { id: 'i3', companyId: CO_B, clientEmail: 'Client@Example.com' },
      ],
    });
    h.enableRlsStrict();

    const token = await verifiedSession(h, CO_A, 'client@example.com');
    const before = h.txOps.length;
    const res = await h.controller.getInvoices(CO_A, token);
    expect(res.count).toBe(1);
    expect(res.invoices[0].id).toBe('i1');
    expect(h.bareOps).toEqual([]);
    // Only the list itself runs for this call: the id lookup, then the rows. The session setup has its own lookup.
    expect(h.txOps.slice(before)).toEqual(['invoice.$queryRaw', 'invoice.findMany']);
  });

  it('does not list an invoice whose address only matches through an underscore wildcard', async () => {
    const h = makeHarness({
      invoices: [
        { id: 'i1', companyId: CO_A, clientEmail: 'a_b@example.com' },
        { id: 'i2', companyId: CO_A, clientEmail: 'axb@example.com' },
      ],
    });
    h.enableRlsStrict();

    const token = await verifiedSession(h, CO_A, 'a_b@example.com');
    const res = await h.controller.getInvoices(CO_A, token);
    expect(res.invoices.map((inv: any) => inv.id)).toEqual(['i1']);
  });

  it('a session issued for one tenant opens nothing at another', async () => {
    const h = makeHarness({
      companies: [
        { id: CO_A, name: 'Acme', country: 'ZA', isActive: true },
        { id: CO_B, name: 'Beta', country: 'ZA', isActive: true },
      ],
      invoices: [
        { id: 'i1', companyId: CO_A, clientEmail: 'client@example.com' },
        { id: 'i3', companyId: CO_B, clientEmail: 'client@example.com' },
      ],
    });
    h.enableRlsStrict();

    const token = await verifiedSession(h, CO_A, 'client@example.com');
    await expect(h.controller.getInvoices(CO_B, token)).rejects.toThrow(UnauthorizedException);
  });

  it('geocodes outside withTenant and creates the pickup collection inside withTenant', async () => {
    const h = makeHarness();
    h.enableRlsStrict();

    const res = await h.controller.bookPickup(` ${CO_A} `, {
      clientName: ' Jane ',
      clientPhone: '0821234567',
      clientEmail: ' jane@x.com ',
      pickupAddress: '10 Main Rd, Sandton',
      recipientName: 'Bob',
      recipientPhone: '0831234567',
      recipientAddress: '20 Oak Ave, Pretoria',
      notes: 'Ring bell',
    });

    expect(res.success).toBe(true);
    // The company check now runs in its own tenant context, before the geocode.
    // Nothing is read on the bare client.
    expect(h.bareOps).toEqual([]);
    expect(h.txOps).toEqual(['company.findUnique', 'collection.create']);
    expect(h.tenantsOpened).toEqual([CO_A, CO_A]);
    expect(h.events).toEqual([`tx:enter:${CO_A}`, `tx:exit:${CO_A}`, 'geo:inTx=false', `tx:enter:${CO_A}`, `tx:exit:${CO_A}`]);
    expect(h.collections[0].companyId).toBe(CO_A);
    expect(h.collections[0].pickupLat).toBe(-26.2041);
  });

  it('rejects suspended companies and blank required pickup fields before touching collections', async () => {
    const h = makeHarness({
      companies: [{ id: CO_A, name: 'Suspended', country: 'ZA', isActive: false }],
    });
    h.enableRlsStrict();

    await expect(
      h.controller.bookPickup(CO_A, {
        clientName: '   ',
        clientPhone: '082',
        pickupAddress: '1 Main',
        recipientName: 'Bob',
        recipientPhone: '083',
        recipientAddress: '2 Oak',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      h.controller.bookPickup(CO_A, {
        clientName: 'Jane',
        clientPhone: '0821234567',
        pickupAddress: '1 Main',
        recipientName: 'Bob',
        recipientPhone: '0831234567',
        recipientAddress: '2 Oak',
      }),
    ).rejects.toThrow(NotFoundException);
    expect(h.collections).toHaveLength(0);
    // The company lookup is the only read, and it runs inside its own tenant.
    expect(h.tenantsOpened).toEqual([CO_A]);
  });

  it('rate-limits public lookup and booking routes via @Throttle', () => {
    const trackLimit = Reflect.getMetadata(
      'THROTTLER:LIMITdefault',
      CustomerPortalController.prototype.trackShipments,
    );
    const invLimit = Reflect.getMetadata(
      'THROTTLER:LIMITdefault',
      CustomerPortalController.prototype.getInvoices,
    );
    const bookLimit = Reflect.getMetadata(
      'THROTTLER:LIMITdefault',
      CustomerPortalController.prototype.bookPickup,
    );
    expect(trackLimit).toBeLessThanOrEqual(20);
    expect(invLimit).toBeLessThanOrEqual(20);
    expect(bookLimit).toBeLessThanOrEqual(10);
    const requestLimit = Reflect.getMetadata('THROTTLER:LIMITdefault', CustomerPortalController.prototype.requestInvoiceCode);
    const verifyLimit = Reflect.getMetadata('THROTTLER:LIMITdefault', CustomerPortalController.prototype.verifyInvoiceCode);
    expect(requestLimit).toBeLessThanOrEqual(20);
    expect(verifyLimit).toBeLessThanOrEqual(20);
  });
});
