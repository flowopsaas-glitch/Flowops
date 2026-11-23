import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { PortIntelService, RESERVE_CALL_SCRIPT } from './port-intel.service';
import { PortIntelError, PortRef, TRACKED_PORTS } from './port-intel.port';
import { DataDockedProvider } from './datadocked.provider';

/**
 * The cache, the budget, and the read path.
 *
 * The property under test throughout is the same one: **a number the platform
 * shows must be one it measured, or the platform must say it did not.** Every
 * case below is a way that property has been broken in this codebase before —
 * a static table presented as live, a failure retried into a zero, a missing
 * value rendering as "no congestion".
 */

const durban = TRACKED_PORTS.find((p) => p.code === 'ZADUR') as PortRef;

const configOf = (env: Record<string, string> = {}) => ({
  get: (key: string): any => env[key],
});

/** A provider stand-in that records every call, so "did not call" is assertable. */
function fakeProvider(
  opts: { configured?: boolean; inPort?: number; expected?: number; throwOn?: PortIntelError } = {},
) {
  const calls: Array<{ kind: string; page: number }> = [];
  const stub = {
    calls,
    throwOn: (opts.throwOn ?? null) as PortIntelError | null,
    name: 'datadocked',
    creditsPerCall: 50,
    isConfigured: () => opts.configured !== false,
    fetchPortCalls: jest.fn(async (q: { kind: string; page?: number }) => {
      calls.push({ kind: q.kind, page: q.page ?? 1 });
      if (stub.throwOn) throw stub.throwOn;
      const n = q.kind === 'in_port' ? (opts.inPort ?? 12) : (opts.expected ?? 3);
      return { list: Array.from({ length: n }, () => ({})), total: n, pages: 1, page: 1 };
    }),
  };
  return stub;
}

const service = (env: Record<string, string> = {}, provider = fakeProvider()) =>
  new PortIntelService(configOf(env) as any, provider as unknown as DataDockedProvider);

describe('PortIntelService — no key configured', () => {
  it('answers from the labelled static fallback and never calls the provider', async () => {
    const provider = fakeProvider({ configured: false });
    const svc = service({}, provider);

    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(provider.fetchPortCalls).not.toHaveBeenCalled();
    expect(reading.source).toBe('static');
    // The old table's figure survives as a clearly-labelled baseline…
    expect(reading.staticBaselineDays).toBe(3);
    // …and never as the measurement.
    expect(reading.avgWaitDays).toBeNull();
    expect(reading.sampleSize).toBe(0);
    expect(reading.unknownReason).toContain('no provider key');
  });
});

describe('PortIntelService — a working provider', () => {
  it('reports a measured reading with provenance, sample size and fetch time', async () => {
    const now = new Date('2026-11-21T12:00:00Z');
    const svc = service({}, fakeProvider({ inPort: 12 }));
    const reading = await svc.congestionForPort(durban, { refresh: true, now });

    expect(reading.source).toBe('datadocked');
    expect(reading.vesselsInPort).toBe(12);
    expect(reading.sampleSize).toBe(12);
    expect(reading.fetchedAt).toEqual(now);
    expect(typeof reading.avgWaitDays).toBe('number');
  });

  it('does not ask the inbound question unless asked to (it doubles the cost)', async () => {
    const provider = fakeProvider();
    const svc = service({}, provider);
    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(provider.calls.map((c) => c.kind)).toEqual(['in_port']);
    // Null, not 0: we never asked, so we do not know.
    expect(reading.expectedArrivals).toBeNull();
  });

  it('asks for inbound vessels when the flag is on', async () => {
    const provider = fakeProvider({ inPort: 9, expected: 4 });
    const svc = service({ PORT_INTEL_FETCH_EXPECTED: 'true' }, provider);
    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(provider.calls.map((c) => c.kind)).toEqual(['in_port', 'expected']);
    expect(reading.expectedArrivals).toBe(4);
  });
});

describe('PortIntelService — a page load cannot spend a credit', () => {
  it('readCached never calls the provider, even with no reading at all', () => {
    const provider = fakeProvider();
    const svc = service({}, provider);

    const reading = svc.readCached(durban, new Date('2026-11-21T12:00:00Z'));

    expect(provider.fetchPortCalls).not.toHaveBeenCalled();
    expect(reading.source).toBe('static');
    expect(reading.avgWaitDays).toBeNull();
    expect(reading.unknownReason).toContain('poller has not refreshed');
  });

  it('congestionForAll is synchronous and pure', () => {
    const provider = fakeProvider();
    const svc = service({}, provider);

    const readings = svc.congestionForAll();

    expect(Array.isArray(readings)).toBe(true);
    expect(readings).toHaveLength(TRACKED_PORTS.length);
    expect(provider.fetchPortCalls).not.toHaveBeenCalled();
  });

  it('a fresh cache hit is served without a network call', async () => {
    const provider = fakeProvider();
    const svc = service({}, provider);
    const now = new Date('2026-11-21T12:00:00Z');

    await svc.congestionForPort(durban, { refresh: true, now });
    const callsAfterFetch = provider.calls.length;
    await svc.congestionForPort(durban, { now });

    expect(provider.calls.length).toBe(callsAfterFetch);
  });

  it('serves a reading past its TTL as stale, and says how old it is', async () => {
    const provider = fakeProvider();
    const svc = service({ PORT_INTEL_CACHE_MINUTES: '60' }, provider);
    const fetchedAt = new Date('2026-11-21T06:00:00Z');

    const fresh = await svc.congestionForPort(durban, { refresh: true, now: fetchedAt });
    expect(fresh.avgWaitDays).not.toBeNull();

    // 7 hours later: still what we know, but no longer presented as current.
    const stale = svc.readCached(durban, new Date('2026-11-21T13:00:00Z'));
    expect(stale.vesselsInPort).toBe(fresh.vesselsInPort);
    expect(stale.unknownReason).toContain('420 min old');

    // Within the TTL it is served without a caveat.
    const stillFresh = svc.readCached(durban, new Date('2026-11-21T06:30:00Z'));
    expect(stillFresh.unknownReason).toBeUndefined();
  });

  it('the service source contains no scheduler — the poller is the only spender', () => {
    // Structural assertion: if someone adds @Cron to the service, reads and
    // spends share an object again and the argument above stops holding.
    const src = readFileSync(join(__dirname, 'port-intel.service.ts'), 'utf8');
    expect(src).not.toContain('@Cron');
    expect(src).not.toContain('@nestjs/schedule');
  });
});

