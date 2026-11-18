import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { OutboxStatus, Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { WebhooksService } from './webhooks.service';
import { CronMutex } from '../common/utils/cron-mutex';
import type { FlowOpsEvent } from './event-catalog';

/**
 * Transactional Outbox — Phase 1 of the event-driven architecture.
 *
 * A domain change (slot allocated, deviation reviewed, possession created…) writes
 * an OutboxEvent row in the SAME database transaction as the change itself. A cron
 * worker then drains those rows into WebhooksService.dispatch(), which owns the
 * per-endpoint HMAC signing, delivery records and exponential back-off.
 *
 * Why: fire-and-forget dispatch after commit loses events on a crash between
 * "commit" and "dispatch". The outbox makes "the change happened" and "the event
 * exists" one atomic fact; delivery is then retried until it succeeds or is
 * declared EXHAUSTED.
 */

/** Re-exported for convenience — the canonical list lives in event-catalog.ts. */
export { EVENT_CATALOG, isKnownEvent, type FlowOpsEvent } from './event-catalog';

/** Any thin client that can write an outbox row — the app PrismaService or a transaction client. */
export type OutboxWriter = {
  outboxEvent: {
    create(args: {
      data: {
        companyId: string;
        event: string;
        payload: string;
        status?: OutboxStatus;
        nextAttemptAt?: Date;
      };
      select?: { id: true };
    }): Promise<{ id: string }>;
  };
};

@Injectable()
export class OutboxService {
  private readonly logger = new Logger(OutboxService.name);
  private readonly drainMutex = new CronMutex('outbox-drain');

  constructor(
    private readonly prisma: PrismaService,
    private readonly webhooks: WebhooksService,
    private readonly cronLock: CronLockService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  /**
   * Record a domain event. Pass the surrounding `withTenant` transaction client
   * (`tx`) when already inside a tenant transaction so the event commits
   * atomically with the domain change; pass `undefined` when outside a
   * transaction so `scoped()` opens `withTenant(companyId)`.
   */
  async enqueue(
    db: OutboxWriter | null | undefined,
    companyId: string,
    event: FlowOpsEvent,
    payload: Record<string, unknown>,
  ): Promise<string | null> {
    if (typeof companyId !== 'string' || companyId.trim() === '') {
      this.logger.error(`Outbox enqueue rejected missing companyId for ${event}`);
      return null;
    }
    try {
      // Treat `db` as an already-scoped transaction client only when it is not
      // the root PrismaService (which exposes `withTenant`). Callers outside a
      // transaction therefore go through `withTenant(companyId)` so Phase 2
      // RLS `WITH CHECK` on `outbox_events` passes.
      const isTxClient =
        Boolean(db) &&
        db !== (this.prisma as unknown) &&
        typeof (db as { withTenant?: unknown }).withTenant !== 'function';
      const txArg = isTxClient ? (db as unknown as Prisma.TransactionClient) : undefined;
      const row = await this.prisma.scoped(companyId, txArg, (client) =>
        client.outboxEvent.create({
          data: {
            companyId,
            event,
            payload: JSON.stringify(payload),
          },
          select: { id: true },
        }),
      );
      return row.id;
    } catch (err) {
      // An event that cannot be recorded is logged loudly: the domain change
      // itself has usually already been decided by the caller's transaction.
      this.logger.error(`Outbox enqueue failed for ${event}: ${(err as Error)?.message ?? err}`);
      return null;
    }
  }

  /** Back-off schedule by attempt count: 1 → 1 min, 2 → 5 min, 3 → 30 min, 4 → 2 h, 5 → exhausted. */
  private static retryDelayMs(attempts: number): number {
    const seconds = [0, 60, 300, 1800, 7200][attempts] ?? 28800;
    return seconds * 1000;
  }

  /**
   * Every minute: drain due PENDING/RETRYING events into webhook dispatch.
   * A dispatch failure is the outbox's problem to retry (the per-endpoint
   * delivery retry inside WebhooksService handles receiver-side flakiness).
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async drain(): Promise<void> {
    const __cronResult = await this.cronLock.run('webhooks:outbox-drain', 300 * 1000, async () => {
      if (!this.drainMutex.acquire()) return;
      try {
        let due: Array<{ id: string; companyId: string; event: string; payload: string; attempts: number }> = [];
        try {
          // Cross-tenant queue discovery uses the platform role (`app.rls_strict = off`);
          // every claim and status update inside `process()` re-enters `withTenant(companyId)`.
          due = await this.platform.outboxEvent.findMany({
            where: {
              status: { in: ['PENDING', 'RETRYING'] },
              attempts: { lt: 5 },
              nextAttemptAt: { lte: new Date() },
            },
            select: { id: true, companyId: true, event: true, payload: true, attempts: true },
            take: 50,
            orderBy: { nextAttemptAt: 'asc' },
          });
        } catch (err) {
          this.logger.warn(`Outbox lookup failed: ${(err as Error)?.message ?? err}`);
          return;
        }

        for (let i = 0; i < due.length; i += 5) {
          const batch = due.slice(i, i + 5);
          await Promise.allSettled(batch.map((e) => this.process(e)));
        }
      } finally {
        this.drainMutex.release();
      }
    });
    return __cronResult ?? undefined;
  }

  private async process(event: {
    id: string; companyId: string; event: string; payload: string; attempts: number;
  }): Promise<void> {
    const attempts = event.attempts + 1;

    // Claim the event before dispatching it.
    //
    // The in-process mutex stops two drains overlapping *here*, but it says
    // nothing about a second instance. Two workers would both read the same
    // PENDING event and both POST it, and the outbox exists to make delivery
    // reliable rather than duplicated — a customer receiving each webhook
    // twice is worse than a delay.
    //
    // Claiming compares on `attempts` rather than introducing a PROCESSING
    // status: the winner increments it, so the loser's WHERE no longer
    // matches and it drops out. No enum change, no migration.
    // Inside withTenant, so the claim runs with `app.company_id` set and the
    // RLS policy on outboxEvent sees its own tenant. Without it the write
    // still succeeds under Phase 1 (the policy steps aside when the setting is
    // NULL) and would start failing the moment strict RLS is switched on —
    // the exact failure mode Phase 2 is meant to close.
    const claimed = await this.prisma.withTenant(event.companyId, (tx) =>
      tx.outboxEvent.updateMany({
        where: {
          id: event.id,
          companyId: event.companyId,
          status: { in: ['PENDING', 'RETRYING'] },
          attempts: event.attempts,
        },
        data: { attempts },
      }),
    );
    if (claimed.count === 0) return; // another worker owns this event

    try {
      const data = JSON.parse(event.payload) as Record<string, unknown>;
      await this.webhooks.dispatch(event.companyId, event.event, data);
      await this.prisma.withTenant(event.companyId, (tx) =>
        tx.outboxEvent.updateMany({
          where: { id: event.id, companyId: event.companyId },
          data: { status: 'PROCESSED', attempts, processedAt: new Date(), lastError: null, nextAttemptAt: new Date() },
        }),
      ).catch((e) => this.logger.warn(`Outbox status update failed: ${(e as Error)?.message}`));
    } catch (err) {
      const message = (err as Error)?.message ?? 'Dispatch failed';
      const exhausted = attempts >= 5;
      this.logger.warn(`Outbox dispatch failed for ${event.event} (attempt ${attempts}): ${message}`);
      await this.prisma.withTenant(event.companyId, (tx) =>
        tx.outboxEvent.updateMany({
          where: { id: event.id, companyId: event.companyId },
          data: {
            status: exhausted ? 'EXHAUSTED' : 'RETRYING',
            attempts,
            lastError: message.slice(0, 1000),
            nextAttemptAt: exhausted ? new Date() : new Date(Date.now() + OutboxService.retryDelayMs(attempts)),
          },
        }),
      ).catch((e) => this.logger.warn(`Outbox status update failed: ${(e as Error)?.message}`));
    }
  }
}
