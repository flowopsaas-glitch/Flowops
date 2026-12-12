// Test double for InvoiceAccessService. Lua scripts are matched by identity and
// reproduced line for line; keep this in step with invoice-access.service.ts.
import { RELEASE_UNDELIVERED_SCRIPT } from '../customer-portal/invoice-access.service';

/**
 * In-memory stand-in for the Redis commands InvoiceAccessService uses. The Lua
 * scripts are matched by their text and reproduced line for line. Expiry follows a
 * fake clock so that TTL behaviour can be tested.
 */
export function makeInvoiceAccessRedis() {
  const values = new Map<string, string>();
  const expiresAt = new Map<string, number>();
  let now = 1_000_000;

  const live = (key: string) => {
    const exp = expiresAt.get(key);
    if (exp !== undefined && exp <= now) {
      values.delete(key);
      expiresAt.delete(key);
    }
    return values.has(key);
  };
  const get = (key: string) => (live(key) ? values.get(key)! : undefined);
  const del = (key: string) => {
    values.delete(key);
    expiresAt.delete(key);
  };
  const pexpire = (key: string, ms: number) => {
    if (live(key)) expiresAt.set(key, now + ms);
  };

  const redis: any = {
    values,
    get: jest.fn(async (key: string) => get(key) ?? null),
    del: jest.fn(async (...keys: string[]) => {
      let removed = 0;
      for (const key of keys) {
        if (live(key)) {
          del(key);
          removed += 1;
        }
      }
      return removed;
    }),
    set: jest.fn(async (key: string, value: string, ...options: any[]) => {
      // NX: write only when the key is not already live. Real Redis returns null otherwise.
      if (options.includes('NX') && live(key)) return null;
      values.set(key, value);
      expiresAt.delete(key);
      const px = options.indexOf('PX');
      if (px >= 0) expiresAt.set(key, now + Number(options[px + 1]));
      return 'OK';
    }),
    eval: jest.fn(async (script: string, _numKeys: number, ...args: any[]) => {
      if (script === RELEASE_UNDELIVERED_SCRIPT) {
        // Compare-and-delete: only the issuance that is still stored is removed.
        const [key, issued] = args as [string, string];
        if (get(key) !== issued) return 0;
        del(key);
        return 1;
      }
      if (script.includes("redis.call('INCR', KEYS[1])") && !script.includes('KEYS[2]')) {
        // Windowed request counter.
        const key = args[0] as string;
        const n = Number(get(key) ?? 0) + 1;
        values.set(key, String(n));
        if (n === 1) pexpire(key, Number(args[1]));
        return n;
      }
      if (script.includes("redis.call('GET', KEYS[2])")) {
        // Code verification. KEYS: code, failures, session. ARGV: hash, max, window, session JSON, session TTL.
        const [codeKey, failsKey, sessionKey] = args.slice(0, 3) as [string, string, string];
        const [codeHash, max, windowMs, sessionJson, sessionTtl] = args.slice(3) as [string, number, number, string, number];
        const fails = Number(get(failsKey) ?? 0);
        if (fails >= Number(max)) return [-2, fails];
        const stored = get(codeKey);
        // Only the hash part of "<hash>.<issuance>" is compared.
        if (stored !== undefined && stored.slice(0, 64) === codeHash) {
          // Session and consume happen together, as in the real script.
          values.set(sessionKey, sessionJson);
          expiresAt.set(sessionKey, now + Number(sessionTtl));
          del(codeKey);
          del(failsKey);
          return [1, fails];
        }
        // A missing code and a wrong code take this path, as in the real script.
        const n = Number(get(failsKey) ?? 0) + 1;
        values.set(failsKey, String(n));
        if (n === 1) pexpire(failsKey, Number(windowMs));
        if (n >= Number(max)) del(codeKey);
        return [0, n];
      }
      throw new Error(`unexpected script: ${script.slice(0, 60)}`);
    }),
  };
  return {
    redis,
    advance: (ms: number) => {
      now += ms;
    },
    keys: () => [...values.keys()],
  };
}
