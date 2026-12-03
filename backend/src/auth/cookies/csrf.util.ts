/**
 * CSRF protection for cookie-authenticated requests.
 *
 * WHY THIS IS NEEDED AT ALL, GIVEN `SameSite=Lax`
 * -----------------------------------------------
 * `SameSite=Lax` blocks a cross-site `POST` from a plain HTML form, and that is
 * most of the attack. It is not all of it:
 *
 *  - older browsers and some in-app webviews ignore SameSite entirely;
 *  - a sibling subdomain (`evil.flowop.work` next to `app.flowop.work`) is
 *    *same-site*, so Lax does not stop it;
 *  - a misconfiguration that relaxes the attribute is silent.
 *
 * The double-submit pattern costs one cookie and one header comparison, is
 * stateless, and does not depend on the session being valid. It is a second lock
 * on the same door, and this feature changes the door's shape — that is the time
 * to have two locks.
 *
 * WHY COMPARING COOKIE TO HEADER PROVES ANYTHING
 * ----------------------------------------------
 * A cross-site attacker can make the browser *send* the cookie, but cannot read
 * it. Setting a custom header to the cookie's value requires having read the
 * cookie, which requires being on this origin. So header == cookie means the
 * request came from code that could read this origin's cookies.
 *
 * WHY A DEDICATED CSRF COOKIE AND NOT A SESSION-DERIVED TOKEN
 * ----------------------------------------------------------
 * The session cookie is `httpOnly`; JavaScript cannot read it, so it could not
 * echo it in a header. The CSRF value has to be separate *and* readable. That
 * is why it is the one cookie here without `HttpOnly` — the opposite of the
 * session cookies, on purpose.
 *
 * CONSTANT-TIME COMPARISON
 * -----------------------
 * Not because a timing oracle on a CSRF token is a realistic attack, but because
 * a non-constant comparison is the kind of thing that gets copied into the next
 * module where it does matter. `timingSafeEqual` also throws on unequal lengths,
 * which is handled explicitly rather than by luck.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { CSRF_COOKIE, CSRF_HEADER, type CookieEnvironment, csrfCookieOptions } from './auth-cookie.policy';
import type { Request, Response } from 'express';

/** How long a CSRF value stays valid. Matches the refresh cookie's reach. */
export const CSRF_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Methods that can change state. Everything else is exempt. */
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Paths exempt from the CSRF check.
 *
 * `auth/login`, `auth/register` and the password-reset endpoints are unauthenticated
 * **and** they run before the caller has a session cookie, so there is nothing
 * to protect and requiring a token would make the first login impossible.
 *
 * `/api/v1/webhooks/` and the payment webhook paths are exempt for a different
 * reason: they are server-to-server calls authenticated by an HMAC signature
 * over the body, with no browser and no cookie involved. They never send a
 * session cookie, so a CSRF token cannot be required of them.
 */
const EXEMPT_PATHS = [
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/auth/owner-login',
  '/api/v1/auth/driver-login',
  '/api/v1/auth/driver-portal/login',
  '/api/v1/auth/forgot-password',
  '/api/v1/auth/reset-password',
  '/api/v1/auth/verify-email',
  '/api/v1/auth/refresh',
  '/api/v1/auth/owner-refresh',
];

function isExempt(path: string): boolean {
  const normalized = path.replace(/\/+$/, '');
  return EXEMPT_PATHS.some((exempt) => normalized === exempt);
}

/** A fresh CSRF value. 32 bytes of CSPRNG, hex — no structure to guess. */
export function generateCsrfToken(): string {
  return randomBytes(32).toString('hex');
}

/**
 * Constant-time equality that handles differing lengths without throwing.
 *
 * `timingSafeEqual` throws when the buffers differ in length, so comparing a
 * short attacker-supplied header against a long cookie would 500 rather than
 * reject. Compare lengths first, then the contents.
 */
