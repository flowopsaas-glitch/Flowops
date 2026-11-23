import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import {
  congestionFromInPort,
  PortCall,
  PortCongestion,
  PortIntelError,
  PortRef,
  TRACKED_PORTS,
} from './port-intel.port';
import { DataDockedProvider } from './datadocked.provider';

/**
 * Port intelligence: cached, budgeted, and honest about which it is.
 *
 * Three jobs, in priority order:
 *
 *   1. **Never call the provider more than the budget allows.** Port calls cost
 *      50 credits each on the vendor's most expensive endpoint. A page that
 *      fetched on render would be a billing incident, not a bug, so every read
 *      path goes through the cache and never touches the network.
 *   2. **Never present a figure without its provenance.** A reading says
 *      `source` and `fetchedAt`; when there is no reading, the answer says
 *      `source: 'static'` and carries a reason, so the caller cannot render a
 *      guess as a measurement by accident.
 *   3. **Never let failure become zero.** A provider error degrades to `null`
 *      plus a reason, never to 0 — and never to a stale figure presented as
 *      fresh.
 *
 * THE BUDGET RULE, AND WHY IT IS NOT A COUNTER
 * --------------------------------------------
 * A naive "stop spending after N calls today" with ports polled in list order
 * starves whoever is last: ZADUR refreshes, NAWVB never does. So refresh picks
 * the **stalest ports first**, and refuses a port whose reading is still fresh.
 * A port that has never been read is infinitely stale, so it goes first — every
 * port gets a first reading before any port gets a second.
 */
@Injectable()
export class PortIntelService {
  private readonly logger = new Logger(PortIntelService.name);

  /** How long a reading stays good. Congestion moves in hours, not seconds. */
  private readonly ttlMs: number;

  /**
   * Hard ceiling on provider calls per UTC day. 0 disables the ceiling.
   *
   * THE PLAN COMPARISON USED TO BE WRONG HERE, and only arithmetic catches it:
   * the comment claimed 600 credits/day "fits a Deckhand plan (6,000 credits)".
   * 600/day is 18,000 per 30-day period — three times that plan — so the
   * setting that was supposed to make exhaustion impossible would have
   * exhausted it in ten days. Corrected to what the numbers actually say, and
   * pinned by `port-intel.service.spec.ts` so the claim cannot drift again.
   *
   * 20 calls/day (1,000 credits/day, 30,000/period) fits Flagship
   * (500,000 credits) with 16× headroom.
   */
  private readonly dailyCallBudget: number;

  /** Whether to also ask the `expected` (inbound) question — a second 50 credits. */
  private readonly fetchExpected: boolean;

  /** How many pages of one search type we will walk for a single reading. */
  private readonly maxPages: number;

  private readonly cache = new Map<string, { at: number; value: PortCongestion }>();

  /**
   * Set when the provider answers 429. Until it passes, no call goes out at all.
   *
   * Without this a rate-limited provider produces one 429 per port per sweep:
   * the remaining ports are all attempted, each fails, each logs, and the
   * provider's own limit is ignored while we do it. The vendor documents 15
   * req/min on the port endpoints — a five-port sweep at three pages is 15,
   * which is exactly at the limit, so this is a real path, not a defensive one.
   */
  private backoffUntil = 0;

  /** How long to stand down after a 429. Fixed and short: the limit resets in a minute. */
  private static readonly RATE_LIMIT_BACKOFF_MS = 60_000;

  /**
   * THE SPEND COUNTER IS DURABLE, AND IT DID NOT USED TO BE.
   *
   * It was two private fields — `spendDay` and `creditsSpent` — documented as
   * "process lifetime". That made the daily ceiling a per-process ceiling, which
   * is not a ceiling at all:
   *
   *   - N replicas => N x budget. The cron lock stops two replicas running the
   *     SAME sweep, but nothing stopped each replica from spending its own full
   *     allowance, every day.
   *   - A restart mid-day started the count again. A crash loop is the cheapest
   *     way to spend without limit, and it is not an exotic scenario: it is what
   *     a bad deploy looks like.
   *
   * The vendor bills per call. "Mostly bounded" is not a property you can take to
   * a finance conversation, so the counter is now a RESERVATION in Redis:
   * atomic, shared by every replica, and self-expiring at UTC midnight.
   *
   * The previous values are kept as the FALLBACK. With no Redis, or with Redis
   * unreachable, behaviour is exactly what it was before — degraded, not broken —
   * and `describeBudget().budgetShared` says which mode is in force instead of
   * letting an operator believe they have a guarantee that is not there.
   */
  private spendDay = '';
  private creditsSpent = 0;

  /** Redis client, absent in unit tests and in any deployment without Redis. */
  private readonly redis: Redis | null;

