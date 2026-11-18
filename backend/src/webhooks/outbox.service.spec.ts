import { AsyncLocalStorage } from 'node:async_hooks';
import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { cronLockStub } from '../testing/cron-lock-double';
import { Test } from '@nestjs/testing';
import { OutboxService, EVENT_CATALOG, isKnownEvent, OutboxWriter } from './outbox.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { PrismaService } from '../prisma/prisma.service';
import { WebhooksService } from './webhooks.service';

function makePrisma() {
  let activeTenant: string | null = null;
  let rlsStrict = false;
  const txStorage = new AsyncLocalStorage<boolean>();
  const isInTx = () => Boolean(txStorage.getStore());
  const bareOps: string[] = [];
  const txOps: string[] = [];
  const tenantsOpened: string[] = [];
  const events: string[] = [];

  const createImpl = jest.fn().mockResolvedValue({ id: 'ob1' });
  const findManyImpl = jest.fn().mockResolvedValue([]);
  const updateImpl = jest.fn().mockResolvedValue({ id: 'ob1' });
  const updateManyImpl = jest.fn().mockResolvedValue({ count: 1 });

  const buildClient = (bare: boolean) => {
    const sink = bare ? bareOps : txOps;
    return {
      outboxEvent: {
        create: jest.fn(async (args: any) => {
          sink.push('outboxEvent.create');
          if (bare && rlsStrict) throw new Error('RLS policy violated on outboxEvent.create');
          return createImpl(args);
        }),
        findMany: jest.fn(async (args: any) => {
          sink.push('outboxEvent.findMany');
          return findManyImpl(args);
        }),
        update: jest.fn(async (args: any) => {
          sink.push('outboxEvent.update');
          if (bare && rlsStrict) throw new Error('RLS policy violated on outboxEvent.update');
          return updateImpl(args);
        }),
        updateMany: jest.fn(async (args: any) => {
          sink.push('outboxEvent.updateMany');
          if (bare && rlsStrict) return { count: 0 };
          return updateManyImpl(args);
        }),
      },
    };
  };

  const bareClient = buildClient(true);
  const prisma: any = {
    ...bareClient,
    __bareOps: bareOps,
    __txOps: txOps,
    __tenants: tenantsOpened,
    __events: events,
    __inTx: isInTx,
    __enableRlsStrict: () => {
      rlsStrict = true;
    },
    __mocks: {
      create: createImpl,
      findMany: findManyImpl,
      update: updateImpl,
      updateMany: updateManyImpl,
    },
    withTenant: jest.fn(async (companyId: string, fn: any) => {
      if (typeof companyId !== 'string' || companyId.trim() === '') {
        throw new Error('withTenant requires a non-empty companyId');
      }
      if (isInTx()) throw new Error('nested withTenant forbidden');
      tenantsOpened.push(companyId);
      const prev = activeTenant;
      activeTenant = companyId;
      events.push(`tx:enter:${companyId}`);
      try {
        return await txStorage.run(true, () => fn(buildClient(false)));
      } finally {
        events.push(`tx:exit:${companyId}`);
        activeTenant = prev;
      }
    }),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) => {
      if (txArg) return fn(txArg);
      return prisma.withTenant(companyId, fn);
    }),
  };
  return prisma as unknown as PrismaService & typeof prisma;
}

function makeWebhooks(eventsSink?: string[], isInTx?: () => boolean) {
  return {
    dispatch: jest.fn(async () => {
      if (eventsSink && isInTx) eventsSink.push(`dispatch:inTx=${isInTx()}`);
    }),
  } as unknown as WebhooksService;
}

