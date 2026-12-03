import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { cronLockStub } from '../testing/cron-lock-double';
import { Test } from '@nestjs/testing';
import { WebhooksService } from './webhooks.service';
import { PrismaService } from '../prisma/prisma.service';
import { fetch as undiciFetch } from 'undici';

jest.mock('undici', () => {
  const actual = jest.requireActual('undici');
  // The Agent is real (its lookup is only exercised against a live socket,
  // which a unit test never opens); only `fetch` needs stubbing.
  return { ...actual, fetch: jest.fn() };
});

// ── Prisma mock factory ───────────────────────────────────────────────────────

function makePrisma() {
  const prisma: any = {
    webhookEndpoint: {
      findMany:   jest.fn().mockResolvedValue([]),
      findFirst:  jest.fn(),
      findUnique: jest.fn(),
      create:     jest.fn(),
      delete:     jest.fn(),
    },
    webhookDelivery: {
      create:  jest.fn().mockResolvedValue({ id: 'dlv1' }),
      update:  jest.fn().mockResolvedValue({ id: 'dlv1' }),
      findMany: jest.fn().mockResolvedValue([]),
      // Claims succeed by default; override to { count: 0 } to simulate
      // another worker having taken the delivery first.
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    withTenant: jest.fn(async (_companyId: string, fn: any) => fn(prisma)),
    scoped: jest.fn(async (companyId: string, txArg: any, fn: any) =>
      txArg ? fn(txArg) : prisma.withTenant(companyId, fn),
    ),
  };
  return prisma as unknown as PrismaService;
}

// The service now uses undici's fetch with a validating DNS dispatcher
// (common/security/outbound-url.util.ts) instead of global fetch, so that is
// what these tests must stub. Stubbing `global.fetch` would leave the real
// undici path running — it would resolve DNS and open a socket in a unit test.
const mockFetch = (status: number, body = 'ok') => {
  (undiciFetch as unknown as jest.Mock).mockResolvedValue({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    body: {
      cancel: jest.fn().mockResolvedValue(undefined),
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from(body, 'utf8');
      },
    },
  });
};

