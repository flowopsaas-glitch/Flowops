import {
  ownerJwtFromRequest,
  ownerRefreshTokenFromRequest,
  refreshTokenFromRequest,
  tenantJwtFromRequest,
} from './jwt-extractors';
import { ACCESS_COOKIE, OWNER_ACCESS_COOKIE, OWNER_REFRESH_COOKIE, REFRESH_COOKIE } from './auth-cookie.policy';

/**
 * Precedence is the thing worth testing here.
 *
 * "Try the cookie, else the header" has no defined answer when both are present
 * and disagree — and that case is reachable: a browser with a stale cookie after
 * a logout in another tab, or during an impersonation switch, sends both. Which
 * one wins decides who the caller is.
 */

const req = (headers: Record<string, any> = {}, cookies: Record<string, any> = {}) =>
  ({ headers, cookies }) as any;

describe('tenantJwtFromRequest', () => {
  it('reads the Authorization header', () => {
    expect(tenantJwtFromRequest(req({ authorization: 'Bearer header-token' }))).toBe('header-token');
  });

  it('accepts a lowercase bearer prefix', () => {
    // HTTP header values are case-sensitive; the scheme is not. Rejecting
    // "bearer x" would break clients that normalise it.
    expect(tenantJwtFromRequest(req({ authorization: 'bearer lower-token' }))).toBe('lower-token');
  });

  it('falls back to the cookie when there is no header', () => {
    expect(tenantJwtFromRequest(req({}, { [ACCESS_COOKIE]: 'cookie-token' }))).toBe('cookie-token');
  });

  it('PREFERS the header when both are present', () => {
    // The rule, stated as a test. Preserving today's behaviour for existing
    // clients is the reason the header wins: adding cookies must not change
    // what an existing request resolves to.
    const both = req({ authorization: 'Bearer from-header' }, { [ACCESS_COOKIE]: 'from-cookie' });
    expect(tenantJwtFromRequest(both)).toBe('from-header');
  });

  it('returns null when neither is present, so passport 401s rather than 500s', () => {
    expect(tenantJwtFromRequest(req())).toBeNull();
  });

  it('ignores a malformed Authorization header and falls through to the cookie', () => {
    expect(
      tenantJwtFromRequest(req({ authorization: 'Token abc' }, { [ACCESS_COOKIE]: 'cookie-token' })),
    ).toBe('cookie-token');
  });

  it('ignores an empty or whitespace cookie', () => {
    expect(tenantJwtFromRequest(req({}, { [ACCESS_COOKIE]: '   ' }))).toBeNull();
    expect(tenantJwtFromRequest(req({}, { [ACCESS_COOKIE]: '' }))).toBeNull();
  });

  it('does not accept the owner cookie as a tenant token', () => {
    // Cross-reading the other identity's cookie is the impersonation bug in a
    // different costume.
    expect(tenantJwtFromRequest(req({}, { [OWNER_ACCESS_COOKIE]: 'owner-token' }))).toBeNull();
  });

  it('survives a request with no cookie parser attached', () => {
    expect(tenantJwtFromRequest({ headers: {} } as any)).toBeNull();
  });
});

describe('ownerJwtFromRequest', () => {
  it('reads its own cookie, not the tenant one', () => {
    const both = req({}, { [OWNER_ACCESS_COOKIE]: 'owner-tok', [ACCESS_COOKIE]: 'tenant-tok' });
    expect(ownerJwtFromRequest(both)).toBe('owner-tok');
  });

  it('prefers the header', () => {
    const both = req({ authorization: 'Bearer h' }, { [OWNER_ACCESS_COOKIE]: 'c' });
    expect(ownerJwtFromRequest(both)).toBe('h');
  });
});

describe('refresh token extraction', () => {
  it('prefers the body token, so existing clients are unchanged', () => {
    const r = req({}, { [REFRESH_COOKIE]: 'cookie-rt' });
    expect(refreshTokenFromRequest(r, 'body-rt')).toBe('body-rt');
  });

  it('falls back to the refresh cookie', () => {
    expect(refreshTokenFromRequest(req({}, { [REFRESH_COOKIE]: 'cookie-rt' }))).toBe('cookie-rt');
  });

  it('returns null when neither is present', () => {
    expect(refreshTokenFromRequest(req())).toBeNull();
  });

  it('does not accept the owner refresh cookie for a tenant refresh', () => {
    expect(refreshTokenFromRequest(req({}, { [OWNER_REFRESH_COOKIE]: 'owner-rt' }))).toBeNull();
  });

  it('extracts the owner refresh token from its own cookie', () => {
    expect(ownerRefreshTokenFromRequest(req({}, { [OWNER_REFRESH_COOKIE]: 'owner-rt' }))).toBe(
      'owner-rt',
    );
  });
});