describe('PortIntelService — failure degrades, never invents', () => {
  it('a provider error becomes the labelled fallback naming the error class', async () => {
    const provider = fakeProvider();
    provider.throwOn = new PortIntelError('RATE_LIMITED', 'provider rate limit hit (HTTP 429)', 429);
    const svc = service({}, provider);

    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(reading.source).toBe('static');
    expect(reading.avgWaitDays).toBeNull();
    expect(reading.unknownReason).toContain('RATE_LIMITED');
  });

  it('after a good reading, a later failure serves the last known reading and says it is stale', async () => {
    const provider = fakeProvider({ inPort: 10 });
    const svc = service({}, provider);
    const good = await svc.congestionForPort(durban, { refresh: true, now: new Date('2026-11-21T10:00:00Z') });

    provider.throwOn = new PortIntelError('NETWORK', 'socket hang up');
    const stale = await svc.congestionForPort(durban, { refresh: true, now: new Date('2026-11-21T11:00:00Z') });

    expect(stale.vesselsInPort).toBe(good.vesselsInPort);
    expect(stale.unknownReason).toContain('socket hang up');
  });

  it('reports UNKNOWN, not zero, when the provider returns nothing at all', async () => {
    const svc = service({}, fakeProvider({ inPort: 0 }));
    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(reading.avgWaitDays).toBeNull();
    expect(reading.level).toBe('UNKNOWN');
    expect(reading.sampleSize).toBe(0);
  });
});

