import {
  ACCESS_COOKIE,
  ALL_SESSION_COOKIES,
  bodyTokensEnabled,
  clearSessionCookies,
  cookieEnvironment,
  cookiesEnabled,
  CSRF_COOKIE,
  OWNER_ACCESS_COOKIE,
  OWNER_REFRESH_COOKIE,
  REFRESH_COOKIE,
  resolveCookieMode,
  setOwnerSessionCookies,
  setSessionCookies,
} from './auth-cookie.policy';

/**
 * These tests exist because the failure they catch is invisible to every
 * functional test.
 *
 * Drop `httpOnly` and every login still works, every request still succeeds,
 * every E2E spec still passes — and the feature is a no-op, because JavaScript
 * can read the credential again. The only way to notice is to assert on the
 * flags.
 */

/** Capture `res.cookie(...)` calls without a real HTTP response. */
function fakeRes() {
  const calls: Array<{ name: string; value: string; options: Record<string, any> }> = [];
  const cleared: Array<{ name: string; options: Record<string, any> }> = [];
  const res: any = {
    cookie: (name: string, value: string, options: Record<string, any>) => {
      calls.push({ name, value, options });
      return res;
    },
    clearCookie: (name: string, options: Record<string, any>) => {
      cleared.push({ name, options });
      return res;
    },
  };
  return { res, calls, cleared };
}

const SECURE = { secure: true };
const LOCAL = { secure: false };
const TTL = { accessMs: 900_000, refreshMs: 604_800_000 };

describe('resolveCookieMode', () => {
  it.each([
    ['off', 'off'],
    ['dual', 'dual'],
    ['on', 'on'],
    ['ON', 'on'],
    ['  Dual  ', 'dual'],
  ])('parses %s as %s', (raw, expected) => {
    expect(resolveCookieMode(raw)).toBe(expected);
  });

  it.each([undefined, null, '', 'true', 'yes', '1', 'enable', 'onnn'])(
    'falls back to off for %s — never to a cookie mode',
    (raw) => {
      // A typo in an env file must not switch an authentication mechanism on.
      expect(resolveCookieMode(raw)).toBe('off');
    },
  );

  it('knows which modes use cookies and which return body tokens', () => {
    expect(cookiesEnabled('off')).toBe(false);
    expect(cookiesEnabled('dual')).toBe(true);
    expect(cookiesEnabled('on')).toBe(true);

    expect(bodyTokensEnabled('off')).toBe(true);
    expect(bodyTokensEnabled('dual')).toBe(true);
    // The whole point of `on`: no token in a place JavaScript can read.
    expect(bodyTokensEnabled('on')).toBe(false);
  });
});

describe('cookieEnvironment', () => {
  it('is secure in production and staging', () => {
    expect(cookieEnvironment('production').secure).toBe(true);
    expect(cookieEnvironment('staging').secure).toBe(true);
    expect(cookieEnvironment('PRODUCTION').secure).toBe(true);
  });

  it('is not secure locally, where the app runs on http://localhost', () => {
    // A Secure cookie is never sent back over http, which would look exactly
    // like "login works, then every request 401s".
    expect(cookieEnvironment('development').secure).toBe(false);
    expect(cookieEnvironment('test').secure).toBe(false);
    expect(cookieEnvironment(undefined).secure).toBe(false);
  });
});

