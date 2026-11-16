import { WhatsAppInboxAiService, ExtractedCollectionData } from './whatsapp-inbox-ai.service';

/**
 * The auto-created collection — the one write this service makes.
 *
 * It is reached from a webhook: the tenant is whoever owns the receiving phone
 * number, resolved upstream and never re-checked here. So the companyId in the
 * insert is a value this code produces rather than one it verifies, and it is
 * the only thing deciding who the new row belongs to.
 *
 * `withTenant` is stubbed as an identity here, which cannot reproduce the
 * session GUC Postgres enforces. What this pins is that the write opens the
 * context at all — the half that lives in this repo — and that the row still
 * carries the tenant it was opened for.
 */

const COMPANY = 'co-a';

const EXTRACTED: ExtractedCollectionData = {
  isCollectionRequest: true,
  confidence: 92,
  clientName: 'Thabo Mokoena',
  pickupAddress: '12 Main Road, Johannesburg',
  parcelCount: 3,
};

function makePrisma() {
  const rows: any[] = [];
  const tenants: string[] = [];
  const prisma: any = {
    collection: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `col-${rows.length + 1}`, ...data };
        rows.push(row);
        return { ...row };
      }),
    },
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
  };
  return prisma;
}

const build = (prisma: any) =>
  new WhatsAppInboxAiService(prisma, { get: jest.fn() } as any);

describe('WhatsAppInboxAiService — auto-created collections', () => {
  it('creates the collection inside a tenant context', async () => {
    const prisma = makePrisma();
    await build(prisma).autoCreateCollection(COMPANY, EXTRACTED, '27115550000');

    expect(prisma.__tenants).toEqual([COMPANY]);
  });

  it('stamps the row with the tenant the context was opened for', async () => {
    // Scoping and the column are not the same thing, and neither is optional:
    // RLS checks the row against the session, so a row that carries the wrong
    // companyId is rejected — which is the point.
    const prisma = makePrisma();
    const out = await build(prisma).autoCreateCollection(COMPANY, EXTRACTED, '27115550000');

    expect(out.companyId).toBe(COMPANY);
    expect(prisma.__rows[0].companyId).toBe(COMPANY);
  });

  it('normalises the sender phone to E.164', async () => {
    const prisma = makePrisma();
    const out = await build(prisma).autoCreateCollection(COMPANY, EXTRACTED, '27115550000');

    expect(out.clientPhone).toBe('+27115550000');
  });

  it('does not double-prefix a phone that already carries +', async () => {
    const prisma = makePrisma();
    const out = await build(prisma).autoCreateCollection(COMPANY, EXTRACTED, '+27115550000');

    expect(out.clientPhone).toBe('+27115550000');
  });

  it('falls back to the sender name, then the phone, when AI found no client', async () => {
    // The name is a fallback chain, and the last rung must not be blank — an
    // unnamed collection cannot be reconciled against a customer later.
    const prisma = makePrisma();
    const bare = { isCollectionRequest: true, confidence: 50 } as ExtractedCollectionData;

    expect((await build(prisma).autoCreateCollection(COMPANY, bare, '2711', 'Lerato')).clientName).toBe('Lerato');
    expect((await build(prisma).autoCreateCollection(COMPANY, bare, '2711')).clientName).toBe('WhatsApp 2711');
  });

  it('records where the collection came from, so it can be audited later', async () => {
    const prisma = makePrisma();
    const out = await build(prisma).autoCreateCollection(COMPANY, EXTRACTED, '27115550000');

    expect(out.notes).toContain('Source: WhatsApp message');
    expect(out.notes).toContain('Parcels: 3');
    expect(out.status).toBe('PENDING');
  });
});