  constructor(
    private readonly config: ConfigService,
    private readonly provider: DataDockedProvider,
    /**
     * Optional so every existing construction — `new PortIntelService(cfg, prov)`
     * in tests, and any host that embeds this service — keeps working. Nest
     * injects it in the app because `RedisModule` is `@Global`.
     */
    @Optional() @Inject(REDIS_CLIENT) redis?: Redis | null,
  ) {
    this.redis = redis ?? null;
    const ttlMinutes = Number(this.config.get<string>('PORT_INTEL_CACHE_MINUTES') ?? 360);
    this.ttlMs = (Number.isFinite(ttlMinutes) && ttlMinutes > 0 ? ttlMinutes : 360) * 60_000;

    // 20 = one full 5-port sweep per 6-hour slot, i.e. the cron cadence is
    // actually sustainable. At the old default of 12 a sweep could not complete:
    // 5 ports x 4 slots/day needs 20 calls, so the 6-hourly schedule was spending
    // its ceiling by slot three and leaving ports on fallback overnight.
    const budget = Number(this.config.get<string>('PORT_INTEL_DAILY_CALL_BUDGET') ?? 20);
    this.dailyCallBudget = Number.isFinite(budget) && budget >= 0 ? budget : 20;

    // Off by default: it doubles the cost of every reading for a number the
    // congestion figure does not need. `expectedArrivals: null` says so.
    this.fetchExpected = String(this.config.get<string>('PORT_INTEL_FETCH_EXPECTED') ?? '').toLowerCase() === 'true';

    const pages = Number(this.config.get<string>('PORT_INTEL_MAX_PAGES') ?? 3);
    this.maxPages = Number.isFinite(pages) && pages > 0 ? Math.min(pages, 10) : 3;

    if (!this.provider.isConfigured()) {
      this.logger.warn(
        'Port intelligence running on the STATIC fallback — no provider key. Every reading is labelled source=static.',
      );
    }

    // AN UNMETERED DEPLOYMENT MUST BE ANNOUNCED.
    //
    // `PORT_INTEL_DAILY_CALL_BUDGET=0` means no ceiling at all. That is a
    // legitimate escape hatch, and it is also how a metered plan becomes an
    // unannounced bill: a full sweep of TRACKED_PORTS every cron slot with
    // nothing counting. There was no warning anywhere, and the readout reported
    // the ceiling as Infinity — which JSON turns into null, i.e. invisible.
    // Warn once at construction, next to the readout that now says null.
    if (this.dailyCallBudget === 0) {
      this.logger.warn(
        `Port intelligence has NO DAILY CALL CEILING (PORT_INTEL_DAILY_CALL_BUDGET=0). ` +
          `${this.trackedPorts().length} ports × every cron slot, billed at ` +
          `${this.provider.creditsPerCall} credits per call, with no limit. ` +
          `Set a positive budget on any metered plan; /port-intel/budget reports callsRemainingToday=null.`,
      );
    }
  }

  /** Ports polled live. */
  trackedPorts(): readonly PortRef[] {
    return TRACKED_PORTS;
  }

  /**
   * Reading for one port.
   *
   * `refresh: true` is the ONLY path that can reach the network, and it is
   * reserved for the poller and an explicit operator action. Without it this is
   * a pure cache read: fresh reading, else last known reading marked stale, else
   * the labelled static fallback. A page load cannot spend a credit.
   */
  async congestionForPort(port: PortRef, opts: { refresh?: boolean; now?: Date } = {}): Promise<PortCongestion> {
    const now = opts.now ?? new Date();
    if (!opts.refresh) return this.readCached(port, now);
    return this.fetchInto(port, now);
  }

  /**
   * Cache-only read. Never calls the provider. This is what every user-facing
   * path uses, and it is deliberately NOT async-by-accident: the method does no
   * I/O, so a test can assert the provider was never invoked.
   */
  readCached(port: PortRef, now: Date = new Date()): PortCongestion {
    const cached = this.cache.get(port.code);
    if (!cached) {
      return this.staticFallback(port, now, 'no reading yet — the poller has not refreshed this port');
    }
    if (this.isFresh(cached.at, now)) return cached.value;
    return {
      ...cached.value,
      unknownReason: `last reading is ${Math.round((now.getTime() - cached.at) / 60_000)} min old — the poller has not refreshed since`,
    };
  }

  /**
   * The single freshness predicate.
   *
   * There used to be two copies of `now - at < ttl` — one in the cache read and
   * one in the poller's ordering — and a mutation test proved it: breaking one
   * left every test green, because the other one was still deciding. Whether a
   * reading is current is now one expression, so it can only be wrong once.
   */
  private isFresh(at: number, now: Date): boolean {
    return now.getTime() - at < this.ttlMs;
  }

