/**
 * Port intelligence — the provider seam.
 *
 * WHY A SEAM AND NOT A CLIENT
 * ---------------------------
 * The port congestion figure in `forwarding/vessel-tracking.service.ts` today is
 * a hard-coded table (`ZADUR: 3 days`, `MZBEI: 5`, `AOLOW: 6`) presented with a
 * timestamp. It is a guess wearing a measurement's clothes, and the first buyer
 * who asks "where does that number come from?" is entitled to a better answer
 * than "we typed it in".
 *
 * Replacing it with a vendor call is the easy half. The hard half is that a
 * vendor is a moving part: Data Docked exists today, but a second provider, a
 * credit price change, an outage, or a query shape we got wrong must not be
 * able to silently change a number a customer is invoiced against. So:
 *
 *   - every read goes through this interface, never to a URL;
 *   - every returned figure carries its provenance, its timestamp and the sample
 *     size it was computed from, or it is `null`;
 *   - `null` is a first-class answer. "We do not know" is a fact about the world;
 *     a fabricated zero is a lie about it.
 *
 * The classes of defect this layer exists to prevent, all previously shipped in
 * this codebase: a static number shown as live, a missing value coerced to zero,
 * a rate limit discovered in production, and a vendor response shape assumed
 * rather than parsed.
 */

/** A port we care about. UN/LOCODE is the vendor's own key, so use it. */
export interface PortRef {
  /** UN/LOCODE, e.g. ZADUR. */
  code: string;
  name: string;
  country: string;
}

/**
 * The ports this deployment polls live.
 *
 * FIVE, NOT THIRTY. The static table named 30 ports across three continents;
 * every one of them would be a 50-credit call per refresh, and a table of 30
 * silent API calls is how a €80/month bill becomes a €900/month bill. These are
 * the SADC gateway ports an African forwarder actually books through, and they
 * are exactly the set the first congestion sweep needs.
 *
 * `resolvePort` still recognises every other UN/LOCODE and name the tracking
 * page used to know — those simply answer from the labelled static table until
 * they are added here on purpose.
 */
export const TRACKED_PORTS: readonly PortRef[] = [
  { code: 'ZADUR', name: 'Durban', country: 'ZA' },
  { code: 'ZACPT', name: 'Cape Town', country: 'ZA' },
  { code: 'ZAREX', name: 'Richards Bay', country: 'ZA' },
  { code: 'MZMPM', name: 'Maputo', country: 'MZ' },
  { code: 'NAWVB', name: 'Walvis Bay', country: 'NA' },
] as const;

/** The four questions a port call feed can answer. */
export type PortCallKind = 'arrival' | 'departure' | 'expected' | 'in_port';

/**
 * One vessel movement, normalised.
 *
 * Provider field names are camelCase strings and every value is returned as a
 * string or null — including numbers. A parser that trusts `gt` to be a number
 * breaks the day a provider sends "". Everything numeric is parsed defensively
 * at the boundary and stays `null` when it cannot be parsed.
 */
export interface PortCall {
  /** IMO if present, else MMSI, else null. Never invented. */
  vesselKey: string | null;
  name: string | null;
  imo: string | null;
  mmsi: string | null;
  shipType: string | null;
  lengthM: number | null;
  beamM: number | null;
  grossTonnage: number | null;
  deadweight: number | null;
  /** ETA in UTC as the provider states it, or null when absent/unparseable. */
  etaUtc: Date | null;
  destination: string | null;
  /** Which of the four questions this record answered. */
  kind: PortCallKind;
}

/**
 * A congestion reading, and everything needed to argue with it.
 *
 * `avgWaitDays` is the field a customer will challenge, so it is the field that
 * must carry the most evidence: how many vessels it was computed from, which
 * question was asked, when it was fetched, and which provider said so.
 */
export interface PortCongestion {
  port: PortRef;
  /** Null when the sample was too small to claim a figure. Never 0 as a fallback. */
  avgWaitDays: number | null;
  level: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'UNKNOWN';
  /** Vessels currently in port — the denominator behind the level. */
  vesselsInPort: number;
  /**
   * Vessels announced as inbound, or **null when we did not ask**.
   *
   * Null and 0 are different facts and this field keeps them apart: the
   * `expected` search type costs a second 50-credit call per port, so it is
   * behind a flag. When the flag is off this is null, not a zero that would
   * read as "no ships are coming to Durban".
   */
  expectedArrivals: number | null;
  /**
   * Set when the inbound (`expected`) question was asked and FAILED after we had
   * already paid for the `in_port` answer.
   *
   * Without this the only options were to report `expectedArrivals: 0` — a
   * fabricated "no ships are coming", the exact class of bug this module exists
   * to remove — or to throw the whole reading away, discarding an observation we
   * had already been billed for. The reading keeps what we actually saw and
   * records the failure in words. Present iff `fetchExpected` is on and the
   * inbound call failed.
   */
  expectedUnavailableReason?: string;
  /** Size of the sample the wait estimate used. 0 means "no estimate". */
  sampleSize: number;
  /**
   * Set when the sample is INCOMPLETE — a later page failed, or the budget ran
   * out mid-walk — so `sampleSize` is a floor, not a total.
   *
   * This matters because both the level and the wait figure are computed FROM
   * the sample: a sweep that saw page 1 of 3 reports fewer vessels than the port
   * holds, which understates congestion rather than overstating it. Silently
   * truncating would present an incomplete count as a complete one; the reading
   * says so instead, and the figure keeps its sample size beside it.
   */
  sampleTruncatedReason?: string;
  /** 'datadocked' | 'static' | anything a future provider reports. */
  source: string;
  fetchedAt: Date;
  /** Why there is no figure, when there is not one. Present iff avgWaitDays is null. */
  unknownReason?: string;
  /**
   * The hand-typed figure this module replaced, when there is one.
   *
   * Kept as a reference point for an operator ("we used to assume 3 days for
   * Durban") but deliberately *not* in `avgWaitDays`: a baseline can be shown
   * next to an observation, it must never stand in for one.
   */
  staticBaselineDays?: number | null;
}