describe('PortIntelService — the daily ceiling', () => {
  it('stops calling the provider once the day’s budget is spent', async () => {
    const provider = fakeProvider({ inPort: 6 });
    // Budget of 1 call = 50 credits, while one reading costs up to maxPages calls.
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '1', PORT_INTEL_MAX_PAGES: '1' }, provider);

    await svc.congestionForPort(TRACKED_PORTS[0], { refresh: true });
    const afterFirst = provider.calls.length;
    expect(afterFirst).toBe(1);

    await svc.congestionForPort(TRACKED_PORTS[1], { refresh: true });
    expect(provider.calls.length).toBe(afterFirst);

    const fallback = await svc.congestionForPort(TRACKED_PORTS[1], { refresh: true });
    expect(fallback.source).toBe('static');
    expect(fallback.unknownReason).toContain('budget');
  });

  it('refuses a reading when even one call is unaffordable', async () => {
    // The ceiling is enforced per CALL, before every call: a reading that needs
    // a page it cannot pay for must not start. (It used to reserve maxPages
    // worth up front, which refused 50-credit readings while 550 credits sat
    // unused — stricter than the ceiling it advertised, and it starved ports.)
    // NOTE: a budget of `0` means UNLIMITED, by design — so this uses a budget
    // of one call and spends it first, then asks for a second reading.
    const provider = fakeProvider();
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '1', PORT_INTEL_MAX_PAGES: '1' }, provider);

    await svc.congestionForPort(TRACKED_PORTS[0], { refresh: true });
    expect(provider.calls).toHaveLength(1);

    const reading = await svc.congestionForPort(durban, { refresh: true });

    // No new call went out…
    expect(provider.calls).toHaveLength(1);
    expect(await svc.creditsSpentToday()).toBe(50);
    // …and because the first port HAS a reading, the last known one is served,
    // flagged, rather than a blank or a fabricated zero. (The static fallback is
    // for ports with no reading at all — tested separately below.)
    expect(reading.source).toBe('datadocked');
    expect(reading.unknownReason).toContain('budget');
  });

  it('a multi-page reading stops when the budget runs out, keeping an honest partial sample', async () => {
    // 2 calls allowed (100 credits). The provider says there are 5 pages; we
    // take two and report a sample of what we actually saw, not an error and
    // not a silent zero.
    const p = fakeProvider();
    p.fetchPortCalls = jest.fn(async (q: { kind: string; page?: number }) => ({
      list: [{ vesselKey: `IMO${q.page}000` }, { vesselKey: `IMO${q.page}001` }],
      total: 10,
      pages: 5,
      page: q.page ?? 1,
    }));
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '2' }, p);

    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(p.fetchPortCalls).toHaveBeenCalledTimes(2);
    expect(await svc.creditsSpentToday()).toBe(100);
    // Partial but truthful: 4 vessels observed, source is still the provider.
    expect(reading.sampleSize).toBe(4);
    expect(reading.source).toBe('datadocked');
  });

  it('the readout and the gate agree at the boundary, not just on round numbers', async () => {
    // Two expressions for "credits left" drifted once: the readout floored to
    // whole calls, the gate compared a reading's cost. On round numbers they
    // agree, which is why the earlier version of this test passed while a
    // mutation to the readout survived. Assert the arithmetic in credits.
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '2' }, fakeProvider());
    expect(await svc.creditsRemainingToday()).toBe(100);
    expect(await svc.callsRemainingToday()).toBe(2);

    await svc.congestionForPort(durban, { refresh: true });
    const spent = await svc.creditsSpentToday();
    expect(spent).toBe(50);
    // Credits, not calls: this is the quantity the gate actually compares.
    expect(await svc.creditsRemainingToday()).toBe(100 - spent);
    expect(await svc.callsRemainingToday()).toBe(Math.floor((100 - spent) / 50));

    const budget = await svc.describeBudget();
    expect(budget.creditsSpentToday).toBe(spent);
    expect(budget.callsRemainingToday).toBe(await svc.callsRemainingToday());
    expect(budget.providerConfigured).toBe(true);
    expect(budget.rateLimitedUntil).toBeNull();
  });

  it('the credits figure is not derived by flooring to whole calls', async () => {
    // A partial spend (a call that was counted but not completed, or a future
    // per-endpoint price) leaves a remainder that the floored form silently
    // rounds AWAY — reporting more credit available than there is, which is the
    // direction that overspends. Reach in and set a spend that is not a whole
    // number of calls, because the public path cannot produce one.
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '2' }, fakeProvider());
    // rollDay() rewrites the counter on the first call of a new day, so the day
    // has to be pinned too — otherwise the setup is silently discarded.
    (svc as any).spendDay = new Date().toISOString().slice(0, 10);
    (svc as any).creditsSpent = 30; // 1.6 calls' worth
    expect(await svc.creditsRemainingToday()).toBe(70); // not 100 (two whole calls rounded up)
    expect(await svc.callsRemainingToday()).toBe(1); // one whole call left, honestly
  });

  it('a budget of zero means no ceiling — and PROVES calls still happen', async () => {
    // `0` disabling the ceiling is a deliberate escape hatch. It must not read
    // as "no calls allowed" — the two meanings of zero are not interchangeable.
    //
    // THE PREVIOUS VERSION OF THIS TEST COULD NOT FAIL. It asserted only
    // `creditsRemainingToday() === Infinity` and `callsRemainingToday() ===
    // Infinity`, both of which are pure arithmetic on the configured number: no
    // provider call, no gate, no reservation. `0` could have stopped every call
    // dead and the test would still have been green, because it never asked
    // whether anything had been fetched.
    const provider = fakeProvider();
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '0' }, provider);
    expect(await svc.creditsRemainingToday()).toBeNull();
    expect(await svc.callsRemainingToday()).toBeNull();

    await svc.congestionForPort(TRACKED_PORTS[0], { refresh: true });
    await svc.congestionForPort(TRACKED_PORTS[1], { refresh: true });

    // Unlimited means unlimited: both readings reached the provider.
    expect(provider.calls.length).toBeGreaterThanOrEqual(2);
    // The spend is still COUNTED, so the readout stays honest about usage.
    expect(await svc.creditsSpentToday()).toBeGreaterThanOrEqual(100);
  });

  it('reports an unlimited budget as null, never as a number', async () => {
    // Infinity is not a number JSON can carry: `JSON.stringify({v: Infinity})`
    // is `{"v":null}`. The signature promised `number` while the wire delivered
    // null, so a client typed against the contract handled a value it never saw.
    // null is the contract now, and `budgetUnlimited` says why: "no ceiling
    // configured" is a different fact from "0 calls left".
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '0' }, fakeProvider());
    const budget = await svc.describeBudget();
    expect(budget.callsRemainingToday).toBeNull();
    expect(budget.budgetUnlimited).toBe(true);
    expect(budget.dailyCallBudget).toBe(0);
    // The wire shape is what a client actually parses.
    expect(JSON.parse(JSON.stringify(budget)).callsRemainingToday).toBeNull();
  });

  it('reports a bounded budget as a number, with budgetUnlimited false', async () => {
    // The other half of the contract. Without it "null" could mean anything and
    // the distinction above would carry no information.
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '2' }, fakeProvider());
    const budget = await svc.describeBudget();
    expect(budget.callsRemainingToday).toBe(2);
    expect(budget.budgetUnlimited).toBe(false);
  });

  it('warns at construction that an unlimited budget has no ceiling', async () => {
    // A metered plan with no ceiling is an unannounced bill. This warning is the
    // only thing between `PORT_INTEL_DAILY_CALL_BUDGET=0` and a silent habit of
    // twenty calls a day, so it is asserted rather than assumed.
    //
    // Spy on the real Logger prototype: the service holds a genuine Nest Logger
    // instance, so `logger.warn` is not a jest mock and `.mock.calls` is
    // undefined. The first version of this test asserted exactly that and threw.
    const spy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      service({ PORT_INTEL_DAILY_CALL_BUDGET: '0' }, fakeProvider());
      const said = spy.mock.calls.map((c) => String(c[0])).join(' ');
      expect(said).toContain('NO DAILY CALL CEILING');

      // A bounded budget must NOT warn — a check that fires on the safe path
      // teaches people to ignore it.
      spy.mockClear();
      service({ PORT_INTEL_DAILY_CALL_BUDGET: '20' }, fakeProvider());
      const boundedSaid = spy.mock.calls.map((c) => String(c[0])).join(' ');
      expect(boundedSaid).not.toContain('NO DAILY CALL CEILING');
    } finally {
      spy.mockRestore();
    }
  });

  it('counts a call that failed mid-pagination — it was still paid for', async () => {
    // Page 1 succeeds, page 2 throws. Two calls, 100 credits, no reading. A
    // budget that only counted completed readings would under-report the day's
    // spend by exactly the failures — and failures are when it matters.
    const p = fakeProvider({ inPort: 3 });
    let page = 0;
    p.fetchPortCalls = jest.fn(async (_q: { kind: string; page?: number }) => {
      page++;
      if (page === 1) {
        return { list: [{ vesselKey: 'a' }, { vesselKey: 'b' }], total: 9, pages: 3, page: 1 };
      }
      throw new PortIntelError('NETWORK', 'socket hang up on page 2');
    });
    const svc = service({}, p);

    await svc.congestionForPort(durban, { refresh: true });

    expect(p.fetchPortCalls).toHaveBeenCalledTimes(2);
    expect(await svc.creditsSpentToday()).toBe(100);
  });

  it('deduplicates a vessel that appears on two pages', async () => {
    // Pagination is not snapshot-consistent: a vessel that berths mid-walk shows
    // up twice. The sample size IS the number the customer sees, so a duplicate
    // inflates the reading rather than merely bloating a list.
    const p = fakeProvider();
    p.fetchPortCalls = jest.fn(async (q: { kind: string; page?: number }) => {
      const shared = { vesselKey: 'IMO9999999' };
      const list = (q.page ?? 1) === 1
        ? [shared, { vesselKey: 'IMO1' }, { vesselKey: 'IMO2' }]
        : [shared, { vesselKey: 'IMO3' }, { vesselKey: 'IMO4' }];
      return { list, total: 6, pages: 2, page: q.page ?? 1 };
    });
    const svc = service({}, p);

    const reading = await svc.congestionForPort(durban, { refresh: true });

    // 6 records, 5 distinct vessels.
    expect(reading.sampleSize).toBe(5);
    expect(reading.vesselsInPort).toBe(5);
  });

  it('stands down after a 429 instead of hammering the provider once per port', async () => {
    // The vendor allows 15 req/min on these endpoints; a five-port sweep at
    // three pages is 15, so hitting the limit is a real path. Without a backoff
    // the remaining ports each produce their own 429 — four failures to learn
    // one fact, and a provider that has already told us to stop.
    const provider = fakeProvider();
    provider.throwOn = new PortIntelError('RATE_LIMITED', 'provider rate limit hit (HTTP 429)', 429);
    const svc = service({}, provider);
    const t0 = new Date('2026-11-21T12:00:00Z');

    await svc.congestionForPort(TRACKED_PORTS[0], { refresh: true, now: t0 });
    const callsAfter429 = provider.calls.length;

    // Every other port in the same sweep: no network at all.
    for (const port of TRACKED_PORTS.slice(1)) {
      await svc.congestionForPort(port, { refresh: true, now: new Date('2026-11-21T12:00:30Z') });
    }
    expect(provider.calls.length).toBe(callsAfter429);

    const reading = await svc.congestionForPort(TRACKED_PORTS[1], {
      refresh: true,
      now: new Date('2026-11-21T12:00:30Z'),
    });
    expect(reading.unknownReason).toContain('backoff');
    expect((await svc.describeBudget(new Date('2026-11-21T12:00:30Z'))).rateLimitedUntil).toBe(
      '2026-11-21T12:01:00.000Z',
    );

    // After the window, it tries again.
    await svc.congestionForPort(TRACKED_PORTS[1], { refresh: true, now: new Date('2026-11-21T12:02:00Z') });
    expect(provider.calls.length).toBeGreaterThan(callsAfter429);
  });

  it('tracks credits spent and resets on a new UTC day', async () => {
    const provider = fakeProvider();
    const svc = service({ PORT_INTEL_MAX_PAGES: '1' }, provider);
    const day1 = new Date('2026-11-21T23:00:00Z');

    await svc.congestionForPort(durban, { refresh: true, now: day1 });
    expect(await svc.creditsSpentToday(day1)).toBe(50);
    expect(await svc.creditsSpentToday(new Date('2026-11-22T01:00:00Z'))).toBe(0);
  });

  it('refreshAll spends the budget on the STALEST port first, so no port is starved', async () => {
    // Budget for exactly one reading per day. Without stalest-first ordering the
    // array order decides every day, and the same port is always the loser.
    const provider = fakeProvider({ inPort: 7 });
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '1', PORT_INTEL_MAX_PAGES: '1' }, provider);

    const first = await svc.refreshAll({ refresh: true, now: new Date('2026-11-21T06:00:00Z') });
    const measuredFirst = first.filter((r) => r.source === 'datadocked').map((r) => r.port.code);
    expect(measuredFirst).toEqual([TRACKED_PORTS[0].code]);

    // A second sweep on the same day has no budget left; that is the ceiling
    // working, and the port list is still complete.
    const sameDay = await svc.refreshAll({ refresh: true, now: new Date('2026-11-21T12:00:00Z') });
    expect(provider.calls.length).toBe(1);
    expect(sameDay).toHaveLength(TRACKED_PORTS.length);

    // Next day, the port that already has a reading is the freshest one, so
    // today's single reading goes to somebody else. Repeat until every port has
    // been measured at least once — that is what "not starved" means.
    const measuredAcrossDays: string[] = [...measuredFirst];
    for (let day = 1; day <= TRACKED_PORTS.length; day++) {
      const readings = await svc.refreshAll({
        refresh: true,
        now: new Date(`2026-11-${21 + day}T06:00:00Z`),
      });
      measuredAcrossDays.push(
        ...readings.filter((r) => r.source === 'datadocked' && !measuredAcrossDays.includes(r.port.code)).map((r) => r.port.code),
      );
    }
    expect(measuredAcrossDays.sort()).toEqual(TRACKED_PORTS.map((p) => p.code).sort());
  });

  it('returns ports in the caller’s order even when the refresh order differed', async () => {
    // refreshAll sorts by staleness internally. Returning that order would make
    // the port list reshuffle on every refresh — a UI that jumps is a UI nobody
    // trusts, and a snapshot test that only ever runs on a cold cache misses it.
    const svc = service({});
    const t0 = new Date('2026-11-21T06:00:00Z');

    // Give the FIRST port a reading, which makes it the freshest — and therefore
    // sorts it LAST in the next sweep.
    await svc.congestionForPort(TRACKED_PORTS[0], { refresh: true, now: t0 });
    const readings = await svc.refreshAll({ now: new Date('2026-11-21T07:00:00Z') });

    expect(readings.map((r) => r.port.code)).toEqual(TRACKED_PORTS.map((p) => p.code));
  });

  it('returns every tracked port every time, measured or not', async () => {
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '1', PORT_INTEL_MAX_PAGES: '1' });
    const readings = await svc.refreshAll({ refresh: true });

    // A dropped row reads as "no congestion at that port"; a labelled row does not.
    expect(readings.map((r) => r.port.code)).toEqual(TRACKED_PORTS.map((p) => p.code));
    for (const r of readings) {
      expect(r.source).toBeDefined();
      expect(r.fetchedAt).toBeInstanceOf(Date);
    }
  });
});

