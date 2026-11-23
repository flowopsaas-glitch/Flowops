import { requireJwtSecret } from './jwt-secret.util';

/**
 * The gap this closes is a DEVELOPMENT one, and it is easy to underrate.
 *
 * `main.ts` exits for a missing `JWT_SECRET` only when NODE_ENV is production,
 * because exiting in development would break `cp .env.example .env && npm run
 * start:dev`. The cost of that exception was that the strategies were built
 * with `secretOrKey: undefined`, and passport-jwt threw from inside its own
 * constructor with a message that names neither the variable nor the fix.
 *
 * These tests pin both halves: it refuses, and it refuses for a blank string
 * too — `JWT_SECRET=` in a .env file yields `''`, not `undefined`, and an empty
 * signing key is exactly as unusable as a missing one.
 */
const config = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as any;

describe('requireJwtSecret', () => {
  it('returns the trimmed secret when one is set', () => {
    expect(requireJwtSecret(config({ JWT_SECRET: '  real-secret  ' }))).toBe('real-secret');
  });

  it('refuses when unset', () => {
    expect(() => requireJwtSecret(config({}))).toThrow(/JWT_SECRET is not set/);
  });

  it('refuses a blank value — `JWT_SECRET=` in a .env is empty, not absent', () => {
    expect(() => requireJwtSecret(config({ JWT_SECRET: '' }))).toThrow(/not set \(or is blank\)/);
    expect(() => requireJwtSecret(config({ JWT_SECRET: '   ' }))).toThrow(/not set \(or is blank\)/);
  });

  it('names the variable, the fix and the consequence — not just "invalid options"', () => {
    let message = '';
    try {
      requireJwtSecret(config({}));
    } catch (e: any) {
      message = e.message;
    }
    expect(message).toContain('JWT_SECRET');
    expect(message).toContain('openssl rand -hex 32');
    expect(message).toContain('verify');
  });

  it('honours an alternative key so a second strategy can be checked too', () => {
    expect(requireJwtSecret(config({ JWT_REFRESH_SECRET: 'refresh-key' }), 'JWT_REFRESH_SECRET'))
      .toBe('refresh-key');
    expect(() => requireJwtSecret(config({ JWT_SECRET: 'present' }), 'JWT_REFRESH_SECRET'))
      .toThrow(/JWT_REFRESH_SECRET is not set/);
  });
});
