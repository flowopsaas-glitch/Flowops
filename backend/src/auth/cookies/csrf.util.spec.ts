import { CSRF_COOKIE, CSRF_HEADER } from './auth-cookie.policy';
import {
  CSRF_TTL_MS,
  ensureCsrfCookie,
  generateCsrfToken,
  rotateCsrfCookie,
  safeCompare,
  verifyCsrf,
} from './csrf.util';

const req = (over: {
  method?: string;
  path?: string;
  headers?: Record<string, any>;
  cookies?: Record<string, any>;
} = {}) =>
  ({
    method: over.method ?? 'POST',
    path: over.path ?? '/api/v1/waybills',
    headers: over.headers ?? {},
    cookies: over.cookies ?? {},
  }) as any;

const TOKEN = 'a'.repeat(64);

describe('generateCsrfToken', () => {
  it('is long, hex, and different every call', () => {
    const a = generateCsrfToken();
    const b = generateCsrfToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });
});

describe('safeCompare', () => {
  it('accepts identical values', () => {
    expect(safeCompare(TOKEN, TOKEN)).toBe(true);
  });

  it('rejects different values of the same length', () => {
    expect(safeCompare(TOKEN, 'b'.repeat(64))).toBe(false);
  });

  it('rejects different lengths without throwing', () => {
    // `timingSafeEqual` throws on unequal lengths. Without this guard, a short
    // attacker-supplied header would 500 the request instead of rejecting it —
    // turning a CSRF check into an unhandled error.
    expect(() => safeCompare('short', TOKEN)).not.toThrow();
    expect(safeCompare('short', TOKEN)).toBe(false);
  });

  it('rejects empty values', () => {
    expect(safeCompare('', '')).toBe(false);
  });
});

describe('verifyCsrf', () => {
  it('allows safe methods', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(verifyCsrf(req({ method }))).toEqual({ ok: true });
    }
  });

  it('rejects a state-changing request with no CSRF cookie', () => {
    expect(verifyCsrf(req())).toEqual({ ok: false, reason: 'missing_cookie' });
  });

  it('rejects a state-changing request with a cookie but no header', () => {
    // This is the actual cross-site attack shape: the browser sends the session
    // and CSRF cookies automatically, but the attacker cannot set the header.
    expect(verifyCsrf(req({ cookies: { [CSRF_COOKIE]: TOKEN } }))).toEqual({
      ok: false,
      reason: 'missing_header',
    });
  });

  it('rejects a mismatched header', () => {
    expect(
      verifyCsrf(req({ cookies: { [CSRF_COOKIE]: TOKEN }, headers: { [CSRF_HEADER]: 'b'.repeat(64) } })),
    ).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('accepts a matching pair on every unsafe method', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(
        verifyCsrf(req({ method, cookies: { [CSRF_COOKIE]: TOKEN }, headers: { [CSRF_HEADER]: TOKEN } })),
      ).toEqual({ ok: true });
    }
  });

  it('handles a header sent as an array', () => {
    expect(
      verifyCsrf(req({ cookies: { [CSRF_COOKIE]: TOKEN }, headers: { [CSRF_HEADER]: [TOKEN] } })),
    ).toEqual({ ok: true });
  });

  it.each([
    '/api/v1/auth/login',
    '/api/v1/auth/register',
    '/api/v1/auth/owner-login',
    '/api/v1/auth/driver-login',
    '/api/v1/auth/refresh',
    '/api/v1/auth/owner-refresh',
    '/api/v1/auth/forgot-password',
    '/api/v1/auth/reset-password',
  ])('exempts %s — it runs before a session exists', (path) => {
    expect(verifyCsrf(req({ path }))).toEqual({ ok: true });
  });

  it('exempts the exempt paths with a trailing slash', () => {
    expect(verifyCsrf(req({ path: '/api/v1/auth/login/' }))).toEqual({ ok: true });
  });

  it('does NOT exempt a lookalike path', () => {
    // A prefix match would exempt `/api/v1/auth/login-as-admin`, which is
    // exactly the kind of route a future refactor adds.
    expect(verifyCsrf(req({ path: '/api/v1/auth/login-as-admin' })).ok).toBe(false);
  });
});

describe('ensureCsrfCookie', () => {
  const fakeRes = () => {
    const calls: Array<{ name: string; value: string; options: any }> = [];
    const res: any = {
      cookie: (name: string, value: string, options: any) => {
        calls.push({ name, value, options });
        return res;
      },
    };
    return { res, calls };
  };

  it('issues a new value and sets it readable by JavaScript', () => {
    const { res, calls } = fakeRes();
    const value = ensureCsrfCookie({ cookies: {} } as any, res, { secure: true });
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0].name).toBe(CSRF_COOKIE);
    // Readable on purpose — a client cannot echo a value it cannot read.
    expect(calls[0].options.httpOnly).toBe(false);
    expect(calls[0].options.secure).toBe(true);
    expect(calls[0].options.sameSite).toBe('lax');
    expect(calls[0].options.maxAge).toBe(CSRF_TTL_MS);
  });

  it('reuses an existing value so two tabs do not race', () => {
    // Rotating on every request would invalidate the other tab mid-flight.
    const { res, calls } = fakeRes();
    const value = ensureCsrfCookie({ cookies: { [CSRF_COOKIE]: TOKEN } } as any, res, { secure: true });
    expect(value).toBe(TOKEN);
    expect(calls[0].value).toBe(TOKEN);
  });

  it('replaces an implausibly short existing value', () => {
    const { res, calls } = fakeRes();
    const value = ensureCsrfCookie({ cookies: { [CSRF_COOKIE]: 'short' } } as any, res, { secure: true });
    expect(value).not.toBe('short');
    expect(calls[0].value).toBe(value);
  });
});


describe('rotation on login', () => {
  const fakeRes = () => {
    const calls: Array<{ value: string; options: any }> = [];
    const res: any = {
      cookie: (_name: string, value: string, options: any) => {
        calls.push({ value, options });
        return res;
      },
    };
    return { res, calls };
  };

  it('issues a NEW value even when the browser already holds one', () => {
    // A login is a new session, so it must not inherit a CSRF value from whatever
    // session this browser held before. Reusing it would carry a token across a
    // logout, which is the one place the value is supposed to change.
    const { res, calls } = fakeRes();
    const previous = 'a'.repeat(64);
    const issued = rotateCsrfCookie(res, { secure: true });

    expect(issued).not.toBe(previous);
    expect(issued).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0].value).toBe(issued);
    expect(calls[0].options.httpOnly).toBe(false);
  });

  it('two logins do not share a value', () => {
    const first = rotateCsrfCookie(fakeRes().res, { secure: true });
    const second = rotateCsrfCookie(fakeRes().res, { secure: true });
    expect(first).not.toBe(second);
  });
});