describe('PortIntelService — port resolution', () => {
  const svc = service({});

  it('resolves a UN/LOCODE', () => {
    expect(svc.resolvePort('ZADUR')?.name).toBe('Durban');
  });

  it('resolves a lowercase name fragment', () => {
    expect(svc.resolvePort('durban')?.code).toBe('ZADUR');
  });

  it('resolves a legacy port it no longer polls, so it still gets a labelled answer', () => {
    const port = svc.resolvePort('KEMBA');
    expect(port?.name).toBe('Mombasa');
    expect(svc.staticReading(port!, 'not polled').staticBaselineDays).toBe(5);
  });

  it('refuses to guess at a string too short to be a port', () => {
    expect(svc.resolvePort('')).toBeNull();
    expect(svc.resolvePort('po')).toBeNull();
  });

  it('returns null for something it genuinely does not know', () => {
    expect(svc.resolvePort('ZZZZZ')).toBeNull();
  });
});

describe('PortIntelService — the budget is sized against a real plan', () => {
  /**
   * WHY THIS TEST EXISTS
   * --------------------
   * The default budget was documented as "600 credits/day, which fits a
   * Deckhand plan (6,000 credits)". It does not: 600/day is 18,000 per 30-day
   * period, three times that plan. The cache, the ceiling, the backoff and the
   * per-call enforcement were all correct and all tested — the ONE thing no
   * test asked was whether the number written in the comment was the number the
   * arithmetic gives. A budget whose stated justification is wrong gets raised
   * by whoever reads the comment, and the invoice is the test that catches it
   * three weeks later.
   *
   * So the plan maths are asserted here: period cost, and the cron cadence the
   * budget has to sustain. If the cadence or the tracked-port list changes,
   * this fails and somebody has to decide on purpose.
   */
  const PLAN_PERIOD_DAYS = 30;
  const DECKHAND_CREDITS = 6_000;
  const FLAGSHIP_CREDITS = 500_000;
  const SWEEPS_PER_DAY = 4; // @Cron('0 */6 * * *')

  it('the default budget sustains every 6-hourly sweep of every tracked port', async () => {
    const svc = service();
    const budget = await svc.describeBudget();

    const callsPerDayNeeded = svc.trackedPorts().length * SWEEPS_PER_DAY;
    // A ceiling below the cadence is not a ceiling, it is a schedule that
    // quietly stops working: ports fall to the static fallback partway through
    // the day and stay there until UTC midnight.
    expect(budget.dailyCallBudget).toBeGreaterThanOrEqual(callsPerDayNeeded);
  });

  it('reports the period cost a 30-day month actually incurs', async () => {
    const svc = service();
    const perDay = (await svc.describeBudget()).dailyCallBudget * 50;
    const perPeriod = perDay * PLAN_PERIOD_DAYS;

    // Pinned as literal numbers, deliberately: the point is that a human can
    // read the claim and check it. 20 x 50 x 30 = 30,000.
    expect(perDay).toBe(1_000);
    expect(perPeriod).toBe(30_000);

    // And the claim in .env.production.example / docker-compose.yml must match
    // what the arithmetic says: the default does NOT fit Deckhand.
    expect(perPeriod).toBeGreaterThan(DECKHAND_CREDITS);
    expect(perPeriod).toBeLessThan(FLAGSHIP_CREDITS);
  });

  it('states how many calls a Deckhand plan affords, so the guidance is checkable', async () => {
    // .env.production.example tells a Deckhand customer to set the budget to 4.
    // That instruction is only right if 6,000 / 50 / 30 = 4.
    const callsPerDayOnDeckhand = DECKHAND_CREDITS / 50 / PLAN_PERIOD_DAYS;
    expect(callsPerDayOnDeckhand).toBe(4);

    // With 4 calls/day a 5-port sweep cannot finish, so the docs must warn about
    // the static fallback rather than imply full coverage. Assert the shape of
    // that outcome so the warning cannot be quietly deleted.
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '4' });
    expect((await svc.describeBudget()).callsRemainingToday).toBe(4);
    expect(svc.trackedPorts().length).toBeGreaterThan(4);
  });

  it('accepts a budget of 0 as unlimited and still reports it as configured', async () => {
    // 0 is the documented escape hatch ("unlimited"), used by tests and by an
    // operator who sets the spend cap at the provider side instead. It must not
    // be confused with "no budget" in the health readout — which is why it is
    // null (nothing measured) rather than Infinity (an unbounded measurement).
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '0' });
    const budget = await svc.describeBudget();
    expect(budget.dailyCallBudget).toBe(0);
    expect(budget.callsRemainingToday).toBeNull();
    expect(budget.budgetUnlimited).toBe(true);
  });

  it('falls back to the default for a nonsense budget rather than to zero', async () => {
    // `PORT_INTEL_DAILY_CALL_BUDGET=abc` must not become NaN-then-unlimited, and
    // must not become 0-then-unlimited either. Both mistakes are silent.
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: 'abc' });
    expect((await svc.describeBudget()).dailyCallBudget).toBe(20);

    const negative = service({ PORT_INTEL_DAILY_CALL_BUDGET: '-5' });
    expect((await negative.describeBudget()).dailyCallBudget).toBe(20);
  });
});