describe('access cookie', () => {
  it('is httpOnly, secure, Lax, root-scoped, and lives for the token TTL', () => {
    const { res, calls } = fakeRes();
    setSessionCookies(res, SECURE, { accessToken: 'at-1' }, TTL);

    const access = calls.find((c) => c.name === ACCESS_COOKIE);
    expect(access).toBeDefined();
    expect(access!.value).toBe('at-1');
    // The single most important assertion in this file. If this ever fails,
    // the entire feature has silently become decoration.
    expect(access!.options.httpOnly).toBe(true);
    expect(access!.options.secure).toBe(true);
    expect(access!.options.sameSite).toBe('lax');
    expect(access!.options.path).toBe('/');
    expect(access!.options.maxAge).toBe(900_000);
  });

  it('is Lax rather than Strict so a link from an email still works', () => {
    // Strict drops the cookie on any top-level navigation into the app, which
    // presents as "I clicked my link and it logged me out" — a bug that is very
    // hard to trace back to a cookie attribute.
    const { res, calls } = fakeRes();
    setSessionCookies(res, SECURE, { accessToken: 'at' }, TTL);
    expect(calls.find((c) => c.name === ACCESS_COOKIE)!.options.sameSite).toBe('lax');
  });

  it('relaxes Secure only outside production', () => {
    const { res, calls } = fakeRes();
    setSessionCookies(res, LOCAL, { accessToken: 'at' }, TTL);
    expect(calls.find((c) => c.name === ACCESS_COOKIE)!.options.secure).toBe(false);
  });

  it('is never signed, so an earlier deployment cannot invalidate it', () => {
    const { res, calls } = fakeRes();
    setSessionCookies(res, SECURE, { accessToken: 'at' }, TTL);
    expect(calls.find((c) => c.name === ACCESS_COOKIE)!.options.signed).toBe(false);
  });
});

describe('refresh cookie', () => {
  it('is httpOnly, Strict, and path-scoped to the auth routes', () => {
    const { res, calls } = fakeRes();
    setSessionCookies(res, SECURE, { accessToken: 'at', refreshToken: 'rt-1' }, TTL);

    const refresh = calls.find((c) => c.name === REFRESH_COOKIE);
    expect(refresh).toBeDefined();
    expect(refresh!.value).toBe('rt-1');
    expect(refresh!.options.httpOnly).toBe(true);
    expect(refresh!.options.secure).toBe(true);
    expect(refresh!.options.sameSite).toBe('strict');
    // Path scoping is why the long-lived credential is not attached to the
    // other ~99% of requests.
    expect(refresh!.options.path).toBe('/api/v1/auth');
  });

  it('is not set when the server returned no refresh token', () => {
    const { res, calls } = fakeRes();
    setSessionCookies(res, SECURE, { accessToken: 'at', refreshToken: null }, TTL);
    expect(calls.find((c) => c.name === REFRESH_COOKIE)).toBeUndefined();
  });
});

describe('owner cookies', () => {
  it('uses separate names from the tenant cookies', () => {
    // Sharing a name would let a tenant login silently overwrite an owner
    // session in the same browser, with no error to show for it.
    expect(OWNER_ACCESS_COOKIE).not.toBe(ACCESS_COOKIE);
    expect(OWNER_REFRESH_COOKIE).not.toBe(REFRESH_COOKIE);

    const { res, calls } = fakeRes();
    setOwnerSessionCookies(res, SECURE, { accessToken: 'owner-at', refreshToken: 'owner-rt' }, TTL);
    expect(calls.map((c) => c.name).sort()).toEqual(
      [OWNER_ACCESS_COOKIE, OWNER_REFRESH_COOKIE].sort(),
    );
    expect(calls.find((c) => c.name === OWNER_ACCESS_COOKIE)!.options.httpOnly).toBe(true);
  });
});

describe('clearing', () => {
  it('clears every session cookie with a matching path', () => {
    // `clearCookie` with a different path than was set is a silent no-op: the
    // browser keeps the original and "logout does nothing".
    const { res, cleared } = fakeRes();
    clearSessionCookies(res, SECURE);

    const names = cleared.map((c) => c.name);
    for (const name of ALL_SESSION_COOKIES) expect(names).toContain(name);
    expect(names).toContain(CSRF_COOKIE);

    const refreshClear = cleared.find((c) => c.name === REFRESH_COOKIE)!;
    expect(refreshClear.options.path).toBe('/api/v1/auth');
    const accessClear = cleared.find((c) => c.name === ACCESS_COOKIE)!;
    expect(accessClear.options.path).toBe('/');
  });

  it('clears the CSRF cookie as readable, matching how it was set', () => {
    const { res, cleared } = fakeRes();
    clearSessionCookies(res, SECURE);
    expect(cleared.find((c) => c.name === CSRF_COOKIE)!.options.httpOnly).toBe(false);
  });
});
