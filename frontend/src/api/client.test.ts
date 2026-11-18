import { describe, it, expect, beforeEach, vi } from 'vitest';
import axios from 'axios';
import api, {
  getToken,
  setToken,
  setMemoryToken,
  setRefreshToken,
  getLoginMode,
  setLoginMode,
  clearAuth,
  clearToken,
  clearClientSession,
  isOwnerMode,
  isTenantMode,
  isDriverMode,
  getApiBaseUrl,
  apiFetchText,
  ApiError,
} from '../api/client';

describe('Token Management', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAuth();
  });

  it('returns null when no token set', () => {
    expect(getToken()).toBeNull();
  });

  it('stores token in localStorage under the canonical key', () => {
    setToken('test-jwt');
    expect(getToken()).toBe('test-jwt');
    // Canonical key from lib/session.ts. The legacy `access_token` key is
    // removed on write so it must NOT be set.
    expect(localStorage.getItem('flowops.access_token')).toBe('test-jwt');
    expect(localStorage.getItem('access_token')).toBeNull();
  });

  it('removes token on null', () => {
    setToken('test-jwt');
    setToken(null);
    expect(getToken()).toBeNull();
  });

  it('memory token takes priority', () => {
    setToken('local-token');
    setMemoryToken('memory-token');
    expect(getToken()).toBe('memory-token');
  });

  it('falls back to localStorage when memory null', () => {
    setToken('local-token');
    setMemoryToken(null);
    expect(getToken()).toBe('local-token');
  });
});

describe('Login Mode', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAuth();
  });

  it('defaults to tenant', () => {
    expect(getLoginMode()).toBe('tenant');
    expect(isTenantMode()).toBe(true);
  });

  it('persists mode change', () => {
    setLoginMode('owner');
    expect(getLoginMode()).toBe('owner');
    expect(isOwnerMode()).toBe(true);
  });

  it('detects driver mode', () => {
    setLoginMode('driver');
    expect(isDriverMode()).toBe(true);
    expect(isOwnerMode()).toBe(false);
  });
});

describe('clearAuth', () => {
  beforeEach(() => { localStorage.clear(); });

  it('clears all state', () => {
    setToken('token');
    setMemoryToken('mem');
    setLoginMode('owner');
    clearAuth();
    expect(getToken()).toBeNull();
    expect(getLoginMode()).toBe('tenant');
  });

  it('clearToken and clearClientSession are aliases', () => {
    setToken('t');
    clearToken();
    expect(getToken()).toBeNull();
    setToken('t2');
    clearClientSession();
    expect(getToken()).toBeNull();
  });
});

describe('ApiError', () => {
  it('has message and status', () => {
    const e = new ApiError('Not found', 404);
    expect(e.message).toBe('Not found');
    expect(e.status).toBe(404);
    expect(e).toBeInstanceOf(Error);
  });

  it('status optional', () => {
    const e = new ApiError('Fail');
    expect(e.status).toBeUndefined();
  });
});

describe('getApiBaseUrl', () => {
  it('returns non-empty string', () => {
    expect(typeof getApiBaseUrl()).toBe('string');
    expect(getApiBaseUrl().length).toBeGreaterThan(0);
  });
});

describe('Multipart FormData & Token Refresh', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAuth();
    vi.restoreAllMocks();
  });

  it('strips Content-Type on FormData uploads while preserving application/json for JSON bodies', async () => {
    const captured: Array<{ contentType: unknown; auth: unknown }> = [];
    const origAdapter = api.defaults.adapter;
    api.defaults.adapter = async (cfg) => {
      const headersObj =
        typeof (cfg.headers as { toJSON?: () => Record<string, unknown> })?.toJSON === 'function'
          ? (cfg.headers as { toJSON: () => Record<string, unknown> }).toJSON()
          : (cfg.headers as Record<string, unknown>);
      captured.push({
        contentType: headersObj?.['Content-Type'] ?? headersObj?.['content-type'],
        auth: headersObj?.['Authorization'] ?? headersObj?.['authorization'],
      });
      return {
        data: { data: { ok: true } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: cfg,
      };
    };

    try {
      setToken('jwt-123');
      const fd = new FormData();
      fd.append('file', new Blob(['hello'], { type: 'text/plain' }), 'pod.jpg');

      // 1) FormData without header override must NOT inherit application/json or urlencoded
      await api.post('/waybills/1/deliver', fd);
      // 2) FormData with boundary-less header override must also strip so XHR generates boundary
      await api.post('/email-hub/send', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
      // 3) Regular JSON keeps application/json
      await api.post('/waybills', { senderName: 'Alice' });

      expect(captured[0].contentType).toBeUndefined();
      expect(captured[0].auth).toBe('Bearer jwt-123');
      expect(captured[1].contentType).toBeUndefined();
      expect(captured[2].contentType).toBe('application/json');
    } finally {
      api.defaults.adapter = origAdapter;
    }
  });

  it('rotates owner tokens via /auth/owner-refresh on 401 when in owner mode', async () => {
    const origAdapter = api.defaults.adapter;
    const postSpy = vi.spyOn(axios, 'post').mockResolvedValueOnce({
      data: { data: { access_token: 'owner-new-jwt', refresh_token: 'owner-new-ref' } },
    } as never);

    let calls = 0;
    api.defaults.adapter = async (cfg) => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('Unauthorized') as Error & { response?: unknown; config?: unknown };
        err.response = { status: 401, data: { message: 'Expired' } };
        err.config = cfg;
        throw err;
      }
      return {
        data: { data: { stats: 42 } },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: cfg,
      };
    };

    try {
      setLoginMode('owner');
      setToken('owner-old-jwt');
      setRefreshToken('owner-old-ref');

      const res = await api.get('/owner/overview');
      expect(res).toEqual({ data: { stats: 42 } });
      expect(postSpy).toHaveBeenCalledWith(
        expect.stringContaining('/auth/owner-refresh'),
        { refreshToken: 'owner-old-ref' },
        expect.objectContaining({ withCredentials: true }),
      );
      expect(getToken()).toBe('owner-new-jwt');
    } finally {
      api.defaults.adapter = origAdapter;
    }
  });
});

describe('apiFetchText', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAuth();
    vi.restoreAllMocks();
  });

  it('attaches Authorization header + credentials and returns text body', async () => {
    setToken('jwt-print');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => '<html>Invoice</html>',
    } as Response);

    const html = await apiFetchText('/invoices/inv-1/print-html');
    expect(html).toBe('<html>Invoice</html>');
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining('/invoices/inv-1/print-html'),
      expect.objectContaining({
        credentials: 'include',
        headers: expect.objectContaining({ Authorization: 'Bearer jwt-print' }),
      }),
    );
  });

  it('throws ApiError with HTTP status when server responds non-ok', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      text: async () => '',
    } as Response);

    await expect(apiFetchText('/invoices/missing/print-html')).rejects.toMatchObject({
      name: 'Error',
      status: 404,
    });
  });
});
