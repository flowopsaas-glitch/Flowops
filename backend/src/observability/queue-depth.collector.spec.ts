import { QueueDepthCollector } from './queue-depth.collector';
import { MetricsService } from './metrics.service';

/**
 * The collector is the difference between "a queue exists" and "a queue has
 * stopped". Both numbers it publishes are asserted here, and so is the rule
 * that matters most: a metrics collector must never be able to take the app
 * down with it.
 */
describe('QueueDepthCollector', () => {
  let metrics: MetricsService;

  const make = (platform: any, prisma: any = platform) =>
    new QueueDepthCollector(prisma, metrics, platform);

  const scrape = () => metrics.render();

  beforeEach(() => {
    metrics = new MetricsService();
    metrics.reset();
  });

  it('publishes outbox depth per status and the age of the oldest pending row', async () => {
    const platform = {
      outboxEvent: {
        groupBy: jest.fn().mockResolvedValue([
          { status: 'PENDING', _count: { _all: 7 } },
          { status: 'FAILED', _count: { _all: 2 } },
        ]),
        findFirst: jest.fn().mockResolvedValue({ createdAt: new Date(Date.now() - 90_000) }),
      },
      webhookDelivery: {
        count: jest.fn().mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    await make(platform).collect();

    const text = await scrape();
    expect(text).toContain('flowops_queue_depth{queue="outbox",state="PENDING"} 7');
    expect(text).toContain('flowops_queue_depth{queue="outbox",state="FAILED"} 2');
    const age = text.match(/flowops_queue_oldest_age_seconds\{queue="outbox"\} ([\d.]+)/);
    expect(age).not.toBeNull();
    expect(Number(age![1])).toBeGreaterThanOrEqual(85);
  });

  it('reports an empty outbox as zero age, not as stale', async () => {
    const platform = {
      outboxEvent: { groupBy: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      webhookDelivery: { count: jest.fn().mockResolvedValue(0), findFirst: jest.fn().mockResolvedValue(null) },
    };

    await make(platform).collect();

    const text = await scrape();
    expect(text).toContain('flowops_queue_oldest_age_seconds{queue="outbox"} 0');
  });

  it('publishes due and exhausted webhook deliveries separately', async () => {
    // "Due" is work waiting to be attempted; EXHAUSTED is work that has given
    // up. They need different responses: one is load, the other is a customer
    // whose endpoint is broken and who should be told.
    const platform = {
      outboxEvent: { groupBy: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      webhookDelivery: {
        count: jest.fn().mockResolvedValueOnce(4).mockResolvedValueOnce(9),
        findFirst: jest.fn().mockResolvedValue({ nextRetryAt: new Date(Date.now() - 3_600_000) }),
      },
    };

    await make(platform).collect();

    const text = await scrape();
    expect(text).toContain('flowops_queue_depth{queue="webhook_deliveries",state="due"} 4');
    expect(text).toContain('flowops_queue_depth{queue="webhook_deliveries",state="EXHAUSTED"} 9');
    const age = text.match(/flowops_queue_oldest_age_seconds\{queue="webhook_deliveries"\} ([\d.]+)/);
    expect(Number(age![1])).toBeGreaterThanOrEqual(3590);
  });

  it('does not let a database failure escape — the previous sample stays', async () => {
    const platform = {
      outboxEvent: {
        groupBy: jest.fn().mockRejectedValue(new Error('db down')),
        findFirst: jest.fn().mockRejectedValue(new Error('db down')),
      },
      webhookDelivery: {
        count: jest.fn().mockRejectedValue(new Error('db down')),
        findFirst: jest.fn().mockRejectedValue(new Error('db down')),
      },
    };

    await expect(make(platform).collect()).resolves.toBeUndefined();
  });

  it('keeps collecting webhooks when the outbox query fails', async () => {
    const platform = {
      outboxEvent: {
        groupBy: jest.fn().mockRejectedValue(new Error('outbox table locked')),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      webhookDelivery: {
        count: jest.fn().mockResolvedValue(2),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };

    await make(platform).collect();

    // One broken query must not blind the other queue.
    expect(await scrape()).toContain('flowops_queue_depth{queue="webhook_deliveries",state="due"} 2');
  });

  it('never stacks a slow collection on itself', async () => {
    let release: (v: unknown) => void = () => undefined;
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    const platform = {
      outboxEvent: {
        groupBy: jest.fn().mockReturnValue(blocked),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      webhookDelivery: { count: jest.fn().mockResolvedValue(0), findFirst: jest.fn().mockResolvedValue(null) },
    };

    const collector = make(platform);
    const first = collector.collect();
    await collector.collect(); // returns immediately while the first is in flight

    expect(platform.outboxEvent.groupBy).toHaveBeenCalledTimes(1);
    release([]);
    await first;
  });

  it('falls back to the tenant client when no platform client is supplied', async () => {
    const prisma = {
      outboxEvent: { groupBy: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      webhookDelivery: { count: jest.fn().mockResolvedValue(0), findFirst: jest.fn().mockResolvedValue(null) },
    };

    await new QueueDepthCollector(prisma as any, metrics).collect();

    expect(prisma.webhookDelivery.count).toHaveBeenCalled();
  });

  it('clears its interval on shutdown so tests and graceful stops do not hang', () => {
    const platform = {
      outboxEvent: { groupBy: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null) },
      webhookDelivery: { count: jest.fn().mockResolvedValue(0), findFirst: jest.fn().mockResolvedValue(null) },
    };
    const collector = make(platform);
    collector.onModuleInit();
    expect((collector as any).timer).toBeDefined();
    collector.onModuleDestroy();
    expect((collector as any).timer).toBeUndefined();
  });
});
