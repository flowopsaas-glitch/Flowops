import { describe, it, expect } from 'vitest';
import {
  REFRESH_SKEW_MS,
  MIN_REFRESH_DELAY_MS,
  MAX_TOKEN_LIFETIME_MS,
  TRANSIENT_STATUSES,
  decodeJwtPayload,
  tokenExpiryMs,
  refreshDelayMs,
  isFatalAuthFailure,
} from './tokenLifecycle';

/**
 * Build an unsigned JWT-shaped string. The payload is what matters here; this
 * module never verifies a signature, and testing with one would imply it does.
 */
function jwt(payload: Record<string, unknown>): string {
  // Encode as UTF-8 before base64. `btoa` accepts only Latin-1 and throws on
  // anything else, which is precisely the non-ASCII case this suite exists to
  // cover — the helper has to be as careful as the code under test.
  const b64url = (obj: Record<string, unknown>) => {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

describe('decodeJwtPayload', () => {
  it('reads a normal payload', () => {
    expect(decodeJwtPayload(jwt({ sub: 'u1', exp: 123 }))).toMatchObject({ sub: 'u1', exp: 123 });
  });

  it('survives non-ASCII claims', () => {
    // A tenant name in Afrikaans is ordinary data in this app. A naive atob()
    // plus JSON.parse corrupts it into a replacement character.
    expect(decodeJwtPayload(jwt({ name: 'Vervoer — Kúber' }))?.name).toBe('Vervoer — Kúber');
  });

  it('returns null for anything that is not a JWT', () => {
    for (const bad of [null, undefined, '', 'opaque-token', 'a.b', 'a.b.c.d']) {
      expect(decodeJwtPayload(bad as string | null)).toBeNull();
    }
  });

  it('returns null rather than throwing on a corrupt payload', () => {
    expect(decodeJwtPayload('aaa.bbb.ccc')).toBeNull();
  });
});

describe('tokenExpiryMs', () => {
  it('converts exp seconds to milliseconds', () => {
    expect(tokenExpiryMs(jwt({ exp: 1_800_000_000 }))).toBe(1_800_000_000_000);
  });

  it('is null when exp is missing or not a number', () => {
    expect(tokenExpiryMs(jwt({ sub: 'u1' }))).toBeNull();
    expect(tokenExpiryMs(jwt({ exp: 'soon' }))).toBeNull();
    expect(tokenExpiryMs(jwt({ exp: Number.POSITIVE_INFINITY }))).toBeNull();
  });
});

describe('refreshDelayMs', () => {
  it('schedules ahead of expiry by the skew', () => {
    const exp = Math.floor((NOW + 15 * 60_000) / 1000);
    expect(refreshDelayMs(jwt({ exp }), NOW)).toBe(15 * 60_000 - REFRESH_SKEW_MS);
  });

  it('never returns a delay shorter than the floor', () => {
    // A token already inside the skew window is the case that produces a
    // setTimeout(..., 0) refresh loop if it is not clamped.
    const exp = Math.floor((NOW + 10_000) / 1000);
    expect(refreshDelayMs(jwt({ exp }), NOW)).toBe(MIN_REFRESH_DELAY_MS);
  });

  it('clamps even when the token is already expired', () => {
    const exp = Math.floor((NOW - 30_000) / 1000);
    expect(refreshDelayMs(jwt({ exp }), NOW)).toBe(MIN_REFRESH_DELAY_MS);
  });

  it('does not schedule when the token is long past expiry', () => {
    // The next request will 401 first; a scheduled refresh adds nothing.
    const exp = Math.floor((NOW - 10 * 60_000) / 1000);
    expect(refreshDelayMs(jwt({ exp }), NOW)).toBeNull();
  });

  it('does not schedule from an unreadable token', () => {
    expect(refreshDelayMs('opaque', NOW)).toBeNull();
    expect(refreshDelayMs(null, NOW)).toBeNull();
  });

  it('does not schedule from implausible expiry', () => {
    // Note the boundary moved: this used to reject anything over 24h, which also
    // rejected legitimate long tokens and silently disabled proactive refresh
    // for them. The cutoff is now MAX_TOKEN_LIFETIME_MS (30 days) and exists
    // only to catch a garbled payload, not to police session length.
    const exp = Math.floor((NOW + 400 * 24 * 60 * 60_000) / 1000);
    expect(MAX_TOKEN_LIFETIME_MS).toBe(30 * 24 * 60 * 60_000);
    expect(refreshDelayMs(jwt({ exp }), NOW)).toBeNull();
  });
});

describe('isFatalAuthFailure', () => {
  it('treats a rejected or forbidden token as fatal', () => {
    expect(isFatalAuthFailure({ response: { status: 401 } })).toBe(true);
    expect(isFatalAuthFailure({ response: { status: 403 } })).toBe(true);
  });

  it('does not end the session on a network failure', () => {
    // This is the regression that matters: `catch { clearAuth() }` logged people
    // out on a dropped signal. No response is not a verdict on the credential.
    expect(isFatalAuthFailure(new Error('Network Error'))).toBe(false);
    expect(isFatalAuthFailure({})).toBe(false);
    expect(isFatalAuthFailure(null)).toBe(false);
    expect(isFatalAuthFailure(undefined)).toBe(false);
  });

  it('does not end the session on a transient server or throttling response', () => {
    for (const status of TRANSIENT_STATUSES) {
      expect(isFatalAuthFailure({ response: { status } })).toBe(false);
    }
  });

  it('does not end the session on an unexpected 4xx', () => {
    // 400 from a malformed refresh request is a bug, not a rejected credential.
    // Logging the user out would hide the bug.
    expect(isFatalAuthFailure({ response: { status: 400 } })).toBe(false);
    expect(isFatalAuthFailure({ response: { status: 404 } })).toBe(false);
  });
});

describe('longer-lived tokens (impersonation, future configs)', () => {
  it('still schedules a refresh for a token beyond the 24h sanity cap', () => {
    // The cap exists to reject a garbled `exp` (30 days out is not an access
    // token), but an impersonation token from a differently-configured
    // deployment could legitimately exceed it. Refusing to arm there would
    // silently fall back to reactive refresh — the exact regression P0 #13 is
    // trying to avoid.
    const exp = Math.floor((NOW + 30 * 60 * 60_000) / 1000); // 30 hours
    const delay = refreshDelayMs(jwt({ exp }), NOW);
    expect(delay).not.toBeNull();
    // 30h minus the out-of-range float precision, minus the skew.
    expect(delay).toBe(30 * 60 * 60_000 - REFRESH_SKEW_MS);
  });

  it('still rejects an absurd expiry that is almost certainly not a duration', () => {
    const exp = Math.floor((NOW + 400 * 24 * 60 * 60_000) / 1000); // 400 days
    expect(refreshDelayMs(jwt({ exp }), NOW)).toBeNull();
  });
});
