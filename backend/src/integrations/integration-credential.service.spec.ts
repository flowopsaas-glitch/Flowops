import { BadRequestException } from '@nestjs/common';
import { IntegrationCredentialService } from './integration-credential.service';

/**
 * Integration credentials — the tenant boundary around stored secrets.
 *
 * Two properties matter and neither is obvious from the code:
 *
 *  1. Every read and write of a tenant's own credential runs inside a tenant
 *     context, so the database — not just the where clause — enforces whose
 *     row it is.
 *
 *  2. Secrets are never returned. The masked view reports whether a field is
 *     SET, never its value, and `getDecrypted` is the one method that hands
 *     back plaintext.
 *
 * The two cross-tenant lookups (`resolveCompanyByRef`,
 * `findWhatsAppByVerifyToken`) are the deliberate exceptions: there the tenant
 * is the answer rather than an input, so there is nothing to filter on. They
 * are covered at the end of this file, asserting the opposite — that they do
 * NOT open a context they could not honestly open.
 */

const COMPANY = 'cmp-a';
const OTHER = 'cmp-b';

/** A fake AES-256-GCM that is reversible in-process, so merge behaviour is testable. */
function makeCrypto(configured = true) {
  return {
    isConfigured: configured,
    encrypt: jest.fn((plaintext: string) => ({
      ciphertext: `enc(${plaintext})`,
      iv: 'iv',
      authTag: 'tag',
    })),
    decrypt: jest.fn(({ ciphertext }: { ciphertext: string }) =>
      ciphertext.replace(/^enc\(/, '').replace(/\)$/, ''),
    ),
  } as any;
}

function makePrisma() {
  const rows: any[] = [];
  const tenants: string[] = [];
  const ops: string[] = [];

  const model: any = {
    findUnique: jest.fn(async ({ where }: any) => {
      const k = where.companyId_provider;
      return rows.find((r) => r.companyId === k.companyId && r.provider === k.provider) ?? null;
    }),
    upsert: jest.fn(async ({ where, update, create }: any) => {
      ops.push('upsert');
      const k = where.companyId_provider;
      const hit = rows.find((r) => r.companyId === k.companyId && r.provider === k.provider);
      if (hit) {
        Object.assign(hit, update);
        return { ...hit };
      }
      const row = { id: `cred-${rows.length + 1}`, ...create };
      rows.push(row);
      return { ...row };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      ops.push('updateMany');
      let n = 0;
      for (const r of rows) {
        if (r.companyId === where.companyId && r.provider === where.provider) {
          Object.assign(r, data);
          n += 1;
        }
      }
      return { count: n };
    }),
    delete: jest.fn(async ({ where }: any) => {
      ops.push('delete');
      const k = where.companyId_provider;
      const i = rows.findIndex((r) => r.companyId === k.companyId && r.provider === k.provider);
      if (i === -1) throw new Error('record not found');
      return rows.splice(i, 1)[0];
    }),
    findFirst: jest.fn(async ({ where }: any) => {
      ops.push('findFirst');
      return rows.find((r) => r.provider === where.provider && r.externalRef === where.externalRef) ?? null;
    }),
    findMany: jest.fn(async ({ where }: any) => {
      ops.push('findMany');
      return rows.filter((r) => !where?.provider || r.provider === where.provider).map((r) => ({ ...r }));
    }),
    count: jest.fn(async ({ where }: any) => {
      ops.push('count');
      return rows.filter((r) => !where?.provider || r.provider === where.provider).length;
    }),
  };

  const prisma: any = {
    integrationCredential: model,
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      tenants.push(companyId);
      return fn(prisma);
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (txArg) return fn(txArg);
      tenants.push(companyId);
      return fn(prisma);
    }),
    __rows: rows,
    __tenants: tenants,
    __ops: ops,
  };
  return prisma;
}

const build = (prisma: any, crypto = makeCrypto()) =>
  new IntegrationCredentialService(prisma, crypto);

const WA = { gateway: 'meta', phoneNumberId: '1234567890' };
const WA_SECRETS = { accessToken: 'EAA-secret', webhookVerifyToken: 'verify-me' };

const save = (svc: IntegrationCredentialService, companyId = COMPANY, values: any = { ...WA, ...WA_SECRETS }) =>
  svc.upsert(companyId, 'actor-1', 'whatsapp', values);

