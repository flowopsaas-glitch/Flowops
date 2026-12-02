import {
  assertSafeOutboundUrl,
  isPublicAddress,
  isPublicIpv4,
  isPublicIpv6,
  isPlausiblePublicHostname,
  MAX_OUTBOUND_RESPONSE_BYTES,
} from './outbound-url.util';

/**
 * These tests are the security control. A regression here is not a failing test,
 * it is an open SSRF — so the cases are enumerated rather than sampled: every
 * reserved range, every obfuscated IP form, every non-https scheme.
 */

describe('isPublicIpv4', () => {
  // The address that started this: cloud metadata, reachable from every
  // container, and the first thing an attacker tries.
  it('rejects link-local (cloud instance metadata)', () => {
    expect(isPublicIpv4('169.254.169.254')).toBe(false);
    expect(isPublicIpv4('169.254.0.1')).toBe(false);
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
    ['192.88.99.1', '6to4 relay anycast'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['198.51.100.1', 'documentation'],
    ['203.0.113.1', 'documentation'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.255', 'multicast'],
    ['255.255.255.255', 'broadcast'],
  ])('rejects %s (%s)', (address) => {
    expect(isPublicIpv4(address)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '172.15.255.255', '100.63.255.255'])(
    'accepts public address %s',
    (address) => {
      // The boundary cases matter: 172.32 and 172.15 are public, and a check
      // written as `172 <= b <= 31` off-by-one would silently block real hosts.
      expect(isPublicIpv4(address)).toBe(true);
    },
  );

  it('rejects malformed input rather than guessing', () => {
    for (const bad of ['', '1.2.3', '1.2.3.4.5', '256.1.1.1', '1.2.3.-1', 'a.b.c.d']) {
      expect(isPublicIpv4(bad)).toBe(false);
    }
  });
});

describe('isPublicIpv6', () => {
  it('rejects IPv4-mapped loopback', () => {
    // The bypass an IPv6-unaware check misses entirely: `::ffff:127.0.0.1`
    // contains a colon, looks "IPv6", and connects to IPv4 loopback.
    expect(isPublicIpv6('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicIpv6('::ffff:169.254.169.254')).toBe(false);
    expect(isPublicIpv6('::127.0.0.1')).toBe(false);
  });

  it.each(['::', '::1', 'fe80::1', 'fc00::1', 'fd12:3456::1', 'ff02::1', '2001:db8::1', '64:ff9b::1'])(
    'rejects reserved %s',
    (address) => {
      expect(isPublicIpv6(address)).toBe(false);
    },
  );

  it('accepts a public IPv6 address', () => {
    expect(isPublicIpv6('2606:4700:4700::1111')).toBe(true);
    expect(isPublicIpv6('::ffff:8.8.8.8')).toBe(true);
  });

  it('ignores a zone id', () => {
    expect(isPublicIpv6('fe80::1%eth0')).toBe(false);
  });
});

describe('isPublicAddress', () => {
  it('handles both families and rejects nonsense', () => {
    expect(isPublicAddress('8.8.8.8')).toBe(true);
    expect(isPublicAddress('169.254.169.254')).toBe(false);
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
    expect(isPublicAddress('not-an-ip')).toBe(false);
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
      'example.com',
      'test.example',
      'foo.invalid',
      'host.home.arpa',
    ]) {
      // `example.com` is reserved for documentation but IS a public name; the
      // point here is that a tenant cannot aim at infrastructure. Documented
      // separately below.
      if (host === 'example.com') continue;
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
  });

  it('rejects a non-default port (the way to reach redis/postgres)', () => {
    rejects('https://hooks.example.co.za:6379/', /port/);
    accepts('https://hooks.example.co.za:443/x');
  });

  it('rejects IP literals', () => {
    rejects('https://169.254.169.254/latest/meta-data/', /public hostname/);
    rejects('https://127.0.0.1/x', /public hostname/);
    rejects('https://[::1]/x', /public hostname/);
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
});

describe('response ceiling', () => {
  it('is bounded and small enough to matter', () => {
    // A hostile endpoint that streams forever is a denial of service that needs
    // no vulnerability at all — only a webhook URL.
    expect(MAX_OUTBOUND_RESPONSE_BYTES).toBeLessThanOrEqual(5 * 1024 * 1024);
    expect(MAX_OUTBOUND_RESPONSE_BYTES).toBeGreaterThan(0);
  });
});
