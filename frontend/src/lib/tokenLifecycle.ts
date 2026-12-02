/**
 * Token lifetime arithmetic — when to refresh, and whether an error is worth
 * giving up a session over.
 *
 * WHY THIS EXISTS
 * ---------------
 * The access token used to live for four hours and the client refreshed it
 * reactively: wait for a 401, then refresh and replay. That is fine at four
 * hours — a user sees the replay once or twice a day, if ever. Reduce the
 * lifetime to fifteen minutes (which is the point of P0 #13: a stolen token is
 * useless sooner) and the same logic produces a 401-then-refresh round trip
 * every fifteen minutes for every active user. Sixteen times the traffic on the
 * auth path, and a visible stall on whichever request happens to be in flight
 * when the token dies.
 *
 * So shortening the lifetime REQUIRES proactive refresh. The two changes are
 * not independent, and shipping the first without the second would have been a
 * performance and UX regression dressed up as a security fix.
 *
 * WHY THE SKEW IS 60 SECONDS
 * --------------------------
 * Refresh before the token is actually dead, not after. A request that leaves
 * at T-2s arrives at T+1s and fails. Sixty seconds covers clock skew between
 * the browser and the server (browsers drift; phones that have been asleep
 * drift more) plus one round trip on a bad connection.
 *
 * Too large a skew is also a bug: a 5-minute skew on a 15-minute token means
 * you refresh every 10 minutes instead of every 15, and on a 1-minute token it
 * would mean refreshing constantly. The skew is a fraction of the shortest
 * lifetime we intend to support, and `refreshDelayMs` clamps to a floor so a
 * short token cannot produce a tight refresh loop.
 */

/** Refresh this long before the token expires. */
export const REFRESH_SKEW_MS = 60_000;

/**
 * Never schedule a refresh sooner than this.
 *
 * Without a floor, a token that is already inside the skew window gives
 * `expiresAt - now - skew <= 0`, which schedules a `setTimeout(..., 0)` — a
 * refresh loop that fires continuously and hammers the auth endpoint. That is
 * a self-inflicted denial of service triggered by ordinary clock drift.
 */
export const MIN_REFRESH_DELAY_MS = 5_000;

/**
 * Expiry beyond this is a corrupt payload, not a session duration.
 *
 * Access tokens are measured in minutes; refresh tokens are the long-lived
 * credential and are not decoded here. 30 days is far past any plausible access
 * token and far short of the values a garbled base64 payload produces.
 */
export const MAX_TOKEN_LIFETIME_MS = 30 * 24 * 60 * 60_000;

/**
 * HTTP statuses that mean "the connection is unwell", not "you are logged out".
 *
 * A refresh that fails with one of these must NOT destroy the session. Before
 * this distinction existed, `catch { clearAuth() }` treated a dropped signal on
 * a moving truck exactly like a revoked token: the user was logged out and had
 * to type their password again on a bad connection.
 */
export const TRANSIENT_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Is this failure worth destroying the session over?
 *
 * Deliberately conservative: we end the session only when the server has told
 * us the credential is bad. Anything ambiguous — no response, a timeout, a
 * gateway hiccup — is retried or left alone. A user who stays "logged in" for
 * an extra minute on a flaky connection is a far smaller problem than a user
 * who is thrown out mid-form.
 */
export function isFatalAuthFailure(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  // No status at all: network error, timeout, DNS. Not a verdict on the token.
  if (typeof status !== 'number') return false;
  if (TRANSIENT_STATUSES.has(status)) return false;
  // 401 (token rejected) and 403 (token valid but not permitted) are verdicts.
  return status === 401 || status === 403;
}

/** Decoded payload of a JWT, or null if it cannot be read. */
export function decodeJwtPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    // atob returns a binary string; JWT payloads are base64url of UTF-8, and
    // non-ASCII claims (a name, an Afrikaans company) would otherwise corrupt.
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const json = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * `exp` from a token, in epoch milliseconds — or null.
 *
 * Null is a real answer, not an error: an opaque token, a garbled one, or a
 * payload without `exp` all mean "we cannot schedule a refresh from this", and
 * callers must fall back to reactive refresh rather than guessing.
 */
export function tokenExpiryMs(token: string | null | undefined): number | null {
  const payload = decodeJwtPayload(token);
  const exp = payload?.exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return null;
  return exp * 1000;
}

/**
 * How long to wait before refreshing, in milliseconds.
 *
 * `null` means "do not schedule" — the caller should rely on the 401 path. That
 * covers an unreadable token and a token already far past expiry (where a
 * scheduled refresh is pointless because the next request will fail first).
 */
export function refreshDelayMs(
  token: string | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  const expiresAt = tokenExpiryMs(token);
  if (expiresAt === null) return null;
  const remaining = expiresAt - nowMs;

  // An absurd expiry (400 days) is a garbled payload, not a long-lived token:
  // scheduling from it would arm a timer for next year and silently disable
  // proactive refresh in the meantime. This is the only upper cutoff.
  //
  // It deliberately does NOT cap at 24h. An earlier version did, and a test then
  // showed that a 30-hour token — a plausible impersonation or differently
  // configured deployment — returned null and armed nothing, falling back to
  // exactly the reactive refresh this whole module exists to avoid. A long
  // token is a reason to schedule a LATER refresh, not to refuse to schedule.
  if (remaining > MAX_TOKEN_LIFETIME_MS) return null;

  // Already expired by more than the skew: the next request fails first, so a
  // scheduled refresh adds nothing. Let the 401 path handle it.
  if (remaining < -REFRESH_SKEW_MS) return null;

  return Math.max(MIN_REFRESH_DELAY_MS, remaining - REFRESH_SKEW_MS);
}