describe('IntegrationCredentialService — masking', () => {
  it('never returns a secret value, only whether it is set', async () => {
    const prisma = makePrisma();
    await save(build(prisma));

    const masked: any = await build(prisma).getMasked(COMPANY, 'whatsapp');

    expect(masked.secretsSet.accessToken).toBe(true);
    expect(JSON.stringify(masked)).not.toContain('EAA-secret');
  });

  it('reports an absent secret as false rather than omitting it', async () => {
    // Shopify's required list names webhookSecret but not accessToken, so a
    // saved-but-not-supplied secret is reachable without violating validation.
    const prisma = makePrisma();
    await build(prisma).upsert(COMPANY, 'actor-1', 'shopify', {
      shopDomain: 'acme.myshopify.com',
      webhookSecret: 'whsec_x',
    });

    const masked: any = await build(prisma).getMasked(COMPANY, 'shopify');

    expect(masked.secretsSet.webhookSecret).toBe(true);
    expect(masked.secretsSet.accessToken).toBe(false);
    expect(masked.connected).toBe(true);
  });

  it('hands plaintext back only through getDecrypted', async () => {
    const prisma = makePrisma();
    await save(build(prisma));

    const dec = await build(prisma).getDecrypted(COMPANY, 'whatsapp');

    expect(dec?.secrets.accessToken).toBe('EAA-secret');
  });

  it('returns null rather than a fabricated credential when none is stored', async () => {
    const prisma = makePrisma();
    expect(await build(prisma).getDecrypted(COMPANY, 'whatsapp')).toBeNull();
  });
});

describe('IntegrationCredentialService — secret merge', () => {
  it('keeps a secret the caller did not resend', async () => {
    // Saving one field must not clear the others: the stored set is a merge of
    // what was there and what arrived, not a replacement.
    const prisma = makePrisma();
    await save(build(prisma));
    await save(build(prisma), COMPANY, { accessToken: 'EAA-rotated' });

    const dec = await build(prisma).getDecrypted(COMPANY, 'whatsapp');

    expect(dec?.secrets.accessToken).toBe('EAA-rotated');
    expect(dec?.secrets.webhookVerifyToken).toBe('verify-me');
  });

  it('refuses to store secrets when no encryption key is configured', async () => {
    // Encrypting with a missing key must fail loudly, not store plaintext.
    const prisma = makePrisma();

    await expect(save(build(prisma, makeCrypto(false)))).rejects.toThrow(BadRequestException);
    expect(prisma.__rows).toHaveLength(0);
  });

  it('still saves a config-only change with no encryption key', async () => {
    // Changing the shop domain touches no secret, so it must not be blocked by
    // a missing key — otherwise a tenant could never fix a typo in their
    // config on an install where INTEGRATIONS_ENC_KEY was never set.
    const prisma = makePrisma();
    await build(prisma).upsert(COMPANY, 'actor-1', 'shopify', {
      shopDomain: 'acme.myshopify.com',
      webhookSecret: 'whsec_x',
    });

    await build(prisma, makeCrypto(false)).upsert(COMPANY, 'actor-1', 'shopify', {
      shopDomain: 'acme2.myshopify.com',
    });

    expect(prisma.__rows).toHaveLength(1);
    expect(prisma.__rows[0].config.shopDomain).toBe('acme2.myshopify.com');
  });
});

