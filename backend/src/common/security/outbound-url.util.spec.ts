import { BlockList, isIP } from 'node:net';
import { fetch as undiciFetch } from 'undici';

/**
 * DNS is mocked so the resolver is something the test controls.
 *
 * The first version of the timeout test used the sandbox's real resolver, which
 * fails fast with ENOTFOUND — so it passed whether or not the timeout existed,
 * and a mutation that deleted the timeout still went green. A test whose outcome
 * depends on a network I do not run is not a test of my code.
 */
type LookupAnswer =
  | { kind: 'addresses'; addresses: Array<{ address: string; family: number }> }
  | { kind: 'error'; error: Error }
  | { kind: 'hang' };

let nextAnswer: LookupAnswer = { kind: 'error', error: new Error('ENOTFOUND (test default)') };
let pendingLookups: Array<() => void> = [];

jest.mock('node:dns', () => {
  const actual = jest.requireActual('node:dns');
  return {
    ...actual,
    lookup: (
      _hostname: string,
      _opts: any,
      callback: (err: Error | null, addresses?: any) => void,
    ) => {
      if (nextAnswer.kind === 'hang') {
        pendingLookups.push(() => callback(new Error('answered late')));
        return;
      }
      if (nextAnswer.kind === 'error') {
        const { error } = nextAnswer;
        setImmediate(() => callback(error));
        return;
      }
      const { addresses } = nextAnswer;
      setImmediate(() => callback(null, addresses));
    },
  };
});

jest.mock('undici', () => {
  const actual = jest.requireActual('undici');
  return { ...actual, fetch: jest.fn() };
});

jest.mock('node:dns/promises', () => {
  const actual = jest.requireActual('node:dns/promises');
  return {
    ...actual,
    lookup: async (_hostname: string) => {
      // assertResolvesPublic goes through here.
      if (nextAnswer.kind === 'addresses') return nextAnswer.addresses;
      if (nextAnswer.kind === 'error') throw nextAnswer.error;
      return new Promise(() => {}); // never settles
    },
  };
});
import {
  assertResolvesPublic,
  assertSafeOutboundUrl,
  blockedRangeFor,
  classifyAddress,
  createValidatingLookup,
  DEFAULT_MAX_OUTBOUND_RESPONSE_BYTES,
  describeOutboundError,
  embeddedIpv4,
  isPlausiblePublicHostname,
  isPublicAddress,
  MAX_OUTBOUND_RESPONSE_BYTES,
  OutboundRequestError,
  safeOutboundFetch,
  type SafeFetchOptions,
} from './outbound-url.util';

/**
 * These tests are the security control. A regression here is not a failing test,
 * it is an open SSRF — so the cases are enumerated rather than sampled: every
 * reserved range, every obfuscated IP form, every non-https scheme.
 *
 * A previous version of this file was green while the code was wrong, because it
 * only ever tested the encodings the implementation happened to handle. The
 * encoded-address cases below exist specifically to break that habit: they are
 * written from what the *network stack* accepts, not from what the code does.
 */

