import { AuthController } from './auth.controller';
import {
  ACCESS_COOKIE,
  CSRF_COOKIE,
  OWNER_ACCESS_COOKIE,
  REFRESH_COOKIE,
} from './cookies/auth-cookie.policy';

/**
 * The controller is where the mode actually changes behaviour, so this is where
 * the "the token is not in the body" assertion belongs.
 *
 * A regression that returns the token in `on` mode would make the entire cookie
 * feature decorative while every login test still passed — the client would
 * simply store it again. That is the specific failure this file exists for.
 */

function fakeRes() {
  const cookies: Array<{ name: string; value: string; options: any }> = [];
  const cleared: string[] = [];
  const res: any = {
    cookie: (name: string, value: string, options: any) => {
      cookies.push({ name, value, options });
      return res;
    },
    clearCookie: (name: string) => {
      cleared.push(name);
      return res;
    },
  };
  return { res, cookies, cleared };
}

function build(mode: string | undefined, nodeEnv = 'production') {
  const values: Record<string, any> = {
    AUTH_COOKIE_MODE: mode,
    NODE_ENV: nodeEnv,
    JWT_EXPIRES_IN: '15m',
  };
  const config = { get: (key: string) => values[key] } as any;
  const tokens: Record<string, any> = {};
  const service: any = {
    login: jest.fn(async () => ({
      access_token: 'at-tenant',
      refresh_token: 'rt-tenant',
      user: { id: 'u1', email: 'a@b.c' },
    })),
    ownerLogin: jest.fn(async () => ({
      access_token: 'at-owner',
      refresh_token: 'rt-owner',
      user: { id: 'o1' },
    })),
    refresh: jest.fn(async () => ({ access_token: 'at-new', refresh_token: 'rt-new' })),
    ownerRefresh: jest.fn(async () => ({ access_token: 'at-owner-new', refresh_token: 'rt-owner-new' })),
    logout: jest.fn(async () => ({ message: 'Logged out successfully' })),
  };
  return { controller: new AuthController(service, config), service, tokens };
}

const req = (cookies: Record<string, string> = {}) =>
  ({ headers: {}, cookies, ip: '127.0.0.1' }) as any;

describe('mode off — today’s behaviour exactly', () => {
  it('returns the tokens in the body and sets no cookies', async () => {
    const { controller, service } = build('off');
    const { res, cookies } = fakeRes();
    const out: any = await controller.login({ email: 'a@b.c', password: 'x' } as any, req(), res);

    expect(out.access_token).toBe('at-tenant');
    expect(out.refresh_token).toBe('rt-tenant');
    expect(cookies).toHaveLength(0);
    expect(service.login).toHaveBeenCalled();
  });

  it('is what an unset or malformed flag resolves to', async () => {
    for (const mode of [undefined, 'yes', 'true']) {
      const { controller } = build(mode);
      const { res, cookies } = fakeRes();
      const out: any = await controller.login({ email: 'a@b.c', password: 'x' } as any, req(), res);
      expect(out.access_token).toBe('at-tenant');
      expect(cookies).toHaveLength(0);
    }
  });
});

describe('mode dual — the safety valve', () => {
  it('sets the cookies AND still returns the tokens', async () => {
    // Both paths work, so a rollback is a config change rather than a deploy
    // and an old client keeps working untouched.
    const { controller } = build('dual');
    const { res, cookies } = fakeRes();
    const out: any = await controller.login({ email: 'a@b.c', password: 'x' } as any, req(), res);

    expect(out.access_token).toBe('at-tenant');
    expect(out.refresh_token).toBe('rt-tenant');

    const access = cookies.find((c) => c.name === ACCESS_COOKIE)!;
    expect(access.value).toBe('at-tenant');
    expect(access.options.httpOnly).toBe(true);
    expect(access.options.secure).toBe(true);
    expect(cookies.find((c) => c.name === REFRESH_COOKIE)!.value).toBe('rt-tenant');
  });

  it('exposes a CSRF token the client can echo', async () => {
    const { controller } = build('dual');
    const { res, cookies } = fakeRes();
    const out: any = await controller.login({ email: 'a@b.c', password: 'x' } as any, req(), res);
    expect(out.csrf_token).toMatch(/^[0-9a-f]{64}$/);
    expect(cookies.find((c) => c.name === CSRF_COOKIE)!.value).toBe(out.csrf_token);
  });

  it('uses a secure cookie in production and a plain one locally', async () => {
    const prod = build('dual', 'production');
    const prodRes = fakeRes();
    await prod.controller.login({ email: 'a@b.c', password: 'x' } as any, req(), prodRes.res);
    expect(prodRes.cookies.find((c) => c.name === ACCESS_COOKIE)!.options.secure).toBe(true);

    const dev = build('dual', 'development');
    const devRes = fakeRes();
    await dev.controller.login({ email: 'a@b.c', password: 'x' } as any, req(), devRes.res);
    // A Secure cookie over http://localhost is never sent back, which presents
    // as "login works, then every request 401s".
    expect(devRes.cookies.find((c) => c.name === ACCESS_COOKIE)!.options.secure).toBe(false);
  });
});