  /**
   * Refresh every tracked port, stalest first, respecting the daily ceiling.
   *
   * `refresh: true` still respects the ceiling — that is the point of a ceiling.
   * It only overrides the cache.
   */
  async refreshAll(opts: { refresh?: boolean; now?: Date } = {}): Promise<PortCongestion[]> {
    const now = opts.now ?? new Date();

    // ONE SWEEP AT A TIME, PER PROCESS.
    //
    // Three things can ask for a refresh: the 6-hourly poller, an operator
    // pressing refresh (`?refresh=true`), and another operator pressing it at the
    // same time. The cron lock serialises the POLLER across replicas but says
    // nothing about a user request racing it, and the reservation only stops the
    // day's budget being EXCEEDED — it does not stop the same port being bought
    // twice within a second, which is what a double-click does.
    //
    // The second caller gets the current cache instead of a queue: it is a read
    // request, and the sweep in flight is about to write exactly that. No throw,
    // no waiting on a lock for a page load.
    if (this.sweepInFlight) {
      this.logger.log('port intelligence refresh skipped — a sweep is already running in this process');
      return this.congestionForAll({ now });
    }

    this.sweepInFlight = true;
    try {
      return await this.sweep(now, opts);
    } finally {
      this.sweepInFlight = false;
    }
  }

  /** Guard for `refreshAll`; cleared in `finally` so a thrown sweep cannot wedge it. */
  private sweepInFlight = false;

  private async sweep(now: Date, opts: { refresh?: boolean }): Promise<PortCongestion[]> {

    if (!this.provider.isConfigured()) {
      return this.trackedPorts().map((port) =>
        this.staticFallback(port, now, 'no provider key configured'),
      );
    }

    // STALEST FIRST — descending age. (Ascending age is the opposite of what
    // this needs: it would pick the freshest port every sweep, refresh Durban
    // forever and never reach Cape Town. A test caught exactly that.)
    const ordered = [...this.trackedPorts()].sort((a, b) => this.ageMs(b, now) - this.ageMs(a, now));

    const results: PortCongestion[] = [];
    for (const port of ordered) {
      const cached = opts.refresh ? null : this.fresh(port, now);
      if (cached) {
        results.push(cached);
        continue;
      }
      results.push(await this.fetchInto(port, now));
    }

    // Preserve the caller's ordering (the UI lists ports in a known order).
    const byCode = new Map(results.map((r) => [r.port.code, r]));
    return this.trackedPorts().map((p) => byCode.get(p.code)!).filter(Boolean);
  }

  /**
   * Reading for every tracked port — cache only, no network.
   *
   * There is no `refresh` option on purpose: a caller that could pass it would
   * be a caller that can spend money from a GET. Operator refreshes go through
   * the controller's guarded endpoint, which calls `refreshAll`.
   */
  congestionForAll(opts: { now?: Date } = {}): PortCongestion[] {
    const now = opts.now ?? new Date();
    return this.trackedPorts().map((port) => this.readCached(port, now));
  }

  /**
   * Credits spent today, from the SHARED counter when one exists.
   *
   * Async because the truth now lives in Redis. The last value read is mirrored
   * into `creditsSpent` so `describeBudgetLine()` can stay synchronous for the
   * poller's log line without inventing a number.
   */
  async creditsSpentToday(now: Date = new Date()): Promise<number> {
    this.rollDay(now);
    if (!this.redis) return this.creditsSpent;
    const shared = await this.readSharedSpend(now);
    this.creditsSpent = shared;
    return shared;
  }

  /** The mirrored value, for logging. Never the enforcement path. */
  get creditsSpentCached(): number {
    return this.creditsSpent;
  }

  /**
   * Credits the ceiling still allows today.
   *
   * ONE expression, used by both `canSpend` and the health readout. Written the
   * other way round twice (`callsRemaining` floored per call while `canSpend`
   * compared a whole reading's cost) they could disagree: the readout would
   * claim a call was available while the gate refused the reading that needed
   * it — the same class of bug as two freshness predicates deciding staleness.
   */
  async creditsRemainingToday(now: Date = new Date()): Promise<number | null> {
    // `null`, NOT Infinity. A budget of 0 means "no ceiling configured", which
    // is a DIFFERENT fact from "1,000 credits left" — and Infinity is not a
    // number JSON can carry: `JSON.stringify({v: Infinity})` is `{"v":null}`, so
    // the wire already sent null while this signature claimed `number`. The type
    // now matches what clients actually receive, and the health readout cannot
    // present an unbounded budget as a measured quantity.
    if (this.dailyCallBudget === 0) return null;
    const spent = await this.creditsSpentToday(now);
    return Math.max(0, this.dailyCallBudget * this.provider.creditsPerCall - spent);
  }

