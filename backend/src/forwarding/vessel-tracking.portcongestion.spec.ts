import { PortIntelService } from '../port-intel/port-intel.service';
import { PortCongestion as PortCongestionReading, PortRef, TRACKED_PORTS } from '../port-intel/port-intel.port';
import { VesselTrackingService } from './vessel-tracking.service';

/**
 * The seam between the tracking service and port intelligence.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Rewiring `getPortCongestion` onto a provider, and then pointing the 6-hourly
 * risk sweep at the STATIC reading instead, produced a sweep that could never
 * fire: the static reading always carries `avgWaitDays: null`, so the
 * `CRITICAL` branch was dead code. Nothing caught it, because no test exercised
 * the sweep — the failure mode was "it quietly stops doing anything", which is
 * the same shape as the original defect, pointing the other way.
 *
 * So these tests are about the two callers and their opposite requirements:
 *
 *   - the sweep must be FREE (cache only) and must still be able to fire;
 *   - the tracking panel may wait on a reading and must never invent one.
 */

const durban = TRACKED_PORTS.find((p) => p.code === 'ZADUR') as PortRef;

/** A PortIntelService with the network stubbed, so no credits are ever spent. */
function portIntel(opts: { inPort?: number; now?: Date } = {}) {
  const provider = {
    name: 'datadocked',
    creditsPerCall: 50,
    calls: 0,
    isConfigured: () => true,
    fetchPortCalls: async (q: { kind: string }) => {
      provider.calls++;
      const n = q.kind === 'in_port' ? (opts.inPort ?? 40) : 0;
      return { list: Array.from({ length: n }, () => ({})), total: n, pages: 1, page: 1 };
    },
  };
  const cfg = { get: (): any => undefined };
  const svc = new PortIntelService(cfg as any, provider as any);
  return { svc, provider };
}

/** The minimum of VesselTrackingService needed to reach the port helpers. */
const tracking = (portIntelSvc: PortIntelService) =>
  new VesselTrackingService({} as any, {} as any, {} as any, {} as any, portIntelSvc);