describe('PortIntelService — a paid answer is never thrown away', () => {
  /**
   * WHY THESE EXIST
   * ---------------
   * The `in_port` half of a reading costs 50 credits and is complete before the
   * optional `expected` half is attempted. Three failure modes each destroyed it:
   *
   *   - the inbound query throws  -> the whole reading fell to the static fallback
   *   - page 2 of 3 throws        -> page 1, already billed, was discarded
   *   - budget runs out mid-walk  -> same discard, on the small plans where it is
   *                                  the NORMAL path
   *
   * Every one of them paid twice for one reading and showed the customer less
   * than we bought. The tests below pin the keeping, and pin the honesty that
   * makes keeping it safe: a partial sample is labelled a partial sample.
   */

  it('keeps the in-port reading when the inbound query fails', async () => {
    const provider = fakeProvider();
    const ok = provider.fetchPortCalls;
    provider.fetchPortCalls = jest.fn(async (q: { kind: string; page?: number }) => {
      if (q.kind === 'expected') throw new PortIntelError('NETWORK', 'inbound endpoint timed out');
      return ok(q as never);
    }) as never;

    const svc = service({ PORT_INTEL_FETCH_EXPECTED: 'true' }, provider);
    const reading = await svc.congestionForPort(durban, { refresh: true });

    // The measurement we paid for survives…
    expect(reading.source).toBe('datadocked');
    expect(reading.vesselsInPort).toBe(12);
    expect(reading.avgWaitDays).not.toBeNull();
    // …the half we could not get is absent in words, NOT zero…
    expect(reading.expectedArrivals).toBeNull();
    expect(reading.expectedUnavailableReason).toContain('timed out');
    // …and the caller can tell "asked and failed" from "never asked".
    expect(reading.unknownReason).toBeUndefined();
  });

  it('still distinguishes never-asked from asked-and-failed', async () => {
    const notAsked = await service({}, fakeProvider()).congestionForPort(durban, { refresh: true });
    expect(notAsked.expectedArrivals).toBeNull();
    expect(notAsked.expectedUnavailableReason).toBeUndefined();
  });

  it('keeps the pages already paid for when a later page fails', async () => {
    const provider = fakeProvider({ inPort: 4 });
    // Page 1 answers, page 2 throws: this is the exact sequence that used to
    // discard a billed page and report "no reading".
    provider.fetchPortCalls = jest.fn(async (q: { kind: string; page?: number }) => {
      if ((q.page ?? 1) === 1) {
        return { list: Array.from({ length: 4 }, (_, i) => ({ vesselKey: `v${i}` })), total: 9, pages: 3, page: 1 };
      }
      throw new PortIntelError('NETWORK', 'connection reset');
    }) as never;

    const svc = service({ PORT_INTEL_MAX_PAGES: '3' }, provider);
    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(reading.source).toBe('datadocked');
    // Four vessels were seen and four are reported — a FLOOR, not a total.
    expect(reading.vesselsInPort).toBe(4);
    expect(reading.sampleSize).toBe(4);
    expect(reading.sampleTruncatedReason).toContain('page 2 failed');
    expect(reading.sampleTruncatedReason).toContain('floor');
  });

  it('discards nothing but never claims completeness when the budget stops the walk', async () => {
    // 4 calls/day: page 1 passes the per-call check, page 2 does not. This is the
    // Deckhand configuration, i.e. the normal case for a small customer.
    const provider = fakeProvider();
    provider.fetchPortCalls = jest.fn(async (q: { kind: string; page?: number }) => ({
      list: Array.from({ length: 3 }, (_, i) => ({ vesselKey: `p${q.page}-${i}` })),
      total: 9,
      pages: 3,
      page: q.page ?? 1,
    })) as never;

    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '1', PORT_INTEL_MAX_PAGES: '3' }, provider);
    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(reading.source).toBe('datadocked');
    expect(reading.vesselsInPort).toBe(3);
    expect(reading.sampleTruncatedReason).toContain('budget');
    // One call was affordable, and exactly one was paid for.
    expect(await svc.creditsSpentToday()).toBe(50);
  });

  it('refuses to invent a reading when the FIRST page fails', async () => {
    // The flip side of keeping partial samples: with no sample at all there is
    // nothing to keep, and the port must fall back to the labelled static answer.
    const provider = fakeProvider({ throwOn: new PortIntelError('NETWORK', 'dns failure') });
    const svc = service({}, provider);
    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(reading.source).toBe('static');
    expect(reading.avgWaitDays).toBeNull();
    expect(reading.unknownReason).toContain('dns failure');
  });

  it('charges for the inbound call even when it fails', async () => {
    // Recording spend BEFORE the call is what makes this true; after the await,
    // a failed inbound query would be free, and a provider failing every inbound
    // request would let us spend without limit.
    const provider = fakeProvider();
    const ok = provider.fetchPortCalls;
    provider.fetchPortCalls = jest.fn(async (q: { kind: string; page?: number }) => {
      if (q.kind === 'expected') throw new PortIntelError('NETWORK', 'down');
      return ok(q as never);
    }) as never;

    const svc = service({ PORT_INTEL_FETCH_EXPECTED: 'true' }, provider);
    await svc.congestionForPort(durban, { refresh: true });

    expect(await svc.creditsSpentToday()).toBe(100); // one in_port + one failed expected
  });
});

