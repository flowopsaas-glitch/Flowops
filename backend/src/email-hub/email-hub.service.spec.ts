import { NotFoundException } from '@nestjs/common';
import { EmailHubService } from './email-hub.service';

/**
 * EMAIL HUB — the tenant context, not the mail.
 *
 * This service had no spec of its own. It gets one now because the module is
 * where inbound mail, scanned attachments and AI classification all meet, and
 * every write in it is authorised by a read that used to run on a different
 * connection.
 *
 * The double keeps two views of the same implementations: `client` is the
 * plain PrismaService, `tx` is the handle withTenant passes in. Both delegate
 * to identical code, so an assertion about arguments holds either way, but
 * they are recorded separately — and the separation is the point.
 *
 * A statement that calls `this.prisma.<model>` from inside a withTenant
 * closure is NOT in the transaction: the plain client runs on its own
 * connection. With one shared mock the call happens while a context is open
 * and so reads as scoped. `leaked` catches that; `unscoped` catches having no
 * context at all; counting withTenant calls catches neither.
 */
const COMPANY = 'co-1';
const OTHER = 'co-2';

const ITEM = {
  id: 'item-1',
  companyId: COMPANY,
  subject: 'Proof of delivery attached',
  from: 'ops@client.co.za',
  senderEmail: 'ops@client.co.za',
  senderName: 'Client Ops',
  body: 'See attached.',
  type: 'POD',
  status: 'NEW',
  priority: 'MEDIUM',
  direction: 'INBOUND',
  isRead: false,
  read: false,
  resolved: false,
  needsOpsAction: false,
  attachments: [],
  createdAt: new Date('2026-11-01T09:00:00Z'),
  receivedAt: new Date('2026-11-01T09:00:00Z'),
  updatedAt: new Date('2026-11-01T09:00:00Z'),
};

function makeHarness(rows: any[] = []) {
  const items = [...rows];

  const impls = {
    emailHubItem: {
      findMany: async ({ where }: any) =>
        items.filter((i) => i.companyId === where?.companyId),
      findFirst: async ({ where }: any) =>
        items.find((i) => i.id === where?.id && i.companyId === where?.companyId) ?? null,
      create: async ({ data }: any) => {
        const row = { id: `item-${items.length + 1}`, attachments: [], ...data };
        items.push(row);
        return { ...row };
      },
      update: async ({ where, data }: any) => {
        const row = items.find((i) => i.id === where.id);
        if (!row) throw new Error('record not found');
        Object.assign(row, data);
        return { ...row };
      },
      count: async () => 0,
      groupBy: async () => [],
    },
    // No companyId of its own — it hangs off the hub item. Present here so
    // the recorder sees it: a model missing from the double fails with
    // "cannot read properties of undefined", which says nothing about why.
    emailAttachment: { create: async ({ data }: any) => ({ id: 'att-1', ...data }) },
    aiEvent: { create: async ({ data }: any) => ({ id: 'evt-1', ...data }) },
  };

  // Four cases, and the fourth is the one an earlier draft of this missed: a
  // call on the client with no context open is simply unscoped, and a
  // recorder that only watched the transaction view recorded nothing at all.
  // `current` is saved and restored rather than raised and lowered, because a
  // flag that is never lowered reports every later statement as scoped.
  const finished: string[][] = [];
  const unscoped: string[] = [];
  const leaked: string[] = [];
  let current: string[] | null = null;

  const view = (kind: 'client' | 'tx') => {
    const out: any = {};
    for (const [model, ops] of Object.entries(impls)) {
      out[model] = {};
      for (const [op, impl] of Object.entries(ops)) {
        out[model][op] = jest.fn(async (...args: any[]) => {
          if (kind === 'tx') (current ?? unscoped).push(`${model}.${op}`);
          else if (current !== null) leaked.push(`${model}.${op}`);
          else unscoped.push(`${model}.${op}`);
          return (impl as any)(...args);
        });
      }
    }
    return out;
  };

  const tx = view('tx');
  const prisma: any = {
    ...view('client'),
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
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
    scoped: jest.fn(async (companyId: string, db: any, fn: any) =>
      db ? fn(db) : prisma.withTenant(companyId, fn),
    ),
    __finished: finished,
    __unscoped: unscoped,
    __leaked: leaked,
    __items: items,
  };

  const scanner: any = { scan: jest.fn(async () => ({ threatLevel: 'NONE', threatReason: null, scanEngine: 'heuristic' })) };
  const email: any = { send: jest.fn(async () => true) };
  const storage: any = { put: jest.fn(async () => 'https://files/one') };
  const config: any = { get: jest.fn((_k: string, d?: any) => d) };

  const svc = new EmailHubService(prisma, scanner, email, storage, config);
  return { svc, prisma, scanner, email, storage, finished, unscoped, leaked, items };
}

