/**
 * CronLockService — the distributed lock that keeps a second replica from
 * double-firing every scheduled job.
 *
 * The failure mode this guards against is silent: with two replicas the job
 * runs twice, nobody sees an error, and a customer gets two invoices. So the
 * tests pin concurrency and the release rules rather than the happy path.
 */
import { CronLockService } from './cron-lock.service';

/** Minimal ioredis stand-in: only the commands the lock actually issues. */
function fakeRedis(overrides: Partial<Record<'set' | 'eval', any>> = {}) {
  const store = new Map<string, string>();
  const calls: { op: string; args: any[] }[] = [];

  const redis: any = {
    calls,
    store,
    setArgs: undefined as any,
    async set(key: string, value: string, px: string, ttl: number, nx: string) {
      calls.push({ op: 'set', args: [key, value] });
      redis.setArgs = [key, value, px, ttl, nx];
      if (overrides.set) return overrides.set(key, value, store);
      if (store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    },
    async eval(_script: string, _n: number, key: string, token: string) {
      calls.push({ op: 'eval', args: [key, token] });
      if (overrides.eval) return overrides.eval(key, token, store);
      if (store.get(key) !== token) return 0;
      store.delete(key);
      return 1;
    },
  };
  return redis;
}

const build = (redis: any) => {
  const logger = { debug: jest.fn(), warn: jest.fn(), log: jest.fn() } as any;
  const svc = new CronLockService(redis);
  (svc as any).logger = logger;
  return { svc, logger };
};

describe('CronLockService', () => {
  const savedStrict = process.env.CRON_LOCK_STRICT;

  afterEach(() => {
    if (savedStrict === undefined) delete process.env.CRON_LOCK_STRICT;
    else process.env.CRON_LOCK_STRICT = savedStrict;
  });

  describe('single process', () => {
    it('runs the job and releases the lock', async () => {
      const redis = fakeRedis();
      const { svc } = build(redis);

      const result = await svc.run('sweep', 60_000, async () => 'done');

      expect(result).toBe('done');
      // Released, not leaked: the next scheduled fire must be able to acquire.
      expect(redis.store.size).toBe(0);
    });

    it('does not stack a job on itself within the process', async () => {
      // Preserves the old CronMutex behaviour, and saves a Redis round-trip.
      const redis = fakeRedis();
      const { svc } = build(redis);
      let ran = 0;

      // Deliberately not awaited before the second call: the second fire
      // happens while the first is still inside fn().
      const first = svc.run('sweep', 60_000, async () => {
        await new Promise((r) => setTimeout(r, 20));
        ran += 1;
        return 'a';
      });
      const second = await svc.run('sweep', 60_000, async () => {
        ran += 1;
        return 'b';
      });

      expect(second).toBeUndefined();
      await first;
      expect(ran).toBe(1);
    });

    it('lets the next scheduled fire run once the first has finished', async () => {
      const redis = fakeRedis();
      const { svc } = build(redis);
      let ran = 0;

      await svc.run('sweep', 60_000, async () => {
        ran += 1;
      });
      await svc.run('sweep', 60_000, async () => {
        ran += 1;
      });

      expect(ran).toBe(2);
    });
  });

  describe('across replicas', () => {
    it('skips when another replica holds the lock', async () => {
      // The whole point of the service: replica B must not run replica A's job.
      const shared = fakeRedis();
      // Simulate replica A holding the lock by pre-seeding the store.
      shared.store.set('flowops:cronlock:sweep', 'token-owned-by-replica-a');

      const { svc } = build(shared);
      let ran = false;
      const result = await svc.run('sweep', 60_000, async () => {
        ran = true;
      });

      expect(result).toBeUndefined();
      expect(ran).toBe(false);
      // Critically it must NOT have cleared the other replica's lock.
      expect(shared.store.get('flowops:cronlock:sweep')).toBe('token-owned-by-replica-a');
    });

    it('issues SET with NX and PX so the check and the set are one command', async () => {
      const redis = fakeRedis();
      const { svc } = build(redis);

      await svc.run('sweep', 45_000, async () => undefined);

      // Asserted against the recorded call rather than a jest.fn: the fake
      // also has to BEHAVE like Redis (store on NX), so it is a plain
      // function with a call log rather than a mock.
      const setCall = redis.calls.find((c: any) => c.op === 'set');
      expect(setCall.args[0]).toBe('flowops:cronlock:sweep');
      expect(setCall.args[1]).toEqual(expect.any(String));

      // The real guarantee lives in the arguments: NX makes the check and the
      // set one atomic command, and PX means a crashed process cannot wedge
      // the job forever. Assert both, since a plain SET would silently
      // reintroduce the race.
      expect(redis.setArgs).toEqual(['flowops:cronlock:sweep', expect.any(String), 'PX', 45_000, 'NX']);
    });

    it('releases only the lock it holds, never another holder’s', async () => {
      // An overrun past the TTL must not delete the lock a DIFFERENT replica
      // has since acquired — that is how two jobs end up running at once.
      let releasedWith: string | null = null;
      const redis = fakeRedis({
        eval: async (_key: string, token: string, store: Map<string, string>) => {
          releasedWith = token;
          return store.get(_key) === token ? (store.delete(_key), 1) : 0;
        },
      });
      const { svc } = build(redis);

      await svc.run('sweep', 60_000, async () => {
        // Simulate the TTL expiring and replica B taking over mid-job.
        redis.store.set('flowops:cronlock:sweep', 'token-owned-by-replica-b');
      });

      const held = redis.store.get('flowops:cronlock:sweep');
      expect(held).toBe('token-owned-by-replica-b');
      // The release was still issued with OUR token, so the compare-and-delete
      // correctly declined to remove replica B's lock.
      expect(releasedWith).not.toBe('token-owned-by-replica-b');
    });
  });

  describe('when Redis is unreachable', () => {
    it('runs anyway by default (fail-open), matching today’s behaviour', async () => {
      // Turning the lock on must never be able to silently silence 27 jobs on
      // a deployment that has only ever had one replica.
      const redis = fakeRedis({
        set: async () => {
          throw new Error('connection is closed');
        },
      });
      const { svc, logger } = build(redis);

      const result = await svc.run('sweep', 60_000, async () => 'ran');

      expect(result).toBe('ran');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('CRON_LOCK_STRICT'));
    });

    it('skips when CRON_LOCK_STRICT=1', async () => {
      process.env.CRON_LOCK_STRICT = '1';
      const redis = fakeRedis({
        set: async () => {
          throw new Error('connection is closed');
        },
      });
      const { svc } = build(redis);

      let ran = false;
      const result = await svc.run('sweep', 60_000, async () => {
        ran = true;
      });

      expect(result).toBeUndefined();
      expect(ran).toBe(false);
    });
  });

  describe('failures inside the job', () => {
    it('releases the lock even when the job throws', async () => {
      // Otherwise a single bad run wedges the sweep until the TTL expires.
      const redis = fakeRedis();
      const { svc } = build(redis);

      await expect(
        svc.run('sweep', 60_000, async () => {
          throw new Error('job exploded');
        }),
      ).rejects.toThrow('job exploded');

      expect(redis.store.size).toBe(0);
    });

    it('clear the in-process flag when the job throws, so the next fire can run', async () => {
      const redis = fakeRedis();
      const { svc } = build(redis);

      await svc
        .run('sweep', 60_000, async () => {
          throw new Error('boom');
        })
        .catch(() => undefined);

      expect(await svc.run('sweep', 60_000, async () => 'ok')).toBe('ok');
    });
  });
});