  /** Provider calls still affordable today (whole calls). */
  async callsRemainingToday(now: Date = new Date()): Promise<number | null> {
    const credits = await this.creditsRemainingToday(now);
    return credits === null ? null : Math.floor(credits / this.provider.creditsPerCall);
  }

  /**
   * Is one more reading affordable? Advisory — see `reserveCall` for the gate.
   *
   * Reads the SHARED counter when Redis is available, so a consultant reading the
   * health endpoint on replica A sees what replica B spent.
   */
  private async canAffordReading(now: Date): Promise<boolean> {
    const remaining = await this.creditsRemainingToday(now);
    // null = no ceiling configured: afford anything.
    return remaining === null || this.costPerReading() <= remaining;
  }

  /** Read-only view of what the service is configured to do (health/debug). */
  async describeBudget(now: Date = new Date()): Promise<{
    dailyCallBudget: number;
    /** true when dailyCallBudget is 0 — no ceiling, not a measured allowance. */
    budgetUnlimited: boolean;
    creditsSpentToday: number;
    /** null when the budget is unlimited; a number is a real allowance. */
    callsRemainingToday: number | null;
    cacheMinutes: number;
    fetchExpected: boolean;
    maxPages: number;
    providerConfigured: boolean;
    rateLimitedUntil: string | null;
    /**
     * True when the daily ceiling is enforced across replicas in Redis.
     *
     * False means the count is per process — N replicas spend N x the budget and
     * a restart starts again. That is the pre-existing behaviour, and an operator
     * reading this endpoint needs to know which one they have rather than
     * assuming the stronger one.
     */
    budgetShared: boolean;
  }> {
    return {
      dailyCallBudget: this.dailyCallBudget,
      budgetUnlimited: this.dailyCallBudget === 0,
      creditsSpentToday: await this.creditsSpentToday(now),
      callsRemainingToday: await this.callsRemainingToday(now),
      cacheMinutes: Math.round(this.ttlMs / 60_000),
      fetchExpected: this.fetchExpected,
      maxPages: this.maxPages,
      providerConfigured: this.provider.isConfigured(),
      rateLimitedUntil: this.backoffUntil > 0 ? new Date(this.backoffUntil).toISOString() : null,
      budgetShared: this.redis !== null && !this.sharedBudgetDegraded,
    };
  }

  // ── internals ─────────────────────────────────────────────────────────────

  /**
   * Credits one reading costs at minimum — ONE page per question asked.
   *
   * Not `maxPages`: most ports fit on a single page, and reserving the worst
   * case up front refused readings that would have cost 50 credits and left
   * 550 unused. The ceiling is enforced per call inside `fetchAllPages` (which
   * checks before every call), so a multi-page reading still cannot overspend —
   * it simply stops when the budget runs out, and the partial sample is honest
   * about its size.
   */
  private costPerReading(): number {
    return (this.fetchExpected ? 2 : 1) * this.provider.creditsPerCall;
  }

