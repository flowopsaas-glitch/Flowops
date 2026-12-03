/**
 * Real-HTTP proof that a cookie-only token rotation works.
 *
 * WHY THIS FILE EXISTS, AND WHY THE CONTROLLER UNIT TEST WAS NOT ENOUGH
 * --------------------------------------------------------------------
 * `auth.controller.cookies.spec.ts` calls `controller.refresh({} as any, ...)`
 * directly. That skips two things that only exist in a running app:
 *
 *   1. the global `ValidationPipe`, so a `@IsString()` `refreshToken` that was
 *      REQUIRED never rejected the empty body;
 *   2. `cookieParser`, so `req.cookies` was an object I constructed rather than
 *      one the middleware produced.
 *
 * Both omissions were real, and the first one shipped: `RefreshDto.refreshToken`
 * was required, cookie mode deliberately sends `{}`, and every refresh answered
 * `400 refreshToken must be a string`. Ten unit tests passed while the feature
 * was broken on its primary path — the session would simply die at the first
 * refresh instead of living its full 7 days.
 *
 * So this spec boots a real Nest application with the real pipe, the real cookie
 * parser and the real prefix, sends real HTTP, and asserts status codes. It lives
 * in `test/e2e/` because that is the directory CI's `test:e2e` step runs.
 *
 * Status codes are 200, not 201: the controller declares
 * `@HttpCode(HttpStatus.OK)` on every one of these routes, and the first draft of
 * this file asserting 201 was wrong — a reminder that the real HTTP layer beats
 * what I remember writing.
 *
 * The `AuthService` is doubled on purpose — this is about the HTTP boundary, not
 * about token issuance, and a database-backed test would make an auth-routing
 * bug look like a database bug.
 */

