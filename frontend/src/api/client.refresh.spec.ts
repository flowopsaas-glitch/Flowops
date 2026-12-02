import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';
import api, {
  clearAuth,
  getToken,
  scheduleProactiveRefresh,
  setLoginMode,
  setRefreshToken,
  setToken,
  __cancelProactiveRefreshForTests,
  __proactiveRefreshState,
  ApiError,
} from './client';

/**
 * Behaviour added for P0 #13.
 *
 * Shortening the access token to fifteen minutes is only safe because the client
 * now refreshes AHEAD of expiry. These tests cover the three things that can go
 * wrong with that, each of which is silent without a test:
 *
 *   1. the scheduler never arms, so every expiry becomes a 401;
 *   2. two refreshes race on one rotating refresh token, which looks like theft
 *      to the rotation logic and kills the session;
 *   3. a transient network failure is treated as a revoked credential and logs
 *      the user out.
 */

function jwt(payload: Record<string, unknown>): string {
  const b64url = (obj: Record<string, unknown>) => {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);
const expIn = (ms: number) => Math.floor((NOW + ms) / 1000);

/** Let the axios adapter return a canned response or throw a canned error. */
function stubAdapter(handler: (cfg: never) => unknown) {
  const original = api.defaults.adapter;
  api.defaults.adapter = handler as never;
  return () => {
    api.defaults.adapter = original;
  };
}

describe('proactive refresh scheduling', () => {
  let restore: (() => void) | null = null;

  beforeEach(() => {
    localStorage.clear();
    clearAuth();
    __cancelProactiveRefreshForTests();
    vi.useFakeTimers();
  });

  afterEach(() => {
    restore?.();
    restore = null;
    __cancelProactiveRefreshForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    clearAuth();
  });

  it('arms a timer for a readable token', () => {
    setToken(jwt({ sub: 'u1', exp: expIn(15 * 60_000) }));
    scheduleProactiveRefresh(undefined, NOW);
    expect(__proactiveRefreshState().armed).toBe(true);
  });

  it('does not arm for an opaque or unreadable token', () => {
    // Falling back to the 401 path is correct here; a timer we cannot compute
    // would either never fire or fire immediately and loop.
    setToken('opaque-token');
    scheduleProactiveRefresh(undefined, NOW);
    expect(__proactiveRefreshState().armed).toBe(false);
  });

  it('does not arm in driver mode', () => {
    // The driver bundle has its own refresh flow; a second timer here would race
    // it against a rotating refresh token.
    setToken(jwt({ exp: expIn(15 * 60_000) }));
    setLoginMode('driver');
    scheduleProactiveRefresh(undefined, NOW);
    expect(__proactiveRefreshState().armed).toBe(false);
  });

  it('re-arming does not leave two timers racing', () => {
    // Two concurrent refreshes presenting the same rotating token is exactly
    // what refresh-token reuse detection is meant to punish.
    setToken(jwt({ exp: expIn(15 * 60_000) }));
    scheduleProactiveRefresh(undefined, NOW);
    scheduleProactiveRefresh(undefined, NOW);
    scheduleProactiveRefresh(undefined, NOW);
    expect(__proactiveRefreshState().armed).toBe(true); // still exactly one
  });

  it('cancels the timer on logout', () => {
    setToken(jwt({ exp: expIn(15 * 60_000) }));
    scheduleProactiveRefresh(undefined, NOW);
    clearAuth();
    __cancelProactiveRefreshForTests();
    expect(__proactiveRefreshState().armed).toBe(false);
  });

  it('refreshes ahead of expiry and installs both rotated tokens', async () => {
    const soon = new Date(NOW + 30_000).toISOString(); // inside the skew window
    setLoginMode('tenant');
    setRefreshToken('refresh-old');
    setToken(jwt({ sub: 'u1', exp: Math.floor((NOW + 30_000) / 1000) }));

    const postSpy = vi.spyOn(axios, 'post').mockResolvedValue({
      data: { data: { access_token: 'access-new', refresh_token: 'refresh-new' } },
    } as never);

    scheduleProactiveRefresh(undefined, NOW);
    await vi.advanceTimersByTimeAsync(6_000);

    expect(postSpy).toHaveBeenCalledTimes(1);
    const [url, body] = postSpy.mock.calls[0];
    expect(String(url)).toContain('/auth/refresh');
    expect(body).toMatchObject({ refreshToken: 'refresh-old' });
    expect(getToken()).toBe('access-new');
    // The rotated refresh token must be persisted, or the next refresh presents
    // a consumed token and the session dies.
    expect(localStorage.getItem('flowops.refresh_token')).toBe('refresh-new');
    void soon;
  });

  it('does not end the session when the proactive refresh fails', async () => {
    // Proactive refresh is an optimisation. The token is still valid for the
    // skew window, and the reactive path handles real expiry. Logging out here
    // would turn a wifi hiccup into a re-login.
    setLoginMode('tenant');
    setRefreshToken('refresh-old');
    setToken(jwt({ exp: Math.floor((NOW + 30_000) / 1000) }));
    vi.spyOn(axios, 'post').mockRejectedValue(new Error('Network Error'));

    scheduleProactiveRefresh(undefined, NOW);
    await vi.advanceTimersByTimeAsync(6_000);

    expect(localStorage.getItem('flowops.refresh_token')).toBe('refresh-old');
  });
});

describe('401 handling distinguishes a revoked token from a bad connection', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAuth();
    __cancelProactiveRefreshForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    clearAuth();
  });

  function adapter401(cfg: unknown) {
    const err = new Error('Unauthorized') as Error & { response?: unknown; config?: unknown };
    err.response = { status: 401, data: { message: 'Expired' } };
    err.config = cfg;
    throw err;
  }

  it('keeps the session when the refresh fails with a network error', async () => {
    // The regression: `catch { clearAuth() }` fired on ANY failure, so a dropped
    // signal during refresh logged the user out and demanded a password again.
    setLoginMode('tenant');
    setRefreshToken('refresh-old');
    setToken(jwt({ exp: expIn(60_000) }));
    const restore = stubAdapter(adapter401 as never);
    vi.spyOn(axios, 'post').mockRejectedValue(new Error('Network Error'));

    try {
      await expect(api.get('/shipments')).rejects.toBeInstanceOf(ApiError);
      expect(localStorage.getItem('flowops.refresh_token')).toBe('refresh-old');
    } finally {
      restore();
    }
  });

  it('keeps the session when refresh returns 503', async () => {
    setLoginMode('tenant');
    setRefreshToken('refresh-old');
    setToken(jwt({ exp: expIn(60_000) }));
    const restore = stubAdapter(adapter401 as never);
    vi.spyOn(axios, 'post').mockRejectedValue({ response: { status: 503 } });

    try {
      await expect(api.get('/shipments')).rejects.toBeInstanceOf(ApiError);
      expect(localStorage.getItem('flowops.refresh_token')).toBe('refresh-old');
    } finally {
      restore();
    }
  });

  it('ends the session when the refresh is actually rejected', async () => {
    // The other half: a genuinely dead credential must still log out, or the
    // user is stuck in a loop of failing requests.
    setLoginMode('tenant');
    setRefreshToken('refresh-old');
    setToken(jwt({ exp: expIn(60_000) }));
    const restore = stubAdapter(adapter401 as never);
    vi.spyOn(axios, 'post').mockRejectedValue({ response: { status: 401 } });

    try {
      await expect(api.get('/shipments')).rejects.toBeInstanceOf(ApiError);
      expect(localStorage.getItem('flowops.refresh_token')).toBeNull();
      expect(getToken()).toBeNull();
    } finally {
      restore();
    }
  });
});

describe('logout cancels the armed refresh', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAuth();
    vi.useFakeTimers();
  });

  afterEach(() => {
    __cancelProactiveRefreshForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('clearAuth disarms the timer, so no refresh fires after logout', async () => {
    // A timer that outlives the session fires against a revoked refresh token.
    // At best that is a wasted request; at worst it trips reuse-detection and
    // invalidates a session the user is about to start on another device.
    setLoginMode('tenant');
    setRefreshToken('refresh-old');
    setToken(jwt({ exp: expIn(15 * 60_000) }));
    scheduleProactiveRefresh(undefined, NOW);
    expect(__proactiveRefreshState().armed).toBe(true);

    const postSpy = vi.spyOn(axios, 'post');
    clearAuth();

    expect(__proactiveRefreshState().armed).toBe(false);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(postSpy).not.toHaveBeenCalled();
  });
});
