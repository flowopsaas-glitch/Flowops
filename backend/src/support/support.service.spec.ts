import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { SupportService } from './support.service';

const COMPANY = 'co-1';
const VICTIM = 'co-victim';

function makeHarness(opts: { entitled?: boolean; groqKey?: string } = {}) {
  const tickets: any[] = [];
  const opened: string[] = [];
  const txLog: string[][] = [];
  const bareOps: string[] = [];
  let seq = 0;
  let activeTenant: string | null = null;
  let curTx: string[] | null = null;

  const visible = (row: any) => activeTenant !== null && row.companyId === activeTenant;

  const matches = (row: any, where: any = {}) =>
    Object.entries(where).every(([k, v]) => (v === undefined ? true : row[k] === v));

  const makeSupportTicketDelegate = (isTx: boolean) => ({
    create: jest.fn(async ({ data }: any) => {
      if (isTx) curTx?.push('supportTicket.create');
      else bareOps.push('supportTicket.create');
      if (activeTenant === null || data.companyId !== activeTenant) {
        const err: any = new Error('new row violates row-level security policy for table "support_tickets"');
        err.code = '42501';
        throw err;
      }
      const row = {
        id: `tk-${++seq}`,
        createdAt: new Date(Date.now() + seq * 1000),
        updatedAt: new Date(),
        ...data,
      };
      tickets.push(row);
      return { ...row };
    }),
    findMany: jest.fn(async ({ where }: any = {}) => {
      if (isTx) curTx?.push('supportTicket.findMany');
      else bareOps.push('supportTicket.findMany');
      return tickets.filter((t) => visible(t) && matches(t, where)).map((t) => ({ ...t }));
    }),
    findFirst: jest.fn(async ({ where }: any = {}) => {
      if (isTx) curTx?.push('supportTicket.findFirst');
      else bareOps.push('supportTicket.findFirst');
      const row = tickets.find((t) => visible(t) && matches(t, where));
      return row ? { ...row } : null;
    }),
    update: jest.fn(async ({ where, data }: any) => {
      if (isTx) curTx?.push('supportTicket.update');
      else bareOps.push('supportTicket.update');
      const row = tickets.find((t) => visible(t) && matches(t, where));
      if (!row) {
        const err: any = new Error('Record to update not found.');
        err.code = 'P2025';
        throw err;
      }
      Object.assign(row, data, { updatedAt: new Date() });
      return { ...row };
    }),
  });

  const makeTxClient = () => ({
    supportTicket: makeSupportTicketDelegate(true),
    company: {
      findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, plan: 'enterprise' })),
    },
  });

  const prisma: any = {
    supportTicket: makeSupportTicketDelegate(false),
    company: {
      findUnique: jest.fn(async ({ where }: any) => ({ id: where.id, plan: 'enterprise' })),
    },
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      opened.push(companyId);
      const prevTenant = activeTenant;
      const prevTx = curTx;
      activeTenant = companyId;
      curTx = [];
      txLog.push(curTx);
      try {
        return await fn(makeTxClient());
      } finally {
        activeTenant = prevTenant;
        curTx = prevTx;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('scoped requires a non-empty companyId');
      }
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
    __tickets: tickets,
    __opened: opened,
    __txLog: txLog,
    __bareOps: bareOps,
  };

  const config: any = { get: jest.fn((key: string) => (key === 'GROQ_API_KEY' ? opts.groqKey : undefined)) };
  const billing: any = { hasFeature: jest.fn(async () => opts.entitled !== false) };
  const copilot: any = { ask: jest.fn(async () => ({ matched: false })) };

  return {
    prisma,
    billing,
    copilot,
    service: new SupportService(prisma, config, billing, copilot),
  };
}