/**
 * A Redis stand-in that implements the same CONTRACT as the Lua script: a
 * compare-and-charge that cannot exceed the cap, whatever the interleaving.
 *
 * Deliberately not `jest.fn()` returning `1` — a mock that always says yes
 * cannot tell you whether the ceiling holds, and the ceiling is the whole point.
 * This one records every reservation so concurrent spend is observable.
 */
function fakeRedis() {
  const store = new Map<string, number>();
  const ttl = new Map<string, number>();
  const log: Array<{ key: string; cost: number; allowed: boolean; spentAfter: number }> = [];
  return {
    store,
    ttl,
    log,
    /**
     * Mirrors the production Lua, INCLUDING the PEXPIRE — a fake that skips half
     * the script cannot tell you whether the other half is right.
     */
    async eval(_script: string, _numKeys: number, key: string, cost: string, capArg: string, ttlMs: string) {
      const c = Number(cost);
      const ceiling = Number(capArg);
      const spent = store.get(key) ?? 0;
      if (spent + c > ceiling) {
        log.push({ key, cost: c, allowed: false, spentAfter: spent });
        return -1;
      }
      const total = spent + c;
      store.set(key, total);
      ttl.set(key, Number(ttlMs));
      log.push({ key, cost: c, allowed: true, spentAfter: total });
      return total; // the script returns the new total, not 1
    },
    async incrby(key: string, n: number) {
      store.set(key, (store.get(key) ?? 0) + n);
      return store.get(key)!;
    },
    async pexpire(key: string, ms: number) {
      ttl.set(key, ms);
      return 1;
    },
    async get(key: string) {
      const v = store.get(key);
      return v === undefined ? null : String(v);
    },
  };
}

const shared = (env: Record<string, string>, redis: any, provider = fakeProvider()) =>
  new PortIntelService(
    configOf(env) as any,
    provider as unknown as DataDockedProvider,
    redis as any,
  );

