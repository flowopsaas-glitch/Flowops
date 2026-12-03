/**
 * Where the session credential lives, and what protects it.
 *
 * WHY THIS EXISTS
 * ---------------
 * P0 #13: the access token was written to `localStorage`, so any script on the
 * origin — a compromised dependency, an unescaped sink, a browser extension —
 * could read it. A token in `localStorage` is not "at risk"; it is readable by
 * design. The fix is not to watch harder for XSS, it is to put the credential
 * somewhere JavaScript cannot read at all.
 *
 * This module owns the cookie *shape*: names, flags, paths and lifetimes. It
 * deliberately contains no NestJS request handling, so every rule here is a pure
 * function and can be tested without a server. Cookie-flag regressions are the
 * exact bug this feature exists to prevent and they are invisible to every
 * functional test — you only find out by asserting on the header. So the flags
 * get asserted on the header.
 *
 * THE FLAG CHOICES, AND WHY EACH ONE IS NOT SOMETHING ELSE
 * -------------------------------------------------------
 * `HttpOnly` on both tokens — the whole point. If this is ever missing, the
 * feature silently becomes a no-op that still passes every login test.
 *
 * `Secure` — always on in production; relaxed only for local development, where
 * the app runs on http://localhost and a Secure cookie would never be sent. The
 * relaxation is keyed on NODE_ENV, not on a client-supplied value, so it cannot
 * be talked into relaxing by a request.
 *
 * `SameSite=Lax` on the access cookie, NOT `Strict`. Strict drops the cookie on
 * any top-level navigation into the app from an email or a notification link —
 * "I clicked my link and it logged me out", a bug that is very hard to attribute
 * to its cause. Lax still blocks the case that matters: a cross-site form POST
 * carrying the cookie.
 *
 * `SameSite=Strict` on the refresh cookie, because nothing legitimate ever sends
 * it cross-site, and `Path=/api/v1/auth` so it is not attached to the other ~99%
 * of requests. That path scoping is the reason a proxy log or a misconfigured
 * metric never sees the long-lived credential.
 *
 * THE CSRF COOKIE IS NOT HttpOnly. That is the point of it — see csrf.util.ts.
 */

import type { CookieOptions, Response } from 'express';

/**
 * `off`   — today's behaviour. No cookies are set, no cookie is read.
 * `dual`  — cookies are set AND tokens are still returned in the body.
 * `on`    — cookies only; the body carries no tokens.
 *
 * `dual` is what makes this shippable without a browser to test in: an old
 * client keeps working off the body token, a new client uses the cookie, and a
 * rollback is a config change rather than a deploy.
 */
export type CookieMode = 'off' | 'dual' | 'on';

export const ACCESS_COOKIE = 'flowops_at';
export const REFRESH_COOKIE = 'flowops_rt';
export const OWNER_ACCESS_COOKIE = 'flowops_owner_at';
export const OWNER_REFRESH_COOKIE = 'flowops_owner_rt';
export const CSRF_COOKIE = 'flowops_csrf';

/**
 * The owner's own access token, parked while they are viewing a tenant.
 * HttpOnly, scoped to the owner API, and only ever read by the exit endpoint.
 */
export const IMPERSONATION_BACKUP_COOKIE = 'flowops_owner_backup';
export const CSRF_HEADER = 'x-csrf-token';

/** Everything we may ever set. Logout clears all of them. */
export const ALL_SESSION_COOKIES = [
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  OWNER_ACCESS_COOKIE,
  OWNER_REFRESH_COOKIE,
  IMPERSONATION_BACKUP_COOKIE,
] as const;

const REFRESH_PATH = '/api/v1/auth';
const REFRESH_PATH_OWNER = '/api/v1/auth';

/**
 * Parse `AUTH_COOKIE_MODE`.
 *
 * Anything unrecognised falls back to `off`, never to a cookie mode. A typo in
 * an env file must not switch an authentication mechanism on: `off` is the
 * behaviour every existing deployment already runs and understands.
 */
export function resolveCookieMode(raw: unknown): CookieMode {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'dual') return 'dual';
  if (value === 'on') return 'on';
  return 'off';
}