describe('SupportService — tenant isolation & ticket lifecycle', () => {
  it('createTicket runs inside withTenant after entitlement check and rejects blank input', async () => {
    const h = makeHarness();

    await expect(
      h.service.createTicket(COMPANY, { id: 'u1', name: 'Sipho' }, { subject: '   ', message: 'Body' }),
    ).rejects.toThrow(BadRequestException);
    expect(h.prisma.__opened).toEqual([]);

    const created = await h.service.createTicket(
      COMPANY,
      { id: 'u1', name: 'Sipho' },
      { subject: 'Delayed manifest', message: 'Need dispatch follow-up', priority: 'high' },
    );

    expect(created.companyId).toBe(COMPANY);
    expect(created.status).toBe('OPEN');
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['supportTicket.create']]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('listTickets scopes reads inside withTenant, excludes other tenants, and validates status', async () => {
    const h = makeHarness();
    h.prisma.__tickets.push(
      { id: 't-own-open', companyId: COMPANY, status: 'OPEN', subject: 'Own open' },
      { id: 't-own-closed', companyId: COMPANY, status: 'CLOSED', subject: 'Own closed' },
      { id: 't-victim', companyId: VICTIM, status: 'OPEN', subject: 'Confidential victim' },
    );

    const all = await h.service.listTickets(COMPANY);
    expect(all.map((t: any) => t.id)).toEqual(['t-own-open', 't-own-closed']);

    const blankStatus = await h.service.listTickets(COMPANY, '  ');
    expect(blankStatus.map((t: any) => t.id)).toEqual(['t-own-open', 't-own-closed']);

    const filtered = await h.service.listTickets(COMPANY, 'open');
    expect(filtered.map((t: any) => t.id)).toEqual(['t-own-open']);

    await expect(h.service.listTickets(COMPANY, 'BOGUS')).rejects.toThrow(BadRequestException);
    expect(h.prisma.__opened).toEqual([COMPANY, COMPANY, COMPANY]);
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('updateTicket folds ownership read and update into ONE withTenant and isolates cross-tenant IDs', async () => {
    const h = makeHarness();
    h.prisma.__tickets.push(
      { id: 't-own', companyId: COMPANY, status: 'OPEN', subject: 'Own ticket', resolution: null },
      { id: 't-victim', companyId: VICTIM, status: 'OPEN', subject: 'Victim ticket', resolution: null },
    );

    const updated = await h.service.updateTicket(COMPANY, 't-own', {
      status: 'RESOLVED',
      resolution: 'Dispatched replacement driver',
    });
    expect(updated.status).toBe('RESOLVED');
    expect(h.prisma.__opened).toEqual([COMPANY]);
    expect(h.prisma.__txLog).toEqual([['supportTicket.findFirst', 'supportTicket.update']]);
    expect(h.prisma.__bareOps).toEqual([]);

    await expect(
      h.service.updateTicket(COMPANY, 't-victim', { status: 'CLOSED' }),
    ).rejects.toThrow(NotFoundException);
    expect(h.prisma.__tickets[1].status).toBe('OPEN');
    expect(h.prisma.__bareOps).toEqual([]);
  });

  it('updateTicket maps concurrent P2025 deletion races to NotFoundException', async () => {
    const h = makeHarness();
    h.prisma.__tickets.push({ id: 't-own', companyId: COMPANY, status: 'OPEN', subject: 'Own ticket' });

    const origWithTenant = h.prisma.withTenant;
    h.prisma.withTenant = jest.fn(async (companyId: string, fn: any) =>
      origWithTenant(companyId, (tx: any) => {
        tx.supportTicket.update = jest.fn(async () => {
          throw Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
        });
        return fn(tx);
      }),
    );

    await expect(h.service.updateTicket(COMPANY, 't-own', { status: 'CLOSED' })).rejects.toThrow(NotFoundException);
  });

  it('rejects unentitled tenants before opening any database tenant context', async () => {
    const h = makeHarness({ entitled: false });

    await expect(
      h.service.createTicket(COMPANY, { id: 'u1' }, { subject: 'Help', message: 'Blocked' }),
    ).rejects.toThrow(ForbiddenException);
    await expect(h.service.listTickets(COMPANY)).rejects.toThrow(ForbiddenException);
    await expect(h.service.updateTicket(COMPANY, 't-1', { status: 'CLOSED' })).rejects.toThrow(ForbiddenException);

    expect(h.prisma.__opened).toEqual([]);
    expect(h.prisma.__bareOps).toEqual([]);
  });
});
