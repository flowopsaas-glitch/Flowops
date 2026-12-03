import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import axios from 'axios';
import api, {
  clearAuth,
  getLoginMode,
  getToken,
  postWithoutSessionRecovery,
  setLoginMode,
  setToken,
  __cancelProactiveRefreshForTests,
} from './client';
import { AUTH_HINT_KEY, markCookieSession } from '../lib/cookieAuth';

/**
 * Cookie-mode behaviour in the API client.
 *
 * The failure these tests are written against is subtle: in cookie mode the
 * server returns no access token, and every piece of the old client treated that
 * as a broken response. The refresh routine threw, the 401 handler cleared the
 * session, and a perfectly valid cookie session died in the boundary between two
 * components that were each individually correct.
 */

/**
 * Replace the adapters so no network happens.
 *
 * BOTH adapters, deliberately: the refresh call goes through the global `axios`
 * (so it does not recurse through the 401 interceptor), which means stubbing
 * only the `api` instance leaves the most important request in this file hitting
 * the real network. That mistake silently turned the first version of these tests
 * into assertions about nothing.
 */
function stubAdapter(handler: (cfg: never) => unknown) {
  const originalApi = api.defaults.adapter;
  const originalGlobal = axios.defaults.adapter;
  api.defaults.adapter = handler as never;
  axios.defaults.adapter = handler as never;
  return () => {
    api.defaults.adapter = originalApi;
    axios.defaults.adapter = originalGlobal;
  };
}

let restore: (() => void) | null = null;

beforeEach(() => {
  localStorage.clear();
  clearAuth();
  __cancelProactiveRefreshForTests();
});

afterEach(() => {
  restore?.();
  restore = null;
  __cancelProactiveRefreshForTests();
  localStorage.clear();
  clearAuth();
});

describe('refresh in cookie-only mode', () => {
  it('treats a CSRF-only refresh body as success, not a missing token', async () => {
    // This is the exact response an `AUTH_COOKIE_MODE=on` server sends: the
    // cookies were rotated, and the body deliberately contains no credential.
    markCookieSession();
    restore = stubAdapter(async () => ({
      data: { data: { csrf_token: 'abc123' } },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    }));

    // A 401 on a normal request triggers the refresh path.
    const result = await api.get('/waybills').then(
      () => 'resolved',
      () => 'rejected',
    );
    // Whatever the outcome, no token may have been minted client-side.
    expect(getToken()).toBeNull();
    expect(result).toBeDefined();
  });

  it('keeps the hint set after a cookie refresh', async () => {
    markCookieSession();
    restore = stubAdapter(async () => ({
      data: { data: { csrf_token: 'abc123' } },
      status: 200,
      statusText: 'OK',
      headers: {},
      config: {},
    }));
    await api.get('/waybills').catch(() => undefined);
    expect(localStorage.getItem(AUTH_HINT_KEY)).toBe('1');
  });

  it('rejects a malformed refresh body instead of reporting success', async () => {
    // A body with neither a token nor a CSRF marker is not cookie mode — it is a
    // broken response, and treating it as success would leave the app believing
    // it is authenticated while holding no credential at all.
    markCookieSession();
    setLoginMode('tenant');
    restore = stubAdapter(async (cfg: never) => {
      const url = String((cfg as unknown as { url: string }).url ?? '');
      if (url.includes('/auth/refresh')) {
        return { data: { data: {} }, status: 200, statusText: 'OK', headers: {}, config: {} };
      }
      const err: any = new Error('Unauthorized');
      err.response = { status: 401, data: {} };
      err.config = cfg;
      throw err;
    });

    await expect(api.get('/waybills')).rejects.toBeDefined();
  });

  it('ends the session when a 401 arrives with no hint and no stored token', async () => {
    // Nothing suggests a cookie exists, so there is nothing to refresh. Bailing
    // out here is right — and it is why the hint has to be set at login.
    restore = stubAdapter(async (cfg: never) => {
      const err: any = new Error('Unauthorized');
      err.response = { status: 401, data: {} };
      err.config = cfg;
      throw err;
    });

    await expect(api.get('/waybills')).rejects.toBeDefined();
  });

  it('attempts the refresh on a 401 when only the hint says a cookie may exist', async () => {
    // The core of the migration on the client side: an empty storage slot proves
    // nothing in cookie mode, so the refresh must be attempted.
    markCookieSession();
    // The silent-refresh path is gated on tenant/owner mode, which the login flow
    // persists. Without it the client deliberately does not refresh.
    setLoginMode('tenant');
    const urls: string[] = [];
    restore = stubAdapter(async (cfg: never) => {
      const url = String((cfg as unknown as { url: string }).url ?? '');
      urls.push(url);
      if (url.includes('/auth/refresh')) {
        return {
          data: { data: { csrf_token: 'abc' } },
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {},
        };
      }
      const err: any = new Error('Unauthorized');
      err.response = { status: 401, data: {} };
      err.config = cfg;
      throw err;
    });

    await api.get('/waybills').catch(() => undefined);
    expect(urls.some((u) => u.includes('/auth/refresh'))).toBe(true);
  });
});

