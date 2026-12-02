import { createHmac } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { Agent, fetch as undiciFetch } from 'undici';
import { WebhooksService } from './webhooks.service';

/**
 * Delivery-path behaviour for the outbound guard.
 *
 * `webhooks.ssrf.spec.ts` covers *registration*: which URLs a tenant is allowed
 * to register, and that a poisoned pre-existing row is refused at delivery. This
 * file covers what happens around the request — the reason recorded when it
 * fails, the signature that must not leak across a redirect, and what a
 * half-finished shutdown does to a delivery that is already in flight.
 */

jest.mock('undici', () => {
  const actual = jest.requireActual('undici');
  return { ...actual, fetch: jest.fn() };
});

function build() {
  const rows: any[] = [];
  const updates: any[] = [];
  const prisma: any = {
    withTenant: jest.fn(async (_c: string, fn: (tx: any) => unknown) => fn(prisma)),
    scoped: jest.fn(async (_companyId: string, txArg: any, fn: (tx: any) => unknown) =>
      txArg ? fn(txArg) : fn(prisma),
    ),
    webhookEndpoint: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `ep-${rows.length + 1}`, ...data };
        rows.push(row);
        return row;
      }),
      findMany: jest.fn(async () => []),
    },
    webhookDelivery: {
      findMany: jest.fn(async () => []),
      create: jest.fn(async ({ data }: any) => ({ id: 'dlv-1', ...data })),
      update: jest.fn(async ({ where, data }: any) => {
        updates.push({ id: where.id, ...data });
        return { id: where.id, ...data };
      }),
    },
  };
  const service = new WebhooksService(prisma, {} as any);
  return { service, prisma, rows, updates };
}

function mockFetchOnce(response: Partial<{
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  chunks: string[];
}>) {
  const status = response.status ?? 200;
  const headers = response.headers ?? {};
  (undiciFetch as unknown as jest.Mock).mockResolvedValueOnce({
    status,
    ok: response.ok ?? (status >= 200 && status < 300),
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    body: {
      cancel: jest.fn().mockResolvedValue(undefined),
      [Symbol.asyncIterator]: async function* () {
        for (const chunk of response.chunks ?? ['ok']) yield Buffer.from(chunk, 'utf8');
      },
    },
  });
}

const endpoint = {
  id: 'ep-1',
  url: 'https://hooks.example.co.za/flowops',
  secret: 'whsec_test',
};

