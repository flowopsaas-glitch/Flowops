import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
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

  /** UTC day (YYYY-MM-DD) → credits spent that day. Process lifetime. */
  private spendDay = '';
  private creditsSpent = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly provider: DataDockedProvider,
  ) {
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

  creditsSpentToday(now: Date = new Date()): number {
    this.rollDay(now);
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
  creditsRemainingToday(now: Date = new Date()): number {
    this.rollDay(now);
    if (this.dailyCallBudget === 0) return Number.POSITIVE_INFINITY;
    return Math.max(0, this.dailyCallBudget * this.provider.creditsPerCall - this.creditsSpent);
  }

  /** Provider calls still affordable today (whole calls). */
  callsRemainingToday(now: Date = new Date()): number {
    const credits = this.creditsRemainingToday(now);
    return credits === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : Math.floor(credits / this.provider.creditsPerCall);
  }

  /** Read-only view of what the service is configured to do (health/debug). */
  describeBudget(now: Date = new Date()): {
    dailyCallBudget: number;
    creditsSpentToday: number;
    callsRemainingToday: number;
    cacheMinutes: number;
    fetchExpected: boolean;
    maxPages: number;
    providerConfigured: boolean;
    rateLimitedUntil: string | null;
  } {
    return {
      dailyCallBudget: this.dailyCallBudget,
      creditsSpentToday: this.creditsSpentToday(now),
      callsRemainingToday: this.callsRemainingToday(now),
      cacheMinutes: Math.round(this.ttlMs / 60_000),
      fetchExpected: this.fetchExpected,
      maxPages: this.maxPages,
      providerConfigured: this.provider.isConfigured(),
      rateLimitedUntil: this.backoffUntil > 0 ? new Date(this.backoffUntil).toISOString() : null,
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

    const cost = this.costPerReading();

    if (!this.canSpend(cost, now)) {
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
      if (!this.canSpend(this.provider.creditsPerCall, now)) {
        this.logger.warn(
          `port ${port.code}/${kind}: budget reached after ${calls} call(s) — using a partial sample`,
        );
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

      // Spend is recorded BEFORE the call, not after it. After the await is too
      // late: a call that throws never reaches that line, so a provider that
      // fails every request would report zero credits and blow the ceiling
      // silently. (A test caught exactly that — the counter read 50 for two
      // calls, one of which threw.)
      this.recordSpend(1, now);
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

  private canSpend(credits: number, now: Date): boolean {
    return credits <= this.creditsRemainingToday(now);
  }

  private inBackoff(now: Date): boolean {
    return now.getTime() < this.backoffUntil;
  }

  private recordSpend(calls: number, now: Date): void {
    this.rollDay(now);
    this.creditsSpent += calls * this.provider.creditsPerCall;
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