  private async fetchInto(port: PortRef, now: Date): Promise<PortCongestion> {
    if (this.inBackoff(now)) {
      const cached = this.cache.get(port.code);
      const reason = `provider rate limit backoff until ${new Date(this.backoffUntil).toISOString()}`;
      if (cached) return { ...cached.value, unknownReason: `${reason} — serving the last known reading` };
      return this.staticFallback(port, now, reason);
    }

    if (!this.provider.isConfigured()) {
      // No key: do not even attempt a call. The provider would throw
      // UNAUTHORIZED and we would log a failure for a deployment that simply has
      // no subscription — a false alarm, on every single refresh.
      return this.staticFallback(port, now, 'no provider key configured');
    }

    // ADVISORY ONLY. This read is not the ceiling: between here and the first
    // provider call another replica may spend the remainder, and the check that
    // actually enforces the cap is the atomic reservation inside
    // `fetchAllPages`. Keeping this early return just avoids a pointless network
    // round trip when the budget is already visibly gone.
    if (!(await this.canAffordReading(now))) {
      const cached = this.cache.get(port.code);
      if (cached) {
        return { ...cached.value, unknownReason: 'provider budget exhausted for today — serving the last known reading' };
      }
      return this.staticFallback(port, now, `daily provider budget (${this.dailyCallBudget} calls) exhausted`);
    }

    try {
      // Spend is recorded PER CALL inside fetchAllPages, not once at the end:
      // a page 2 that throws still cost 50 credits, and a budget that only
      // counts completed readings under-spends by exactly the calls that failed.
      const inPort = await this.fetchAllPages(port, 'in_port', now);

      // THE SECOND QUESTION IS OPTIONAL, AND ITS FAILURE IS NOT THE FIRST ONE'S.
      // The `in_port` answer above is already PAID FOR. Letting a failed
      // `expected` call throw out of this block discarded a measurement we had
      // been billed for and replaced it with the static fallback — paying twice
      // for one reading and showing the customer less than we bought. The
      // inbound half is simply absent, in words, and `expectedArrivals` stays
      // null rather than becoming the 0 that reads as "no ships are coming".
      let expected: { list: PortCall[]; calls: number } | null = null;
      let expectedUnavailableReason: string | undefined;
      if (this.fetchExpected) {
        try {
          expected = await this.fetchAllPages(port, 'expected', now);
        } catch (err) {
          expectedUnavailableReason = describe(err);
          this.logger.warn(
            `port ${port.code}: inbound query failed — keeping the paid in-port reading (${expectedUnavailableReason})`,
          );
        }
      }

      const value = congestionFromInPort(port, inPort.list, expected ? expected.list : null, {
        source: this.provider.name,
        fetchedAt: now,
        ...(expectedUnavailableReason ? { expectedUnavailableReason } : {}),
        ...(inPort.truncatedReason ? { sampleTruncatedReason: inPort.truncatedReason } : {}),
      });
      this.cache.set(port.code, { at: now.getTime(), value });
      return value;
    } catch (err) {
      const detail = describe(err);
      this.logger.warn(`port intelligence for ${port.code} failed — ${detail}`);
      if (err instanceof PortIntelError && err.kind === 'RATE_LIMITED') {
        this.backoffUntil = now.getTime() + PortIntelService.RATE_LIMIT_BACKOFF_MS;
        this.logger.warn(
          `provider rate limited — no further calls for ${PortIntelService.RATE_LIMIT_BACKOFF_MS / 1000}s`,
        );
      }

      const cached = this.cache.get(port.code);
      if (cached) {
        return { ...cached.value, unknownReason: `provider call failed (${detail}) — serving the last known reading` };
      }
      return this.staticFallback(port, now, `provider call failed (${detail})`);
    }
  }

  private async fetchAllPages(
    port: PortRef,
    kind: 'in_port' | 'expected',
    now: Date,
  ): Promise<{ list: PortCall[]; calls: number; truncatedReason?: string }> {
    const byVessel = new Map<string, PortCall>();
    let calls = 0;
    // WHY A PARTIAL WALK IS NOT AN ERROR ANY MORE
    // -------------------------------------------
    // Page 2 of 3 throwing used to throw away page 1 — a page that was already
    // PAID FOR — and the port fell to the static fallback with nothing to show
    // for the credits. Worse, it hid the honest outcome: we genuinely did see
    // 12 vessels, and reporting "no reading" instead of "12 vessels, sample
    // truncated" is less true, not more careful.
    //
    // The danger in keeping a partial sample is the opposite one: an incomplete
    // count understates congestion, because the level and the wait are computed
    // FROM the count. So the reading carries `sampleTruncatedReason` and the
    // figure is never presented as a complete one. A page-1 failure still throws:
    // there is no sample at all in that case, and no reading to be honest about.
    for (let page = 1; page <= this.maxPages; page++) {
      // PER-CALL BUDGET CHECK — the ceiling is enforced here, not only once per
      // reading. Without it `maxPages` calls go out back-to-back and the last
      // ones are unpaid: the reading-level check sizes the FIRST page, and a
      // provider that reports five pages would have walked all five. Stopping
      // mid-walk is deliberate and honest: the sample is what we actually saw,
      // and `sampleSize` reports it.
      // ONE STEP: reserve and charge atomically. Two replicas can no longer both
      // read "50 credits left" and both spend it.
      const affordable = await this.reserveCall(now);
      if (!affordable) {
        this.logger.warn(
          `port ${port.code}/${kind}: budget reached after ${calls} call(s) — using a partial sample`,
        );
        // NOTHING RESERVED BEFORE THE FIRST PAGE MEANS WE NEVER ASKED.
        // Returning an empty sample here produced `source: 'datadocked'` with
        // `vesselsInPort: 0` — a reading attributed to a provider we never
        // called, describing an empty port. That is the exact defect this module
        // exists to remove, wearing the opposite mask: not "a guess as a
        // measurement" but "no answer at all as a measurement of zero".
        // Throwing lets the caller serve the cache or the labelled static
        // fallback, which are both honest about what they are.
        if (calls === 0) {
          throw new PortIntelError(
            'BUDGET',
            `daily provider budget (${this.dailyCallBudget} calls) exhausted before ${port.code}/${kind}`,
          );
        }
        return {
          list: [...byVessel.values()],
          calls,
          // Budget truncation is the expected outcome on a small plan, not a
          // fault — but a customer looking at the figure still needs to know the
          // count is a floor. It only applies once we have something to report.
          ...(calls > 0
            ? { truncatedReason: `daily budget reached after ${calls} page(s) — sample is a floor` }
            : {}),
        };
      }

      // The reservation above charges BEFORE the call, not after. After the await
      // is too late: a call that throws never reaches that line, so a provider
      // that fails every request would report zero credits and blow the ceiling
      // silently. (A test caught exactly that — the counter read 50 for two
      // calls, one of which threw.)
      calls++;
      let result: { list: PortCall[]; total: number; pages: number; page: number };
      try {
        result = await this.provider.fetchPortCalls({ port, kind, page });
      } catch (err) {
        if (page === 1) throw err;
        const truncatedReason = `page ${page} failed after ${calls - 1} page(s) — sample is a floor (${describe(err)})`;
        this.logger.warn(`port ${port.code}/${kind}: ${truncatedReason}`);
        return { list: [...byVessel.values()], calls, truncatedReason };
      }

      // DEDUPLICATED BY VESSEL. Provider pagination is not guaranteed to be
      // snapshot-consistent — a vessel that berths mid-walk can appear on both
      // page 1 and page 2. A duplicate is not a cosmetic issue here: the sample
      // size IS the congestion figure, so double-counting one ship inflates the
      // reading that a customer is shown.
      for (const call of result.list) {
        const key = call.vesselKey ?? `${call.name ?? 'unknown'}#${byVessel.size}`;
        if (!byVessel.has(key)) byVessel.set(key, call);
      }

      // Stop on the last page, on an empty page, or when the provider's own
      // total says we have everything. A pagination bug must not loop.
      if (result.list.length === 0) break;
      if (page >= result.pages) break;
      if (byVessel.size >= result.total) break;
    }
    return { list: [...byVessel.values()], calls };
  }

