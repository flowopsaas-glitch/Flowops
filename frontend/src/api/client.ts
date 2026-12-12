import axios from 'axios';
import {
  clearSession,
  getAccessToken,
  getRefreshToken as sessionGetRefreshToken,
  setRefreshToken as sessionSetRefreshToken,
  getLoginMode as sessionGetLoginMode,
  isDriverMode as sessionIsDriverMode,
  isOwnerMode as sessionIsOwnerMode,
  isTenantMode as sessionIsTenantMode,
  setAccessToken,
  setLoginMode as sessionSetLoginMode,
  setMemoryToken as sessionSetMemoryToken,
  type LoginMode,
} from '../lib/session';

// Single base-URL resolution for all API traffic: lib/env is the documented
// source of truth (27 modules already import it). Split-brain resolution
// (this file vs lib/env) meant the same app could hit two different hosts.
import { FLOWOPS_API_URL as API_BASE } from '../lib/env';
import { isFatalAuthFailure, refreshDelayMs } from '../lib/tokenLifecycle';
import {
  cookieSessionHint,
  csrfHeaderWithFallback,
  markCookieSession,
  shouldPreferCookieSession,
} from '../lib/cookieAuth';

// ── Token storage (delegates to lib/session.ts; aliases preserved for callers) ─
export const getToken = (): string | null => getAccessToken();
export const setToken = (token: string | null) => setAccessToken(token);
export const setMemoryToken = (token: string | null) => sessionSetMemoryToken(token);
export const getRefreshToken = (): string | null => sessionGetRefreshToken();
export const setRefreshToken = (token: string | null) => sessionSetRefreshToken(token);

export const getLoginMode = (): string => sessionGetLoginMode();
export const setLoginMode = (mode: string) => {
  // Only persist known modes; ignore anything else so storage stays in sync
  // with the LoginMode type. Unknown values are dropped silently.
  if (mode === 'tenant' || mode === 'owner' || mode === 'driver') {
    sessionSetLoginMode(mode as LoginMode);
  }
};

export const clearAuth = (): void => {
  // Cancel any armed refresh BEFORE clearing storage. A timer that survives a
  // logout fires against a session that no longer exists: at best it is a
  // wasted request, at worst it presents a refresh token the server has already
  // revoked and trips reuse-detection. Centralised here because every logout,
  // impersonation exit and fatal-401 path already routes through this function,
  // so none of them can forget.
  cancelProactiveRefresh();
  // `clearAuth` is the atomic logout the rest of the codebase already calls;
  // route it through the canonical cleanup so legacy keys also disappear.
  clearSession();
};
export const clearToken = clearAuth;
export const clearClientSession = clearAuth;

export const isOwnerMode = (): boolean => sessionIsOwnerMode();
export const isTenantMode = (): boolean => sessionIsTenantMode();
export const isDriverMode = (): boolean => sessionIsDriverMode();

// ── Proactive refresh ─────────────────────────────────────────────────────
//
// WHY: the 401-then-replay path below works well when an access token lives for
// four hours. P0 #13 shortens it to fifteen minutes, at which point reactive
// refresh means a doomed request, an extra round trip and a visible stall every
// quarter hour for every active user. Refreshing shortly BEFORE expiry means the
// 401 path becomes the rare fallback it was designed to be rather than the
// primary mechanism.
//
// The scheduler is a single timer keyed to the current token, re-armed whenever
// a new token is installed. It never runs in driver mode (the driver bundle has
// its own refresh flow) and never schedules from a token it cannot read — in
// that case the reactive path still covers us.
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

function cancelProactiveRefresh(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
}

/**
 * Arm (or re-arm) the proactive refresh for the token now in memory.
 *
 * Called on login, on every successful refresh, and after hydration. Safe to
 * call repeatedly: it always clears the previous timer first, so a rotation
 * cannot leave two timers racing to refresh with the same soon-to-be-consumed
 * token — which would look like refresh-token theft to the rotation logic and
 * kill the session.
 */
