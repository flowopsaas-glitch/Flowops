import { accessTokenTtlMs } from './access-token-ttl';

/**
 * The cookie `maxAge` is derived from this, and the first version derived it with
 * a hand-rolled `endsWith('m')` chain and a silent 15-minute fallback. That
 * fallback is the bug: `JWT_EXPIRES_IN=2d` produced a cookie that expired in 15
 * minutes while the token lived two days. The browser stops sending a credential
 * the server still accepts, and the symptom (random 401s) points nowhere near the
 * config.
 *
 * So the conversion is exhaustive over the units `jsonwebtoken` accepts, and
 * returns `null` — never a guess — when it cannot be sure.
 */

describe('accessTokenTtlMs', () => {
  it.each([
    ['15m', 900_000],
    ['1h', 3_600_000],
    ['7d', 604_800_000],
    ['1w', 604_800_000],
    ['30s', 30_000],
    ['500ms', 500],
    ['1y', 31_536_000_000],
  ])('converts %s exactly', (input, expected) => {
    expect(accessTokenTtlMs(input)).toBe(expected);
  });

  it('treats a bare string number as SECONDS, like jsonwebtoken does', () => {
    expect(accessTokenTtlMs('900')).toBe(900_000);
  });

  it('treats a bare number as SECONDS', () => {
    expect(accessTokenTtlMs(900)).toBe(900_000);
  });

  it('covers the unit the old hand-rolled parser silently broke on', () => {
    // '2d' fell through every branch and became 15 minutes.
    expect(accessTokenTtlMs('2d')).toBe(172_800_000);
    expect(accessTokenTtlMs('2d')).not.toBe(15 * 60_000);
  });

  it.each(['', '0', '0s', '-5m', '15 minutes', 'abc', 'm'])(
    'returns null rather than guessing for %s',
    (input) => {
      // null forces the caller to be explicit. A silent default here is how a
      // cookie ends up disagreeing with its token.
      expect(accessTokenTtlMs(input)).toBeNull();
    },
  );
});