describe('OutboxService', () => {
  let svc: OutboxService;
  let prisma: ReturnType<typeof makePrisma>;
  let webhooks: ReturnType<typeof makeWebhooks>;

  beforeEach(async () => {
    prisma = makePrisma();
    webhooks = makeWebhooks(prisma.__events, prisma.__inTx);
    const module = await Test.createTestingModule({
      providers: [
        OutboxService,
        { provide: PrismaService, useValue: prisma },
        { provide: WebhooksService, useValue: webhooks },
        { provide: CronLockService, useValue: cronLockStub() },
      ],
    }).compile();
    svc = module.get(OutboxService);
  });

  describe('event catalog', () => {
    it('knows the pre-existing waybill/return events (names are a public contract)', () => {
      expect(isKnownEvent('waybill.status_changed')).toBe(true);
      expect(isKnownEvent('return.status_changed')).toBe(true);
    });

    it('covers the rail slot lifecycle', () => {
      for (const e of ['rail.slot.created', 'rail.slot.allocated', 'rail.slot.rejected', 'rail.slot.operated']) {
        expect(isKnownEvent(e)).toBe(true);
      }
    });

    it('rejects unknown event names', () => {
      expect(isKnownEvent('rail.slot.made_up')).toBe(false);
      expect(EVENT_CATALOG.length).toBeGreaterThan(10);
    });
  });

  describe('enqueue', () => {
    it('writes the event inside withTenant when called without a transaction client', async () => {
      prisma.__enableRlsStrict();
      const id = await svc.enqueue(undefined, 'c1', 'rail.slot.allocated', { applicationNumber: 'SA-2026-00042' });
      expect(id).toBe('ob1');
      expect(prisma.__bareOps).toEqual([]);
      expect(prisma.__txOps).toEqual(['outboxEvent.create']);
      expect(prisma.__tenants).toEqual(['c1']);
      expect(prisma.__mocks.create).toHaveBeenCalledWith({
        data: {
          companyId: 'c1',
          event: 'rail.slot.allocated',
          payload: JSON.stringify({ applicationNumber: 'SA-2026-00042' }),
        },
        select: { id: true },
      });
    });

    it('still opens withTenant if a legacy caller accidentally passes the root Prisma service', async () => {
      prisma.__enableRlsStrict();
      const id = await svc.enqueue(prisma as unknown as OutboxWriter, 'c1', 'rail.slot.allocated', {});
      expect(id).toBe('ob1');
      expect(prisma.__bareOps).toEqual([]);
      expect(prisma.__txOps).toEqual(['outboxEvent.create']);
      expect(prisma.__tenants).toEqual(['c1']);
    });

    it('reuses a caller transaction client without opening a nested withTenant', async () => {
      const tx = { outboxEvent: { create: jest.fn().mockResolvedValue({ id: 'tx1' }) } };
      const id = await svc.enqueue(tx as unknown as OutboxWriter, 'c1', 'rail.slot.created', {});
      expect(id).toBe('tx1');
      expect(prisma.__tenants).toEqual([]);
      expect(tx.outboxEvent.create).toHaveBeenCalledTimes(1);
    });

    it('returns null and refuses empty companyId even when given a transaction client', async () => {
      const tx = { outboxEvent: { create: jest.fn().mockResolvedValue({ id: 'tx-bad' }) } };
      const id = await svc.enqueue(tx as unknown as OutboxWriter, '   ', 'rail.slot.created', {});
      expect(id).toBeNull();
      expect(prisma.__tenants).toEqual([]);
      expect(tx.outboxEvent.create).not.toHaveBeenCalled();
      expect(prisma.__mocks.create).not.toHaveBeenCalled();
    });

    it('returns null and never throws when the insert fails', async () => {
      prisma.__mocks.create.mockRejectedValueOnce(new Error('db down'));
      const id = await svc.enqueue(undefined, 'c1', 'rail.slot.created', {});
      expect(id).toBeNull();
    });
  });

  describe('drain', () => {
    it('claims, dispatches outside tx, and marks PROCESSED inside withTenant under Phase 2', async () => {
      prisma.__enableRlsStrict();
      prisma.__mocks.findMany.mockResolvedValueOnce([
        { id: 'ob1', companyId: 'c1', event: 'rail.slot.allocated', payload: '{"a":1}', attempts: 0 },
      ]);
      await svc.drain();
      expect(webhooks.dispatch).toHaveBeenCalledWith('c1', 'rail.slot.allocated', { a: 1 });
      expect(prisma.__mocks.findMany).toHaveBeenCalledWith({
        where: {
          status: { in: ['PENDING', 'RETRYING'] },
          attempts: { lt: 5 },
          nextAttemptAt: { lte: expect.any(Date) },
        },
        select: { id: true, companyId: true, event: true, payload: true, attempts: true },
        take: 50,
        orderBy: { nextAttemptAt: 'asc' },
      });
      expect(prisma.__bareOps).toEqual(['outboxEvent.findMany']);
      expect(prisma.__txOps).toEqual(['outboxEvent.updateMany', 'outboxEvent.updateMany']);
      expect(prisma.__tenants).toEqual(['c1', 'c1']);
      expect(prisma.__events).toContain('dispatch:inTx=false');
      expect(prisma.__mocks.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'ob1', companyId: 'c1' },
        data: expect.objectContaining({ status: 'PROCESSED', attempts: 1 }),
      });
    });

    it('processes more than one 5-item batch and releases drainMutex between runs', async () => {
      const batchRows = Array.from({ length: 7 }, (_, idx) => ({
        id: `ob-${idx}`,
        companyId: `c-${idx % 2}`,
        event: 'waybill.status_changed',
        payload: JSON.stringify({ idx }),
        attempts: 0,
      }));
      prisma.__mocks.findMany.mockResolvedValueOnce(batchRows).mockResolvedValueOnce([]);

      await svc.drain();
      await svc.drain();

      expect(webhooks.dispatch).toHaveBeenCalledTimes(7);
      expect(prisma.__mocks.findMany).toHaveBeenCalledTimes(2);
    });

    it('uses PlatformPrismaService for cross-tenant queue discovery while still writing claims via withTenant', async () => {
      prisma.__enableRlsStrict();
      const platformFindMany = jest.fn().mockResolvedValueOnce([
        { id: 'ob-plat', companyId: 'c1', event: 'waybill.status_changed', payload: '{"ok":true}', attempts: 0 },
      ]);
      const mod = await Test.createTestingModule({
        providers: [
          OutboxService,
          { provide: PrismaService, useValue: prisma },
          { provide: WebhooksService, useValue: webhooks },
          { provide: CronLockService, useValue: cronLockStub() },
          { provide: PlatformPrismaService, useValue: { outboxEvent: { findMany: platformFindMany } } },
        ],
      }).compile();
      const splitSvc = mod.get(OutboxService);

      await splitSvc.drain();

      expect(platformFindMany).toHaveBeenCalledTimes(1);
      expect(prisma.__bareOps).toEqual([]);
      expect(prisma.__txOps).toEqual(['outboxEvent.updateMany', 'outboxEvent.updateMany']);
      expect(webhooks.dispatch).toHaveBeenCalledWith('c1', 'waybill.status_changed', { ok: true });
    });

    it('schedules a back-off retry inside withTenant when dispatch throws', async () => {
      prisma.__enableRlsStrict();
      prisma.__mocks.findMany.mockResolvedValueOnce([
        { id: 'ob2', companyId: 'c1', event: 'rail.slot.rejected', payload: '{}', attempts: 0 },
      ]);
      (webhooks.dispatch as jest.Mock).mockRejectedValueOnce(new Error('boom'));
      await svc.drain();
      expect(prisma.__bareOps).toEqual(['outboxEvent.findMany']);
      expect(prisma.__txOps).toEqual(['outboxEvent.updateMany', 'outboxEvent.updateMany']);
      expect(prisma.__mocks.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'ob2', companyId: 'c1' },
        data: expect.objectContaining({ status: 'RETRYING', attempts: 1, lastError: 'boom' }),
      });
    });

    it('marks the event EXHAUSTED inside withTenant after 5 attempts', async () => {
      prisma.__enableRlsStrict();
      prisma.__mocks.findMany.mockResolvedValueOnce([
        { id: 'ob3', companyId: 'c1', event: 'rail.slot.rejected', payload: '{}', attempts: 4 },
      ]);
      (webhooks.dispatch as jest.Mock).mockRejectedValueOnce(new Error('dead'));
      await svc.drain();
      expect(prisma.__mocks.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'ob3', companyId: 'c1' },
        data: expect.objectContaining({ status: 'EXHAUSTED', attempts: 5 }),
      });
    });

    it('does not dispatch an event another worker has already claimed', async () => {
      prisma.__mocks.findMany.mockResolvedValueOnce([
        { id: 'ob9', companyId: 'c1', event: 'rail.slot.allocated', payload: '{"a":1}', attempts: 0 },
      ]);
      prisma.__mocks.updateMany.mockResolvedValueOnce({ count: 0 });

      await svc.drain();

      expect(webhooks.dispatch).not.toHaveBeenCalled();
      expect(prisma.__mocks.updateMany).toHaveBeenCalledTimes(1);
    });

    it('does nothing when no events are due', async () => {
      await svc.drain();
      expect(webhooks.dispatch).not.toHaveBeenCalled();
      expect(prisma.__mocks.updateMany).not.toHaveBeenCalled();
    });

    it('survives a lookup failure without throwing', async () => {
      prisma.__mocks.findMany.mockRejectedValueOnce(new Error('db gone'));
      await expect(svc.drain()).resolves.toBeUndefined();
    });
  });
});