import { INestApplication, UnauthorizedException, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import * as cookieParser from 'cookie-parser';
import { fetch as undiciFetch } from 'undici';
import { AuthController } from '../../src/auth/auth.controller';
import { AuthService } from '../../src/auth/auth.service';
import { TransformInterceptor } from '../../src/common/interceptors/transform.interceptor';
import { HttpExceptionFilter } from '../../src/common/filters/http-exception.filter';
import { ACCESS_COOKIE, CSRF_COOKIE, REFRESH_COOKIE } from '../../src/auth/cookies/auth-cookie.policy';

const SESSION = {
  access_token: 'AT-rotated',
  refresh_token: 'RT-rotated',
  user: { id: 'u1', email: 'a@b.c' },
};

describe('POST /api/v1/auth/refresh over real HTTP', () => {
  let app: INestApplication;
  let base: string;
  let service: { refresh: jest.Mock; ownerRefresh: jest.Mock };
  const values: Record<string, string | undefined> = {};

  const post = (path: string, body: unknown, cookie?: string) =>
    undiciFetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });

  async function boot(mode: string) {
    values.AUTH_COOKIE_MODE = mode;
    values.NODE_ENV = 'test';
    values.JWT_EXPIRES_IN = '15m';

    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: service },
        { provide: JwtService, useValue: { sign: () => 'signed' } },
        {
          provide: require('@nestjs/config').ConfigService,
          useValue: { get: (key: string) => values[key] },
        },
      ],
    }).compile();

    const instance = moduleRef.createNestApplication();
    instance.setGlobalPrefix('api/v1');
    // The SAME pipe configuration as main.ts. A different one here would test a
    // system that does not exist.
    instance.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }),
    );
    instance.use(cookieParser());
    // Both of these shape the response a real client sees. Without them this
    // spec would assert against an envelope that does not exist in production —
    // the first draft did exactly that and "failed" on a correct response.
    instance.useGlobalFilters(new HttpExceptionFilter());
    instance.useGlobalInterceptors(new TransformInterceptor());
    await instance.listen(0, '127.0.0.1');
    const address = instance.getHttpServer().address();
    base = `http://127.0.0.1:${typeof address === 'object' ? address.port : 0}`;
    return instance;
  }

  beforeEach(() => {
    service = {
      refresh: jest.fn(async () => SESSION),
      ownerRefresh: jest.fn(async () => SESSION),
    };
  });

  afterEach(async () => {
    await app?.close();
    app = undefined as unknown as INestApplication;
  });

  describe('cookie mode on', () => {
    beforeEach(async () => {
      app = await boot('on');
    });

    it('accepts an EMPTY body when the refresh token is a cookie', async () => {
      // The exact request a browser makes. A 400 here means the DTO is required
      // again — the regression this file was written for.
      const res = await post('/api/v1/auth/refresh', {}, `${REFRESH_COOKIE}=RT-from-cookie`);

      expect(res.status).toBe(200);
      expect(service.refresh).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: 'RT-from-cookie' }),
      );
    });

    it('rotates the cookies and keeps the token out of the body', async () => {
      const res = await post('/api/v1/auth/refresh', {}, `${REFRESH_COOKIE}=RT-from-cookie`);

      const setCookies = res.headers.getSetCookie?.() ?? [];
      const setCookie = setCookies.join('\n');
      // Per-cookie, because the joined header is comma-separated and a pattern
      // spanning cookies will match attributes from the wrong one.
      const attrsFor = (name: string) =>
        setCookies.find((c) => c.startsWith(`${name}=`)) ?? '';
      const accessAttrs = attrsFor(ACCESS_COOKIE);
      expect(setCookie).toContain(`${ACCESS_COOKIE}=AT-rotated`);
      expect(setCookie).toContain(`${REFRESH_COOKIE}=RT-rotated`);
      // The whole point of `on`: no token anywhere JavaScript can read it.
      expect(accessAttrs).toContain('HttpOnly');
      // The CSRF cookie must NOT be HttpOnly — it has to be readable to be echoed.
      expect(attrsFor(CSRF_COOKIE)).not.toContain('HttpOnly');

      const body: any = await res.json();
      expect(JSON.stringify(body)).not.toContain('AT-rotated');
      expect(JSON.stringify(body)).not.toContain('RT-rotated');
      expect(body.data?.access_token).toBeUndefined();
      // ...but the client still gets something to echo.
      expect(typeof body.data?.csrf_token).toBe('string');
      expect(setCookie).toContain(CSRF_COOKIE);
    });

    it('answers 401 — not 400 — when no token is presented at all', async () => {
      // 400 would send a client hunting for a malformed body when the real
      // problem is a missing credential.
      const res = await post('/api/v1/auth/refresh', {});
      expect(res.status).toBe(401);
      expect(service.refresh).not.toHaveBeenCalled();
    });

    it('propagates a rejected rotation as 401, not a 500', async () => {
      service.refresh.mockRejectedValueOnce(new UnauthorizedException('Refresh token invalid'));
      const res = await post('/api/v1/auth/refresh', { refreshToken: 'stale' });
      expect(res.status).toBe(401);
    });
  });

  describe('cookies off — existing clients must be untouched', () => {
    beforeEach(async () => {
      app = await boot('off');
    });

    it('accepts a body token and returns both tokens', async () => {
      const res = await post('/api/v1/auth/refresh', { refreshToken: 'RT-from-body' });

      expect(res.status).toBe(200);
      expect(service.refresh).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: 'RT-from-body' }),
      );
      const body: any = await res.json();
      expect(body.data?.access_token).toBe('AT-rotated');
      expect(body.data?.refresh_token).toBe('RT-rotated');
    });

    it('prefers the body token over a cookie when both are present', async () => {
      // The documented precedence rule, at the HTTP layer this time.
      const res = await post(
        '/api/v1/auth/refresh',
        { refreshToken: 'RT-from-body' },
        `${REFRESH_COOKIE}=RT-from-cookie`,
      );
      expect(res.status).toBe(200);
      expect(service.refresh).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: 'RT-from-body' }),
      );
    });

    it('sets no cookies', async () => {
      const res = await post('/api/v1/auth/refresh', { refreshToken: 'RT-from-body' });
      expect(String(res.headers.getSetCookie?.() ?? '')).not.toContain(ACCESS_COOKIE);
    });
  });

  describe('dual — cookies win, so `dual` really is a soak', () => {
    beforeEach(async () => {
      app = await boot('dual');
    });

    it('sets the cookies AND returns the token for non-browser clients', async () => {
      // Both channels exist on purpose: the browser must use cookies, the API
      // client has no cookie jar and needs the body.
      const res = await post('/api/v1/auth/refresh', { refreshToken: 'RT-from-body' });
      const setCookie = String(res.headers.getSetCookie?.() ?? '');
      expect(setCookie).toContain(ACCESS_COOKIE);

      const body: any = await res.json();
      expect(body.data?.access_token).toBe('AT-rotated');
      expect(typeof body.data?.csrf_token).toBe('string');
    });

    it('still rotates correctly when the token arrives by cookie', async () => {
      const res = await post('/api/v1/auth/refresh', {}, `${REFRESH_COOKIE}=RT-cookie`);
      expect(res.status).toBe(200);
      expect(service.refresh).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: 'RT-cookie' }),
      );
      // The csrf_token in the body is what tells the CLIENT to prefer cookies —
      // which is the mechanism that makes this mode a genuine soak.
      const body: any = await res.json();
      expect(typeof body.data?.csrf_token).toBe('string');
    });
  });

  describe('input validation still holds', () => {
    beforeEach(async () => {
      app = await boot('dual');
    });

    it('rejects a non-string token rather than passing it to the service', async () => {
      const res = await post('/api/v1/auth/refresh', { refreshToken: { evil: true } });
      expect(res.status).toBe(400);
      expect(service.refresh).not.toHaveBeenCalled();
    });
  });
});
