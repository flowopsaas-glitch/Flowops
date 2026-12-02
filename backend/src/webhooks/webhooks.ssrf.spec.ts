import { WebhooksService } from './webhooks.service';
import { fetch as undiciFetch } from 'undici';

// Spy on the fetch the code actually uses. A first version of this suite spied
// on `global.fetch`, which the implementation no longer calls — so
// `not.toHaveBeenCalled()` was trivially true and the test passed with the guard
// removed. Verified by mutation; the mock is what makes it a real assertion.
jest.mock('undici', () => {
  const actual = jest.requireActual('undici');
  return { ...actual, fetch: jest.fn() };
});

/**
 * The webhook module is the only place in this codebase where a TENANT supplies
 * an outbound URL. Before this change, that string went from a controller
 * `@Body()` straight into `fetch()`.
 *
 * These tests assert the guard at both ends of the lifecycle, because they
 * protect against different things:
 *   - on WRITE,  a tenant cannot register a dangerous destination;
 *   - on DELIVER, a row that was already in the database before the guard
 *     existed cannot be used. The stored rows are the live hazard.
 */

function build() {
  const created: any[] = [];
  const deliveries: any[] = [];
  const prisma: any = {
    withTenant: jest.fn(async (_c: string, fn: (tx: any) => unknown) => fn(prisma)),
    scoped: jest.fn(async (_companyId: string, txArg: any, fn: (tx: any) => unknown) =>
      txArg ? fn(txArg) : fn(prisma),
    ),
    webhookEndpoint: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `ep-${created.length + 1}`, ...data };
        created.push(row);
        return row;
      }),
      findMany: jest.fn(async () => [
        { id: 'ep-bad', url: 'http://169.254.169.254/latest/meta-data/', secret: 's1' },
      ]),
    },
    webhookDelivery: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: `d-${deliveries.length + 1}`, ...data };
        deliveries.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
    },
  };
  const service = new WebhooksService(prisma, {} as any);
  return { service, prisma, created, deliveries };
}

describe('webhook registration rejects dangerous destinations', () => {
  it.each([
    ['cloud metadata (the original finding)', 'http://169.254.169.254/latest/meta-data/'],
    ['metadata over https with an IP', 'https://169.254.169.254/latest/meta-data/'],
    ['loopback', 'https://127.0.0.1/admin'],
    ['IPv6 loopback', 'https://[::1]/admin'],
    ['IPv4-mapped IPv6', 'https://[::ffff:127.0.0.1]/admin'],
    ['private 10/8', 'https://10.0.0.5/internal'],
    ['private 172.16/12', 'https://172.16.4.4/internal'],
    ['private 192.168/16', 'https://192.168.1.10/router'],
    ['carrier-grade NAT', 'https://100.64.0.1/internal'],
    ['decimal-encoded loopback', 'https://2130706433/'],
    ['compose service name', 'https://postgres:5432/'],
    ['docker socket via port', 'https://hooks.example.co.za:2375/'],
    ['GCP metadata hostname', 'https://metadata.google.internal/computeMetadata/v1/'],
    ['plaintext http', 'http://hooks.example.co.za/x'],
    ['file scheme', 'file:///etc/passwd'],
    ['credentials in URL', 'https://u:p@hooks.example.co.za/x'],
  ])('rejects %s', async (_label, url) => {
    const { service, prisma, created } = build();
    await expect(service.create('co-1', { url })).rejects.toThrow();
    // Nothing may be written: a rejected URL that still lands in the table is a
    // time bomb that fails on the next delivery instead of at registration.
    expect(created).toHaveLength(0);
    expect(prisma.webhookEndpoint.create).not.toHaveBeenCalled();
  });

  it('accepts and stores a normal public https endpoint', async () => {
    const { service, created } = build();
    const result = await service.create('co-1', {
      url: 'https://hooks.example.co.za/flowops',
      events: ['waybill.status_changed'],
    });
    expect(created).toHaveLength(1);
    expect(result.url).toBe('https://hooks.example.co.za/flowops');
    expect(result.secret).toMatch(/^whsec_/);
  });
});

describe('delivery re-validates a URL that is already stored', () => {
  it('does not fetch a poisoned endpoint that predates the guard', async () => {
    // This is the case that matters operationally. Existing rows pointing at
    // metadata were the actual live exposure; validating only on registration
    // would have left every one of them firing.
    const { service, deliveries } = build();
    (undiciFetch as jest.Mock).mockClear();

    await service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });

    expect(undiciFetch).not.toHaveBeenCalled();
    // The attempt is still recorded, so the tenant sees a failure rather than
    // silence — and the reason names the problem.
    expect(deliveries.length).toBeGreaterThanOrEqual(1);
  });

  it('records WHY it was refused, not a generic network error', async () => {
    // A tenant staring at "Network error" cannot fix a webhook. The recorded
    // reason has to name the actual objection.
    const { service, prisma } = build();
    await service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' });
    const update = prisma.webhookDelivery.update.mock.calls.at(-1)?.[0];
    expect(String(update?.data?.responseBody)).toMatch(/https|public hostname|private/i);
    expect(update?.data?.status).toBe('RETRYING');
  });

  it('records the rejection as a failure rather than throwing out of dispatch', async () => {
    // dispatch() is called fire-and-forget from domain code. A throw here would
    // surface as an unhandled rejection or fail the business operation that
    // emitted the event.
    const { service } = build();
    await expect(
      service.dispatch('co-1', 'waybill.status_changed', { id: 'w1' }),
    ).resolves.toBeUndefined();
  });
});
