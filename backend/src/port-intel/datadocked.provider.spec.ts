import { ConfigService } from '@nestjs/config';
import { DataDockedProvider } from './datadocked.provider';
import { PortIntelError } from './port-intel.port';

/**
 * The HTTP client, tested without a network.
 *
 * The contract asserted here is the one the vendor documents, line by line:
 * path, query parameters, header name, and the mapping from HTTP status to a
 * typed error. Getting the header name wrong is a 401 that looks like a bad key;
 * getting the path wrong is a 404 that looks like an unknown port. Both have
 * already cost this project a day of guessing — so they are pinned.
 */

const durban = { code: 'ZADUR', name: 'Durban', country: 'ZA' };

function provider(env: Record<string, string> = {}) {
  const cfg = { get: (k: string): any => env[k] } as unknown as ConfigService;
  return new DataDockedProvider(cfg);
}

type FetchArgs = { url: string; init: any };
function stubFetch(handler: (args: FetchArgs) => { status: number; body?: string }) {
  const calls: FetchArgs[] = [];
  (global as any).fetch = async (url: string, init: any) => {
    calls.push({ url, init });
    const { status, body } = handler({ url, init });
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => body ?? '',
    };
  };
  return calls;
}

const originalFetch = (global as any).fetch;
afterEach(() => {
  (global as any).fetch = originalFetch;
});

describe('DataDockedProvider — configuration', () => {
  it('is not configured when the key is missing or blank', () => {
    expect(provider({}).isConfigured()).toBe(false);
    expect(provider({ DATADOCKED_API_KEY: '   ' }).isConfigured()).toBe(false);
  });

  it('is configured when a key is present', () => {
    expect(provider({ DATADOCKED_API_KEY: 'test-key' }).isConfigured()).toBe(true);
  });

  it('refuses to call out at all without a key', async () => {
    const calls = stubFetch(() => ({ status: 200, body: '{}' }));
    await expect(provider({}).fetchPortCalls({ port: durban, kind: 'in_port' })).rejects.toBeInstanceOf(PortIntelError);
    expect(calls).toHaveLength(0);
  });
});

describe('DataDockedProvider — the request it builds', () => {
  it('hits the documented path with the documented query and header', async () => {
    const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ total: 0, pages: 1, page: 1, list: [] }) }));
    await provider({ DATADOCKED_API_KEY: 'k' }).fetchPortCalls({ port: durban, kind: 'in_port', page: 2 });

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(url.origin).toBe('https://datadocked.com');
    expect(url.pathname).toBe('/api/vessels_operations/port-calls-by-port');
    expect(url.searchParams.get('port_call')).toBe('ZADUR');
    expect(url.searchParams.get('search_type')).toBe('in_port');
    expect(url.searchParams.get('page')).toBe('2');
    // The header name is `x-api-key`, not Authorization/Bearer.
    expect(calls[0].init.headers['x-api-key']).toBe('k');
    expect(calls[0].init.headers.Authorization).toBeUndefined();
  });

  it('passes vessel_type only when asked', async () => {
    const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ list: [] }) }));
    const p = provider({ DATADOCKED_API_KEY: 'k' });
    await p.fetchPortCalls({ port: durban, kind: 'arrival' });
    await p.fetchPortCalls({ port: durban, kind: 'arrival', vesselType: 'Cargo' });

    expect(new URL(calls[0].url).searchParams.get('vessel_type')).toBeNull();
    expect(new URL(calls[1].url).searchParams.get('vessel_type')).toBe('Cargo');
  });

  it('honours a base URL override and strips a trailing slash', async () => {
    const calls = stubFetch(() => ({ status: 200, body: JSON.stringify({ list: [] }) }));
    await provider({ DATADOCKED_API_KEY: 'k', DATADOCKED_BASE_URL: 'https://example.test/api/' }).fetchPortCalls({
      port: durban,
      kind: 'in_port',
    });
    expect(calls[0].url.startsWith('https://example.test/api/port-calls-by-port?')).toBe(true);
  });
});