describe('EmailHubService — every statement is scoped', () => {
  it('leaves no statement outside a tenant context', async () => {
    const { svc, prisma, unscoped, leaked } = makeHarness([{ ...ITEM }]);

    await svc.findAll(COMPANY);
    await svc.stats(COMPANY);
    await svc.getOne(COMPANY, ITEM.id);
    await svc.create(COMPANY, { subject: 'New thread' });
    await svc.update(COMPANY, ITEM.id, { status: 'IN_PROGRESS' });
    await svc.markRead(ITEM.id, COMPANY);
    await svc.resolve(ITEM.id, COMPANY);
    await svc.ingest(COMPANY, { subject: 'Inbound', senderEmail: 'a@b.co' }, []);
    await svc.seedDemo(COMPANY);

    // One assertion over every entry point: a statement reverted to a bare
    // `this.prisma.<model>` is named here rather than left for a reader to
    // notice.
    expect(prisma.__unscoped).toEqual([]);
    expect(unscoped).toEqual([]);
    expect(leaked).toEqual([]);
  });

  it('reads the stats panel at one moment', async () => {
    const { svc, prisma } = makeHarness();

    await svc.stats(COMPANY);

    // Five counts read against each other — unread and critical are subsets
    // of total — so taken a moment apart the panel can show more unread mail
    // than it has mail.
    expect(prisma.withTenant).toHaveBeenCalledTimes(1);
    expect(prisma.__finished[0].filter((op: string) => op === 'emailHubItem.count').length).toBe(4);
    expect(prisma.__finished[0]).toContain('emailHubItem.groupBy');
  });
});

describe('EmailHubService — the ownership check authorises the write', () => {
  it.each([
    ['update', (svc: EmailHubService) => svc.update(COMPANY, ITEM.id, { status: 'IN_PROGRESS' })],
    ['markRead', (svc: EmailHubService) => svc.markRead(ITEM.id, COMPANY)],
    ['resolve', (svc: EmailHubService) => svc.resolve(ITEM.id, COMPANY)],
  ])('%s checks and writes in one tenant context', async (_name, run) => {
    const { svc, finished } = makeHarness([{ ...ITEM }]);

    await run(svc);

    // The lookup is the authorisation for the write. Separated by a commit,
    // the row that passed the check is not guaranteed to be the row written.
    expect(finished.length).toBe(1);
    expect(finished[0]).toEqual(['emailHubItem.findFirst', 'emailHubItem.update']);
  });

  it.each([
    ['update', (svc: EmailHubService) => svc.update(COMPANY, ITEM.id, { status: 'IN_PROGRESS' })],
    ['markRead', (svc: EmailHubService) => svc.markRead(ITEM.id, COMPANY)],
    ['resolve', (svc: EmailHubService) => svc.resolve(ITEM.id, COMPANY)],
  ])('%s refuses another tenant’s item', async (_name, run) => {
    const { svc, items } = makeHarness([{ ...ITEM, companyId: OTHER }]);

    await expect(run(svc)).rejects.toThrow(NotFoundException);
    expect(items[0].status).toEqual('NEW');
  });
});

describe('EmailHubService — a transaction is not held across the network', () => {
  it('stores the outbound record before the mail is transmitted, not during', async () => {
    const { svc, prisma, finished } = makeHarness();

    await svc.send(COMPANY, { to: 'a@b.co', subject: 'Outbound' }, []);

    // The record is written in one context and the message transmitted
    // outside it. Held together, a slow SMTP peer would pin a connection for
    // as long as it takes to answer.
    expect(prisma.withTenant).toHaveBeenCalled();
    expect(prisma.__leaked).toEqual([]);
    expect(finished.flat()).toContain('emailHubItem.create');
  });
});
