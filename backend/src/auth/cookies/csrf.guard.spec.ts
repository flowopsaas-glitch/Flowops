import { ForbiddenException } from '@nestjs/common';
import { CsrfGuard } from './csrf.guard';
import { CSRF_COOKIE, CSRF_HEADER } from './auth-cookie.policy';

/**
 * The guard has three jobs, and each has a failure mode that costs a different
 * kind of pain:
 *
 *  - enforcing while `AUTH_COOKIE_MODE` is off → every existing header-based
 *    client starts getting 403s on a deploy that changed nothing;
 *  - not enforcing while it is on → the CSRF protection is decorative;
 *  - ignoring `@Public()` → login itself 403s, and nobody can sign in.
 */

const TOKEN = 'f'.repeat(64);

function build(mode: string | undefined, opts: { isPublic?: boolean } = {}) {
  const reflector = {
    getAllAndOverride: () => opts.isPublic ?? false,
  } as any;
  const config = { get: (key: string) => (key === 'AUTH_COOKIE_MODE' ? mode : undefined) } as any;
  return new CsrfGuard(reflector, config);
}

function ctx(req: any) {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as any;
}

const post = (over: Record<string, any> = {}) => ({
  method: 'POST',
  path: '/api/v1/waybills',
  headers: {},
  cookies: {},
  ...over,
});

describe('with cookies off', () => {
  it('allows everything, including a request with no token at all', () => {
    // Nothing is cookie-authenticated, so there is nothing to protect. Enforcing
    // here would break every header client the moment the flag was added.
    for (const mode of ['off', undefined, 'nonsense']) {
      expect(build(mode).canActivate(ctx(post()))).toBe(true);
    }
  });
});

describe.each(['dual', 'on'])('with cookies %s', (mode) => {
  it('rejects a state-changing request with no CSRF token', () => {
    expect(() => build(mode).canActivate(ctx(post()))).toThrow(ForbiddenException);
  });

  it('rejects a mismatched token', () => {
    const req = post({ cookies: { [CSRF_COOKIE]: TOKEN }, headers: { [CSRF_HEADER]: 'e'.repeat(64) } });
    expect(() => build(mode).canActivate(ctx(req))).toThrow(ForbiddenException);
  });

  it('allows a matching pair', () => {
    const req = post({ cookies: { [CSRF_COOKIE]: TOKEN }, headers: { [CSRF_HEADER]: TOKEN } });
    expect(build(mode).canActivate(ctx(req))).toBe(true);
  });

  it('allows safe methods without a token', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      expect(build(mode).canActivate(ctx(post({ method })))).toBe(true);
    }
  });

  it('allows @Public() routes without a token', () => {
    // Login has no session yet, so requiring a CSRF token there makes signing in
    // impossible — a total outage that looks like a permissions bug.
    expect(build(mode, { isPublic: true }).canActivate(ctx(post()))).toBe(true);
  });

  it('does not leak which half of the check failed', () => {
    // The reason goes to the log; a remote caller gets one message. Telling an
    // attacker whether the cookie or the header was missing is a free hint.
    for (const req of [
      post(),
      post({ cookies: { [CSRF_COOKIE]: TOKEN } }),
      post({ cookies: { [CSRF_COOKIE]: TOKEN }, headers: { [CSRF_HEADER]: 'x'.repeat(64) } }),
    ]) {
      try {
        build(mode).canActivate(ctx(req));
        throw new Error('should have thrown');
      } catch (err: any) {
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err.message).toContain('CSRF token');
        expect(err.message).not.toMatch(/missing_cookie|missing_header|mismatch/);
      }
    }
  });
});