  private fresh(port: PortRef, now: Date): PortCongestion | null {
    const cached = this.cache.get(port.code);
    if (!cached) return null;
    return this.isFresh(cached.at, now) ? cached.value : null;
  }

  /**
   * Age of the last reading; NEVER_READ when never read, so it sorts first.
   *
   * A finite sentinel rather than Infinity: `Infinity - Infinity` is NaN, and a
   * comparator returning NaN leaves the array order undefined — which, on a
   * fresh deployment where every port is unread, is the one case that decides
   * which port gets the first (and maybe the only) reading of the day.
   */
  private ageMs(port: PortRef, now: Date): number {
    const cached = this.cache.get(port.code);
    return cached ? now.getTime() - cached.at : NEVER_READ;
  }

  /**
   * RESERVE budget for one provider call — check and charge are ONE step.
   *
   * They used to be two: `canSpend()` then, after the request, `recordSpend()`.
   * That is a check-then-act race. Two replicas (or two concurrent readings in
   * one process) both read "50 credits left", both pass, both spend, and the
   * ceiling is exceeded by exactly the concurrency. The old code narrowed the
   * window by charging BEFORE the call, which makes failures count — but it does
   * not make the READ and the WRITE atomic.
   *
   * Charging before the call is still deliberate and is preserved here: a call
   * that throws has already cost 50 credits at the vendor, so it must cost 50
   * here too. Under-charging failures is how a failing provider becomes an
   * unbounded spend.
   *
   * Returns false when the call is not affordable, in which case NOTHING was
   * charged.
   */
  private async reserveCall(now: Date): Promise<boolean> {
    const cost = this.provider.creditsPerCall;
    const cap = this.dailyCallBudget * cost;

    // 0 = no ceiling. The cap is a number Redis can compare against, so the
    // unlimited path uses the SAME script rather than a separate INCRBY+PEXPIRE
    // pair: two commands is two chances for a process to die between them and
    // leave a counter that never expires. The spend is still counted, so the
    // health readout stays honest about what was used.
    const effectiveCap = this.dailyCallBudget === 0 ? Number.MAX_SAFE_INTEGER : cap;

    if (this.redis) {
      const key = this.spendKey(now);
      try {
        // INCRBY then compare-and-roll-back is NOT atomic, so the ceiling is
        // enforced by a Lua script instead: one round trip, no window. The key is
        // created with a TTL that lands just after UTC midnight, so the counter
        // resets itself and a forgotten key cannot carry yesterday's spend into
        // today.
        const allowed = await this.redis.eval(
          RESERVE_CALL_SCRIPT,
          1,
          key,
          String(cost),
          String(effectiveCap),
          String(this.msUntilUtcMidnight(now)),
        );
        const total = Number(allowed);
        if (!Number.isFinite(total) || total < 0) return false;
        // Mirror into the local fields so the in-process readouts stay warm
        // without another round trip.
        this.spendDay = this.utcDay(now);
        this.creditsSpent = total;
        // A SUCCESSFUL call clears the degraded flag. Leaving it set would pin
        // budgetShared to false for the life of the process after a single blip,
        // permanently understating a guarantee that had recovered.
        this.sharedBudgetDegraded = false;
        return true;
      } catch (err) {
        // A Redis failure must not silently become unlimited spending NOR a total
        // outage of port intelligence. Fall back to the process-local counter and
        // SAY SO once — `budgetShared` then reports false, so the health readout
        // cannot keep claiming a distributed guarantee it is not honouring.
        this.logger.warn(
          `port intelligence: shared budget unavailable (${String((err as Error)?.message ?? err)}) — falling back to the per-process counter; the daily ceiling is per replica until Redis is reachable`,
        );
        this.sharedBudgetDegraded = true;
        return this.reserveLocal(cost, effectiveCap, now);
      }
    }

    return this.reserveLocal(cost, effectiveCap, now);
  }