describe('IntegrationCredentialService — tenant context', () => {
  it.each([
    ['getMasked', (svc: IntegrationCredentialService) => svc.getMasked(COMPANY, 'whatsapp')],
    ['getDecrypted', (svc: IntegrationCredentialService) => svc.getDecrypted(COMPANY, 'whatsapp')],
    ['upsert', (svc: IntegrationCredentialService) => save(svc)],
    ['setStatus', (svc: IntegrationCredentialService) => svc.setStatus(COMPANY, 'whatsapp', 'VERIFIED')],
    ['remove', (svc: IntegrationCredentialService) => svc.remove(COMPANY, 'whatsapp')],
  ])('runs %s inside a tenant context', async (_name, act) => {
    const prisma = makePrisma();
    await act(build(prisma));

    expect(prisma.__tenants.every((t) => t === COMPANY)).toBe(true);
    expect(prisma.__tenants.length).toBeGreaterThan(0);
  });

  it('does not let one company read another company’s credential', async () => {
    // The where clause is companyId + provider, so this holds today. The
    // context is what makes it hold after RLS is switched on too.
    const prisma = makePrisma();
    await save(build(prisma));

    expect(await build(prisma).getDecrypted(OTHER, 'whatsapp')).toBeNull();
  });

  it('upserts under the authenticated tenant even if the body claims another', async () => {
    // companyId is a compound-key part, so it cannot arrive in the values
    // object the way it can in a plain update — but assert it, because "cannot
    // happen" here rests on the service never spreading values into the key.
    const prisma = makePrisma();
    await save(build(prisma), COMPANY, { ...WA, ...WA_SECRETS, companyId: OTHER });

    expect(prisma.__rows).toHaveLength(1);
    expect(prisma.__rows[0].companyId).toBe(COMPANY);
  });

  it('lists every provider in ONE transaction', async () => {
    // The map is concurrent, so the obvious shape is three connections at once
    // to answer one request — and it grows with every provider added.
    const prisma = makePrisma();
    const all = await build(prisma).list(COMPANY);

    expect(all).toHaveLength(3);
    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('lists only the calling tenant’s connection state', async () => {
    const prisma = makePrisma();
    await save(build(prisma), COMPANY);

    const all: any[] = await build(prisma).list(COMPANY);
    const whatsapp = all.find((p) => p.provider === 'whatsapp');

    expect(whatsapp.connected).toBe(true);
    expect(all.filter((p) => p.connected)).toHaveLength(1);
  });

  it('removes only the row belonging to the calling tenant', async () => {
    const prisma = makePrisma();
    await save(build(prisma), COMPANY);
    await save(build(prisma), OTHER);

    await build(prisma).remove(COMPANY, 'whatsapp');

    expect(prisma.__rows.map((r) => r.companyId)).toEqual([OTHER]);
  });
});

describe('IntegrationCredentialService — the cross-tenant lookups', () => {
  /**
   * These two are the exceptions, and they are asserted in the opposite
   * direction: a context here would be a lie, because the tenant is what the
   * query returns. What pins them instead is that they disclose nothing else.
   */
  it('resolveCompanyByRef returns only a companyId, and opens no context', async () => {
    const prisma = makePrisma();
    await save(build(prisma));

    const before = prisma.__tenants.length;
    const found = await build(prisma).resolveCompanyByRef('whatsapp', '1234567890');

    expect(found).toBe(COMPANY);
    expect(prisma.__tenants.length).toBe(before);
  });

  it('resolveCompanyByRef normalises the routing key before matching', async () => {
    // WooCommerce URLs arrive with and without a trailing slash; both must
    // resolve to the tenant that saved either form.
    const prisma = makePrisma();
    await build(prisma).upsert(COMPANY, 'actor-1', 'woocommerce', {
      sourceUrl: 'https://shop.example.com/',
      webhookSecret: 'whsec_x',
    });

    expect(await build(prisma).resolveCompanyByRef('woocommerce', 'https://shop.example.com')).toBe(COMPANY);
    expect(await build(prisma).resolveCompanyByRef('woocommerce', 'https://shop.example.com/')).toBe(COMPANY);
  });

  it('findWhatsAppByVerifyToken finds the owning tenant and no other', async () => {
    const prisma = makePrisma();
    await save(build(prisma), COMPANY);
    await save(build(prisma), OTHER, { ...WA, phoneNumberId: '0987654321', accessToken: 'EAA-b', webhookVerifyToken: 'other-verify' });

    expect(await build(prisma).findWhatsAppByVerifyToken('verify-me')).toBe(COMPANY);
    expect(await build(prisma).findWhatsAppByVerifyToken('other-verify')).toBe(OTHER);
    expect(await build(prisma).findWhatsAppByVerifyToken('nope')).toBeNull();
  });

  it('treats an empty verify token as no token at all', async () => {
    // Without the guard the loop would compare '' against a stored '' and
    // match the first row — handing an inbound webhook to whichever tenant
    // happened to be saved first.
    const prisma = makePrisma();
    await build(prisma).upsert(COMPANY, 'actor-1', 'shopify', {
      shopDomain: 'acme.myshopify.com',
      webhookSecret: 'whsec_x',
    });

    const before = prisma.__ops.length;
    expect(await build(prisma).findWhatsAppByVerifyToken('')).toBeNull();
    expect(prisma.__ops.slice(before)).not.toContain('findMany');
  });
});