/** Whether cookies should be set/read at all in this mode. */
export function cookiesEnabled(mode: CookieMode): boolean {
  return mode === 'dual' || mode === 'on';
}

/** Whether the response body should also carry tokens (only `dual`). */
export function bodyTokensEnabled(mode: CookieMode): boolean {
  return mode !== 'on';
}

export interface CookieEnvironment {
  /** True when the cookie must carry the `Secure` flag (i.e. serve over https). */
  secure: boolean;
}

/**
 * Decide whether to set `Secure`.
 *
 * Keyed on NODE_ENV only. `test` and `development` serve over http://localhost,
 * where a Secure cookie is never sent back — which would look exactly like
 * "login works, then every request 401s". Production is always secure; there is
 * no override.
 */
export function cookieEnvironment(nodeEnv: string | undefined): CookieEnvironment {
  const env = String(nodeEnv ?? '').trim().toLowerCase();
  return { secure: env === 'production' || env === 'staging' };
}

/** Flags shared by every session cookie. */
function baseOptions(env: CookieEnvironment, path: string): CookieOptions {
  return {
    httpOnly: true,
    secure: env.secure,
    sameSite: 'lax',
    path,
    // Never `signed`: cookie-parser's signing adds no protection here (the value
    // is already a signed JWT) and would silently reject cookies set by an
    // earlier deployment that used a different secret.
    signed: false,
  };
}

export function accessCookieOptions(env: CookieEnvironment, maxAgeMs: number): CookieOptions {
  return { ...baseOptions(env, '/'), maxAge: maxAgeMs };
}

export function refreshCookieOptions(env: CookieEnvironment, maxAgeMs: number): CookieOptions {
  return {
    ...baseOptions(env, REFRESH_PATH),
    sameSite: 'strict',
    maxAge: maxAgeMs,
  };
}

export function ownerAccessCookieOptions(env: CookieEnvironment, maxAgeMs: number): CookieOptions {
  return { ...baseOptions(env, '/'), maxAge: maxAgeMs };
}

export function ownerRefreshCookieOptions(env: CookieEnvironment, maxAgeMs: number): CookieOptions {
  return {
    ...baseOptions(env, REFRESH_PATH_OWNER),
    sameSite: 'strict',
    maxAge: maxAgeMs,
  };
}

/**
 * The CSRF cookie: readable by JavaScript on purpose.
 *
 * Not a session credential — it proves the caller could read a value this origin
 * set, which a cross-site attacker cannot. Making it httpOnly would break the
 * double-submit check entirely, so the flag here is deliberately the opposite of
 * the session cookies.
 */
export function csrfCookieOptions(env: CookieEnvironment, maxAgeMs: number): CookieOptions {
  return {
    httpOnly: false,
    secure: env.secure,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeMs,
    signed: false,
  };
}

/**
 * Options for clearing a cookie.
 *
 * `path` and `sameSite` must match what was set, or the browser keeps the
 * original: `res.clearCookie(name)` with a different path is a silent no-op and
 * produces a "logout does nothing" bug that only appears in a real browser.
 */
export function clearCookieOptions(env: CookieEnvironment, path: string): CookieOptions {
  return { httpOnly: true, secure: env.secure, sameSite: 'lax', path, signed: false };
}

/** Set (or refresh) the tenant session cookies. */
export function setSessionCookies(
  res: Response,
  env: CookieEnvironment,
  tokens: { accessToken: string; refreshToken?: string | null },
  ttl: { accessMs: number; refreshMs: number },
): void {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, accessCookieOptions(env, ttl.accessMs));
  if (tokens.refreshToken) {
    res.cookie(
      REFRESH_COOKIE,
      tokens.refreshToken,
      refreshCookieOptions(env, ttl.refreshMs),
    );
  }
}

/** Set (or refresh) the platform-owner session cookies. */
export function setOwnerSessionCookies(
  res: Response,
  env: CookieEnvironment,
  tokens: { accessToken: string; refreshToken?: string | null },
  ttl: { accessMs: number; refreshMs: number },
): void {
  res.cookie(
    OWNER_ACCESS_COOKIE,
    tokens.accessToken,
    ownerAccessCookieOptions(env, ttl.accessMs),
  );
  if (tokens.refreshToken) {
    res.cookie(
      OWNER_REFRESH_COOKIE,
      tokens.refreshToken,
      ownerRefreshCookieOptions(env, ttl.refreshMs),
    );
  }
}