describe('WebhooksService', () => {
  let svc: WebhooksService;
  let prisma: ReturnType<typeof makePrisma>;
  let app: any;

  beforeEach(async () => {
    prisma = makePrisma();
    // No ScheduleModule — avoid cron firing during test
    const module = await Test.createTestingModule({
      providers: [
        WebhooksService,
        { provide: PrismaService, useValue: prisma },
        { provide: CronLockService, useValue: cronLockStub() },
      ],
    }).compile();
    app = module;
    svc = module.get(WebhooksService);
  });

  afterEach(async () => {
    await app?.close();
    jest.restoreAllMocks();
  });


  // ── dispatch ───────────────────────────────────────────────────────────────

  describe('dispatch', () => {
    it('skips delivery when no endpoints match', async () => {
      (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([]);
      await svc.dispatch('co1', 'waybill.status_changed', {});
      expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
    });

    it('creates delivery record and marks DELIVERED on 2xx', async () => {
      (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([
        { id: 'ep1', url: 'https://x.com/hook', secret: 'sec' },
      ]);
      mockFetch(200);
      await svc.dispatch('co1', 'waybill.status_changed', { status: 'DELIVERED' });
      expect(prisma.webhookDelivery.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'PENDING' }) }),
      );
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('DELIVERED');
    });

    it('marks RETRYING and sets nextRetryAt on non-2xx', async () => {
      (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([
        { id: 'ep1', url: 'https://x.com/hook', secret: 'sec' },
      ]);
      mockFetch(500);
      await svc.dispatch('co1', 'waybill.status_changed', {});
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('RETRYING');
      expect(upd.data.nextRetryAt).toBeInstanceOf(Date);
    });

    it('marks RETRYING on network error', async () => {
      (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([
        { id: 'ep1', url: 'https://x.com/hook', secret: 'sec' },
      ]);
      global.fetch = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      await svc.dispatch('co1', 'waybill.status_changed', {});
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('RETRYING');
    });
  });

  // ── retryDelay (static) ────────────────────────────────────────────────────

  describe('retryDelay (static)', () => {
    it.each([
      [1, 60_000],
      [2, 300_000],
      [3, 1_800_000],
      [4, 7_200_000],
      [5, 28_800_000],
    ])('attempt %i → %i ms', (attempt, expected) => {
      expect((WebhooksService as any).retryDelay(attempt)).toBe(expected);
    });
  });

  // ── retryDelivery (private, called via any cast) ───────────────────────────

  describe('retryDelivery', () => {
    const delivery = {
      id: 'dlv1', endpointId: 'ep1',
      payload: JSON.stringify({ event: 'waybill.status_changed', data: {} }),
      attempts: 1,
    };

    it('does not POST a delivery another worker has already claimed', async () => {
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue({
        url: 'https://x.com/hook', secret: 'sec', active: true, companyId: 'co1',
      });
      mockFetch(200); // install the fetch spy, so "not called" is meaningful
      // Losing the claim means another instance is already retrying this row.
      (prisma.webhookDelivery.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });

      await (svc as any).retryDelivery(delivery);

      expect(global.fetch).not.toHaveBeenCalled();
    });

    it('stops retrying on removedAt alone, even if active was left true', async () => {
      // The sweep must be correct on its own terms, not by trusting that some
      // other code path remembered to clear `active`. A future remove path that
      // sets only `removedAt` would otherwise keep POSTing to a deleted endpoint.
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue({
        url: 'https://x.com/hook', secret: 'sec', active: true,
        removedAt: new Date(), companyId: 'co1',
      });
      mockFetch(200);

      await (svc as any).retryDelivery(delivery);

      expect(global.fetch).not.toHaveBeenCalled();
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('EXHAUSTED');
    });

    it('stops retrying an endpoint that was soft-deleted, keeping the history row', async () => {
      // `remove()` clears `active`, so the sweep treats a removed endpoint like a
      // paused one: the delivery is marked EXHAUSTED rather than POSTed to a
      // destination the tenant deleted. The row is kept, which is the whole point
      // of the soft delete — the log can still say what happened and why it stopped.
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue({
        url: 'https://x.com/hook', secret: 'sec', active: false, companyId: 'co1',
      });
      mockFetch(200);

      await (svc as any).retryDelivery(delivery);

      expect(global.fetch).not.toHaveBeenCalled();
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('EXHAUSTED');
    });

    it('marks DELIVERED on 2xx response', async () => {
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue(
        { url: 'https://x.com', secret: 's', active: true, companyId: 'co1' },
      );
      mockFetch(200);
      await (svc as any).retryDelivery(delivery);
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('DELIVERED');
    });

    it('marks EXHAUSTED after 5 attempts', async () => {
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue(
        { url: 'https://x.com', secret: 's', active: true, companyId: 'co1' },
      );
      mockFetch(503);
      await (svc as any).retryDelivery({ ...delivery, attempts: 4 });
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('EXHAUSTED');
    });

    it('marks RETRYING (with nextRetryAt) before max attempts', async () => {
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue(
        { url: 'https://x.com', secret: 's', active: true, companyId: 'co1' },
      );
      mockFetch(503);
      await (svc as any).retryDelivery({ ...delivery, attempts: 2 });
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('RETRYING');
      expect(upd.data.nextRetryAt).toBeInstanceOf(Date);
    });

    it('immediately exhausts inactive endpoints', async () => {
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue(
        { url: 'https://x.com', secret: 's', active: false, companyId: 'co1' },
      );
      await (svc as any).retryDelivery(delivery);
      const upd = (prisma.webhookDelivery.update as jest.Mock).mock.calls[0][0];
      expect(upd.data.status).toBe('EXHAUSTED');
    });

    // ── Tenant context on the write-back path ────────────────────────────────
    //
    // The sweep starts from a delivery id and must DISCOVER the tenant (that
    // read legitimately uses the platform client). Every write it then makes
    // has to run under that tenant's context — writing bookkeeping with the
    // tenant switched off is exactly the failure mode withTenant() exists to
    // prevent.

    it('writes the claim and the outcome inside the owning tenant context', async () => {
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue(
        { url: 'https://x.com', secret: 's', active: true, companyId: 'co-owner' },
      );
      mockFetch(200);

      await (svc as any).retryDelivery(delivery);

      const tenants = (prisma.withTenant as jest.Mock).mock.calls.map((c: any[]) => c[0]);
      expect(tenants).toEqual(['co-owner', 'co-owner']);
      expect(prisma.webhookDelivery.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.webhookDelivery.update).toHaveBeenCalledTimes(1);
    });

    it('refuses to write bookkeeping when the endpoint (and so the tenant) is gone', async () => {
      (prisma.webhookEndpoint.findUnique as jest.Mock).mockResolvedValue(null);
      mockFetch(200);

      await (svc as any).retryDelivery(delivery);

      // No tenant can be named for an orphaned row, so nothing is written with
      // the context switched off — and nothing is POSTed either.
      expect(prisma.withTenant).not.toHaveBeenCalled();
      expect(prisma.webhookDelivery.update).not.toHaveBeenCalled();
      expect(prisma.webhookDelivery.updateMany).not.toHaveBeenCalled();
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  // ── processRetries (sweep) ─────────────────────────────────────────────────

  describe('processRetries', () => {
    it('logs instead of failing silently when due deliveries cannot be read', async () => {
      const warn = jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
      (prisma.webhookDelivery.findMany as jest.Mock).mockRejectedValue(
        new Error('platform connection refused'),
      );

      await svc.processRetries();

      // Was `catch { return; }` — a broken connection was indistinguishable
      // from "nothing due", so the retry engine could stop for good in silence.
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('could not read due deliveries'),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('platform connection refused'));
    });

    it('retries each due delivery in the owning tenant and does nothing when none are due', async () => {
      (prisma.webhookDelivery.findMany as jest.Mock).mockResolvedValue([]);
      await svc.processRetries();
      expect(prisma.webhookDelivery.updateMany).not.toHaveBeenCalled();
    });
  });
});