export function scheduleProactiveRefresh(
  token: string | null = getToken(),
  nowMs: number = Date.now(),
): void {
  cancelProactiveRefresh();
  if (!token) return;
  if (sessionIsDriverMode()) return;

  const delay = refreshDelayMs(token, nowMs);
  if (delay === null) return; // unreadable/implausible expiry: rely on 401s

  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void performProactiveRefresh();
  }, delay);
  // Do not hold a Node process open for a browser timer during tests/SSR.
  (refreshTimer as { unref?: () => void }).unref?.();
}

/** Test seam: is a refresh armed, and for when. */
export function __proactiveRefreshState(): { armed: boolean } {
  return { armed: refreshTimer !== null };
}

export function __cancelProactiveRefreshForTests(): void {
  cancelProactiveRefresh();
}

/**
 * Refresh ahead of expiry. Shares the in-flight guard with the 401 path so a
 * proactive refresh and a 401 replay can never run simultaneously.
 */
async function performProactiveRefresh(): Promise<void> {
  if (isRefreshing) return;
  const storedRefresh = sessionGetRefreshToken();
  if (!storedRefresh) return;
  try {
    await refreshSessionTokens(storedRefresh);
  } catch {
    // Deliberately swallowed. Proactive refresh is an optimisation; if it fails
    // the token is still valid for at least the skew window, and the reactive
    // 401 path will handle the real expiry with proper user-visible handling.
    // Ending the session here would log people out for a wifi hiccup.
  }
}

// ── Error class (matches old api/axios.ts signature) ──────────
export class ApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

// ── Network resilience config ─────────────────────────────
// Our users are couriers/dispatchers on mobile data in low-signal areas, so
// the client MUST survive a weak or flaky connection instead of failing hard.
//   • REQUEST_TIMEOUT_MS — give up on a stalled request (never hang forever).
//   • MAX_RETRIES / RETRY_BASE_DELAY_MS — retry transient network + timeout
//     failures (and 502/503/504 from a briefly-unavailable server) with
//     exponential backoff, so a momentary signal dip recovers automatically.
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 600;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A failure is transient (worth retrying) when the request never got a real
 * answer — no response (network drop / DNS / connection refused), a timeout
 * (ECONNABORTED), or the server briefly returned 502/503/504. A 4xx (bad
 * request, 401, 404, validation) is NOT transient and must not be retried.
 */
type AxiosLikeError = {
  code?: string;
  message?: string;
  response?: { status?: number };
};

function isTransient(error: unknown): boolean {
  const e = error as AxiosLikeError | null;
  if (e?.code === 'ECONNABORTED') return true;            // axios timeout
  if (e?.message === 'Network Error') return true;         // no response
  if (!e?.response) return true;                           // never reached server
  const s = e.response.status;
  return s === 502 || s === 503 || s === 504;
}

// ── Shared-refresh queue ──────────────────────────────────────────────────
// Concurrent 401s must share ONE refresh call. Parallel refreshes can race a
// rotating refresh token and kill the whole session (each response invalidates
// the other's token) — the failure mode drivers hit on flaky mobile data.
let isRefreshing = false;
let refreshSubscribers: Array<{
  onSuccess: (token: string) => void;
  onError: (err: unknown) => void;
}> = [];
const flushRefreshQueue = (token: string | null, err?: unknown): void => {
  const subs = refreshSubscribers;
  refreshSubscribers = [];
  isRefreshing = false;
  for (const sub of subs) {
    if (token) sub.onSuccess(token);
    else sub.onError(err);
  }
};

/**
 * Could this session be cookie-backed?
 *
 * True in `dual`/`on` deployments, where the browser holds an HttpOnly refresh
 * cookie that JavaScript cannot see — so an empty storage slot proves nothing.
 * The hint is only ever used to decide whether to ATTEMPT a refresh; the server
 * remains the authority on whether the session is alive.
 */
function sessionIsCookiesPossible(): boolean {
  return cookieSessionHint();
}

