import { FLOWOPS_API_URL } from '../lib/env';
import { unwrapApiPayload } from '../lib/apiEnvelope';

/**
 * Client for the public freight tools.
 *
 * Deliberately NOT the shared axios client. That one attaches a bearer token,
 * refreshes it, and on a 401 clears the session and redirects to login — all
 * correct for a signed-in tenant and all wrong here: these endpoints are
 * unauthenticated by design, and a prospect with no account must not be
 * bounced to a login screen for using a calculator.
 *
 * Plain fetch, no interceptors, no credentials.
 */

export type HsCodeResult = {
  code: string;
  description: string;
  indicativeRatePct: number;
  category: string;
  note?: string;
};

export type DutyLineResult = {
  description?: string;
  hsCode?: string;
  quantity?: number;
  customsValue: number;
  dutyRatePct: number;
  duty: number;
  atv: number;
  vat: number;
  totalPayable: number;
};

export type DutyEstimate = {
  currency: 'ZAR';
  vatRatePct: number;
  upliftmentPct: number;
  lines: DutyLineResult[];
  totals: {
    customsValue: number;
    duty: number;
    atv: number;
    vat: number;
    totalPayable: number;
  };
  disclaimer: string;
};

export type Rates = {
  currency: string;
  vatRatePct: number;
  upliftmentPct: number;
  disclaimer: string;
};

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${FLOWOPS_API_URL}${path}`, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return res.json() as Promise<T>;
}

/**
 * Never hand the UI something that is not an array.
 *
 * A public marketing page crashed in production with
 * "Cannot read properties of undefined (reading 'reduce')" because the response
 * envelope was trusted: the page called `results.reduce(...)` and the API
 * replied without a `results` key. A page that white-screens is worse than one
 * that says "nothing found" — a prospect with no account has no way to tell a
 * bug from an empty catalogue, and nothing to do about either.
 *
 * An older API answering this path with a bare array is also accepted, because
 * that is precisely the skew that produced the crash.
 */
function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * Rows the page can actually render.
 *
 * `asArray` protects the container; a JSON body can still carry `null` or a
 * primitive inside it (`{"results":[null]}`), and `null.category` throws in the
 * exact place that used to throw. Dropping unusable rows shows the rest of the
 * catalogue instead of a white screen.
 */
function asRows<T>(value: unknown): T[] {
  return asArray<T>(value).filter(
    (row) => typeof row === 'object' && row !== null,
  );
}

/**
 * A number, or the fallback.
 *
 * `?? 0` would pass a string through into something declared `number`, and a
 * formatter handed `"1000"` renders R0.00 — a wrong figure presented as a
 * computed one.
 */
function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export async function searchHsCodes(
  q: string,
  limit = 25,
): Promise<{ results: HsCodeResult[]; disclaimer: string }> {
  const body = unwrapApiPayload<unknown>(
    await getJson<unknown>(
      `/public/tools/hs-codes?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),
  );
  if (Array.isArray(body)) {
    return { results: asRows<HsCodeResult>(body), disclaimer: '' };
  }
  const envelope = (body ?? {}) as { results?: unknown; disclaimer?: unknown };
  return {
    results: asRows<HsCodeResult>(envelope.results),
    disclaimer: typeof envelope.disclaimer === 'string' ? envelope.disclaimer : '',
  };
}

export async function fetchRates(): Promise<Rates> {
  const body = unwrapApiPayload<Partial<Rates> | null>(
    await getJson<unknown>('/public/tools/rates'),
  );
  return {
    currency: typeof body?.currency === 'string' ? body.currency : 'ZAR',
    vatRatePct: asNumber(body?.vatRatePct, 15),
    upliftmentPct: asNumber(body?.upliftmentPct, 0),
    disclaimer: typeof body?.disclaimer === 'string' ? body.disclaimer : '',
  };
}

export function estimateImportDuty(
  lines: { customsValue: number; dutyRatePct: number; description?: string; hsCode?: string; quantity?: number }[],
) {
  return fetch(`${FLOWOPS_API_URL}/public/tools/import-duty`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ lines }),
  }).then(async (res) => {
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    const body = unwrapApiPayload<Partial<DutyEstimate> | null>(await res.json());
    const dutyLines = asRows<DutyLineResult>(body?.lines);
    return {
      currency: 'ZAR' as const,
      vatRatePct: asNumber(body?.vatRatePct, 15),
      upliftmentPct: asNumber(body?.upliftmentPct, 0),
      lines: dutyLines,
      totals: {
        customsValue: asNumber(body?.totals?.customsValue, 0),
        duty: asNumber(body?.totals?.duty, 0),
        atv: asNumber(body?.totals?.atv, 0),
        vat: asNumber(body?.totals?.vat, 0),
        totalPayable: asNumber(body?.totals?.totalPayable, 0),
      },
      disclaimer: typeof body?.disclaimer === 'string' ? body.disclaimer : '',
    };
  });
}
