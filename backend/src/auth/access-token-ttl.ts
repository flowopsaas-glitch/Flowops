/**
 * Access-token lifetime, in one place.
 *
 * WHY THIS EXISTS
 * ---------------
 * The lifetime was written as the literal `'4h'` in three separate `this.jwt.sign`
 * calls in `auth.service.ts`, each with `JWT_EXPIRES_IN` read around it. Three
 * copies of a security parameter is three places to forget, and the cost of
 * forgetting is silent: a token that lives four hours when the design says
 * fifteen minutes is not a bug any test notices — everything still works, it
 * just stays stealable for 16× longer than intended.
 *
 * WHY THE DEFAULT CHANGED 4h → 15m
 * --------------------------------
 * This is the mitigation half of P0 #13. The token is stored where JavaScript
 * can read it (`frontend/src/lib/session.ts`), so any script on the origin can
 * take it. Removing it from JS reach is the fix and it is a larger change; this
 * caps how long a stolen token is useful *today*, without touching the storage
 * model.
 *
 * A shorter access token is only safe because the client refreshes ahead of
 * expiry (`frontend/src/lib/tokenLifecycle.ts`). Shipping the shorter lifetime
 * without proactive refresh would have traded a security win for a 401 every
 * fifteen minutes on every active session.
 *
 * 15 minutes is the value the design settled on: long enough that a tab left
 * alone for a coffee break keeps working off a single refresh, short enough that
 * a stolen token has little value by the time an attacker can use it. The
 * refresh token — 7 days, rotated on every use, `httpOnly` once the cookie work
 * lands — carries the long-lived session instead.
 *
 * `JWT_EXPIRES_IN` still overrides it, so a deployment can tune without a code
 * change. The override is validated rather than trusted blindly: a value the
 * `jsonwebtoken` library rejects would otherwise fail at the first login, in
 * production, rather than at startup.
 */

/** 15 minutes, as accepted by `jsonwebtoken`'s `expiresIn`. */
export const DEFAULT_ACCESS_TOKEN_TTL = '15m';

/**
 * Assigned to the `expiresIn` option. `jsonwebtoken` types want a narrow
 * `${number}m`-style literal, which a runtime string cannot satisfy, so the cast
 * lives here instead of at each call site.
 */
export type AccessTokenTtl = `${number}${'s' | 'm' | 'h' | 'd'}` | number;

/**
 * Read and validate the configured lifetime.
 *
 * Accepts what `jsonwebtoken` accepts: a number of seconds, or a string with a
 * unit (`900`, `900s`, `15m`, `1h`, `7d`). Anything else falls back to the
 * default WITH A WARNING rather than throwing — a typo in an environment
 * variable must not take authentication down, but it must not silently become
 * "no expiry" either.
 */
export function resolveAccessTokenTtl(
  configured: string | undefined,
  warn: (message: string) => void = () => {},
): AccessTokenTtl {
  if (configured === undefined || configured === null || configured === '') {
    return DEFAULT_ACCESS_TOKEN_TTL;
  }
  const trimmed = String(configured).trim();

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (seconds > 0) return seconds;
    warn(`JWT_EXPIRES_IN="${trimmed}" is not a positive duration; using ${DEFAULT_ACCESS_TOKEN_TTL}`);
    return DEFAULT_ACCESS_TOKEN_TTL;
  }

  if (/^\d+(ms|s|m|h|d|w|y)$/.test(trimmed)) {
    // Zero is accepted by the regex but means "expired on issue".
    if (/^0/.test(trimmed)) {
      warn(`JWT_EXPIRES_IN="${trimmed}" is a zero duration; using ${DEFAULT_ACCESS_TOKEN_TTL}`);
      return DEFAULT_ACCESS_TOKEN_TTL;
    }
    return trimmed as AccessTokenTtl;
  }

  warn(`JWT_EXPIRES_IN="${trimmed}" is not a valid duration; using ${DEFAULT_ACCESS_TOKEN_TTL}`);
  return DEFAULT_ACCESS_TOKEN_TTL;
}

/**
 * The same lifetime, in milliseconds.
 *
 * WHY THIS EXISTS
 * ---------------
 * Cookies need a `maxAge` in milliseconds; `jsonwebtoken` wants an `expiresIn`
 * string. The first version of the controller hand-rolled the conversion
 * (`endsWith('m') ? ×60_000 : endsWith('h') ? …`) with a silent 15-minute
 * fallback. That fallback is the problem: a deployment setting `JWT_EXPIRES_IN=2d`
 * would get a cookie that expires in 15 minutes while the token lived two days —
 * the browser stops sending a credential the server still accepts, and the
 * symptom (random 401s) points nowhere near the config.
 *
 * One conversion, exhaustive over the units `jsonwebtoken` accepts, and it
 * returns `null` rather than a guess when it cannot be sure. A caller that gets
 * `null` must decide explicitly; nothing silently becomes 15 minutes.
 */
const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
};

export function accessTokenTtlMs(ttl: AccessTokenTtl | string): number | null {
  if (typeof ttl === 'number') {
    // `jsonwebtoken` treats a bare number as SECONDS.
    return ttl > 0 ? ttl * 1_000 : null;
  }
  const trimmed = String(ttl ?? '').trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? seconds * 1_000 : null;
  }
  const match = /^(\d+)(ms|s|m|h|d|w|y)$/.exec(trimmed);
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = UNIT_MS[match[2]];
  return unit ? amount * unit : null;
}