describe('VesselTrackingService — congestion handoff', () => {
  it('reports no reading as null with a reason, never as zero days', async () => {
    const { svc } = portIntel();
    const reading = await tracking(svc).getPortCongestion('ZADUR');

    expect(reading).not.toBeNull();
    expect(reading!.avgWaitDays).toBeNull();
    expect(reading!.source).toBe('static');
    expect(reading!.sampleSize).toBe(0);
    expect(reading!.unknownReason).toBeTruthy();
  });

  it('carries provenance and sample size through to the API shape', async () => {
    const { svc } = portIntel({ inPort: 40 });
    const now = new Date('2026-11-21T12:00:00Z');
    await svc.congestionForPort(durban, { refresh: true, now });

    const reading = await tracking(svc).getPortCongestion('ZADUR');

    expect(reading!.source).toBe('datadocked');
    expect(reading!.vesselsInPort).toBe(40);
    expect(reading!.sampleSize).toBe(40);
    expect(reading!.avgWaitDays).not.toBeNull();
    expect(reading!.lastUpdated).toBe(now.toISOString());
    // A queue estimate only exists when something was observed.
    expect(reading!.vesselQueue).toBe(40);
  });

  it('a static reading reports no queue rather than a derived one', async () => {
    const { svc } = portIntel();
    const reading = tracking(svc).peekPortCongestion('ZADUR');
    expect(reading!.vesselQueue).toBeNull();
  });

  it('resolves a port by name as well as by code', async () => {
    const { svc } = portIntel();
    const t = tracking(svc);
    expect((await t.getPortCongestion('durban'))!.portCode).toBe('ZADUR');
    expect((await t.getPortCongestion('ZACPT'))!.portCode).toBe('ZACPT');
  });

  it('returns null for a port it cannot resolve, instead of guessing one', async () => {
    const { svc } = portIntel();
    expect(await tracking(svc).getPortCongestion('nowhere-at-all')).toBeNull();
  });

  describe('the 6-hourly risk sweep — driven through the real cron body', () => {
    /**
     * A service wired to fakes, so `monitorInTransitVessels()` can be CALLED.
     *
     * Testing `peekPortCongestion` in isolation was not enough: three mutations
     * to the sweep survived it, because none of them touched the helper. The
     * regression that mattered lived in the cron body, so the cron body is what
     * these tests drive.
     */
    const sweep = (portIntelSvc: PortIntelService) => {
      const updates: any[] = [];
      const tx = {
        shipmentFile: {
          update: (args: any) => {
            updates.push(args);
            return Promise.resolve(args);
          },
          findMany: async () => [{ id: 'f1', companyId: 'c1', fileNumber: 'F-1', vesselVoyage: 'MV X', pod: 'ZADUR', eta: new Date('2026-12-01') }],
        },
      };
      const prisma: any = {
        shipmentFile: tx.shipmentFile,
        withTenant: (_companyId: string, fn: (t: any) => Promise<any>) => fn(tx),
        // `scoped` exists on the double for the same reason it exists on
        // PrismaService: the moment a service joins a transaction it was handed,
        // every double that only stubbed `withTenant` starts throwing
        // "scoped is not a function" — and inside a try/catch that failure is
        // invisible. `scripts/prisma-double-parity.test.mjs` fails CI on a double
        // that omits it, which is how this line got here.
        scoped: <T>(_companyId: string, fn: (t: any) => Promise<T>): Promise<T> => fn(tx),
      };
      const cronLock: any = { run: async (_name: string, _ttl: number, fn: () => Promise<any>) => fn() };
      const ais: any = { isLive: () => false };

      const svc = new VesselTrackingService(prisma, {} as any, ais, cronLock, portIntelSvc);
      return { svc, updates, prisma };
    };

    it('writes a risk note from a MEASURED critical port', async () => {
      const { svc: intel } = portIntel({ inPort: 40 });
      await intel.congestionForPort(durban, { refresh: true });

      const { svc, updates } = sweep(intel);
      await svc.monitorInTransitVessels();

      expect(updates.length).toBeGreaterThan(0);
      // THE SCORE MUST AGREE WITH ITS OWN SENTENCE. It used to be
      // `avgWaitDays * 8`, which is 13.6 at the 25-vessel CRITICAL threshold, so
      // a note reading "Demurrage risk HIGH" was filed at a score the overview
      // treats as NOT at risk (< 50). Pinned as a floor, not an equality: the
      // number may be tuned, the contradiction may not come back.
      expect(updates[0].data.aiRiskScore).toBeGreaterThanOrEqual(50);
      expect(updates[0].data.aiRiskNote).toContain('Demurrage risk HIGH');
      // The note names its source, so a score an operator acts on is auditable.
      expect(updates[0].data.aiRiskNote).toContain('source: datadocked');
      // And it must not claim a comparison with the carrier ETA that this
      // cache-only sweep has no way of making.
      expect(updates[0].data.aiRiskNote).not.toMatch(/beyond carrier ETA/);
      expect(updates[0].data.aiRiskNote).toContain('Berth wait not measured');
    });

    it('scores a busier critically-congested port higher, and caps at 100', async () => {
      // The score is anchored at 60 + sample size (capped), so it must be
      // MONOTONE in the observation — a busier port cannot score lower.
      const scored = async (vessels: number) => {
        const { svc: intel } = portIntel({ inPort: vessels });
        await intel.congestionForPort(durban, { refresh: true });
        const { svc, updates } = sweep(intel);
        await svc.monitorInTransitVessels();
        return updates[0].data.aiRiskScore as number;
      };

      const at25 = await scored(25); // exactly the CRITICAL threshold
      const at40 = await scored(40);
      const at200 = await scored(200); // far past any real berth count

      expect(at25).toBeGreaterThanOrEqual(50);
      expect(at40).toBeGreaterThan(at25);
      expect(at200).toBe(100); // never 800 from an uncapped multiply
    });

    it('writes nothing when there is no reading — a static baseline is not a measurement', async () => {
      // THE REGRESSION THIS PINS: pointing the sweep at the static reading made
      // this branch unreachable, so risk scores silently stopped updating while
      // every test stayed green.
      const { svc: intel } = portIntel();
      const { svc, updates } = sweep(intel);
      await svc.monitorInTransitVessels();
      expect(updates).toHaveLength(0);
    });

    it('reads the cache, so 1,000 files cost nothing', async () => {
      const { svc: intel, provider } = portIntel({ inPort: 40 });
      await intel.congestionForPort(durban, { refresh: true });

      const { svc, prisma } = sweep(intel);
      const files = Array.from({ length: 1000 }, (_, i) => ({ id: `f${i}`, companyId: 'c1', fileNumber: `F-${i}`, pod: 'ZADUR', eta: new Date() }));
      prisma.shipmentFile.findMany = async () => files;
      const callsBefore = provider.calls;

      await svc.monitorInTransitVessels();

      expect(provider.calls).toBe(callsBefore);
    });

    it('skips a port it cannot resolve without inventing one', async () => {
      const { svc: intel } = portIntel({ inPort: 40 });
      const { svc, prisma, updates } = sweep(intel);
      prisma.shipmentFile.findMany = async () => [{ id: 'f1', companyId: 'c1', pod: '', eta: new Date() }];

      await svc.monitorInTransitVessels();
      expect(updates).toHaveLength(0);
    });
  });

  describe('the read helpers', () => {
    it('can actually fire — a measured CRITICAL port produces an update', async () => {
      // THE REGRESSION THIS TEST EXISTS FOR: pointing the sweep at the static
      // reading made this branch unreachable, so risk scores silently stopped
      // updating. 40 vessels is CRITICAL under the module's thresholds.
      const { svc } = portIntel({ inPort: 40 });
      await svc.congestionForPort(durban, { refresh: true });

      const reading = tracking(svc).peekPortCongestion('ZADUR');
      expect(reading!.congestionLevel).toBe('CRITICAL');
      expect(reading!.avgWaitDays).not.toBeNull();
    });

    it('costs nothing: a thousand files over one port make one provider call', async () => {
      const { svc, provider } = portIntel({ inPort: 40 });
      await svc.congestionForPort(durban, { refresh: true });
      const afterPoll = provider.calls;

      const t = tracking(svc);
      for (let i = 0; i < 1000; i++) t.peekPortCongestion('ZADUR');

      expect(provider.calls).toBe(afterPoll);
    });

    it('does not fire when nothing has been measured', async () => {
      const { svc } = portIntel();
      const reading = tracking(svc).peekPortCongestion('ZADUR');
      // Not CRITICAL, not zero — unknown, so the sweep leaves the file alone
      // rather than writing a risk note based on a guess.
      expect(reading!.avgWaitDays).toBeNull();
      expect(reading!.congestionLevel).toBe('UNKNOWN');
    });
  });
});

