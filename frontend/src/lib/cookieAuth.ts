/**
 * Client half of the httpOnly cookie migration (P0 #13).
 *
 * WHAT CHANGES ON THIS SIDE
 * ------------------------
 * The access token used to live in `localStorage`, where any script on the origin
 * could read it. It now arrives as an `HttpOnly` cookie the browser attaches
 * automatically. That removes the theft path, but it also removes something the
 * app relied on: **JavaScript can no longer see the token, so it can no longer
 * know whether it is logged in.**
 *
 * That is the failure mode this module exists to prevent — the cookie migration
 * that "works" but renders a login page over an authenticated session, because
 * nothing in storage says `isLoggedIn`.
 *
 * THREE THINGS REPLACE THE OLD LOCALSTORAGE CHECK
 *
 *  1. **`/auth/me` is the authority.** On boot, if the app has reason to think a
 *     session might exist, ask the server. `user !== null` is the answer.
 *  2. **A persisted "hint"** (`flowops.auth_hint`) says a cookie *may* exist, so
 *     the app knows to ask rather than rendering a login screen first. The hint
 *     is a boolean, contains no credential, and is deliberately wrong-tolerant:
 *     a stale hint costs one 401, a missing hint costs a flash of the login page.
 *  3. **`flowops_csrf` is readable on purpose** — it is not a credential, and the
 *     client has to echo it. See `csrfHeader()`.
 *
 * WHY A HINT RATHER THAN ALWAYS CALLING /auth/me ON BOOT
 * -----------------------------------------------------
 * Always calling it turns every cold load — including for signed-out visitors
 * hitting the marketing page — into a request that 401s. The hint keeps the
 * signed-out path free while still never *trusting* the hint for authorisation:
 * it only decides whether to ask.
 *
 * MODE DETECTION
 * --------------
 * The client does not read `AUTH_COOKIE_MODE`; it infers from what a response
 * contained. A body with no `access_token` means cookie-only (`on`) and the token
 * must not be stored even if one appears later by mistake. A body *with* one
 * means `dual` (or `off`), and the existing bearer path keeps working. Inferring
 * from the response rather than from config means the client cannot get out of
 * step with the server.
 */

/** Non-secret flag: "a cookie session may exist". Never an authority. */
export const AUTH_HINT_KEY = "flowops.auth_hint";

/** The CSRF cookie is readable by JavaScript on purpose. */
export const CSRF_COOKIE = "flowops_csrf";
export const CSRF_HEADER = "X-CSRF-Token";

/**
 * Was this login response cookie-only?
 *
 * `true` means the server did not put a token in the body, so the client must
 * not hold one. Inferring this from the response — rather than from a build-time
 * flag — means a deployment that flips `AUTH_COOKIE_MODE` does not require a
 * frontend rebuild to stay correct.
 */
export function isCookieOnlyResponse(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const record = body as Record<string, unknown>;
  const hasAccess =
    typeof record.access_token === "string" ||
    typeof record.accessToken === "string" ||
    typeof record.token === "string";
  // A response that explicitly carries a CSRF token and no access token is the
  // cookie-only shape the server produces in `on` mode.
  const hasCsrf = typeof record.csrf_token === "string";
  return !hasAccess && hasCsrf;
}

/**
 * Did the server set session cookies on this response?
 *
 * WHY THIS EXISTS, AND WHY IT IS THE MOST IMPORTANT FUNCTION IN THIS FILE
 * ---------------------------------------------------------------------
 * The server enables cookies when `AUTH_COOKIE_MODE` is `dual` OR `on`. The first
 * version of this module inferred the mode from the BODY alone: a response with
 * no token meant cookie-only, a response with one meant bearer. That is wrong for
 * `dual`, which returns BOTH — and the consequence was not cosmetic:
 *
 *   - in `dual` the client saw a token, stored it, and used the bearer path, so
 *     the cookies were never exercised;
 *   - `dual` was therefore not a soak at all, and `dual -> on` would have been
 *     the FIRST time cookies were used in production.
 *
 * The fix is to treat the cookie as authoritative whenever the server issued one.
 * `csrf_token` in the body is the server saying "cookies are live" — it sends
 * that value precisely so the client can echo it, and it sends it in `dual` too.
 * So: cookies present → the cookie is the session, and any token in the body is
 * for non-browser clients and must be discarded here.
 *
 * Result: `dual` exercises exactly the path `on` will use, with a one-value
 * rollback. That is what makes the rollout safe instead of theatrical.
 */