  /** The pre-Redis path: process-local, honest about being process-local. */
  private reserveLocal(cost: number, cap: number, now: Date): boolean {
    this.rollDay(now);
    if (this.creditsSpent + cost > cap) return false;
    this.creditsSpent += cost;
    return true;
  }

  /** Set once a shared-budget operation fails, so the readout can stop lying. */
  private sharedBudgetDegraded = false;

  private spendKey(now: Date): string {
    return `flowops:portintel:spend:${this.utcDay(now)}`;
  }

  private utcDay(now: Date): string {
    return now.toISOString().slice(0, 10);
  }

  /**
   * Milliseconds until the counter must expire.
   *
   * One minute past UTC midnight, so a replica whose clock is slightly behind is
   * still reading the same key when it charges its last call of the day.
   */
  private msUntilUtcMidnight(now: Date): number {
    const midnight = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
    ) + 60_000;
    return Math.max(1_000, midnight - now.getTime());
  }

  private async readSharedSpend(now: Date): Promise<number> {
    if (!this.redis) return this.creditsSpent;
    try {
      const raw = await this.redis.get(this.spendKey(now));
      const n = Number(raw ?? 0);
      return Number.isFinite(n) ? n : 0;
    } catch {
      return this.creditsSpent;
    }
  }

  private inBackoff(now: Date): boolean {
    return now.getTime() < this.backoffUntil;
  }

  private rollDay(now: Date): void {
    const day = now.toISOString().slice(0, 10);
    if (day !== this.spendDay) {
      this.spendDay = day;
      this.creditsSpent = 0;
    }
  }

  /**
   * Look up a port by UN/LOCODE, or by the name fragments the tracking page
   * accepts ("durban", "ZADUR", "Port Elizabeth").
   *
   * Deliberately not fuzzy beyond substring matching: "port" would match half
   * the table, and guessing a port for a shipment file is worse than saying we
   * do not know which port was meant.
   */
  resolvePort(input: string): PortRef | null {
    const raw = (input || '').trim();
    if (!raw) return null;
    const upper = raw.toUpperCase();
    const tracked = TRACKED_PORTS.find((p) => p.code === upper);
    if (tracked) return tracked;

    const lower = raw.toLowerCase();
    if (lower.length < 3) return null;

    const byName = TRACKED_PORTS.find(
      (p) => p.name.toLowerCase().includes(lower) || lower.includes(p.name.toLowerCase()),
    );
    if (byName) return byName;

    // Ports the old table knew, which we do not poll: still resolvable, so they
    // get a labelled static reading instead of a silent null.
    const legacy = LEGACY_PORT_NAMES[upper];
    if (legacy) return { code: upper, name: legacy, country: upper.slice(0, 2) };

    return null;
  }

  /**
   * A labelled static reading for one port, for callers that must not spend
   * credits or wait on the network (e.g. a bulk sweep).
   */
  staticReading(port: PortRef, reason: string, now: Date = new Date()): PortCongestion {
    return this.staticFallback(port, now, reason);
  }

  /**
   * The static table this module replaces, kept as the labelled fallback.
   *
   * The values are exactly the ones that lived in `AFRICAN_PORTS[*].avgWaitDays`.
   * They are kept — not deleted — so a deployment without a provider key behaves
   * as it does today, except that the answer is stamped `source: 'static'`,
   * reports `sampleSize: 0`, and leaves `avgWaitDays` null. The number survives
   * as `staticBaselineDays` so an operator keeps their reference point without
   * the API being able to call it a measurement.
   */
  private staticFallback(port: PortRef, now: Date, reason: string): PortCongestion {
    const known = STATIC_WAIT_DAYS[port.code];
    return {
      port,
      avgWaitDays: null,
      level: 'UNKNOWN',
      vesselsInPort: 0,
      expectedArrivals: null,
      sampleSize: 0,
      source: 'static',
      fetchedAt: now,
      staticBaselineDays: known ?? null,
      unknownReason:
        known === undefined ? `${reason}; no static baseline for ${port.code}` : reason,
    };
  }
}