/**
 * Remove every session cookie.
 *
 * Called on logout. It must run even when the caller has no valid session: a
 * logout that 401s before clearing cookies leaves the browser holding a refresh
 * cookie it can no longer use, which is confusing the next time the user opens
 * the app.
 */
export function clearSessionCookies(res: Response, env: CookieEnvironment): void {
  res.clearCookie(ACCESS_COOKIE, clearCookieOptions(env, '/'));
  res.clearCookie(OWNER_ACCESS_COOKIE, clearCookieOptions(env, '/'));
  res.clearCookie(REFRESH_COOKIE, {
    ...clearCookieOptions(env, REFRESH_PATH),
    sameSite: 'strict',
  });
  res.clearCookie(OWNER_REFRESH_COOKIE, {
    ...clearCookieOptions(env, REFRESH_PATH_OWNER),
    sameSite: 'strict',
  });
  // The impersonation backup is an owner credential; a logout that left it
  // behind would keep a live token in the browser after the user asked to leave.
  clearImpersonationBackupCookie(res, env);
  res.clearCookie(CSRF_COOKIE, {
    httpOnly: false,
    secure: env.secure,
    sameSite: 'lax',
    path: '/',
    signed: false,
  });
}

/** Options for the owner-session backup taken while impersonating a tenant. */
export function impersonationBackupOptions(env: CookieEnvironment, maxAgeMs: number): CookieOptions {
  return {
    httpOnly: true,
    secure: env.secure,
    // Strict, not Lax: this cookie is only ever read by a same-site POST to
    // /owner/exit-impersonation. Nothing else needs it, and a cookie that
    // restores an owner session should not travel on a cross-site navigation.
    sameSite: 'strict',
    // Scoped to the owner API, so it is not attached to tenant traffic where it
    // has no meaning — that is the same reasoning as the refresh cookie's path.
    path: '/api/v1/owner',
    maxAge: maxAgeMs,
    signed: false,
  };
}

/**
 * Stash the owner's access token in an HttpOnly cookie for the duration of an
 * impersonation.
 *
 * WHY THE SERVER AND NOT THE CLIENT
 * ---------------------------------
 * The old flow kept the owner's token in `localStorage` under
 * `flowops.impersonation`. That is precisely the credential this feature is
 * trying to get out of JavaScript's reach: an owner token sitting in local
 * storage for as long as the operator browses is a worse secret than the one
 * being replaced. Moving the backup into an HttpOnly cookie means a compromised
 * script cannot lift the owner's identity out of an impersonation session.
 *
 * It is a *backup*, not an authorisation: every restore is revalidated
 * server-side (token still valid, owner still active) before a new session is
 * issued, so a stolen or replayed backup cookie is not enough on its own.
 */
export function setImpersonationBackupCookie(
  res: Response,
  env: CookieEnvironment,
  ownerToken: string,
  maxAgeMs: number,
): void {
  res.cookie(IMPERSONATION_BACKUP_COOKIE, ownerToken, impersonationBackupOptions(env, maxAgeMs));
}

/** Remove the impersonation backup. Called on exit, and on logout. */
export function clearImpersonationBackupCookie(res: Response, env: CookieEnvironment): void {
  res.clearCookie(IMPERSONATION_BACKUP_COOKIE, {
    httpOnly: true,
    secure: env.secure,
    sameSite: 'strict',
    path: '/api/v1/owner',
    signed: false,
  });
}

/**
 * Remove only the tenant cookies, leaving the owner ones alone.
 *
 * Used when an owner enters impersonation: the owner session must survive the
 * switch, so a blanket `clearSessionCookies` — which clears the owner cookies
 * too — is wrong here and would log the operator out of their own account the
 * moment they viewed a tenant.
 */
export function clearTenantAccessCookie(res: Response, env: CookieEnvironment): void {
  res.clearCookie(ACCESS_COOKIE, clearCookieOptions(env, '/'));
  res.clearCookie(REFRESH_COOKIE, {
    ...clearCookieOptions(env, REFRESH_PATH),
    sameSite: 'strict',
  });
}
