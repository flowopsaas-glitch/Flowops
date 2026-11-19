import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { MetricsService } from './metrics.service';

/** How often the queue gauges are refreshed. */
export const QUEUE_COLLECT_INTERVAL_MS = 30_000;

/**
 * Publishes background-queue depth and staleness as Prometheus gauges.
 *
 * WHY THESE SPECIFIC NUMBERS
 *
 * The retry engines in this codebase all share one failure shape: they are
 * correct, but invisible. The outbox retries a failed event; the webhook engine
 * backs off exponentially; a cron sweep runs under a distributed lock. When one
 * of them stalls, nothing throws — rows simply accumulate while every health
 * check stays green. Two numbers catch that:
 *
 *   depth       how much is waiting now
 *   oldest age  whether ANYTHING has moved (depth alone cannot tell a healthy
 *               queue draining 1,000/min from a wedged one at a steady 1,000)
 *
 * The age gauge is the one that actually pages. A backlog that is deep but
 * young is load; a backlog that is shallow but hours old is a bug.
 *
 * TENANCY
 *
 * These are platform-wide counts by design — they exist to describe the
 * platform, not a customer — so they are read through the platform client and
 * never carry a tenant label. That is deliberate: a per-tenant gauge would leak
 * tenant identifiers through an unauthenticated endpoint, and it would also
 * multiply the series count by the customer list.
 *
 * A metrics collector must never take the process down, so every failure here
 * is caught, logged at debug, and retried on the next tick. A failed collection
 * leaves the previous value in place, which is stale-but-honest: the staleness
 * itself shows up as a flat line, and the scrape timestamp is visible in
 * `up`/`scrape_duration_seconds`.
 */
@Injectable()
export class QueueDepthCollector implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueDepthCollector.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: MetricsService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  /** Platform-wide counts need the platform client; fall back for single-role installs. */
  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  onModuleInit(): void {
    // First sample immediately so the gauges are populated before the first
    // scrape interval rather than reporting nothing for 30 seconds.
    void this.collect();
    this.timer = setInterval(() => void this.collect(), QUEUE_COLLECT_INTERVAL_MS);
    // Do not hold the event loop open: a collector must not stop the process
    // from exiting, or `app.close()` in tests and graceful shutdown hang.
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Exposed for tests and for an on-demand refresh. Never throws. */
  async collect(): Promise<void> {
    if (this.running) return; // a slow query must not stack on itself
    this.running = true;
    try {
      await this.collectOutbox();
      await this.collectWebhookDeliveries();
    } finally {
      this.running = false;
    }
  }

  private async collectOutbox(): Promise<void> {
    try {
      const grouped = await this.platform.outboxEvent.groupBy({
        by: ['status'],
        _count: { _all: true },
      });
      for (const row of grouped) {
        this.metrics.setQueueDepth('outbox', String(row.status), row._count._all);
      }
      // States absent from the group-by keep their last value rather than
      // reporting 0 — a queue that empties out is reported by its own status
      // transitioning to 0 once a row exists, and inventing zeroes for every
      // enum member would make a never-used state look like a drained queue.
      const oldest = await this.platform.outboxEvent.findFirst({
        where: { status: 'PENDING' },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      });
      this.metrics.setQueueOldestAge(
        'outbox',
        oldest ? Math.max(0, (Date.now() - oldest.createdAt.getTime()) / 1000) : 0,
      );
    } catch (err: any) {
      this.logger.debug(`outbox depth collection failed: ${err?.message ?? err}`);
    }
  }

  private async collectWebhookDeliveries(): Promise<void> {
    try {
      const now = new Date();

      const due = await this.platform.webhookDelivery.count({
        where: { status: { in: ['FAILED', 'RETRYING'] }, nextRetryAt: { lte: now } },
      });
      this.metrics.setQueueDepth('webhook_deliveries', 'due', due);

      const exhausted = await this.platform.webhookDelivery.count({
        where: { status: 'EXHAUSTED' },
      });
      this.metrics.setQueueDepth('webhook_deliveries', 'EXHAUSTED', exhausted);

      const oldest = await this.platform.webhookDelivery.findFirst({
        where: { status: { in: ['FAILED', 'RETRYING'] } },
        orderBy: { nextRetryAt: 'asc' },
        select: { nextRetryAt: true },
      });
      // Overdue by how much: a delivery whose retry was due an hour ago and is
      // still sitting there means the sweep itself has stopped.
      this.metrics.setQueueOldestAge(
        'webhook_deliveries',
        oldest?.nextRetryAt
          ? Math.max(0, (now.getTime() - oldest.nextRetryAt.getTime()) / 1000)
          : 0,
      );
    } catch (err: any) {
      this.logger.debug(`webhook depth collection failed: ${err?.message ?? err}`);
    }
  }
}