/** Larger than any plausible age, but finite so comparisons stay ordered. */
/**
 * The atomic reservation. One round trip, no read-modify-write window.
 *
 *   KEYS[1] = today's counter key
 *   ARGV[1] = cost of one call      ARGV[2] = per-day cap
 *   ARGV[3] = TTL in ms (until just past UTC midnight)
 *
 * Returns the new running total when the call is affordable and charged, or -1
 * when it is not — in which case NOTHING was charged.
 *
 * Returning the total rather than a boolean is deliberate: the caller needs both
 * the verdict and the new figure, and asking for the figure in a second round
 * trip would let another replica's charge land in between, so the number the
 * health endpoint reports could be one the caller never caused. One call, one
 * answer.
 *
 * Two parts of this body are load-bearing and are asserted as text in the spec,
 * because no test in this repo executes Lua (there is no Redis in the unit test
 * environment; `CronLockService` has the same gap):
 *
 *   `spent + cost > cap`  — the ceiling includes THIS call. Comparing `spent >
 *                           cap` would let the day overspend by one call, on
 *                           every replica, every day.
 *   `PEXPIRE`             — without it the counter never resets, and a stale key
 *                           silently converts a daily budget into a lifetime one.
 *
 * A text assertion is weaker than execution, and is labelled as such rather than
 * presented as a proof.
 */
export const RESERVE_CALL_SCRIPT = `local spent = tonumber(redis.call('GET', KEYS[1]) or '0')
local cost = tonumber(ARGV[1])
local cap = tonumber(ARGV[2])
if spent + cost > cap then return -1 end
local total = redis.call('INCRBY', KEYS[1], cost)
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return total`;

const NEVER_READ = Number.MAX_SAFE_INTEGER;

function describe(err: unknown): string {
  if (err instanceof PortIntelError) return `${err.kind}: ${err.message}`;
  return String((err as Error)?.message ?? err);
}

/** Display names for the ports the old table knew, so they still resolve. */
const LEGACY_PORT_NAMES: Record<string, string> = {
  NALUD: 'Lüderitz',
  ZAPLZ: 'Port Elizabeth / Gqeberha',
  ZANGQ: 'Ngqura (Coega)',
  MZBEW: 'Beira',
  MZNAK: 'Nacala',
  AOLOW: 'Lobito',
  AOLAD: 'Luanda',
  TZDRS: 'Dar es Salaam',
  KEMBA: 'Mombasa',
  DJJIB: 'Djibouti',
  NGAPP: 'Apapa (Lagos)',
  NGTIN: 'Tin Can Island (Lagos)',
  GHTMA: 'Tema',
  CIDAB: 'Abidjan',
  SNDKR: 'Dakar',
  DZALG: 'Algiers',
  EGPSD: 'Port Said',
  MATNG: 'Tanger Med',
  CNSHA: 'Shanghai',
  CNNGB: 'Ningbo',
  CNYTN: 'Yantian (Shenzhen)',
  HKHKG: 'Hong Kong',
  SGSIN: 'Singapore',
  AEJEA: 'Jebel Ali (Dubai)',
  INMUN: 'Nhava Sheva (Mumbai)',
};

/**
 * The pre-existing hard-coded averages, unchanged.
 * Source: `AFRICAN_PORTS[*].avgWaitDays`, previously in
 * `forwarding/vessel-tracking.service.ts`.
 */
const STATIC_WAIT_DAYS: Record<string, number> = {
  NAWVB: 1.5,
  NALUD: 1,
  ZADUR: 3,
  ZACPT: 2,
  ZAPLZ: 1.5,
  ZANGQ: 1,
  ZAREX: 2,
  MZMPM: 4,
  MZBEW: 5,
  MZNAK: 3,
  AOLOW: 6,
  AOLAD: 8,
  TZDRS: 7,
  KEMBA: 5,
  DJJIB: 2,
  NGAPP: 14,
  NGTIN: 12,
  GHTMA: 4,
  CIDAB: 3,
  SNDKR: 3,
  DZALG: 3,
  EGPSD: 2,
  MATNG: 1,
  CNSHA: 1,
  CNNGB: 1,
  CNYTN: 1,
  HKHKG: 0.5,
  SGSIN: 0.5,
  AEJEA: 1,
  INMUN: 3,
};
