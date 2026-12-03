import { CronLockService } from '../common/cron-lock/cron-lock.service';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { CronMutex } from '../common/utils/cron-mutex';
import { isKnownEvent } from './event-catalog';
import {
  assertSafeOutboundUrl,
  createOutboundDispatcher,
  describeOutboundError,
  OutboundRequestError,
  safeOutboundFetch,
} from '../common/security/outbound-url.util';
import type { Agent } from 'undici';
import * as crypto from 'crypto';

/** Drop duplicates while keeping the caller's order. */
function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * What gets persisted as the delivery's response body.
 *
 * A body cut at the ceiling is marked as such. Silently storing 256 KiB of a 4 MB
 * error page looks like a corrupt response, and the tenant's next debugging
 * session starts from a wrong premise.
 */
function renderResponseBody(res: { text: string; truncated: boolean }): string {
  const suffix = res.truncated ? '\n…[truncated at the delivery size limit]' : '';
  return `${res.text.slice(0, 1000)}${suffix}`;
}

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

  /**
   * Deliveries still in flight when the process is told to stop.
   *
   * `onModuleDestroy` used to close the dispatcher outright. Any delivery
   * already running then failed with "closed" — recorded in the tenant's log as
   * the reason their webhook broke — and the drain worker's `PROCESSED` marker
   * never happened. Closing the pool is right; closing it while work is in
   * flight is not.
   */
  private readonly inFlight = new Set<Promise<unknown>>();
  private shuttingDown = false;

  private track<T>(work: Promise<T>): Promise<T> {
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work)).catch(() => undefined);
    return work;
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    // Give in-flight deliveries a bounded chance to finish, then close. The
    // bound matters: shutdown must not hang forever on a slow endpoint.
    if (this.inFlight.size) {
      let deadline: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, 5_000);
        deadline.unref?.();
      });
      await Promise.race([Promise.allSettled([...this.inFlight]).then(() => undefined), timeout]);
      clearTimeout(deadline);
    }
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
        // `removedAt: null` is the soft-delete predicate. Every tenant-facing read
        // carries it; a removed endpoint must look gone even though its deliveries
        // are deliberately still there.
        where: { companyId, removedAt: null },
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
    // Keep only events from the published catalog. No fallback: silently
    // subscribing an endpoint to an event the integrator did not choose is how a
    // "working" webhook never fires for the thing they are waiting on, with
    // nothing in the UI to show for it. The DTO already rejects an empty array;
    // this closes the hole where every supplied name is unknown.
    const events = unique((dto.events ?? []).filter((e) => isKnownEvent(e)));
    if (!events.length) {
      throw new BadRequestException(
        `Webhook needs at least one known event (received: ${
          (dto.events ?? []).join(', ') || 'none'
        })`,
      );
    }

    const secret = `whsec_${crypto.randomBytes(24).toString('hex')}`;
    // Build the row first, then write once. Previously the secret was generated
    // and the insert attempted directly, so a failure after the provider accepted
    // the request left the caller with nothing while the row may have existed.
    const endpoint = await this.prisma.withTenant(companyId, (tx) =>
      tx.webhookEndpoint.create({
        data: { companyId, url: safeUrl.toString(), events, secret },
      }),
    );
    // Secret returned once so the integrator can verify signatures.
    return { id: endpoint.id, url: endpoint.url, events: endpoint.events, secret };
  }

  /**
   * Stop delivering to an endpoint and hide it, WITHOUT destroying its history.
   *
   * This used to be `tx.webhookEndpoint.delete(...)`. `WebhookDelivery.endpoint`
   * is `onDelete: Cascade`, so that deleted every delivery the endpoint had ever
   * produced — the integration audit trail, and the record of what failed and why.
   * It was also the tenant's only off-switch, since there was no way to edit or
   * deactivate an endpoint, so a mistyped URL cost them the history.
   *
   * Soft delete keeps the row so the deliveries stay justified, marks it removed
   * so it disappears from every tenant-facing read, and clears `active` so even a
   * query that forgets the predicate will not deliver to it.
   *
   * Idempotent: removing an already-removed endpoint is a no-op returning
   * `{ deleted: true }`. A retry after a dropped connection must not 404.
   */
  async remove(id: string, companyId: string) {
    await this.prisma.withTenant(companyId, async (tx) => {
      // Compare-and-set, not read-then-write.
      //
      // The obvious version — `findFirst` to check the row exists, then `update`
      // — is a time-of-check/time-of-use race under Read Committed, which is what
      // `withTenant` opens. Two concurrent removes both read `removedAt: null`,
      // both proceed, and the second overwrites `removedAt` with a later
      // timestamp. Harmless here, but the same shape in `update()` is not: it
      // would let a genuine edit land on an endpoint that had just been removed,
      // resurrecting delivery to a destination the tenant believed was gone.
      //
      // Folding the predicate into the UPDATE's WHERE makes the database decide,
      // atomically. `count === 0` then means "nothing matched": either the row
      // never existed, belongs to another tenant, or was already removed.
      const claimed = await tx.webhookEndpoint.updateMany({
        where: { id, companyId, removedAt: null },
        data: { removedAt: new Date(), active: false },
      });
      if (claimed.count > 0) return;

      // Nothing matched. Distinguish "already gone" (success — a retried DELETE
      // must not 404) from "never existed / not yours" (404).
      const existing = await tx.webhookEndpoint.findFirst({
        where: { id, companyId },
        select: { removedAt: true },
      });
      if (!existing) throw new NotFoundException('Webhook endpoint not found');
      // Present and already removed — the desired end state, so a retried DELETE
      // succeeds rather than reporting a failure for work that is already done.
    });
    return { deleted: true };
  }

  /**
   * Edit an endpoint: pause it, resume it, repoint it, or re-subscribe it.
   *
   * WHY THIS EXISTS
   * ---------------
   * There was no update route at all. The only way to change anything about an
   * endpoint was to delete it and create a new one — which, before the soft-delete
   * change above, also destroyed its history and minted a new signing secret,
   * silently breaking every receiver the tenant had already configured.
   *
   * The secret is deliberately NOT rotatable here: rotation is a security action
   * with its own blast radius (every receiver must be updated in lockstep) and
   * belongs in a dedicated flow, not a generic PATCH.
   */
  async update(
    id: string,
    companyId: string,
    body: { url?: string; events?: string[]; active?: boolean } | undefined,
  ) {
    // The DTO cannot be relied on to be present: a PATCH with no body at all, or
    // a direct service call, arrives here as `undefined`, and the DTO's own
    // guarantees are a property of the HTTP layer rather than of this method.
    // Defaulting once here is what keeps `dto.url !== undefined` below from being
    // a TypeError waiting for the first caller that skips validation.
    const dto = body ?? {};
    return this.prisma.withTenant(companyId, async (tx) => {
      const ep = await tx.webhookEndpoint.findFirst({ where: { id, companyId } });
      if (!ep) throw new NotFoundException('Webhook endpoint not found');
      // A removed endpoint is not editable. Restoring one is a separate decision,
      // and silently un-deleting it because someone PATCHed `active: true` would
      // resurrect delivery to a destination the tenant believed was gone.
      if (ep.removedAt) throw new NotFoundException('Webhook endpoint not found');

      const data: { url?: string; events?: string[]; active?: boolean } = {};

      if (dto.url !== undefined) {
        // Same validation as create, for the same reason: a tenant-supplied URL is
        // an instruction to make a request from inside the network. Repointing an
        // endpoint is exactly as dangerous as creating one, and skipping the check
        // here would leave a path to a poisoned row.
        data.url = assertSafeOutboundUrl(dto.url, 'Webhook URL').toString();
      }

      // `Array.isArray`, not `!== undefined`. `{ events: null }` used to reach
      // `.filter` and throw, turning a malformed request into a 500 that read in
      // the logs like an application fault. The DTO rejects it now; this keeps the
      // service from depending on that.
      if (Array.isArray(dto.events)) {
        const events = unique(dto.events.filter((e) => isKnownEvent(e)));
        if (!events.length) {
          throw new BadRequestException(
            `Webhook needs at least one known event (received: ${
              dto.events.join(', ') || 'none'
            })`,
          );
        }
        data.events = events;
      }

      // `typeof` guard, not `!== undefined`: this is the path that let
      // `{ active: null }` be written. The DTO now rejects a null, but the write
      // is the last line of defence and the cheapest place to be certain — a
      // non-boolean must never reach a non-nullable column.
      if (typeof dto.active === 'boolean') data.active = dto.active;

      // Nothing to change is not an error, but it must not write an empty update.
      if (Object.keys(data).length === 0) {
        return { id: ep.id, url: ep.url, events: ep.events, active: ep.active };
      }

      // Guarded write, for the same reason as `remove()`: the `removedAt` check
      // above is a read, and a concurrent DELETE can commit between it and this
      // write. Folding `removedAt: null` into the WHERE stops an edit from
      // landing on — and thereby resurrecting — an endpoint removed a millisecond
      // earlier. `count === 0` proves that happened, and is reported as 404 to
      // match the check above rather than as a silent success.
      const written = await tx.webhookEndpoint.updateMany({
        where: { id, companyId, removedAt: null },
        data,
      });
      if (written.count === 0) throw new NotFoundException('Webhook endpoint not found');

      // Built from the row we already read plus the fields we just wrote, rather
      // than re-reading it. A third query would return exactly this, and would
      // need a non-null assertion to satisfy the type checker — an assertion that
      // is only true because of the line above, which is how a null slips through
      // after a future refactor. `??` rather than `||`: `active: false` is a real
      // value and must not fall back to the old one.
      return {
        id: ep.id,
        url: data.url ?? ep.url,
        events: data.events ?? ep.events,
        active: data.active ?? ep.active,
      };
    });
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
          // `removedAt: null` as well as `active`: soft delete clears `active`,
          // but stating both means a future change to the remove path cannot
          // quietly start delivering to a deleted endpoint.
          where: { companyId, active: true, removedAt: null, events: { has: event } },
          select: { id: true, url: true, secret: true },
        }),
      );
    } catch (err: any) {
      this.logger.warn(`Webhook lookup failed: ${err?.message ?? err}`);
      return;
    }

    const body = JSON.stringify({ event, data: payload, sentAt: new Date().toISOString() });

    await Promise.all(
      endpoints.map((ep) => this.track(this.deliverOne(companyId, ep, event, body))),
    );
  }

  /**
   * One delivery attempt, including its bookkeeping.
   *
   * Split out of `dispatch` so the in-flight set can track it as a unit and so
   * the guard/refusal/record decision lives in one readable place.
   */
  private async deliverOne(
    companyId: string,
    ep: { id: string; url: string; secret: string },
    event: string,
    body: string,
  ): Promise<void> {
    const signature = crypto.createHmac('sha256', ep.secret).update(body).digest('hex');

    // A row created after shutdown began would never be delivered: the loop that
    // would have retried it is gone with the process. Record nothing and let the
    // outbox replay it, rather than leaving a PENDING row that never moves.
    if (this.shuttingDown) {
      this.logger.warn(`Skipping webhook delivery during shutdown (${event})`);
      return;
    }

    // Create the delivery record before attempting: a delivery that fails in a
    // way we never observe still has to be visible to the tenant.
    let deliveryId: string | null = null;
    try {
      const delivery = await this.prisma.withTenant(companyId, (tx) =>
        tx.webhookDelivery.create({
          data: { endpointId: ep.id, event, payload: body, status: 'PENDING', attempts: 1 },
        }),
      );
      deliveryId = delivery.id;
    } catch {
      /* non-critical, continue with delivery */
    }

    const record = (data: Record<string, unknown>) => {
      if (!deliveryId) return Promise.resolve();
      return this.prisma
        .withTenant(companyId, (tx) =>
          tx.webhookDelivery.update({ where: { id: deliveryId as string }, data: data as any }),
        )
        .catch((e) =>
          this.logger.warn(`webhook delivery bookkeeping failed: ${(e as Error)?.message}`),
        );
    };

    try {
      // Re-validate at DELIVERY time, not only at registration.
      //
      // Rows registered before this guard existed are still in the database
      // pointing at whatever the tenant typed. Validating only on write would
      // leave every existing poisoned row live — the stored ones are the actual
      // hazard. The dispatcher's DNS lookup is the second half of this; this call
      // is the cheap rejection and the readable error.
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

      await record({
        status: res.ok ? 'DELIVERED' : 'RETRYING',
        responseStatus: res.status,
        // Truncation is stated in the log rather than silently cut: an operator
        // comparing two runs needs to know the body was too big, not broken.
        responseBody: renderResponseBody(res),
        // Schedule first retry in 1 minute on non-2xx
        nextRetryAt: !res.ok ? new Date(Date.now() + 60_000) : null,
      });
      if (!res.ok) {
        this.logger.warn(`Webhook ${ep.id} returned ${res.status} for ${event}; scheduled retry`);
      }
    } catch (err) {
      // `describeOutboundError` unwraps undici's `fetch failed` to the real
      // cause, and `OutboundRequestError` already carries a sentence a tenant can
      // act on. Previously this wrote `err.message`, which for every transport
      // failure was literally the string "fetch failed".
      const reason = describeOutboundError(err);
      const kind = err instanceof OutboundRequestError ? err.reason : 'error';
      this.logger.warn(`Webhook delivery to ${ep.url} failed (${kind}): ${reason}`);
      await record({
        status: 'RETRYING',
        responseBody: reason.slice(0, 1000),
        nextRetryAt: new Date(Date.now() + 60_000),
      });
    }
  }

  // ── Delivery log ───────────────────────────────────────────────────────────

  async listDeliveries(companyId: string, limit = 100) {
    // `take` is clamped. It is a caller-supplied number on a tenant-scoped
    // endpoint: one request asking for 10^9 is a memory spike, and the value was
    // passed straight through.
    const bounded = Math.max(1, Math.min(Number.isFinite(limit) ? limit : 100, 500));
    return this.prisma.withTenant(companyId, (tx) =>
      tx.webhookDelivery.findMany({
        // Filtered through the endpoint's owner, not the delivery row's own
        // scoping: RLS confines the query to the tenant, but the relation filter
        // is what makes a delivery id from another tenant useless here.
        //
        // Deliberately NOT filtered by `endpoint.removedAt: null`. The point of
        // keeping removed endpoints is that their history stays readable — "what
        // did the endpoint I just deleted actually deliver?" is the question this
        // log exists to answer.
        where: { endpoint: { companyId } },
        orderBy: { createdAt: 'desc' },
        take: bounded,
        include: { endpoint: { select: { id: true, url: true } } },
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
    if (this.shuttingDown) return; // do not start new work against a closing pool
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
      // `removedAt` is selected and checked, not just `active`. Soft delete
      // clears `active` today, but relying on that couples the retry sweep to an
      // invariant enforced somewhere else: any future path that removes an
      // endpoint without also clearing `active` would quietly keep POSTing to a
      // destination the tenant deleted. Checked here, the sweep is correct on its
      // own terms.
      select: { url: true, secret: true, active: true, removedAt: true, companyId: true },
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

    if (!endpoint?.active || endpoint.removedAt) {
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

      await write({
        attempts:       newAttempts,
        status:         res.ok ? 'DELIVERED' : (newAttempts >= 5 ? 'EXHAUSTED' : 'RETRYING'),
        responseStatus: res.status,
        responseBody:   renderResponseBody(res),
        nextRetryAt:    !res.ok && newAttempts < 5
          ? new Date(Date.now() + WebhooksService.retryDelay(newAttempts))
          : null,
      });
    } catch (err) {
      const status = newAttempts >= 5 ? 'EXHAUSTED' : 'RETRYING';
      const reason = describeOutboundError(err);
      const kind = err instanceof OutboundRequestError ? err.reason : 'error';
      this.logger.warn(
        `Webhook retry ${delivery.id} (attempt ${newAttempts}) failed (${kind}): ${reason}`,
      );
      await write({
        attempts:    newAttempts,
        status,
        responseBody: reason.slice(0, 1000),
        nextRetryAt: status === 'RETRYING'
          ? new Date(Date.now() + WebhooksService.retryDelay(newAttempts))
          : null,
      });
    }
  }

}