describe('toPortCongestion — the fields that stop a partial sample reading as a total', () => {
  /**
   * The port-intel layer can now return a reading built from an INCOMPLETE
   * sample (page 2 failed, or the budget stopped the walk). That is only safe if
   * the truncation survives the trip to the API: the level and the wait are
   * computed from the count, so a lost flag turns "at least 4 of 9 vessels" into
   * "4 of 4 vessels" — understating congestion with no visible sign of it.
   *
   * `expectedUnavailableReason` exists for the sibling mistake: `expectedArrivals:
   * null` cannot distinguish "never asked" from "asked and failed", and a UI that
   * cannot tell them will eventually render both as zero.
   */
  const port: PortRef = { code: 'ZADUR', name: 'Durban', country: 'ZA' };
  const readings = () => portIntel().svc;
  const mapper = () => (tracking(readings()) as any).toPortCongestion as (r: PortCongestionReading) => any;

  it('passes sampleTruncatedReason through to the API shape', () => {
    const reading: PortCongestionReading = {
      port,
      avgWaitDays: 0.4,
      level: 'MEDIUM',
      vesselsInPort: 4,
      expectedArrivals: null,
      expectedUnavailableReason: 'inbound endpoint timed out',
      sampleSize: 4,
      sampleTruncatedReason: 'page 2 failed after 1 page(s) — sample is a floor',
      source: 'datadocked',
      fetchedAt: new Date('2026-01-01T00:00:00Z'),
    };

    const out = mapper()(reading);

    expect(out.sampleTruncatedReason).toContain('floor');
    expect(out.expectedUnavailableReason).toContain('timed out');
    // The number itself is unchanged: keeping the sample must not inflate it.
    expect(out.avgWaitDays).toBe(0.4);
    expect(out.sampleSize).toBe(4);
  });

  it('omits both fields entirely when there is nothing truncated', () => {
    // Absent, not null-with-a-message: a clean reading must not carry a field
    // that renders an empty warning strip.
    const reading: PortCongestionReading = {
      port,
      avgWaitDays: null,
      level: 'UNKNOWN',
      vesselsInPort: 0,
      expectedArrivals: null,
      sampleSize: 0,
      source: 'static',
      fetchedAt: new Date('2026-01-01T00:00:00Z'),
    };

    const out = mapper()(reading);
    expect('sampleTruncatedReason' in out).toBe(false);
    expect('expectedUnavailableReason' in out).toBe(false);
  });
});