// ── Shared refresh routine ────────────────────────────────────────────────
//
// One implementation, used by the 401 replay path AND the proactive scheduler.
// Two copies would eventually disagree — most likely on whether to persist the
// rotated refresh token, and half-persisting a rotated pair is an unrecoverable
// session.
//
// Persists BOTH tokens before returning, then re-arms the scheduler from the
// new token. Returns the new access token so the caller can replay its request.
async function refreshSessionTokens(storedRefresh: string | null): Promise<string | null> {
  const refreshPath = sessionIsOwnerMode() ? '/auth/owner-refresh' : '/auth/refresh';
  const resp = await axios.post(
    `${API_BASE}${refreshPath}`,
    // In cookie mode the refresh token is an HttpOnly cookie the browser attaches
    // itself, so there is nothing to put in the body. Sending `{}` rather than no
    // body keeps this a JSON POST, so the server's validation pipe sees an empty
    // object instead of failing to parse.
    storedRefresh ? { refreshToken: storedRefresh } : {},
    { withCredentials: true, timeout: REQUEST_TIMEOUT_MS },
  );
  // Unwrap the TransformInterceptor envelope: { data: { access_token, refresh_token }, ... }
  const body = resp.data?.data ?? resp.data ?? {};
  const newAccess = body.access_token ?? body.accessToken;
  const newRefresh = body.refresh_token ?? body.refreshToken;

  // Cookies win whenever the server issued them — `dual` AND `on` — matching the
  // login path. In `dual` the body still carries a rotated token for API clients;
  // storing it here would put the browser back on the bearer path and leave the
  // cookie session unexercised, which is exactly what made `dual` a soak of
  // nothing. If login is cookie-mode, refresh must be too.
  const useCookies = shouldPreferCookieSession(body);

  if (useCookies) {
    // Success: the cookies were rotated. Any token in the body is for clients
    // without a cookie jar and must not be persisted here.
    markCookieSession();
    setMemoryToken(null);
    setToken(null);
    // No proactive schedule: the client cannot read an HttpOnly cookie's expiry,
    // and guessing would be worse than reacting to the next 401.
    cancelProactiveRefresh();
    return null;
  }

  if (!newAccess) {
    throw new Error('No access token in refresh response');
  }

  // Refresh token first: if the new access token were persisted and the page
  // reloaded before the refresh token landed, the stored pair would be
  // inconsistent and the next refresh would present a consumed token.
  if (newRefresh) sessionSetRefreshToken(newRefresh);
  setMemoryToken(newAccess);
  setToken(newAccess);
  scheduleProactiveRefresh(newAccess);
  return newAccess as string;
}

/**
 * A POST that must NOT go through the session interceptors.
 *
 * WHY THIS EXISTS
 * ---------------
 * `POST /owner/exit-impersonation` runs while the browser is holding a TENANT
 * session. If it answers 401 (the owner's refresh token expired during a long
 * impersonation), the response interceptor treats that as a dead session:
 * `clearAuth()` wipes the login mode, the retry then finds `canSilentRefresh`
 * false, the request is never replayed, and the operator is silently logged out
 * *and* left holding stale cookies.
 *
 * A 401 from this endpoint does not mean "the session died". It means "this
 * restore is no longer possible", and the caller handles it by sending the
 * operator to the owner login. So the request is deliberately raw — it uses the
 * bare `axios` (as `refreshSessionTokens` already does) and the global adapter,
 * which keeps it assertable in a test.
 */
export async function postWithoutSessionRecovery<T = unknown>(
  path: string,
  body: unknown = {},
): Promise<T> {
  const resp = await axios.post(`${API_BASE}${path}`, body, {
    withCredentials: true,
    timeout: REQUEST_TIMEOUT_MS,
    headers: { 'Content-Type': 'application/json', ...csrfHeaderWithFallback() },
  });
  // Match the rest of the client: unwrap the TransformInterceptor envelope.
  return (resp.data?.data ?? resp.data) as T;
}

