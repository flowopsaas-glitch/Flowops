import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  PortCall,
  PortCallKind,
  PortCallPage,
  PortCallQuery,
  PortIntelError,
  PortIntelProvider,
} from './port-intel.port';

/**
 * Data Docked — the port-call endpoint, and nothing else.
 *
 * Contract, taken from https://docs.datadocked.com/api-reference/port/port-calls-by-port
 * (read, not guessed — the shape of a vendor response is exactly the kind of
 * detail this codebase has invented before and regretted):
 *
 *   GET https://datadocked.com/api/vessels_operations/port-calls-by-port
 *     ?port_call=<UN/LOCODE>&search_type=<arrival|departure|expected|in_port>
 *     &page=<n>&vessel_type=<optional>
 *   header: x-api-key
 *
 *   { "total": n, "pages": n, "page": n,
 *     "list": [ { mmsi, name, imo, shipType, year, country, a2, gt, dw, sa,
 *                 length, beam, etaUtc, destination } ] }
 *
 * Every value in `list` is a string or null — including the numbers. The parser
 * below assumes nothing else: a numeric field that is "" or "n/a" becomes null,
 * never NaN and never 0.
 *
 * COST: 50 credits per call. That is the most expensive endpoint they sell, and
 * it is why every caller goes through the cache in PortIntelService rather than
 * calling this directly. A 6,000-credit plan (€80/mo) is 120 port queries —
 * about three days of six-hourly polling across five ports — which is exactly
 * the size of TRACKED_PORTS, and why it is five and not thirty (see
 * port-intel.port.ts). At thirty ports the same 6,000 credits would be spent in
 * under two full sweeps. Polling the same port on a page load would burn a
 * month of budget in an afternoon.
 */
@Injectable()
export class DataDockedProvider implements PortIntelProvider {
  readonly name = 'datadocked';
  readonly creditsPerCall = 50;

  private readonly logger = new Logger(DataDockedProvider.name);
  private readonly baseUrl: string;
  private readonly apiKey: string | null;
  private readonly timeoutMs: number;

  /**
   * Override for the runtime's `fetch`. A seam, not configuration: it exists so a
   * test (or an embedding host) can supply undici without patching a global.
   */
  fetchImpl: typeof fetch | undefined;

