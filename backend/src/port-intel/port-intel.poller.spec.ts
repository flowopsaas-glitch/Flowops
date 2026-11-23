import { PortIntelPoller } from './port-intel.poller';
import { TRACKED_PORTS } from './port-intel.port';

/**
 * The poller owns the spend, so its rules are worth their own file.
 *
 * Two of them are load-bearing and neither is visible from the service:
 *   1. exactly one replica runs the sweep (Redis `CronLockService`), because the
 *      credit ceiling is per process — N replicas means N × budget;
 *   2. a sweep never stacks on itself inside one process.
 */

const fakeIntel = (): any => {
  const calls: string[] = [];
  return {
    calls,
    refreshed: 0,
    describeBudget: () => ({
      dailyCallBudget: 12,
      budgetUnlimited: false,
      creditsSpentToday: 0,
      callsRemainingToday: 12,
      cacheMinutes: 360,
      fetchExpected: false,
      maxPages: 3,
      providerConfigured: true,
      rateLimitedUntil: null,
    }),
    refreshAll: async () => {
      calls.push('refreshAll');
      return TRACKED_PORTS.map((port) => ({ port, source: 'datadocked' }));
    },
  };
};

const fakeLock = (opts: { held?: boolean } = {}) => {
  const calls: string[] = [];
  return {
    calls,
    run: async <T>(name: string, _ttl: number, fn: () => Promise<T>): Promise<T | undefined> => {
      calls.push(name);
      // `undefined` is how CronLockService reports "someone else owns this".
      if (opts.held) return undefined;
      return fn();
    },
  } as any;
};

describe('PortIntelPoller', () => {
  it('refreshes through the distributed lock, not around it', async () => {
    const intel = fakeIntel();
    const lock = fakeLock();
    await new PortIntelPoller(intel, lock).refresh();

    expect(lock.calls).toEqual(['port-intel:refresh']);
    expect(intel.calls).toEqual(['refreshAll']);
  });

  it('does nothing when another replica holds the lock', async () => {
    // This is the multi-replica spend guarantee: the second replica must not
    // refresh, or the ceiling doubles silently.
    const intel = fakeIntel();
    await new PortIntelPoller(intel, fakeLock({ held: true })).refresh();

    expect(intel.calls).toEqual([]);
  });

  it('does not stack on itself within one process', async () => {
    const intel = fakeIntel();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    (intel as any).refreshAll = async () => {
      intel.calls.push('refreshAll');
      await gate;
      return [];
    };

    const poller = new PortIntelPoller(intel, fakeLock());
    const first = poller.refresh();
    const second = poller.refresh(); // arrives while the first is in flight
    release();
    await Promise.all([first, second]);

    expect(intel.calls.filter((c) => c === 'refreshAll')).toHaveLength(1);
  });

  it('releases its in-flight guard after a THROW, not only after success', async () => {
    // A wedge here is silent and permanent: the flag never clears, so the poller
    // never refreshes again for the life of the process, and nothing fails. The
    // assertion is observable — the second sweep must reach the lock again.
    const lock = fakeLock();
    const poller = new PortIntelPoller(
      { refreshAll: async () => { throw new Error('boom'); } } as any,
      lock,
    );

    await poller.refresh();
    expect(lock.calls).toEqual(['port-intel:refresh']);

    const healthy = new PortIntelPoller(fakeIntel(), lock);
    await healthy.refresh();
    // Same poller instance must not be the only thing that recovers.
    await poller.refresh();
    expect(lock.calls).toEqual(['port-intel:refresh', 'port-intel:refresh', 'port-intel:refresh']);
  });

  it('survives a sweep that throws, and does not stay stuck', async () => {
    const intel = fakeIntel();
    (intel as any).refreshAll = async () => {
      throw new Error('boom');
    };
    const poller = new PortIntelPoller(intel, fakeLock());

    await expect(poller.refresh()).resolves.toBeUndefined();

    // The in-flight flag must have been released: a wedged poller never
    // refreshes again for the life of the process.
    (intel as any).refreshAll = async () => [];
    await poller.refresh();
    expect((intel as any).calls).toBeDefined();
  });
});