// ── Axios instance ────────────────────────────────────────
const api = axios.create({
  baseURL: API_BASE,
  headers: { 'Content-Type': 'application/json' },
  withCredentials: true,
  // Never hang forever on a weak connection — fail cleanly after 30s so the
  // retry logic (and, ultimately, a readable error) can take over.
  timeout: REQUEST_TIMEOUT_MS,
});

// Request: attach JWT & let browser set multipart boundary for FormData
api.interceptors.request.use((config) => {
  const token = getToken();
  if (token) config.headers.Authorization = `Bearer ${token}`;
  // Double-submit CSRF: echo the readable `flowops_csrf` cookie in a header.
  // The cookie is sent automatically by the browser; the header can only be set
  // by code that could read the cookie, which is what makes the pair meaningful.
  // Only unsafe methods need it, and adding it to a GET is harmless but noisy.
  const method = String(config.method ?? 'get').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    for (const [name, value] of Object.entries(csrfHeaderWithFallback())) {
      config.headers[name] = value;
    }
  }
  // Axios instance defaults include `'Content-Type': 'application/json'`.
  // When sending a FormData payload, leaving that default intact makes
  // transformRequest serialize FormData as JSON, and simply deleting the header
  // causes dispatchRequest to fall back to `application/x-www-form-urlencoded`.
  // Setting Content-Type to Axios's `false` sentinel omits the header on XHR
  // so the browser emits `multipart/form-data; boundary=...` automatically.
  if (typeof FormData !== 'undefined' && config.data instanceof FormData && config.headers) {
    const h = config.headers as { setContentType?: (v: unknown) => void } & Record<string, unknown>;
    if (typeof h.setContentType === 'function') {
      h.setContentType(false);
    } else {
      delete h['content-type'];
      h['Content-Type'] = false;
    }
  }
  return config;
});

// Response: unwrap data + silent token refresh on 401 + error normalization
api.interceptors.response.use(
  (response) => response.data,
  async (error) => {
    const originalRequest = error.config || {};
    const url: string = originalRequest.url || '';
    const isAuthRoute = url.includes('/auth/');

    // Attempt silent refresh for both TENANT (`/auth/refresh`) and OWNER
    // (`/auth/owner-refresh`) sessions hitting non-auth endpoints. Driver
    // sessions use the standalone driver-portal app/refresh flow, so we don't
    // touch them here. Skip auth routes to avoid 401 -> refresh loops.
    const canSilentRefresh = sessionIsTenantMode() || sessionIsOwnerMode();
    if (
      error.response?.status === 401 &&
      !originalRequest._retry &&
      !isAuthRoute &&
      canSilentRefresh
    ) {
      originalRequest._retry = true;
      const storedRefresh = sessionGetRefreshToken();
      // No refresh token in storage is NOT a reason to give up any more: in
      // cookie mode the refresh token is an HttpOnly cookie the browser holds,
      // and JavaScript cannot see it. Attempting the refresh regardless lets the
      // browser present the cookie; the server rejects it if it is genuinely gone.
      // Bailing out here would log out every cookie-mode user on their first 401.
      if (!storedRefresh && !sessionIsCookiesPossible()) {
        clearAuth();
        return Promise.reject(new ApiError('Session expired. Please log in again.', 401));
      }
      // A refresh is already in flight — queue behind it instead of firing a
      // parallel one (see shared-refresh queue above).
      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          refreshSubscribers.push({
            onSuccess: (token) => {
              originalRequest.headers = originalRequest.headers || {};
              // In cookie mode there is no token to replay with — the browser
              // attaches the rotated cookie itself, so the replay is just a retry.
              if (token) originalRequest.headers.Authorization = `Bearer ${token}`;
              resolve(api(originalRequest));
            },
            onError: (err) => reject(err),
          });
        });
      }
      isRefreshing = true;
      try {
        const newAccess = await refreshSessionTokens(storedRefresh ?? null);
        flushRefreshQueue(newAccess);
        originalRequest.headers = originalRequest.headers || {};
        if (newAccess) originalRequest.headers.Authorization = `Bearer ${newAccess}`;
        return api(originalRequest);
      } catch (refreshError) {
        flushRefreshQueue(null, new ApiError('Session expired. Please log in again.', 401));
        // Only end the session when the server actually rejected the credential.
        // The old code cleared unconditionally, so a dropped signal on a moving
        // truck logged the driver out and demanded a password again. A token
        // that is merely unverified on a bad connection is not a revoked token.
        if (isFatalAuthFailure(refreshError)) {
          clearAuth();
        }
        return Promise.reject(new ApiError('Session expired. Please log in again.', 401));
      }
    }

    // ── Auto-retry transient network failures ──────────────────────────────
    // A weak/dropped connection or a briefly-unavailable server (502/503/504)
    // is retried up to MAX_RETRIES with exponential backoff, so login and every
    // other request survive a momentary signal dip instead of failing outright.
    // 4xx responses (invalid credentials, validation, 401/404) are NOT retried.
    // A request marked _noAutoRetry is never replayed by this layer. A revoke rotates the link when it
    // succeeds on the server, so a lost response must not send the same action again.
    if (isTransient(error) && !(originalRequest as { _noAutoRetry?: boolean })._noAutoRetry) {
      originalRequest._retryCount = (originalRequest._retryCount ?? 0) + 1;
      if (originalRequest._retryCount <= MAX_RETRIES) {
        const delay = RETRY_BASE_DELAY_MS * 2 ** (originalRequest._retryCount - 1); // 0.6s, 1.2s, 2.4s
        await sleep(delay);
        return api(originalRequest);
      }
    }

    // ── Readable, honest error message ─────────────────────────────────────
    // If the request never reached the server (no response after retries), the
    // problem is the user's connection — say so plainly instead of the old,
    // confusing "infrastructure error during data transmission".
    let message: string;
    if (error.response?.data?.message) {
      message = error.response.data.message;                    // real server error
    } else if (isTransient(error)) {
      message =
        'Can’t reach FlowOps — please check your internet connection and try again.';
    } else {
      message = 'Something went wrong. Please try again.';
    }
    return Promise.reject(new ApiError(message, error.response?.status));
  },
);

