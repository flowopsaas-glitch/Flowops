import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';

import { REDIS_CLIENT } from '../../redis/redis.module';
import { MetricsService } from '../../observability/metrics.service';

/**
 * Distributed cron lock.
 *
 * WHY THIS EXISTS
 *
 * There are 27 `@Cron` jobs in this codebase. With one `api` replica they
 * each fire exactly once, which is why nobody has noticed a problem. The
 * moment a second replica is added — `docker compose up -d --scale api=2`,
 * or any rolling deploy that briefly runs two instances — every one of those
 * jobs fires twice. That is not a theoretical risk: the sweeps send emails
 * (`scheduledCollectionReminders`), promote emails into waybills
 * (`performIntelligenceSweep`), generate invoices
 * (`autoGenerateMonthlyInvoices`) and move money (`dailyCashPositionAlert`).
 *
 * `src/common/utils/cron-mutex.ts` does NOT solve this. It is an in-process
 * boolean, so it correctly stops a slow job from stacking on top of itself
 * within one process, and does nothing at all across processes. It is used on
 * 2 of the 27 crons.
 *
 * HOW IT WORKS
 *
 *   SET <key> <token> PX <ttl> NX
 *
 * The token matters: a lock released only by the holder of the matching
 * token, via a compare-and-delete Lua script. Naively calling DEL on release
 * deletes whatever lock is there, so a job that overran its TTL would delete
 * the lock a DIFFERENT replica had since acquired, and two jobs would then
 * run concurrently — the exact failure this is meant to prevent.
 *
 * The TTL is a safety net for a process that dies mid-job: the lock expires
 * on its own rather than wedging the sweep forever. Set it above the longest
 * realistic run time for the job.
 *
 * WHEN REDIS IS UNREACHABLE
 *
 * This is a judgement call, not an implementation detail, so it is
 * configurable rather than baked in:
 *
 *   CRON_LOCK_STRICT=0 (default) — run the job anyway and log a warning. This
 *   is today's behaviour: a single replica with Redis down still runs its
 *   sweeps. Duplicates are possible if replicas > 1.
 *
 *   CRON_LOCK_STRICT=1 — skip the job. Safer against duplicate side effects
 *   (double emails, double invoices), but a Redis blip silences every cron.
 *
 * Defaulting to fail-open is deliberate: turning this on must not be able to
 * silently stop 27 jobs from running on a deployment that has only ever had
 * one replica. Flip it to strict once you have scaled out and confirmed Redis
 * is monitored.
 */
@Injectable()
export class CronLockService {
  private readonly logger = new Logger(CronLockService.name);
  private readonly keyPrefix = 'flowops:cronlock:';

  /**
   * Jobs already running in THIS process. Purely an optimisation: it saves a
   * Redis round-trip for the common single-replica case and preserves the
   * old `CronMutex` behaviour of never stacking a job on itself. The
   * distributed lock is what actually provides correctness.
   */
  private readonly localRunning = new Set<string>();

  /** Set CRON_LOCK_STRICT=1 to skip a job when the lock cannot be verified. */
  private get strict(): boolean {
    return String(process.env.CRON_LOCK_STRICT ?? '').trim() === '1';
  }

  /**
   * `metrics` is optional so the 40-odd specs that construct this class by hand
   * (`new CronLockService(redis)`) keep working, and so a metrics outage can
   * never stop a cron from running. Cron *outcomes*, however, are the single
   * most valuable signal this platform has: a job that silently stops being
   * elected looks exactly like a job with nothing to do, and until now nothing
   * recorded the difference.
   */
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Optional() private readonly metrics?: MetricsService,
  ) {}

  /**
   * Run `fn` only if this replica holds the lock.
   *
   * Returns `undefined` when the run was skipped, so callers can distinguish
   * "ran and returned nothing" from "did not run" — a sweep that reports
   * `{ generated: 0 }` is very different from one that never executed.
   */
  async run<T>(name: string, ttlMs: number, fn: () => Promise<T>): Promise<T | undefined> {
    const key = this.keyPrefix + name;

    if (this.localRunning.has(key)) {
      this.logger.debug(`cron ${name} already running in this process — skipping`);
      this.metrics?.recordCron(name, 'skipped_local');
      return undefined;
    }

    const token = randomUUID();
    const acquired = await this.acquire(key, token, ttlMs);
    if (acquired === 'error') {
      const message =
        `Cron lock for ${name} could not be verified (Redis unreachable). ` +
        (this.strict
          ? 'CRON_LOCK_STRICT=1 — skipping this run.'
          : 'Failing open and running anyway; set CRON_LOCK_STRICT=1 to skip instead.');
      this.logger.warn(message);
      if (this.strict) {
        this.metrics?.recordCron(name, 'skipped_redis_unavailable');
        return undefined;
      }
    } else if (acquired === 'held') {
      this.logger.debug(`cron ${name} held by another replica — skipping`);
      this.metrics?.recordCron(name, 'skipped_held');
      return undefined;
    }

    this.localRunning.add(key);
    const startedAt = process.hrtime.bigint();
    try {
      const result = await fn();
      this.metrics?.recordCron(name, 'success', Number(process.hrtime.bigint() - startedAt) / 1e9);
      return result;
    } catch (err) {
      // Rethrown unchanged: the caller decides what a failed sweep means. The
      // metric exists so a failure is visible even when the caller swallows it.
      this.metrics?.recordCron(name, 'error', Number(process.hrtime.bigint() - startedAt) / 1e9);
      throw err;
    } finally {
      this.localRunning.delete(key);
      // Release only the lock we actually hold. Awaiting here is deliberate:
      // on a short TTL the next fire is minutes away, and an un-awaited
      // release can lose the race with the next acquire in tests.
      await this.release(key, token);
    }
  }

  /**
   * 'acquired' | 'held' | 'error'
   *
   * 'error' is returned rather than thrown so the caller can apply the
   * fail-open/strict policy in one place instead of in a catch block.
   */
  private async acquire(
    key: string,
    token: string,
    ttlMs: number,
  ): Promise<'acquired' | 'held' | 'error'> {
    try {
      // NX + PX is a single atomic command — there is no window between
      // checking for the lock and setting it.
      const result = await this.redis.set(key, token, 'PX', ttlMs, 'NX');
      return result === 'OK' ? 'acquired' : 'held';
    } catch (err: any) {
      this.logger.warn(`cron lock acquire failed for ${key}: ${err?.message ?? err}`);
      return 'error';
    }
  }

  private async release(key: string, token: string): Promise<void> {
    try {
      // Compare-and-delete, so an overrun never clears another holder's lock.
      await this.redis.eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
        1,
        key,
        token,
      );
    } catch (err: any) {
      // Harmless: the TTL expires the lock anyway. Logging at debug keeps a
      // Redis blip from looking like a job failure.
      this.logger.debug(`cron lock release failed for ${key}: ${err?.message ?? err}`);
    }
  }
}