describe('DataDockedProvider — HTTP status becomes a typed error', () => {
  const cases: Array<[number, string]> = [
    [401, 'UNAUTHORIZED'],
    [403, 'UNAUTHORIZED'],
    [429, 'RATE_LIMITED'],
    [404, 'NOT_FOUND'],
    [500, 'BAD_RESPONSE'],
  ];

  it.each(cases)('HTTP %i → %s', async (status, kind) => {
    stubFetch(() => ({ status, body: JSON.stringify({ error: 'x', message: 'y' }) }));
    const err = await provider({ DATADOCKED_API_KEY: 'k' })
      .fetchPortCalls({ port: durban, kind: 'in_port' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(PortIntelError);
    expect(err.kind).toBe(kind);
    expect(err.status).toBe(status);
  });

  it('HTTP 400 is a permanent BAD_REQUEST, and the message names the parameter', async () => {
    // 400 is how the provider reports a bad port code or search_type. Mapping it
    // to a generic failure invited a retry that spends a credit to fail again.
    stubFetch(() => ({ status: 400, body: JSON.stringify({ error: 'Bad Request', message: 'invalid port_call' }) }));
    const err = await provider({ DATADOCKED_API_KEY: 'k' })
      .fetchPortCalls({ port: durban, kind: 'in_port' })
      .catch((e) => e);

    expect(err).toBeInstanceOf(PortIntelError);
    expect(err.kind).toBe('BAD_REQUEST');
    expect(err.message).toContain('ZADUR');
    expect(err.message).toContain('invalid port_call');
  });

  it('reports a missing fetch implementation instead of blaming the provider', async () => {
    // node:20-alpine (the API image) does not have a stable global fetch. If it
    // is absent the failure must say so: "the provider is down" would send
    // someone to the vendor's status page for a runtime problem of ours.
    const saved = (global as any).fetch;
    (global as any).fetch = undefined;
    try {
      const err = await provider({ DATADOCKED_API_KEY: 'k' })
        .fetchPortCalls({ port: durban, kind: 'in_port' })
        .catch((e) => e);
      expect(err).toBeInstanceOf(PortIntelError);
      expect(err.message).toContain('no fetch implementation');
      // The message must not point at configuration that does not exist: it once
      // said "set DATADOCKED_FETCH", a key no environment can express, while the
      // operator was already staring at a broken deployment.
      expect(err.message).not.toContain('DATADOCKED_FETCH');
    } finally {
      (global as any).fetch = saved;
    }
  });

  it('a transport failure is NETWORK, not an empty port', async () => {
    (global as any).fetch = async () => {
      throw new TypeError('fetch failed');
    };
    const err = await provider({ DATADOCKED_API_KEY: 'k' })
      .fetchPortCalls({ port: durban, kind: 'in_port' })
      .catch((e) => e);

    expect(err.kind).toBe('NETWORK');
  });

  it('a timeout is reported as a timeout, not a hang or a lie', async () => {
    (global as any).fetch = async () => {
      const abort = new Error('aborted');
      abort.name = 'AbortError';
      throw abort;
    };
    const err = await provider({ DATADOCKED_API_KEY: 'k', DATADOCKED_TIMEOUT_MS: '1500' })
      .fetchPortCalls({ port: durban, kind: 'in_port' })
      .catch((e) => e);

    expect(err.kind).toBe('NETWORK');
    expect(err.message).toContain('1500');
  });

  it('a non-JSON body is BAD_RESPONSE, not a crash', async () => {
    stubFetch(() => ({ status: 200, body: '<html>gateway</html>' }));
    const err = await provider({ DATADOCKED_API_KEY: 'k' })
      .fetchPortCalls({ port: durban, kind: 'in_port' })
      .catch((e) => e);

    expect(err.kind).toBe('BAD_RESPONSE');
  });
});


describe('DataDockedProvider — the fetch seam', () => {
  it('uses an injected fetchImpl when the runtime provides none', async () => {
    // The alternative to a seam is patching a global, which is what the test
    // above has to do. This proves a host can supply undici explicitly.
    const saved = (global as any).fetch;
    (global as any).fetch = undefined;
    try {
      const p = provider({ DATADOCKED_API_KEY: 'k' });
      p.fetchImpl = jest.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ total: 0, pages: 1, page: 1, list: [] }),
      })) as any;

      const page = await p.fetchPortCalls({ port: durban, kind: 'in_port' });

      expect(p.fetchImpl).toHaveBeenCalledTimes(1);
      expect(page.list).toEqual([]);
    } finally {
      (global as any).fetch = saved;
    }
  });

  it('prefers the injected impl over the global', async () => {
    const p = provider({ DATADOCKED_API_KEY: 'k' });
    const globalFetch = jest.fn();
    const saved = (global as any).fetch;
    (global as any).fetch = globalFetch;
    try {
      p.fetchImpl = jest.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ total: 0, pages: 1, page: 1, list: [] }),
      })) as any;

      await p.fetchPortCalls({ port: durban, kind: 'in_port' });

      expect(p.fetchImpl).toHaveBeenCalledTimes(1);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      (global as any).fetch = saved;
    }
  });
});
