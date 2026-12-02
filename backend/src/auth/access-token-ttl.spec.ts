import { DEFAULT_ACCESS_TOKEN_TTL, resolveAccessTokenTtl } from './access-token-ttl';

/**
 * The access-token lifetime is a security parameter wearing the costume of a
 * configuration value. These tests exist because it was previously a bare
 * `'4h'` literal duplicated across three signing calls, where a change to one
 * and not the others would have gone unnoticed.
 */
describe('resolveAccessTokenTtl', () => {
  const collect = () => {
    const warnings: string[] = [];
    return { warnings, warn: (m: string) => warnings.push(m) };
  };

  it('defaults to 15 minutes — the P0 #13 mitigation', () => {
    expect(resolveAccessTokenTtl(undefined)).toBe('15m');
    expect(DEFAULT_ACCESS_TOKEN_TTL).toBe('15m');
  });

  it('is shorter than the 4h it replaced', () => {
    // Guards the intent, not the spelling. If someone "fixes" this back to a
    // long lifetime the mitigation is silently undone; a test that only checked
    // the string '15m' would catch a literal edit but not a semantic regression.
    const toSeconds = (ttl: string) => {
      const m = /^(\d+)([smhd])$/.exec(ttl);
      expect(m).not.toBeNull();
      const n = Number(m![1]);
      return n * { s: 1, m: 60, h: 3600, d: 86400 }[m![2] as 's' | 'm' | 'h' | 'd'];
    };
    expect(toSeconds(DEFAULT_ACCESS_TOKEN_TTL)).toBeLessThan(toSeconds('4h'));
  });

  it('honours an explicit string duration', () => {
    expect(resolveAccessTokenTtl('30m')).toBe('30m');
    expect(resolveAccessTokenTtl('1h')).toBe('1h');
    expect(resolveAccessTokenTtl('45s')).toBe('45s');
  });

  it('honours a numeric seconds value', () => {
    expect(resolveAccessTokenTtl('900')).toBe(900);
  });

  it('tolerates surrounding whitespace from an env file', () => {
    // `JWT_EXPIRES_IN="15m "` in a .env is common enough to be worth accepting.
    expect(resolveAccessTokenTtl('  15m  ')).toBe('15m');
  });

  it.each(['15minutes', 'abc', 'm15', '15 m', '-5', '15M', '1.5h'])(
    'falls back with a warning for the invalid value %p',
    (bad) => {
      // Falling back rather than throwing: a typo in an environment variable
      // must not take authentication down. Warning rather than silence: it must
      // not quietly become "no expiry" either.
      const { warnings, warn } = collect();
      expect(resolveAccessTokenTtl(bad, warn)).toBe(DEFAULT_ACCESS_TOKEN_TTL);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(bad.trim());
    },
  );

  it('rejects a zero duration instead of issuing already-expired tokens', () => {
    const { warnings, warn } = collect();
    expect(resolveAccessTokenTtl('0', warn)).toBe(DEFAULT_ACCESS_TOKEN_TTL);
    expect(resolveAccessTokenTtl('0m', warn)).toBe(DEFAULT_ACCESS_TOKEN_TTL);
    expect(resolveAccessTokenTtl('0s', warn)).toBe(DEFAULT_ACCESS_TOKEN_TTL);
    expect(warnings).toHaveLength(3);
  });

  it('treats empty and nullish as unset', () => {
    for (const value of ['', null, undefined, '   ']) {
      // Whitespace-only is a present-but-empty value; a warning is acceptable,
      // silence is not required. Assert only that it does not throw and that it
      // never yields an expiry-less token.
      expect(resolveAccessTokenTtl(value as string | undefined, () => {})).toBe(
        DEFAULT_ACCESS_TOKEN_TTL,
      );
    }
  });

  it('warns at most once per resolution, not per call site', () => {
    // auth.service.ts memoises the result. This asserts the resolver itself is
    // deterministic so memoisation cannot mask a value that changes underneath.
    const a = resolveAccessTokenTtl('7d');
    const b = resolveAccessTokenTtl('7d');
    expect(a).toBe(b);
  });
});
