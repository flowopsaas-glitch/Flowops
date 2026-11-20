/**
 * The API's response envelope, in one place.
 *
 * `backend/src/common/interceptors/transform.interceptor.ts` is installed
 * globally in `main.ts`, so no controller's return value is ever the HTTP body.
 * Every successful response is:
 *
 *   { "data": <payload>, "statusCode": 200, "message": "success" }
 *
 * `frontend/src/api/client.ts` unwraps it for axios callers — which is ~200
 * call sites that never see the wrapper and never think about it. The callers
 * that use plain `fetch` (public pages, the customer portal, the owner console)
 * have to unwrap it themselves, and several did not. On 2026-11-20 that meant,
 * in production:
 *
 *   - `app.flowop.work/tools/landed-cost` rendered nothing after "Calculate"
 *     (`body.lines` was on `body.data`),
 *   - `app.flowop.work/tools/hs-codes` answered "Nothing matched" for its own
 *     catalogue (`body.results` was on `body.data`),
 *   - the customer portal showed no brand name, no colour, no shipments and no
 *     invoices (`body.waybills`, `body.invoices`, `body.name` were all on
 *     `body.data`).
 *
 * Every one of those looked fine to a unit test that fed it a bare body, and to
 * a deploy check that only asserted a 2xx.
 *
 * Detection is by the envelope SIGNATURE (`statusCode` and `message` alongside
 * `data`), not by the presence of a `data` key: a payload may legitimately have
 * its own `data` field, and unwrapping that would delete the thing the caller
 * asked for. A bare body is returned untouched, so an older gateway, a
 * different proxy, or a future change that stops wrapping all still work.
 */
export function unwrapApiPayload<T>(body: unknown): T | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return (body ?? null) as T | null;
  }

  const record = body as Record<string, unknown>;
  const looksLikeEnvelope = 'statusCode' in record && 'message' in record;

  return (looksLikeEnvelope ? ((record.data ?? null) as T | null) : (body as T));
}