export function serverIssuedCookies(body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const record = body as Record<string, unknown>;
  return typeof record.csrf_token === "string";
}

/**
 * Should the client use cookies and discard any body token?
 *
 * True in both `dual` and `on`. The browser is never the client that needs the
 * body token — API clients, the driver bundle and E2E have no cookie jar, and
 * they are unaffected because this decision only ever drops a token the client
 * could otherwise have stored.
 */
export function shouldPreferCookieSession(body: unknown): boolean {
  return serverIssuedCookies(body) || isCookieOnlyResponse(body);
}

/** Record that a cookie session may exist. Contains no credential. */
export function markCookieSession(): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(AUTH_HINT_KEY, "1");
  } catch {
    /* private mode / quota — the hint is an optimisation, never required */
  }
}

export function clearCookieSessionHint(): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(AUTH_HINT_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Might a cookie session exist?
 *
 * Only ever used to decide whether to *ask* the server. Treating this as proof
 * of authentication is the bug it exists to avoid: the cookie may have expired,
 * been revoked, or been cleared while the hint survived.
 */
export function cookieSessionHint(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(AUTH_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

/** Read the CSRF token from the cookie. Returns null when there is none. */
export function readCsrfCookie(cookieHeader?: string): string | null {
  const source =
    cookieHeader ??
    (typeof document !== "undefined" ? document.cookie : "");
  if (!source) return null;
  for (const part of source.split(";")) {
    const [rawName, ...rest] = part.split("=");
    if (rawName?.trim() === CSRF_COOKIE) {
      const value = rest.join("=").trim();
      return value ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

/**
 * Headers to add to a state-changing request.
 *
 * Empty when there is no CSRF cookie — a signed-out visitor has nothing to
 * protect, and sending an empty header would just be noise in the server log.
 */
export function csrfHeader(): Record<string, string> {
  const token = readCsrfCookie();
  return token ? { [CSRF_HEADER]: token } : {};
}

/**
 * Should the client hold a token in memory at all?
 *
 * In cookie-only mode the answer is no — and saying so explicitly, in one place,
 * is what stops a future change from quietly writing the token back into
 * `localStorage` and undoing the whole migration.
 */
export function shouldStoreTokenInMemory(cookieOnly: boolean): boolean {
  return !cookieOnly;
}

/**
 * Store the CSRF token the server returned, as a fallback for the cookie read.
 *
 * `document.cookie` is the primary source and is always up to date. But it can be
 * unavailable (a sandboxed iframe, a browser with cookie access restricted, a
 * server that set the cookie with a path we cannot see) — and when it is, having
 * no CSRF token means every state-changing request 403s with no explanation.
 * Keeping the value from the login response costs nothing and is not a
 * credential: a CSRF token is only meaningful in the presence of the session
 * cookie it guards.
 */
export function markCsrfToken(token: string | null | undefined): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (token) localStorage.setItem(CSRF_CACHE_KEY, token);
    else localStorage.removeItem(CSRF_CACHE_KEY);
  } catch {
    /* ignore */
  }
}

/** Non-credential cache of the CSRF value; see `markCsrfToken`. */
export const CSRF_CACHE_KEY = "flowops.csrf_token";

export function clearCsrfToken(): void {
  markCsrfToken(null);
}

/**
 * The CSRF header, preferring the live cookie over the cached fallback.
 *
 * Cookie first: it is the value the server will compare against. The cache only
 * exists for the case where the cookie is unreadable, and a stale cache is no
 * worse than no header — both produce one 403 and a reload.
 */
export function csrfHeaderWithFallback(): Record<string, string> {
  const fromCookie = readCsrfCookie();
  if (fromCookie) return { [CSRF_HEADER]: fromCookie };
  try {
    const cached = typeof localStorage !== "undefined" ? localStorage.getItem(CSRF_CACHE_KEY) : null;
    return cached ? { [CSRF_HEADER]: cached } : {};
  } catch {
    return {};
  }
}
