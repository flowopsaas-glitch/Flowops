import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { CronMutex } from '../common/utils/cron-mutex';
import { isKnownEvent } from './event-catalog';
import {
  assertSafeOutboundUrl,
  createOutboundDispatcher,
  safeOutboundFetch,
} from '../common/security/outbound-url.util';
import type { Agent } from 'undici';
import * as crypto from 'crypto';

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly retryMutex = new CronMutex('webhook-retries');

  /**
   * Connection pool for delivery, with a DNS lookup that refuses to resolve to a
   * private address (see common/security/outbound-url.util.ts).
   *
   * One instance for the life of the service: a new agent per delivery would
   * leak sockets, and this may run hundreds of times an hour.
   */
  private readonly deliveryDispatcher: Agent = createOutboundDispatcher({ connections: 8 });

  async onModuleDestroy(): Promise<void> {
    await this.deliveryDispatcher.close();
  }

  constructor(
    private prisma: PrismaService,
    private readonly cronLock: CronLockService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  list(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.webhookEndpoint.findMany({
        where: { companyId },
        select: { id: true, url: true, events: true, active: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  async create(companyId: string, dto: { url: string; events?: string[] }) {
    // Validate BEFORE anything is written. A tenant-supplied URL is an
    // instruction to the server to make a request from inside the network; it
    // is a capability, not a destination. Rejecting only at delivery time would
    // leave a poisoned row that fails every event silently.
    const safeUrl = assertSafeOutboundUrl(dto?.url, 'Webhook URL');
    const secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
    // Keep only events from the published catalog; fall back to the pre-existing
    // default when nothing valid is supplied.
    const events = (dto.events ?? []).filter((e) => isKnownEvent(e));
    const endpoint = await this.prisma.withTenant(companyId, (tx) =>
      tx.webhookEndpoint.create({
        data: {
          companyId,
          url: safeUrl.toString(),
          events: events.length ? events : ['waybill.status_changed'],
          secret,
        },
      }),
    );
    // Secret returned once so the integrator can verify signatures.
    return { id: endpoint.id, url: endpoint.url, events: endpoint.events, secret };
  }

  async remove(id: string, companyId: string) {
    await this.prisma.withTenant(companyId, async (tx) => {
      const ep = await tx.webhookEndpoint.findFirst({ where: { id, companyId } });
      if (!ep) throw new NotFoundException('Webhook endpoint not found');
      await tx.webhookEndpoint.delete({ where: { id } });
    });
    return { deleted: true };
  }

  /**
   * Deliver an event to every active endpoint subscribed to it. Each delivery
   * is HMAC-SHA256 signed and persisted as a WebhookDelivery record so the
   * tenant can see success/failure history in the Integrations page. 
   * Fire-and-forget — failures are logged and queued for retry, never thrown.
   */
  async dispatch(companyId: string, event: string, payload: Record<string, any>) {
    let endpoints: Array<{ id: string; url: string; secret: string }> = [];
    try {
      endpoints = await this.prisma.withTenant(companyId, (tx) =>
        tx.webhookEndpoint.findMany({
          where: { companyId, active: true, events: { has: event } },
          select: { id: true, url: true, secret: true },
        }),
      );
    } catch (err: any) {
      this.logger.warn(`Webhook lookup failed: ${err?.message ?? err}`);
      return;
    }

    const body = JSON.stringify({ event, data: payload, sentAt: new Date().toISOString() });

    await Promise.all(
      endpoints.map(async (ep) => {
        const signature = crypto.createHmac('sha256', ep.secret).update(body).digest('hex');
        // Create a delivery record before attempting
        let deliveryId: string | null = null;
        try {
          const delivery = await this.prisma.withTenant(companyId, (tx) =>
            tx.webhookDelivery.create({
              data: {
                endpointId: ep.id, event, payload: body,
                status: 'PENDING', attempts: 1,
              },
            }),
          );
          deliveryId = delivery.id;
        } catch { /* non-critical, continue with delivery */ }

        try {
          // Re-validate at DELIVERY time, not only at registration.
          //
          // Rows registered before this guard existed are still in the database
          // pointing at whatever the tenant typed. Validating only on write
          // would leave every existing poisoned row live — the stored ones are
          // the actual hazard. The dispatcher's DNS lookup is the second half of
          // this; this call is the cheap rejection and the readable error.
          assertSafeOutboundUrl(ep.url, 'Webhook URL');

          const res = await safeOutboundFetch(ep.url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-FlowOps-Event': event,
              'X-FlowOps-Signature': `sha256=${signature}`,
            },
            body,
            dispatcher: this.deliveryDispatcher,
          });

          if (deliveryId) {
            const responseBody = res.text;
            await this.prisma.withTenant(companyId, (tx) =>
              tx.webhookDelivery.update({
                where: { id: deliveryId },
                data: {
                  status: res.ok ? 'DELIVERED' : 'RETRYING',
                  responseStatus: res.status,
                  responseBody: responseBody.slice(0, 1000),
                  // Schedule first retry in 1 minute on non-2xx
                  nextRetryAt: !res.ok ? new Date(Date.now() + 60_000) : null,
                },
              }),
            ).catch((e) => this.logger.warn(`webhook delivery bookkeeping failed: ${(e as Error)?.message}`));
          }
        } catch (err: any) {
          this.logger.warn(`Webhook delivery to ${ep.url} failed: ${err?.message ?? err}`);
          if (deliveryId) {
            await this.prisma.withTenant(companyId, (tx) =>
              tx.webhookDelivery.update({
                where: { id: deliveryId },
                data: {
                  status: 'RETRYING',
                  responseBody: err?.message ?? 'Network error',
                  // Schedule first retry in 1 minute
                  nextRetryAt: new Date(Date.now() + 60_000),
                },
              }),
            ).catch((e) => this.logger.warn(`webhook delivery bookkeeping failed: ${(e as Error)?.message}`));
          }
        }
      }),
    );
  }

  // ── Delivery log ───────────────────────────────────────────────────────────

  async listDeliveries(companyId: string, limit = 100) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.webhookDelivery.findMany({
        where: { endpoint: { companyId } },
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          endpoint: { select: { id: true, url: true } },
        },
      }),
    );
  }

  // ── Exponential back-off retry engine ─────────────────────────────────────

  /** Back-off schedule: attempt 2 → 1 min, 3 → 5 min, 4 → 30 min, 5 → 2 h */
  private static retryDelay(attempts: number): number {
    const seconds = [0, 60, 300, 1800, 7200][attempts] ?? 28800;
    return seconds * 1000;
  }

  /**
   * Every minute: find FAILED / RETRYING deliveries whose nextRetryAt is due,
   * re-attempt them, and mark EXHAUSTED after 5 total attempts.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async processRetries() {
    const __cronResult = await this.cronLock.run('webhooks:retries', 300 * 1000, async () => {
      if (!this.retryMutex.acquire()) return; // Skip if previous run still executing
      try {
        let due: Array<{ id: string; endpointId: string; payload: string; attempts: number }> = [];
        try {
          due = await this.platform.webhookDelivery.findMany({
            where: {
              status: { in: ['FAILED', 'RETRYING'] },
              attempts: { lt: 5 },
              nextRetryAt: { lte: new Date() },
            },
            select: { id: true, endpointId: true, payload: true, attempts: true },
            take: 50,
          });
        } catch (err: any) {
          // A blind `catch { return; }` here meant a broken platform connection
          // looked exactly like "no retries due": the sweep silently stopped
          // working and nothing in the logs said so. Log it and let the next
          // minute's tick try again.
          this.logger.warn(
            `Webhook retry sweep could not read due deliveries: ${err?.message ?? err}`,
          );
          return;
        }

        if (due.length === 0) return;

        // Batch process retries (5 concurrent) instead of sequential
        for (let i = 0; i < due.length; i += 5) {
          const batch = due.slice(i, i + 5);
          await Promise.allSettled(batch.map(d => this.retryDelivery(d)));
        }
      } finally {
        this.retryMutex.release();
      }
    });
    return __cronResult ?? undefined;
  }

  private async retryDelivery(delivery: {
    id: string; endpointId: string; payload: string; attempts: number;
  }) {
    // The endpoint is read through the platform client on purpose: this is a
    // cross-tenant sweep that starts from a delivery id and has to discover
    // which tenant owns it. Everything AFTER that discovery is written back
    // inside `withTenant(endpoint.companyId, …)` so the delivery rows are only
    // ever touched under the owning tenant's RLS context — the same rule the
    // create/update path in `dispatch()` follows.
    const endpoint = await this.platform.webhookEndpoint.findUnique({
      where: { id: delivery.endpointId },
      select: { url: true, secret: true, active: true, companyId: true },
    }).catch(() => null);

    const companyId = endpoint?.companyId;
    const write = async (data: Record<string, unknown>) => {
      if (!companyId) {
        // No endpoint means the row is orphaned (endpoint deleted, cascade not
        // yet applied) and no tenant can be named for it. Refuse rather than
        // writing with the tenant context switched off.
        this.logger.warn(
          `webhook delivery ${delivery.id} has no resolvable endpoint/tenant — skipping retry`,
        );
        return;
      }
      await this.prisma
        .withTenant(companyId, (tx) =>
          tx.webhookDelivery.update({ where: { id: delivery.id }, data: data as any }),
        )
        .catch((e) =>
          this.logger.warn(`webhook delivery bookkeeping failed: ${(e as Error)?.message}`),
        );
    };

    if (!endpoint?.active) {
      await write({ status: 'EXHAUSTED' });
      return;
    }

    const newAttempts = delivery.attempts + 1;

    // Claim the delivery before retrying it, for the same reason the outbox
    // claims its events: the retry mutex is per-process, so a second instance
    // would pick up the same due delivery and POST it a second time.
    // Comparing on `attempts` means the loser's WHERE stops matching.
    const claimed = companyId
      ? await this.prisma.withTenant(companyId, (tx) =>
          tx.webhookDelivery.updateMany({
            where: {
              id: delivery.id,
              status: { in: ['FAILED', 'RETRYING'] },
              attempts: delivery.attempts,
            },
            data: { attempts: newAttempts },
          }),
        )
      : { count: 0 };
    if (claimed.count === 0) return; // another worker is already retrying this

    const signature = crypto.createHmac('sha256', endpoint.secret).update(delivery.payload).digest('hex');
    const body = JSON.parse(delivery.payload) as Record<string, unknown>;
    const event = String(body.event ?? 'unknown');

    try {
      // A retry runs minutes or hours after the original attempt, which is
      // exactly the window a DNS rebind needs. Validating here is not
      // belt-and-braces — it is a different point in time.
      assertSafeOutboundUrl(endpoint.url, 'Webhook URL');
      const res = await safeOutboundFetch(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-FlowOps-Event': event,
          'X-FlowOps-Signature': `sha256=${signature}`,
          'X-FlowOps-Retry': String(newAttempts),
        },
        body: delivery.payload,
        dispatcher: this.deliveryDispatcher,
      });

      const responseBody = res.text;
      await write({
        attempts:       newAttempts,
        status:         res.ok ? 'DELIVERED' : (newAttempts >= 5 ? 'EXHAUSTED' : 'RETRYING'),
        responseStatus: res.status,
        responseBody:   responseBody.slice(0, 1000),
        nextRetryAt:    !res.ok && newAttempts < 5
          ? new Date(Date.now() + WebhooksService.retryDelay(newAttempts))
          : null,
      });
    } catch (err: any) {
      const status = newAttempts >= 5 ? 'EXHAUSTED' : 'RETRYING';
      await write({
        attempts:    newAttempts,
        status,
        responseBody: err?.message ?? 'Network error',
        nextRetryAt: status === 'RETRYING'
          ? new Date(Date.now() + WebhooksService.retryDelay(newAttempts))
          : null,
      });
    }
  }

}