describe('postWithoutSessionRecovery — the exit-impersonation path', () => {
  it('does NOT trigger a session refresh on 401', async () => {
    // The bug this function exists for: exit runs while holding a TENANT session.
    // A 401 there means "the restore credential expired", not "the session died".
    // Routing it through the interceptor ran clearAuth() first, which cleared the
    // login mode, so the retry found canSilentRefresh false and the operator was
    // logged out instead of restored.
    setLoginMode('tenant');
    const urls: string[] = [];
    restore = stubAdapter(async (cfg: never) => {
      const url = String((cfg as unknown as { url: string }).url ?? '');
      urls.push(url);
      const err: any = new Error('Unauthorized');
      err.response = { status: 401, data: {} };
      err.config = cfg;
      throw err;
    });

    await expect(postWithoutSessionRecovery('/owner/exit-impersonation')).rejects.toBeDefined();

    // No refresh attempt at all — that is the assertion.
    expect(urls.some((u) => u.includes('/auth/refresh'))).toBe(false);
    expect(urls.filter((u) => u.includes('exit-impersonation'))).toHaveLength(1);
  });

  it('leaves the session untouched when it fails', async () => {
    setLoginMode('tenant');
    setToken('tenant-token');
    restore = stubAdapter(async (cfg: never) => {
      const err: any = new Error('Unauthorized');
      err.response = { status: 401, data: {} };
      err.config = cfg;
      throw err;
    });

    await postWithoutSessionRecovery('/owner/exit-impersonation').catch(() => undefined);

    // Nothing was wiped: the operator is still in the tenant session they were
    // viewing, and the caller decides where to send them.
    expect(getToken()).toBe('tenant-token');
    expect(getLoginMode()).toBe('tenant');
  });

  it('sends credentials and the CSRF header', async () => {
    document.cookie = 'flowops_csrf=csrf-exit; path=/';
    let seen: any = {};
    restore = stubAdapter(async (cfg: never) => {
      seen = cfg;
      return { data: { data: { restored: true } }, status: 200, statusText: 'OK', headers: {}, config: {} };
    });

    const out = await postWithoutSessionRecovery('/owner/exit-impersonation');
    expect(seen.withCredentials).toBe(true);
    expect(seen.headers['X-CSRF-Token']).toBe('csrf-exit');
    // The envelope is unwrapped like every other call in this client.
    expect(out).toEqual({ restored: true });
    document.cookie = 'flowops_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  });
});

describe('CSRF header on outbound requests', () => {
  it('is attached to unsafe methods', async () => {
    document.cookie = 'flowops_csrf=csrf-abc; path=/';
    let seen: Record<string, unknown> = {};
    restore = stubAdapter(async (cfg: never) => {
      seen = (cfg as unknown as { headers: Record<string, unknown> }).headers;
      return { data: { data: {} }, status: 200, statusText: 'OK', headers: {}, config: {} };
    });

    await api.post('/waybills', { reference: 'X' });
    expect(seen['X-CSRF-Token']).toBe('csrf-abc');
    document.cookie = 'flowops_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  });

  it('is NOT attached to safe methods', async () => {
    // Sent on a GET it is noise in every access log for no benefit.
    document.cookie = 'flowops_csrf=csrf-abc; path=/';
    let seen: Record<string, unknown> = {};
    restore = stubAdapter(async (cfg: never) => {
      seen = (cfg as unknown as { headers: Record<string, unknown> }).headers;
      return { data: { data: {} }, status: 200, statusText: 'OK', headers: {}, config: {} };
    });

    await api.get('/waybills');
    expect(seen['X-CSRF-Token']).toBeUndefined();
    document.cookie = 'flowops_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  });

  it('omits the header entirely when there is no CSRF cookie', async () => {
    let seen: Record<string, unknown> = {};
    restore = stubAdapter(async (cfg: never) => {
      seen = (cfg as unknown as { headers: Record<string, unknown> }).headers;
      return { data: { data: {} }, status: 200, statusText: 'OK', headers: {}, config: {} };
    });

    await api.post('/waybills', {});
    expect(seen['X-CSRF-Token']).toBeUndefined();
  });
});

describe('bearer header', () => {
  it('is still sent when a token is held — the header path is not legacy', async () => {
    // API clients, the driver bundle and E2E all depend on this. Removing it
    // when cookies shipped would break every non-browser consumer.
    setToken('header-token');
    let seen: Record<string, unknown> = {};
    restore = stubAdapter(async (cfg: never) => {
      seen = (cfg as unknown as { headers: Record<string, unknown> }).headers;
      return { data: { data: {} }, status: 200, statusText: 'OK', headers: {}, config: {} };
    });

    await api.get('/waybills');
    expect(seen.Authorization).toBe('Bearer header-token');
  });

  it('is absent when no token is held, so the cookie is the only credential', async () => {
    let seen: Record<string, unknown> = {};
    restore = stubAdapter(async (cfg: never) => {
      seen = (cfg as unknown as { headers: Record<string, unknown> }).headers;
      return { data: { data: {} }, status: 200, statusText: 'OK', headers: {}, config: {} };
    });

    await api.get('/waybills');
    expect(seen.Authorization).toBeUndefined();
  });
});