export { api };
export default api;

// ── Convenience helpers (return unwrapped data) ──────────────────
export const get = <T>(url: string, params?: Record<string, unknown>) =>
  api.get<T, T>(url, { params });
export const post = <T>(url: string, data?: unknown) =>
  api.post<T, T>(url, data);
export const put = <T>(url: string, data?: unknown) =>
  api.put<T, T>(url, data);
export const patch = <T>(url: string, data?: unknown) =>
  api.patch<T, T>(url, data);
export const del = <T>(url: string) =>
  api.delete<T, T>(url);

// ── Legacy aliases ─────────────────────────────────────────
export const apiGet = get;
export const apiPost = post;
export const apiFetch = async <T>(url: string, opts?: RequestInit): Promise<T> => {
  const token = getToken();
  const isFormData = typeof FormData !== 'undefined' && opts?.body instanceof FormData;
  const headers: Record<string, string> = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...(opts?.headers as Record<string, string> || {}),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  // Bound this raw fetch with the same 30s ceiling as the axios client so it
  // can't hang forever on a weak connection.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}${url}`, {
      credentials: 'include',
      ...opts,
      headers,
      signal: controller.signal,
    });
    if (!res.ok) throw new ApiError(res.statusText, res.status);
    return res.json();
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new ApiError('Can’t reach FlowOps — please check your internet connection and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
};

export const apiFetchText = async (url: string, opts?: RequestInit): Promise<string> => {
  const token = getToken();
  const headers: Record<string, string> = {
    ...(opts?.headers as Record<string, string> || {}),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${API_BASE}${url}`, {
      credentials: 'include',
      ...opts,
      headers,
      signal: controller.signal,
    });
    if (!res.ok) throw new ApiError(res.statusText || `HTTP ${res.status}`, res.status);
    return res.text();
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') {
      throw new ApiError('Can’t reach FlowOps — please check your internet connection and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
};

export const getApiBaseUrl = () => API_BASE;