export interface PortCallQuery {
  port: PortRef;
  kind: PortCallKind;
  page?: number;
  vesselType?: string;
}

/** What a provider must implement to be usable. Deliberately tiny. */
export interface PortIntelProvider {
  /** Reporting name, used in provenance. */
  readonly name: string;
  /** Cost of one call in the provider's own unit (credits for Data Docked). */
  readonly creditsPerCall: number;
  /** False when no key is configured — callers then use the static fallback. */
  isConfigured(): boolean;
  /**
   * Fetch one page of port calls.
   *
   * Throws PortIntelError on a provider failure. Never returns `[]` to mean
   * "something went wrong" — an empty list means the port genuinely had no
   * movements of that kind, which is also worth knowing.
   */
  fetchPortCalls(query: PortCallQuery): Promise<PortCallPage>;
}

export interface PortCallPage {
  list: PortCall[];
  total: number;
  pages: number;
  page: number;
}

/** Typed provider failure, so the caller can tell "no key" from "rate limited". */
export class PortIntelError extends Error {
  constructor(
    readonly kind:
      | 'UNAUTHORIZED'
      | 'RATE_LIMITED'
      | 'NOT_FOUND'
      /** Permanent: the provider rejected the parameters. Never retried. */
      | 'BAD_REQUEST'
      | 'BAD_RESPONSE'
      | 'NETWORK'
      | 'BUDGET',
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PortIntelError';
  }
}

/**
 * Congestion from a sample of vessels in port.
 *
 * The rule is deliberately blunt: below MIN_SAMPLE we refuse to produce a
 * number. A congestion figure computed from two ships is noise, and noise with
 * a decimal point is worse than an admission.
 *
 * `avgWaitDays` here is *time in port*, not waiting time at anchor — the port
 * call feed tells us vessels that are in port, not how long each waited on the
 * hook. Naming it "wait" would be the same overclaim as the static table, so the
 * caller-facing field says what it is.
 */
export const MIN_CONGESTION_SAMPLE = 5;

export function congestionFromInPort(
  port: PortRef,
  inPort: PortCall[],
  /**
   * Null = the `expected` query was not made (as opposed to made and empty).
   *
   * A failed inbound query is also passed as null, with `expectedUnavailableReason`
   * in `opts` — the reading keeps the occupancy figure we paid for and says the
   * inbound half is missing instead of claiming it was never asked for.
   */
  expected: PortCall[] | null,
  opts: {
    source: string;
    fetchedAt: Date;
    busyThresholds?: { medium: number; high: number; critical: number };
    /** Set when `expected` was REQUESTED and failed; null means never asked. */
    expectedUnavailableReason?: string;
    /** Set when the in-port sample did not cover every page. */
    sampleTruncatedReason?: string;
  },
): PortCongestion {
  const sampleSize = inPort.length;
  const expectedArrivals = expected === null ? null : expected.length;
  const thresholds = opts.busyThresholds ?? { medium: 8, high: 15, critical: 25 };

  const base = {
    port,
    vesselsInPort: sampleSize,
    expectedArrivals,
    source: opts.source,
    fetchedAt: opts.fetchedAt,
    ...(opts.expectedUnavailableReason ? { expectedUnavailableReason: opts.expectedUnavailableReason } : {}),
    ...(opts.sampleTruncatedReason ? { sampleTruncatedReason: opts.sampleTruncatedReason } : {}),
  };

  if (sampleSize === 0 && (expectedArrivals === 0 || expectedArrivals === null)) {
    return {
      ...base,
      avgWaitDays: null,
      level: 'UNKNOWN',
      sampleSize: 0,
      unknownReason:
        expectedArrivals === null
          ? opts.expectedUnavailableReason
            ? `the provider returned no vessels in port (inbound query failed: ${opts.expectedUnavailableReason})`
            : 'the provider returned no vessels in port (inbound query not requested)'
          : 'the provider returned no vessels in port and none expected',
    };
  }

  // The level is a function of observed occupancy, which we always have. The
  // wait figure needs a sample, and a small one gets no number.
  const level =
    sampleSize >= thresholds.critical
      ? 'CRITICAL'
      : sampleSize >= thresholds.high
        ? 'HIGH'
        : sampleSize >= thresholds.medium
          ? 'MEDIUM'
          : 'LOW';

  if (sampleSize < MIN_CONGESTION_SAMPLE) {
    return {
      ...base,
      avgWaitDays: null,
      level,
      sampleSize,
      unknownReason: `only ${sampleSize} vessel(s) in port — below the ${MIN_CONGESTION_SAMPLE}-vessel minimum for a wait estimate`,
    };
  }

  // Occupancy pressure, expressed in days. This is a proxy and says so: each
  // vessel above the "medium" threshold adds a tenth of a day of implied queue.
  // It is NOT a measured berth wait, and the doc comment on PortCongestion says
  // so; when a provider offers real berth waiting time this function is where it
  // replaces the proxy.
  const pressure = Math.max(0, sampleSize - thresholds.medium) * 0.1;
  const avgWaitDays = Math.round(pressure * 10) / 10;

  return { ...base, avgWaitDays, level, sampleSize };
}