describe('PortIntelService — the daily ceiling is shared, not per process', () => {
  it('recovers budgetShared after a blip instead of staying pessimistic forever', async () => {
    // A degraded flag that is only ever SET is a lie in the other direction: one
    // dropped connection would pin budgetShared to false for the life of the
    // process, understating a guarantee that had long since recovered. Operators
    // would learn to ignore the field.
    const redis = fakeRedis();
    const realEval = redis.eval.bind(redis);
    let failing = true;
    (redis as any).eval = async (...args: unknown[]) => {
      if (failing) throw new Error('connection reset');
      return (realEval as (...a: unknown[]) => Promise<number>)(...args);
    };

    const svc = shared({ PORT_INTEL_DAILY_CALL_BUDGET: '10', PORT_INTEL_MAX_PAGES: '1' }, redis);

    await svc.congestionForPort(durban, { refresh: true });
    expect((await svc.describeBudget()).budgetShared).toBe(false); // degraded, said so

    failing = false;
    await svc.congestionForPort(durban, { refresh: true });
    expect((await svc.describeBudget()).budgetShared).toBe(true); // recovered, says so
  });

  /**
   * WHY THIS EXISTS
   * ---------------
   * The spend counter was two private fields, documented "process lifetime".
   * That makes the ceiling a per-process ceiling, which is not a ceiling:
   * N replicas spend N x the budget, and a restart mid-day starts the count
   * again — so a crash loop is the cheapest way to spend without limit.
   *
   * The fix is a reservation in Redis, so these tests are about the two
   * properties that make it a guarantee rather than a hope: it is ATOMIC (two
   * replicas cannot both pass the check) and it EXPIRES (yesterday's spend
   * cannot block today).
   */

  it('two replicas cannot both spend the last call', async () => {
    // One call of budget left, two replicas, both try. Exactly one must win —
    // this is the race the old check-then-act could not close.
    const redis = fakeRedis();
    const env = { PORT_INTEL_DAILY_CALL_BUDGET: '1', PORT_INTEL_MAX_PAGES: '1' };
    const a = shared(env, redis);
    const b = shared(env, redis);

    const [ra, rb] = await Promise.all([
      a.congestionForPort(durban, { refresh: true }),
      b.congestionForPort(durban, { refresh: true }),
    ]);

    const measured = [ra, rb].filter((r) => r.source === 'datadocked');
    expect(measured).toHaveLength(1);
    // And the loser says why, rather than reporting a fabricated reading.
    const loser = [ra, rb].find((r) => r.avgWaitDays === null)!;
    expect(loser.unknownReason).toContain('budget');
    // And the winner's reading is the measured one, not a shared zero.
    const winner = [ra, rb].find((r) => r.avgWaitDays !== null)!;
    expect(winner.vesselsInPort).toBe(12);
  });

  it('spend written by one replica is visible to the other', async () => {
    const redis = fakeRedis();
    const env = { PORT_INTEL_DAILY_CALL_BUDGET: '10', PORT_INTEL_MAX_PAGES: '1' };
    const a = shared(env, redis);
    const b = shared(env, redis);

    await a.congestionForPort(durban, { refresh: true });

    // Not "eventually" — the readout a consultant sees must include the other
    // replica's spend, or the health endpoint describes a machine nobody is using.
    expect(await b.creditsSpentToday()).toBe(50);
    expect(await b.callsRemainingToday()).toBe(9);
  });

  it('a restart does not reset the count', async () => {
    // The crash-loop scenario, expressed as process death: a new service
    // instance on the same Redis must inherit the day's spend.
    const redis = fakeRedis();
    const env = { PORT_INTEL_DAILY_CALL_BUDGET: '2', PORT_INTEL_MAX_PAGES: '1' };

    const beforeRestart = shared(env, redis);
    await beforeRestart.congestionForPort(durban, { refresh: true });

    const afterRestart = shared(env, redis); // same day, new process
    expect(await afterRestart.creditsSpentToday()).toBe(50);

    await afterRestart.congestionForPort(durban, { refresh: true });
    const third = shared(env, redis);
    const reading = await third.congestionForPort(durban, { refresh: true });

    expect(await third.creditsSpentToday()).toBe(100);
    expect(reading.source).not.toBe('datadocked'); // ceiling reached, honestly
  });

  it('the counter expires just after UTC midnight, so yesterday cannot block today', async () => {
    const redis = fakeRedis();
    const svc = shared({ PORT_INTEL_DAILY_CALL_BUDGET: '10', PORT_INTEL_MAX_PAGES: '1' }, redis);

    await svc.congestionForPort(durban, {
      refresh: true,
      now: new Date('2026-11-21T23:59:00Z'),
    });

    const key = [...redis.ttl.keys()][0];
    expect(key).toBe('flowops:portintel:spend:2026-11-21');
    const ms = redis.ttl.get(key)!;
    // 23:59 -> midnight is 60s, plus the 60s guard = ~120s. A TTL that outlives
    // the day would carry spend into tomorrow; a missing one never resets.
    expect(ms).toBeGreaterThan(60_000);
    expect(ms).toBeLessThanOrEqual(121_000);
  });

  it('keys the counter by UTC day, so a fresh day starts from zero', async () => {
    const redis = fakeRedis();
    const svc = shared({ PORT_INTEL_DAILY_CALL_BUDGET: '1', PORT_INTEL_MAX_PAGES: '1' }, redis);

    await svc.congestionForPort(durban, { refresh: true, now: new Date('2026-11-21T10:00:00Z') });
    const nextDay = await svc.congestionForPort(durban, {
      refresh: true,
      now: new Date('2026-11-22T10:00:00Z'),
    });

    expect(redis.store.get('flowops:portintel:spend:2026-11-21')).toBe(50);
    expect(redis.store.get('flowops:portintel:spend:2026-11-22')).toBe(50);
    expect(nextDay.source).toBe('datadocked');
  });

  it('reports budgetShared=true when it really is shared', async () => {
    const svc = shared({ PORT_INTEL_DAILY_CALL_BUDGET: '10' }, fakeRedis());
    expect((await svc.describeBudget()).budgetShared).toBe(true);
  });

  it('says budgetShared=false without Redis, instead of implying a guarantee', async () => {
    // The pre-existing behaviour, and it must remain reachable: a deployment
    // without Redis keeps working. What it must not do is report the stronger
    // property it does not have.
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '10' });
    expect((await svc.describeBudget()).budgetShared).toBe(false);
  });

  it('degrades to the local counter when Redis throws, and stops claiming it is shared', async () => {
    // A Redis outage must not become (a) unlimited spending or (b) no port
    // intelligence at all. It degrades to exactly what shipped before the fix,
    // and the health readout tells the truth about which mode is in force.
    const broken = {
      eval: async () => {
        throw new Error('READONLY You cant write against a read only replica');
      },
      incrby: async () => {
        throw new Error('down');
      },
      pexpire: async () => {
        throw new Error('down');
      },
      get: async () => {
        throw new Error('down');
      },
    };
    const provider = fakeProvider();
    const svc = shared({ PORT_INTEL_DAILY_CALL_BUDGET: '2', PORT_INTEL_MAX_PAGES: '1' }, broken, provider);

    const first = await svc.congestionForPort(durban, { refresh: true });
    expect(first.source).toBe('datadocked'); // still works
    expect((await svc.describeBudget()).budgetShared).toBe(false); // but says so

    // And the local fallback STILL enforces a ceiling — degrading to "unlimited"
    // would be the expensive direction to fail in.
    await svc.congestionForPort(durban, { refresh: true });
    const third = await svc.congestionForPort(durban, { refresh: true });
    // The third call cannot afford a request, so it must not make one — and it
    // keeps the last reading we paid for, flagged as unrefreshed rather than
    // presented as current.
    expect(third.unknownReason).toContain('budget exhausted');
    expect(provider.fetchPortCalls).toHaveBeenCalledTimes(2);
  });

  it('charges a failed call to the shared counter, not just the local one', async () => {
    // A provider failing every request is the worst case for the invoice: the
    // vendor still bills. The reservation happens before the call, so the shared
    // counter must reflect it.
    const redis = fakeRedis();
    const provider = fakeProvider({ throwOn: new PortIntelError('NETWORK', 'down') });
    const env = { PORT_INTEL_DAILY_CALL_BUDGET: '10', PORT_INTEL_MAX_PAGES: '1' };
    const svc = shared(env, redis, provider);

    await svc.congestionForPort(durban, { refresh: true });

    expect([...redis.store.values()][0]).toBe(50);
  });
});