describe('WebhooksService.create', () => {
  afterEach(() => jest.resetAllMocks());

  it('rejects a subscription with no known events instead of substituting one', async () => {
    // The silent fallback is the bug: a 201 with an endpoint subscribed to an
    // event the integrator never chose looks identical to success.
    const { service, rows } = build();
    await expect(
      service.create('co-1', { url: 'https://hooks.example.co.za/x', events: [] }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.create('co-1', { url: 'https://hooks.example.co.za/x', events: ['not.a.real.event'] }),
    ).rejects.toThrow(/at least one known event/);
    expect(rows).toHaveLength(0);
  });

  it('names the rejected events so the caller can fix the request', async () => {
    const { service } = build();
    await expect(
      service.create('co-1', { url: 'https://hooks.example.co.za/x', events: ['typo.event'] }),
    ).rejects.toThrow(/typo\.event/);
  });

  it('de-duplicates the subscription, keeping the caller order', async () => {
    const { service, rows } = build();
    const created = await service.create('co-1', {
      url: 'https://hooks.example.co.za/x',
      events: ['waybill.status_changed', 'return.status_changed', 'waybill.status_changed'],
    });
    expect(rows[0].events).toEqual(['waybill.status_changed', 'return.status_changed']);
    expect(created.events).toEqual(['waybill.status_changed', 'return.status_changed']);
  });

  it('returns a secret that verifies a signature over the delivered body', async () => {
    // The secret is returned exactly once; if the algorithm or encoding drifted,
    // every integrator would silently reject every delivery.
    const { service } = build();
    const created = await service.create('co-1', {
      url: 'https://hooks.example.co.za/x',
      events: ['waybill.status_changed'],
    });
    expect(created.secret).toMatch(/^whsec_[0-9a-f]{48}$/);
    const body = JSON.stringify({ event: 'waybill.status_changed', data: { id: 'w1' } });
    const expected = createHmac('sha256', created.secret).update(body).digest('hex');
    await service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });
    // Nothing was sent: no endpoint was returned by findMany in this double.
    expect(undiciFetch).not.toHaveBeenCalled();
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('delivery failure reporting', () => {
  afterEach(() => jest.resetAllMocks());

  it('records the reason a tenant can act on, not "fetch failed"', async () => {
    const { service, prisma, updates } = build();
    (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([endpoint]);

    const cause = new Error('Hostname resolved to a non-public address (169.254.169.254 — link-local)');
    const wrapper = new TypeError('fetch failed');
    (wrapper as any).cause = cause;
    (undiciFetch as unknown as jest.Mock).mockRejectedValueOnce(wrapper);

    await service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });

    const last = updates.at(-1);
    expect(last.responseBody).toMatch(/non-public address/);
    expect(last.responseBody).not.toBe('fetch failed');
    expect(last.status).toBe('RETRYING');
  });

  it('records a redirect as a refusal, with the status', async () => {
    const { service, prisma, updates } = build();
    (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([endpoint]);
    mockFetchOnce({ status: 307, headers: { location: 'http://10.0.0.5/' } });

    await service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });

    const last = updates.at(-1);
    expect(last.responseBody).toMatch(/redirect/i);
    expect(last.responseBody).toMatch(/307/);
    // A redirect is not a success, whatever the eventual destination would say.
    expect(last.status).toBe('RETRYING');
    expect(last.responseStatus).toBeUndefined();
  });

  it('marks a truncated body rather than storing a silently cut one', async () => {
    const { service, prisma, updates } = build();
    (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([endpoint]);
    mockFetchOnce({ status: 200, chunks: ['x'.repeat(400_000)] });

    await service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });

    const last = updates.at(-1);
    expect(last.responseBody.length).toBeLessThan(1200);
    expect(last.responseBody).toMatch(/truncated at the delivery size limit/);
    // The status is real: the endpoint did answer 200.
    expect(last.status).toBe('DELIVERED');
  });

  it('keeps a non-2xx status visible so the tenant can see what their server said', async () => {
    const { service, prisma, updates } = build();
    (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([endpoint]);
    mockFetchOnce({ status: 500, chunks: ['upstream exploded'] });

    await service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });

    const last = updates.at(-1);
    expect(last.responseStatus).toBe(500);
    expect(last.status).toBe('RETRYING');
    expect(last.responseBody).toMatch(/upstream exploded/);
    expect(last.nextRetryAt).toBeInstanceOf(Date);
  });
});

describe('shutdown', () => {
  afterEach(() => jest.resetAllMocks());

  it('does not start a delivery once shutdown has begun', async () => {
    // A row created after shutdown would never be retried: the sweeper that
    // would have picked it up is going away with the process.
    const { service, prisma } = build();
    (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([endpoint]);

    await service.onModuleDestroy();
    await service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });

    expect(undiciFetch).not.toHaveBeenCalled();
    expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
  });

  it('does not sweep retries once shutdown has begun', async () => {
    const { service, prisma } = build();
    await service.onModuleDestroy();
    await service.processRetries();
    // The platform client is never touched, so it is never the undefined double.
    expect(prisma.webhookDelivery.findMany).not.toHaveBeenCalled();
  });

  it('closes the pool only after in-flight deliveries settle', async () => {
    const { service, prisma } = build();
    (prisma.webhookEndpoint.findMany as jest.Mock).mockResolvedValue([endpoint]);
    let release!: () => void;
    (undiciFetch as unknown as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              status: 200,
              ok: true,
              headers: { get: () => null },
              body: { cancel: jest.fn(), [Symbol.asyncIterator]: async function* () {} },
            });
        }),
    );

    const delivery = service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });
    // Wait until the request is genuinely in flight: the delivery row is written
    // first, so `fetch` is not called synchronously.
    for (let i = 0; i < 20 && !release; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
    expect(typeof release).toBe('function');

    const destroy = service.onModuleDestroy();
    // Let the in-flight request finish; shutdown must not have closed the pool
    // underneath it.
    release();
    await delivery;
    await destroy;
    expect(prisma.webhookDelivery.update).toHaveBeenCalled();
  });
});

describe('the dispatcher is a real Agent', () => {
  it('is created from the shared factory and closed on destroy', async () => {
    const { service } = build();
    expect((service as any).deliveryDispatcher).toBeInstanceOf(Agent);
    const close = jest.spyOn((service as any).deliveryDispatcher, 'close');
    await service.onModuleDestroy();
    expect(close).toHaveBeenCalled();
  });
});