describe('isPublicAddress', () => {
  it('rejects link-local (cloud instance metadata)', () => {
    expect(isPublicAddress('169.254.169.254')).toBe(false);
    expect(isPublicAddress('169.254.0.1')).toBe(false);
  });

  it.each([
    ['0.0.0.0', 'this network'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback range'],
    ['10.0.0.1', 'private /8'],
    ['10.255.255.255', 'private /8'],
    ['172.16.0.1', 'private /12 lower'],
    ['172.31.255.255', 'private /12 upper'],
    ['192.168.0.1', 'private /16'],
    ['192.168.255.255', 'private /16'],
    ['100.64.0.1', 'carrier-grade NAT lower'],
    ['100.127.255.255', 'carrier-grade NAT upper'],
    ['192.0.0.1', 'IETF protocol assignments'],
    ['192.0.2.5', 'TEST-NET-1'],
    ['192.88.99.1', '6to4 relay anycast'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['198.51.100.1', 'TEST-NET-2'],
    ['203.0.113.1', 'TEST-NET-3'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.255', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'broadcast'],
  ])('rejects IPv4 %s (%s)', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    ['::1', 'loopback'],
    ['::', 'unspecified'],
    ['fe80::1', 'link-local'],
    ['fd00::1', 'unique local'],
    ['fc00::1', 'unique local'],
    ['ff02::1', 'multicast'],
    ['2001:db8::1', 'documentation'],
    ['64:ff9b::7f00:1', 'NAT64'],
    ['100::1', 'discard-only'],
    ['fec0::1', 'site-local'],
    ['2002:7f00:1::', '6to4 wrapping 127.0.0.1'],
  ])('rejects IPv6 %s (%s)', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  /**
   * The bug this suite previously missed.
   *
   * `isIP()` — and so the real network stack — accepts IPv4-mapped addresses
   * written as hex hextets. `::ffff:7f00:1` is `127.0.0.1`. The old prefix-matching
   * implementation handled only the dotted form `::ffff:127.0.0.1` and called the
   * hextet form public. Every form below must be refused.
   */
  it.each([
    ['::ffff:7f00:1', 'mapped loopback, hextets'],
    ['::ffff:a9fe:a9fe', 'mapped cloud metadata, hextets'],
    ['::ffff:0a00:0001', 'mapped 10.0.0.1, hextets'],
    ['0:0:0:0:0:ffff:7f00:1', 'expanded mapped loopback'],
    ['::FFFF:7F00:1', 'uppercase keystrokes'],
    ['::ffff:127.0.0.1', 'mapped loopback, dotted quad'],
    ['::ffff:169.254.169.254', 'mapped metadata, dotted quad'],
    ['::7f00:1', 'IPv4-compatible loopback'],
  ])('rejects IPv4-mapped/encoded form %s (%s)', (address) => {
    expect(isIP(address)).not.toBe(0); // the network stack agrees it is an address
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    ['8.8.8.8', 'below /12'],
    ['1.1.1.1', 'public DNS'],
    ['4.4.4.4', 'public DNS'],
    ['93.184.216.34', 'ordinary host'],
    ['172.15.255.255', 'below the private /12'],
    ['172.32.0.1', 'above the private /12'],
    ['100.63.255.255', 'below carrier-grade NAT'],
    ['100.128.0.1', 'above carrier-grade NAT'],
    ['192.0.1.1', 'outside 192.0.0.0/24'],
    ['192.0.3.1', 'outside TEST-NET-1'],
    ['198.17.255.255', 'below benchmarking'],
    ['198.20.0.1', 'above benchmarking'],
    ['223.255.255.255', 'below multicast'],
  ])('accepts public IPv4 %s (%s)', (address) => {
    // The boundary cases matter: 172.32 and 172.15 are public, and a check
    // written as `172 <= b <= 31` off-by-one would silently block real hosts.
    expect(isPublicAddress(address)).toBe(true);
  });

  it.each([
    ['2606:4700:4700::1111', 'Cloudflare'],
    ['2001:4860:4860::8888', 'Google'],
    ['::ffff:8.8.8.8', 'mapped public IPv4, dotted'],
    ['::ffff:0808:0808', 'mapped public IPv4, hextets'],
  ])('accepts public IPv6 %s (%s)', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it('treats a zone id as a link-local address, not a new address', () => {
    expect(isPublicAddress('fe80::1%eth0')).toBe(false);
  });

  it('rejects malformed input rather than guessing', () => {
    for (const bad of ['', '1.2.3', '1.2.3.4.5', '256.1.1.1', '1.2.3.-1', 'a.b.c.d', 'not-an-ip']) {
      expect(classifyAddress(bad)).toBe('invalid');
      expect(isPublicAddress(bad)).toBe(false);
    }
  });

  /**
   * Cross-check against Node's own block list, built independently here.
   *
   * If the shipped table and this one ever disagree, one of them has drifted —
   * and the failure names the address, which is the whole point.
   */
  it('agrees with an independently built BlockList across a generated corpus', () => {
    const independent = new BlockList();
    independent.addSubnet('10.0.0.0', 8, 'ipv4');
    independent.addSubnet('127.0.0.0', 8, 'ipv4');
    independent.addSubnet('169.254.0.0', 16, 'ipv4');
    independent.addSubnet('192.0.0.0', 24, 'ipv4'); // IETF assignments, incl. 192.0.0.1
    independent.addSubnet('192.0.2.0', 24, 'ipv4'); // TEST-NET-1
    independent.addSubnet('192.168.0.0', 16, 'ipv4');
    independent.addSubnet('fe80::', 10, 'ipv6');

    const corpus: string[] = [];
    for (const a of [10, 127, 169, 8, 192]) {
      for (const b of [0, 1, 254]) {
        for (const c of [0, 2, 255]) {
          corpus.push(`${a}.${b}.${c}.1`);
        }
      }
    }
    for (const address of corpus) {
      const expected = !independent.check(address, 'ipv4');
      expect({ address, public: isPublicAddress(address) }).toEqual({ address, public: expected });
    }
  });
});

describe('embeddedIpv4', () => {
  it.each([
    ['::ffff:7f00:1', '127.0.0.1'],
    ['::ffff:a9fe:a9fe', '169.254.169.254'],
    ['::ffff:0a00:0001', '10.0.0.1'],
    ['0:0:0:0:0:ffff:7f00:1', '127.0.0.1'],
    ['::ffff:127.0.0.1', '127.0.0.1'],
    ['::ffff:169.254.169.254', '169.254.169.254'],
    ['::ffff:0808:0808', '8.8.8.8'],
  ])('extracts the embedded IPv4 from %s', (address, expected) => {
    expect(embeddedIpv4(address)).toBe(expected);
  });

  it('returns null for addresses that embed nothing', () => {
    for (const address of ['::1', '2606:4700:4700::1111', '8.8.8.8', 'nonsense']) {
      expect(embeddedIpv4(address)).toBeNull();
    }
  });
});

describe('blockedRangeFor', () => {
  it('names the range, so an operator is not left guessing', () => {
    expect(blockedRangeFor('169.254.169.254')).toMatch(/link-local/);
    expect(blockedRangeFor('127.0.0.1')).toMatch(/loopback/);
    expect(blockedRangeFor('10.1.1.1')).toMatch(/private/);
    expect(blockedRangeFor('::ffff:7f00:1')).toMatch(/loopback|v4-compatible|unspecified/);
  });

  it('returns null for a public address or nonsense', () => {
    expect(blockedRangeFor('8.8.8.8')).toBeNull();
    expect(blockedRangeFor('not-an-ip')).toBeNull();
  });
});

describe('isPlausiblePublicHostname', () => {
  it('rejects IP literals in every encoding', () => {
    for (const host of [
      '127.0.0.1',
      '169.254.169.254',
      '2130706433', // decimal 127.0.0.1
      '0x7f000001', // hex
      '017700000001', // octal
      '[::1]',
      '::1',
      '[::ffff:7f00:1]',
    ]) {
      expect(isPlausiblePublicHostname(host)).toBe(false);
    }
  });

  it('rejects container and compose service names', () => {
    // Single-label names resolve inside the compose network. `postgres`,
    // `redis` and `metadata` are exactly what an internal scan targets.
    for (const host of ['postgres', 'redis', 'metadata', 'api', 'localhost']) {
      expect(isPlausiblePublicHostname(host)).toBe(false);
    }
  });

  it('rejects internal-use TLDs and reserved names', () => {
    for (const host of [
      'metadata.google.internal',
      'printer.local',
      'service.localdomain',
      'test.example',
      'foo.invalid',
      'host.home.arpa',
    ]) {
      expect(isPlausiblePublicHostname(host)).toBe(false);
    }
  });

  it('accepts ordinary public hostnames', () => {
    for (const host of ['hooks.example.co.za', 'api.stripe.com', 'a-b.c-d.io', 'x1.y2.z3']) {
      expect(isPlausiblePublicHostname(host)).toBe(true);
    }
  });

  it('rejects leading/trailing hyphens and empty labels', () => {
    for (const host of ['-bad.com', 'bad-.com', 'a..b.com', 'a b.com']) {
      expect(isPlausiblePublicHostname(host)).toBe(false);
    }
  });

  it('tolerates a trailing dot (fully-qualified form)', () => {
    expect(isPlausiblePublicHostname('hooks.example.co.za.')).toBe(true);
  });
});

describe('assertSafeOutboundUrl', () => {
  const accepts = (url: string) => expect(() => assertSafeOutboundUrl(url)).not.toThrow();
  const rejects = (url: string, why?: RegExp) => {
    expect(() => assertSafeOutboundUrl(url)).toThrow(why ?? /./);
  };

  it('accepts a normal https endpoint', () => {
    accepts('https://hooks.example.co.za/flowops');
  });

  it.each([
    'http://hooks.example.co.za/flowops',
    'ftp://hooks.example.co.za/x',
    'file:///etc/passwd',
    'gopher://hooks.example.co.za/',
    'javascript:alert(1)',
  ])('rejects non-https scheme %s', (url) => {
    rejects(url, /https/);
  });

  it('rejects credentials in the URL', () => {
    rejects('https://user:pass@hooks.example.co.za/x', /credentials/);
    // The parser resolves the host to the part after `@`; this shape is a
    // credential-bearing URL pointing at metadata, and must die on the first
    // check that sees it rather than slip through as `hooks.example.co.za`.
    rejects('https://hooks.example.co.za%2f@169.254.169.254/x');
  });

  it('rejects a non-default port (the way to reach redis/postgres)', () => {
    rejects('https://hooks.example.co.za:6379/', /port/);
    accepts('https://hooks.example.co.za:443/x');
  });

  it('rejects IP literals in every encoding the URL parser normalises', () => {
    // The parser does the decoding for us: all four of these arrive as
    // `127.0.0.1`, and `0` arrives as `0.0.0.0`.
    for (const url of [
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/x',
      'https://2130706433/',
      'https://0x7f000001/',
      'https://017700000001/',
      'https://127.1/',
      'https://0/',
      'https://[::1]/x',
      'https://[::ffff:7f00:1]/x',
    ]) {
      rejects(url, /public hostname|IP address/);
    }
  });

  it('rejects internal names', () => {
    rejects('https://metadata.google.internal/x', /public hostname/);
    rejects('https://redis:6379/x', /https|port|public hostname/);
  });

  it('rejects a non-URL and an empty value', () => {
    rejects('not a url');
    rejects('');
    rejects('   ');
  });

  it('rejects an absurdly long URL', () => {
    rejects(`https://hooks.example.co.za/${'a'.repeat(3000)}`, /too long/);
  });

  it('names the field in the error so a tenant can act on it', () => {
    expect(() => assertSafeOutboundUrl('http://x.com', 'Webhook URL')).toThrow(/Webhook URL/);
  });

  it('refuses a private destination unless explicitly allowed', () => {
    // The dispatcher's own lookup sees resolved addresses, after the name has
    // already been approved; only that path may pass `allowPrivate`.
    expect(() => assertSafeOutboundUrl('https://127.0.0.1/x', 'URL', { allowPrivate: true })).toThrow(
      /public hostname/,
    );
  });
});

describe('assertResolvesPublic', () => {
  afterEach(() => {
    nextAnswer = { kind: 'error', error: new Error('ENOTFOUND (test default)') };
  });

  it('rejects a hostname that does not resolve', async () => {
    nextAnswer = { kind: 'error', error: new Error('ENOTFOUND') };
    await expect(assertResolvesPublic('nonexistent.example')).rejects.toThrow(/resolve/);
  });

  it('rejects a hostname resolving to ANY private address, not merely all-private', async () => {
    // A mixed answer is a rebinding attempt: fetch may pick either address.
    nextAnswer = {
      kind: 'addresses',
      addresses: [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
    };
    await expect(assertResolvesPublic('hooks.example.co.za')).rejects.toThrow(/private or reserved/);
  });

  it('accepts a hostname that resolves only to public addresses', async () => {
    nextAnswer = { kind: 'addresses', addresses: [{ address: '93.184.216.34', family: 4 }] };
    await expect(assertResolvesPublic('hooks.example.co.za')).resolves.toBeUndefined();
  });
});

describe('describeOutboundError', () => {
  it('unwraps undici’s `fetch failed` to the real cause', () => {
    // Exactly the shape undici produces when the connect-time lookup refuses:
    // the useful sentence is one level down, and it used to be discarded.
    const inner = new Error('Hostname resolved to a non-public address (169.254.169.254)');
    const outer = new TypeError('fetch failed');
    (outer as any).cause = inner;
    expect(describeOutboundError(outer)).toMatch(/non-public address/);
  });

  it('walks several levels of cause', () => {
    const inner = new Error('getaddrinfo ENOTFOUND nope.invalid');
    const middle = new Error('connect ECONNREFUSED');
    (middle as any).cause = inner;
    const outer = new TypeError('fetch failed');
    (outer as any).cause = middle;
    expect(describeOutboundError(outer)).toMatch(/ENOTFOUND/);
  });

  it('survives a cause cycle without looping', () => {
    const a: any = new Error('outer');
    const b: any = new Error('inner');
    a.cause = b;
    b.cause = a;
    expect(describeOutboundError(a)).toBe('inner');
  });

  it('passes an OutboundRequestError straight through', () => {
    const err = new OutboundRequestError('Endpoint redirects', 'redirected');
    expect(describeOutboundError(err)).toBe('Endpoint redirects');
  });

  it('falls back sanely for a non-error', () => {
    expect(describeOutboundError('boom')).toBe('Outbound request failed');
    expect(describeOutboundError(undefined)).toBe('Outbound request failed');
  });
});

describe('dispatcher lookup', () => {
  const lookupWith = (opts: { dnsTimeoutMs?: number } = {}) => createValidatingLookup(opts);

  afterEach(() => {
    nextAnswer = { kind: 'error', error: new Error('ENOTFOUND (test default)') };
    pendingLookups = [];
  });

  it('refuses an IP literal even if a caller skips assertSafeOutboundUrl', async () => {
    const lookup = lookupWith();
    const error = await new Promise<Error>((resolve) => {
      lookup('169.254.169.254', {}, (err: Error) => resolve(err));
    });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/public DNS hostname/);
  });

  it('hands back a public answer unchanged', async () => {
    nextAnswer = { kind: 'addresses', addresses: [{ address: '93.184.216.34', family: 4 }] };
    const lookup = lookupWith();
    const result = await new Promise<{ err?: Error; address?: string; family?: number }>(
      (resolve) => {
        lookup('hooks.example.co.za', {}, (err: Error, address: string, family: number) =>
          resolve({ err, address, family }),
        );
      },
    );
    expect(result.err).toBeNull();
    expect(result.address).toBe('93.184.216.34');
    expect(result.family).toBe(4);
  });

  it('refuses a hostname that resolves to any private address', async () => {
    // THE control. A hostile nameserver answers with metadata; the socket must
    // never be opened against it.
    nextAnswer = {
      kind: 'addresses',
      addresses: [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    };
    const lookup = lookupWith();
    const result = await new Promise<{ err?: Error; address?: string }>((resolve) => {
      lookup('hooks.example.co.za', {}, (err: Error, address: string) =>
        resolve({ err, address }),
      );
    });
    expect(result.address).toBeUndefined();
    expect(result.err?.message).toMatch(/non-public address.*169\.254\.169\.254/);
    expect(result.err?.message).toMatch(/link-local/);
  });

  it('refuses a hostname that resolves only to an encoded loopback', async () => {
    // The exact shape that walked through the old prefix matcher.
    nextAnswer = { kind: 'addresses', addresses: [{ address: '::ffff:7f00:1', family: 6 }] };
    const lookup = lookupWith();
    const result = await new Promise<{ err?: Error; address?: string }>((resolve) => {
      lookup('hooks.example.co.za', {}, (err: Error, address: string) =>
        resolve({ err, address }),
      );
    });
    expect(result.address).toBeUndefined();
    expect(result.err?.message).toMatch(/non-public address/);
  });

  it('refuses a hostname that resolves to nothing', async () => {
    nextAnswer = { kind: 'addresses', addresses: [] };
    const lookup = lookupWith();
    const error = await new Promise<Error>((resolve) => {
      lookup('hooks.example.co.za', {}, (err: Error) => resolve(err));
    });
    expect(error.message).toMatch(/did not resolve/);
  });

  it('propagates a resolver error rather than guessing', async () => {
    nextAnswer = { kind: 'error', error: new Error('EAI_AGAIN') };
    const lookup = lookupWith();
    const error = await new Promise<Error>((resolve) => {
      lookup('hooks.example.co.za', {}, (err: Error) => resolve(err));
    });
    expect(error.message).toBe('EAI_AGAIN');
  });

  it('settles instead of hanging when the resolver never answers', async () => {
    // An abort signal cannot reach into a resolver: by the time a lookup runs,
    // control is inside undici's connect. Without this bound the delivery sits
    // PENDING and holds a connection slot with nothing recorded.
    nextAnswer = { kind: 'hang' };
    const lookup = lookupWith({ dnsTimeoutMs: 40 });
    const started = Date.now();
    const error = await new Promise<Error>((resolve) => {
      lookup('hooks.example.co.za', {}, (err: Error) => resolve(err));
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(error.message).toMatch(/timed out/);
  });

  it('calls the callback exactly once even when the resolver answers after the timeout', async () => {
    // Bounded twice over (timeout + resolver) makes a double callback easy, and
    // undici treats one as a protocol error on an unrelated request.
    nextAnswer = { kind: 'hang' };
    const lookup = lookupWith({ dnsTimeoutMs: 40 });
    let calls = 0;
    await new Promise<void>((resolve) => {
      lookup('hooks.example.co.za', {}, () => {
        calls += 1;
        // Wait well past the window in which a duplicate could arrive.
        setTimeout(resolve, 250);
      });
    });
    // The resolver answers now — long after the timeout already fired. A second
    // callback here is the failure undici reports as an unrelated protocol error.
    for (const answer of pendingLookups) answer();
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toBe(1);
  });
});

describe('safeOutboundFetch', () => {
  const mockResponse = (over: {
    status?: number;
    headers?: Record<string, string>;
    chunks?: string[];
  } = {}) => {
    const chunks = over.chunks ?? ['ok'];
    const headerMap = over.headers ?? {};
    (undiciFetch as unknown as jest.Mock).mockResolvedValue({
      status: over.status ?? 200,
      ok: (over.status ?? 200) >= 200 && (over.status ?? 200) < 300,
      headers: { get: (name: string) => headerMap[name.toLowerCase()] ?? null },
      body: {
        cancel: jest.fn().mockResolvedValue(undefined),
        [Symbol.asyncIterator]: async function* () {
          for (const chunk of chunks) yield Buffer.from(chunk, 'utf8');
        },
      },
    });
  };

  const call = (over: Partial<SafeFetchOptions> = {}) =>
    safeOutboundFetch('https://hooks.example.co.za/x', {
      method: 'POST',
      body: '{"a":1}',
      dispatcher: {} as any,
      ...over,
    });

  afterEach(() => {
    (undiciFetch as unknown as jest.Mock).mockReset();
  });

  it('returns the body and status of a 2xx', async () => {
    mockResponse({ status: 200, chunks: ['{"ok":', 'true}'] });
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.text).toBe('{"ok":true}');
    expect(res.truncated).toBe(false);
  });

  it('treats a non-2xx as a delivered-but-failed attempt, not a transport error', async () => {
    // A 410 from the tenant's endpoint is information they need, not an
    // exception: it must land in the delivery log with its status.
    mockResponse({ status: 410, chunks: ['gone'] });
    const res = await call();
    expect(res.status).toBe(410);
    expect(res.ok).toBe(false);
    expect(res.text).toBe('gone');
  });

  it('refuses to follow a redirect and says so', async () => {
    // THE redirect control. If this ever goes back to `redirect: 'follow'`, the
    // signed payload and the signature header are re-sent to whatever host the
    // 3xx names — including an internal one the URL check never saw. Mutation-
    // tested: flipping `redirect` to 'follow' fails exactly this test.
    mockResponse({ status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } });
    await expect(call()).rejects.toThrow(/redirect/i);
    await expect(call()).rejects.toBeInstanceOf(OutboundRequestError);
    try {
      await call();
    } catch (err) {
      expect((err as OutboundRequestError).reason).toBe('redirected');
    }
  });

  it('requests manual redirect handling from undici', async () => {
    mockResponse({ status: 200 });
    await call();
    const init = (undiciFetch as unknown as jest.Mock).mock.calls[0][1];
    expect(init.redirect).toBe('manual');
  });

  it('refuses a body that declares more than the ceiling in Content-Length', async () => {
    mockResponse({ status: 200, headers: { 'content-length': '9999999' } });
    await expect(call()).rejects.toBeInstanceOf(OutboundRequestError);
    try {
      await call();
    } catch (err) {
      expect((err as OutboundRequestError).reason).toBe('too_large');
    }
  });

  it('stops reading an undeclared oversize body and marks it truncated', async () => {
    // A missing or lying Content-Length is how a hostile server streams forever.
    mockResponse({ status: 200, chunks: ['x'.repeat(600), 'y'.repeat(600)] });
    const res = await call({ maxResponseBytes: 1000 });
    expect(res.truncated).toBe(true);
    expect(res.text.length).toBe(1000);
    // The status is still a real delivery result — we do not lose it.
    expect(res.status).toBe(200);
  });

  it('reports a timeout as a timeout, not as "fetch failed"', async () => {
    (undiciFetch as unknown as jest.Mock).mockImplementation((_url: any, init: any) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('This operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    try {
      await call({ timeoutMs: 30 });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(OutboundRequestError);
      expect((err as OutboundRequestError).reason).toBe('timeout');
      expect((err as OutboundRequestError).message).toMatch(/did not respond/);
    }
  });

  it('surfaces a blocked lookup as a blocked reason, unwrapped', async () => {
    // Exactly what undici produces when the dispatcher's lookup refuses.
    const cause = new Error('Hostname resolved to a non-public address (169.254.169.254)');
    const wrapper = new TypeError('fetch failed');
    (wrapper as any).cause = cause;
    (undiciFetch as unknown as jest.Mock).mockRejectedValue(wrapper);

    try {
      await call();
      throw new Error('should have thrown');
    } catch (err) {
      const outbound = err as OutboundRequestError;
      expect(outbound.reason).toBe('blocked');
      expect(outbound.message).toMatch(/non-public address/);
      expect(outbound.message).not.toMatch(/^fetch failed/);
    }
  });

  it('labels a plain connection failure as unreachable and keeps the cause', async () => {
    const cause = new Error('connect ECONNREFUSED 93.184.216.34:443');
    const wrapper = new TypeError('fetch failed');
    (wrapper as any).cause = cause;
    (undiciFetch as unknown as jest.Mock).mockRejectedValue(wrapper);
    try {
      await call();
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as OutboundRequestError).reason).toBe('unreachable');
      expect((err as OutboundRequestError).message).toMatch(/ECONNREFUSED/);
    }
  });

  it('composes the caller signal so shutdown can interrupt a delivery', async () => {
    const controller = new AbortController();
    (undiciFetch as unknown as jest.Mock).mockImplementation((_url: any, init: any) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted by caller')));
      });
    });
    const pending = call({ signal: controller.signal, timeoutMs: 10_000 });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(OutboundRequestError);
  });
});

describe('response ceiling', () => {
  it('is bounded and small enough to matter', () => {
    // A hostile endpoint that streams forever is a denial of service that needs
    // no vulnerability at all — only a webhook URL.
    expect(DEFAULT_MAX_OUTBOUND_RESPONSE_BYTES).toBeLessThanOrEqual(1024 * 1024);
    expect(DEFAULT_MAX_OUTBOUND_RESPONSE_BYTES).toBeGreaterThan(0);
    expect(MAX_OUTBOUND_RESPONSE_BYTES).toBeGreaterThanOrEqual(DEFAULT_MAX_OUTBOUND_RESPONSE_BYTES);
  });
});