describe('PortIntelService — the reservation script itself', () => {
  /**
   * WHAT THIS CAN AND CANNOT CLAIM
   * ------------------------------
   * There is no Redis in this test environment, so the Lua body is never
   * EXECUTED here. Two mutations proved the gap empirically: deleting the
   * PEXPIRE, and loosening the ceiling check from `spent + cost > cap` to
   * `spent > cap`, both left the whole suite green — because the fake implements
   * its own arithmetic instead of running the script.
   *
   * That is a real hole and worth naming. `CronLockService` has the same one.
   * Closing it properly needs a live Redis in CI, which is a decision about the
   * test infrastructure rather than something to smuggle into a feature PR.
   *
   * What is asserted here is the next best thing, and is labelled as the weaker
   * claim it is: the script's TEXT carries both load-bearing behaviours. That
   * catches an edit or a deletion; it cannot catch a subtly wrong expression.
   */
  const script = RESERVE_CALL_SCRIPT;

  it('compares against the cap INCLUSIVE of this call', () => {
    // `spent > cap` lets the day overspend by one call per replica per day.
    expect(script).toMatch(/spent\s*\+\s*cost\s*>\s*cap/);
    expect(script).not.toMatch(/if\s+spent\s*>\s*cap/);
  });

  it('sets an expiry, so a stale key cannot turn a daily budget into a lifetime one', () => {
    expect(script).toContain('PEXPIRE');
    expect(script).toMatch(/PEXPIRE['"],\s*KEYS\[1\],\s*ARGV\[3\]/);
  });

  it('returns the running total, so one round trip answers both questions', () => {
    // A script returning a bare `1` would force the caller to GET the total
    // separately, and a concurrent charge from another replica could land in
    // between. The contract is: the number returned IS the new total.
    expect(script).toMatch(/return total/);
    expect(script).toMatch(/local total = redis\.call\('INCRBY',\s*KEYS\[1\],\s*cost\)/);
  });

  it('charges only when the call is allowed — the return paths are mutually exclusive', () => {
    // The increment must sit AFTER the refusal, or a refused call would still be
    // billed; and the script must return before incrementing on refusal.
    const refusalAt = script.indexOf('return -1');
    const incrementAt = script.indexOf('INCRBY');
    expect(refusalAt).toBeGreaterThan(-1);
    expect(incrementAt).toBeGreaterThan(-1);
    expect(refusalAt).toBeLessThan(incrementAt);
  });

  it('reads with a default, so a missing key is 0 and not a failed comparison', () => {
    // `tonumber(nil)` is nil and `nil + cost` would error inside Redis, turning
    // every first call of the day into a reservation failure.
    expect(script).toMatch(/GET['"],\s*KEYS\[1\]\)\s*or\s*'0'/);
  });
});

describe('PortIntelService — one sweep at a time', () => {
  /**
   * The cron lock serialises the POLLER across replicas. It says nothing about
   * the poller racing an operator's `?refresh=true`, or two operators racing each
   * other — and the budget reservation only caps the day's total, so a
   * double-click happily buys the same port twice within a second.
   *
   * The second caller gets the cache. It is a read request; the sweep in flight
   * is about to write exactly that.
   */
  it('does not start a second sweep while one is running', async () => {
    // A provider that hangs until released, so the first sweep is provably still
    // in flight when the second is requested.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const provider = fakeProvider({ inPort: 12 });
    const slow = provider.fetchPortCalls;
    provider.fetchPortCalls = jest.fn(async (q: never) => {
      await gate;
      return slow(q);
    }) as never;

    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '100', PORT_INTEL_MAX_PAGES: '1' }, provider);

    const first = svc.refreshAll({ refresh: true });
    // Let the first sweep reach the provider and park there.
    await new Promise((r) => setTimeout(r, 10));

    const second = await svc.refreshAll({ refresh: true }); // must NOT queue or spend
    release();
    await first;

    // 5 ports x 1 page: the double-click bought five calls, not ten.
    const callsAfterBoth = (provider.fetchPortCalls as jest.Mock).mock.calls.length;
    expect(callsAfterBoth).toBe(5);
    // And the second caller still got a complete, labelled answer.
    expect(second).toHaveLength(5);
    for (const reading of second) {
      expect(reading.source).toBeDefined();
      expect(reading.port.code).toMatch(/^[A-Z]{5}$/);
    }
  });

  it('releases the guard when a sweep throws, so the next one still runs', async () => {
    // A guard cleared only on the success path is worse than no guard: one throw
    // stops refresh for the life of the process, and every later call returns the
    // cache looking healthy, so nothing appears wrong.
    const provider = fakeProvider({ inPort: 12 });
    const svc = service({ PORT_INTEL_DAILY_CALL_BUDGET: '100', PORT_INTEL_MAX_PAGES: '1' }, provider);

    // Make the sweep itself throw, bypassing the per-port degradation.
    const sweepSpy = jest
      .spyOn(svc as any, 'sweep')
      .mockRejectedValueOnce(new Error('unexpected programming error'));

    await expect(svc.refreshAll({ refresh: true })).rejects.toThrow('unexpected programming error');
    sweepSpy.mockRestore();

    // The guard must be clear, or this second call would return the cache and
    // never reach the provider.
    const callsBefore = (provider.fetchPortCalls as jest.Mock).mock.calls.length;
    const second = await svc.refreshAll({ refresh: true });

    expect((provider.fetchPortCalls as jest.Mock).mock.calls.length).toBeGreaterThan(callsBefore);
    expect(second).toHaveLength(5);
  });
});

describe('PortIntelService — unlimited mode is still accounting', () => {
  it('budget 0 uses the same atomic path, so the counter still gets an expiry', async () => {
    // "Unlimited" means no ceiling check — it does NOT mean no bookkeeping. A
    // separate INCRBY + PEXPIRE pair for this path is two commands with a crash
    // window between them, and a counter that never expires converts tomorrow's
    // 'unlimited' into today's leftover total.
    const redis = fakeRedis();
    const svc = shared({ PORT_INTEL_DAILY_CALL_BUDGET: '0', PORT_INTEL_MAX_PAGES: '1' }, redis);

    const reading = await svc.congestionForPort(durban, { refresh: true });

    expect(reading.source).toBe('datadocked');
    expect([...redis.store.values()][0]).toBe(50); // still counted
    expect([...redis.ttl.values()][0]).toBeGreaterThan(0); // still expires
  });

  it('reports the true total, not just the verdict, from one round trip', async () => {
    // The script returns the new running total. A boolean would force a second
    // GET, and another replica's charge could land in between — leaving the
    // health readout showing a number this caller never caused.
    const redis = fakeRedis();
    const svc = shared({ PORT_INTEL_DAILY_CALL_BUDGET: '10', PORT_INTEL_MAX_PAGES: '1' }, redis);

    await svc.congestionForPort(durban, { refresh: true });
    expect(await svc.creditsSpentToday()).toBe(50);

    await svc.congestionForPort(durban, { refresh: true });
    expect(await svc.creditsSpentToday()).toBe(100);
  });
});