describe('mode on — the token must not be readable by JavaScript', () => {
  it('omits the access and refresh tokens from the body', async () => {
    const { controller } = build('on');
    const { res } = fakeRes();
    const out: any = await controller.login({ email: 'a@b.c', password: 'x' } as any, req(), res);

    // THE assertion for this whole feature.
    expect(out.access_token).toBeUndefined();
    expect(out.refresh_token).toBeUndefined();
    // Everything else the client needs is still there.
    expect(out.user).toEqual({ id: 'u1', email: 'a@b.c' });
    expect(out.csrf_token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('still sets the cookies', async () => {
    const { controller } = build('on');
    const { res, cookies } = fakeRes();
    await controller.login({ email: 'a@b.c', password: 'x' } as any, req(), res);
    expect(cookies.find((c) => c.name === ACCESS_COOKIE)!.value).toBe('at-tenant');
  });

  it('never leaks a token under a different key', async () => {
    // A spread that forgot to delete one field, or an alias added later, would
    // quietly re-open the hole. Assert the serialised body contains neither
    // token value anywhere.
    const { controller } = build('on');
    const { res } = fakeRes();
    const out: any = await controller.login({ email: 'a@b.c', password: 'x' } as any, req(), res);
    const serialised = JSON.stringify(out);
    expect(serialised).not.toContain('at-tenant');
    expect(serialised).not.toContain('rt-tenant');
    expect(serialised).not.toContain('access_token');
    expect(serialised).not.toContain('refresh_token');
  });
});

describe('refresh', () => {
  it('accepts the refresh token from the cookie when the body has none', async () => {
    const { controller, service } = build('on');
    const { res } = fakeRes();
    await controller.refresh(
      {} as any,
      req({ [REFRESH_COOKIE]: 'rt-from-cookie' }),
      res,
    );
    expect(service.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: 'rt-from-cookie' }),
    );
  });

  it('prefers a body token, so existing clients are unchanged', async () => {
    const { controller, service } = build('dual');
    const { res } = fakeRes();
    await controller.refresh({ refreshToken: 'rt-from-body' } as any, req(), res);
    expect(service.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: 'rt-from-body' }),
    );
  });

  it('rotates the cookies on the response', async () => {
    const { controller } = build('dual');
    const { res, cookies } = fakeRes();
    await controller.refresh({ refreshToken: 'rt-x' } as any, req(), res);
    expect(cookies.find((c) => c.name === ACCESS_COOKIE)!.value).toBe('at-new');
    expect(cookies.find((c) => c.name === REFRESH_COOKIE)!.value).toBe('rt-new');
  });

  it('omits the new tokens from the body in on mode', async () => {
    const { controller } = build('on');
    const { res } = fakeRes();
    const out: any = await controller.refresh({ refreshToken: 'rt-x' } as any, req(), res);
    expect(out.access_token).toBeUndefined();
    expect(out.refresh_token).toBeUndefined();
  });
});

describe('owner endpoints', () => {
  it('sets owner cookies, not tenant cookies', async () => {
    const { controller } = build('dual');
    const { res, cookies } = fakeRes();
    await controller.ownerLogin({ email: 'o@b.c', password: 'x' } as any, req(), res);
    expect(cookies.find((c) => c.name === OWNER_ACCESS_COOKIE)!.value).toBe('at-owner');
    expect(cookies.find((c) => c.name === ACCESS_COOKIE)).toBeUndefined();
  });

  it('omits the owner token from the body in on mode', async () => {
    const { controller } = build('on');
    const { res } = fakeRes();
    const out: any = await controller.ownerLogin({ email: 'o@b.c', password: 'x' } as any, req(), res);
    expect(out.access_token).toBeUndefined();
    expect(out.user).toEqual({ id: 'o1' });
  });

  it('reads the owner refresh token from its own cookie', async () => {
    const { controller, service } = build('on');
    const { res } = fakeRes();
    await controller.ownerRefresh(
      {} as any,
      req({ flowops_owner_rt: 'owner-rt-cookie' }),
      res,
    );
    expect(service.ownerRefresh).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: 'owner-rt-cookie' }),
    );
  });
});

describe('logout', () => {
  it('clears every cookie, in every mode', async () => {
    // Even in `off`: a browser may hold cookies from a deployment that ran with
    // the flag on, and leaving them behind is a credential the user cannot see
    // or remove.
    for (const mode of ['off', 'dual', 'on']) {
      const { controller } = build(mode);
      const { res, cleared } = fakeRes();
      await controller.logout({ id: 'u1' }, {}, req(), res);
      expect(cleared).toEqual(
        expect.arrayContaining([ACCESS_COOKIE, REFRESH_COOKIE, OWNER_ACCESS_COOKIE, CSRF_COOKIE]),
      );
    }
  });

  it('revokes using the refresh token from the cookie when the body has none', async () => {
    const { controller, service } = build('on');
    const { res } = fakeRes();
    await controller.logout({ id: 'u1' }, {}, req({ [REFRESH_COOKIE]: 'rt-cookie' }), res);
    expect(service.logout).toHaveBeenCalledWith('u1', 'rt-cookie');
  });
});