export function safeCompare(a: string, b: string): boolean {
  const bufferA = Buffer.from(String(a ?? ''), 'utf8');
  const bufferB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufferA.length !== bufferB.length) return false;
  if (bufferA.length === 0) return false;
  return timingSafeEqual(bufferA, bufferB);
}

export type CsrfVerdict =
  | { ok: true }
  | { ok: false; reason: 'missing_cookie' | 'missing_header' | 'mismatch' };

/**
 * Decide whether a state-changing request may proceed.
 *
 * Order matters for the message the caller gets back, not for the outcome: every
 * failure is a rejection. The reason is returned rather than thrown so the guard
 * can log it without leaking which half was missing to a remote caller.
 */
export function verifyCsrf(req: Pick<Request, 'method' | 'path' | 'headers' | 'cookies'>): CsrfVerdict {
  const method = String(req.method ?? '').toUpperCase();
  if (!UNSAFE_METHODS.has(method)) return { ok: true };
  if (isExempt(String(req.path ?? ''))) return { ok: true };

  const cookieValue = (req.cookies ?? {})[CSRF_COOKIE];
  const headerValue = req.headers?.[CSRF_HEADER];

  if (!cookieValue) return { ok: false, reason: 'missing_cookie' };
  if (Array.isArray(headerValue) ? headerValue.length === 0 : !headerValue) {
    return { ok: false, reason: 'missing_header' };
  }

  const header = Array.isArray(headerValue) ? headerValue[0] : String(headerValue);
  if (!safeCompare(header, String(cookieValue))) return { ok: false, reason: 'mismatch' };
  return { ok: true };
}

/**
 * Ensure the response carries a CSRF cookie, returning the value.
 *
 * Called on login and refresh so a client that has just started a session has
 * something to echo. Reuses an existing value when one is present — rotating it
 * on every request would race with a second tab mid-flight.
 */
export function ensureCsrfCookie(
  req: Pick<Request, 'cookies'>,
  res: Response,
  env: CookieEnvironment,
): string {
  const existing = (req.cookies ?? {})[CSRF_COOKIE];
  const reusable = typeof existing === 'string' && existing.length >= 32;

  if (reusable) {
    // Reuse in place, sliding the expiry. Rotating on every response would race
    // two tabs: tab A rotates the value while tab B's in-flight POST still
    // carries the old one, and B gets a 403 for doing nothing wrong. Login calls
    // `rotateCsrfCookie` explicitly, so a new session still gets a new value.
    res.cookie(CSRF_COOKIE, existing, csrfCookieOptions(env, CSRF_TTL_MS));
    return existing;
  }

  const value = generateCsrfToken();
  res.cookie(CSRF_COOKIE, value, csrfCookieOptions(env, CSRF_TTL_MS));
  return value;
}

/**
 * Should this value be replaced?
 *
 * A CSRF token carries no timestamp, so its age is unknowable from the value
 * alone. Rather than invent a heuristic that *looks* like rotation while
 * rotating on nothing, this rotates only where it is unambiguous: a new session.
 * `rotateCsrfCookie` is called on login, so each sign-in gets a fresh value, and
 * a value is never reused across two different sessions in the same browser.
 *
 * Rotation-per-time-interval was considered and rejected: it needs shared state
 * or a token format change, and it races any second tab mid-request. For a
 * double-submit token the risk it mitigates — an attacker who has already read
 * the cookie — is far smaller than the risk it adds.
 */
export function csrfNeedsRotation(): boolean {
  // Always false here: rotation happens on login via `rotateCsrfCookie`, never
  // implicitly on an ordinary response.
  return false;
}

/** Force a new CSRF value. Called on login, so sessions never share one. */
export function rotateCsrfCookie(res: Response, env: CookieEnvironment): string {
  const value = generateCsrfToken();
  res.cookie(CSRF_COOKIE, value, csrfCookieOptions(env, CSRF_TTL_MS));
  return value;
}