  constructor(private readonly config: ConfigService) {
    this.baseUrl = (
      this.config.get<string>('DATADOCKED_BASE_URL') || 'https://datadocked.com/api/vessels_operations'
    ).replace(/\/+$/, '');
    this.apiKey = (this.config.get<string>('DATADOCKED_API_KEY') || '').trim() || null;
    const timeout = Number(this.config.get<string>('DATADOCKED_TIMEOUT_MS') ?? 8000);
    this.timeoutMs = Number.isFinite(timeout) && timeout > 0 ? timeout : 8000;

    if (!this.apiKey) {
      // Same posture as AISSTREAM: absent key is a silent no-op, not a crash.
      // The platform runs normally and the static fallback is used, labelled.
      this.logger.warn('DATADOCKED_API_KEY not set — port intelligence uses the static fallback table.');
    }
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async fetchPortCalls(query: PortCallQuery): Promise<PortCallPage> {
    if (!this.apiKey) {
      throw new PortIntelError('UNAUTHORIZED', 'DATADOCKED_API_KEY is not set');
    }

    const params = new URLSearchParams({
      port_call: query.port.code,
      search_type: query.kind,
      page: String(query.page ?? 1),
    });
    if (query.vesselType) params.set('vessel_type', query.vesselType);

    const url = `${this.baseUrl}/port-calls-by-port?${params.toString()}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);

    let res: Response;
    try {
      // `fetch` is resolved at call time from the runtime, not captured at import
      // time: the API image is node:20-alpine, where the global is not stable, and
      // silently becoming `undefined` would throw a TypeError that this catch
      // would report as NETWORK — "the provider is down" when the truth is "our
      // runtime has no fetch".
      //
      // `this.fetchImpl` is a real seam (a test can assign it, and an embedding
      // host can set it before the module initialises). It used to read a
      // `DATADOCKED_FETCH` config key here, which no environment can express: it
      // is only reachable as a Nest provider override. The error message told an
      // operator to set an env var that nothing reads — a false affordance at the
      // worst possible moment, since the only people who see this message are the
      // ones already looking at a broken deployment.
      const doFetch = this.fetchImpl ?? (globalThis as { fetch?: typeof fetch }).fetch;
      if (typeof doFetch !== 'function') {
        throw new PortIntelError(
          'NETWORK',
          'no fetch implementation available on this runtime — the API requires Node 18+ or a fetch impl injected via DataDockedProvider.fetchImpl',
        );
      }
      res = await doFetch(url, {
        headers: { accept: 'application/json', 'x-api-key': this.apiKey },
        signal: ctrl.signal,
      });
    } catch (err) {
      if (err instanceof PortIntelError) throw err;
      // A transport failure is NETWORK, not an empty port. The distinction is
      // the whole point of the typed error: the caller must be able to tell
      // "we could not ask" from "the answer was none".
      const reason = (err as Error)?.name === 'AbortError' ? `timed out after ${this.timeoutMs}ms` : String((err as Error)?.message ?? err);
      throw new PortIntelError('NETWORK', `port-calls-by-port ${query.port.code}/${query.kind}: ${reason}`);
    } finally {
      clearTimeout(timer);
    }

    const bodyText = await res.text().catch(() => '');

    if (res.status === 401 || res.status === 403) {
      throw new PortIntelError('UNAUTHORIZED', `provider rejected the key (HTTP ${res.status})`, res.status);
    }
    if (res.status === 429) {
      throw new PortIntelError('RATE_LIMITED', 'provider rate limit hit (HTTP 429)', 429);
    }
    if (res.status === 400) {
      // The provider uses 400 for a bad port code or search_type — a permanent
      // error, not a transient one. It must not look like a flaky response:
      // retrying it just spends credits to fail again. The body usually names
      // the offending field, so it goes into the message.
      throw new PortIntelError(
        'BAD_REQUEST',
        `provider rejected the request for ${query.port.code}/${query.kind}: ${bodyText.slice(0, 200)}`,
        400,
      );
    }
    if (res.status === 404) {
      throw new PortIntelError('NOT_FOUND', `port ${query.port.code} not recognised by the provider`, 404);
    }
    if (!res.ok) {
      throw new PortIntelError('BAD_RESPONSE', `provider returned HTTP ${res.status}`, res.status);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      throw new PortIntelError('BAD_RESPONSE', 'provider response was not JSON');
    }

    return parsePortCallPage(payload, query.kind, query.port.code);
  }
}

/**
 * Parse a port-calls payload into normalised records.
 *
 * Exported so the tests can feed it the exact strings that break lazy parsers:
 * numeric fields as "", "n/a", "1,234"; `list` absent or the wrong type; a 200
 * body carrying an `error` object. Every one of those has to end in a typed
 * failure or a null field — never a NaN that propagates into a KPI.
 */
export function parsePortCallPage(payload: unknown, kind: PortCallKind, portCode: string): PortCallPage {
  if (!payload || typeof payload !== 'object') {
    throw new PortIntelError('BAD_RESPONSE', `port-calls-by-port ${portCode}: body was not an object`);
  }
  const obj = payload as Record<string, unknown>;

  // A 200 with an error envelope is a real provider behaviour. Treat it as one.
  if (typeof obj.error === 'string' && obj.error.length > 0) {
    throw new PortIntelError('BAD_RESPONSE', `port-calls-by-port ${portCode}: ${obj.error}: ${String(obj.message ?? '')}`);
  }

  if (!Array.isArray(obj.list)) {
    throw new PortIntelError('BAD_RESPONSE', `port-calls-by-port ${portCode}: "list" was not an array`);
  }

  return {
    list: obj.list.map((raw) => normaliseCall(raw, kind)),
    total: toInt(obj.total) ?? obj.list.length,
    pages: toInt(obj.pages) ?? 1,
    page: toInt(obj.page) ?? 1,
  };
}

function normaliseCall(raw: unknown, kind: PortCallKind): PortCall {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const imo = toText(r.imo);
  const mmsi = toText(r.mmsi);
  return {
    // IMO before MMSI: IMO is stable across a vessel's life, MMSI changes with
    // the flag. Null when neither exists rather than a fabricated key.
    vesselKey: imo ?? mmsi ?? null,
    name: toText(r.name),
    imo,
    mmsi,
    shipType: toText(r.shipType),
    lengthM: toNumber(r.length),
    beamM: toNumber(r.beam),
    grossTonnage: toNumber(r.gt),
    deadweight: toNumber(r.dw),
    etaUtc: toDate(r.etaUtc),
    destination: toText(r.destination),
    kind,
  };
}

/** Trimmed non-empty string, or null. "" is absent, not a value. */
function toText(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * Number or null. Rejects NaN/Infinity and the strings providers really send:
 * "", "n/a", "N/A", "-", "1,234".
 */
export function toNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/,/g, '');
  if (cleaned.length === 0) return null;
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function toInt(value: unknown): number | null {
  const n = toNumber(value);
  if (n === null) return null;
  return Number.isInteger(n) ? n : Math.trunc(n);
}

/** Date or null — an unparseable ETA is absent, never `new Date()` (i.e. now). */
export function toDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const text = toText(value);
  if (!text) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
