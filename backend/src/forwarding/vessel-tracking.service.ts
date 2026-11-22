import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { ConfigService } from '@nestjs/config';
import { AisStreamService } from './ais-stream.service';
import { PortIntelService } from '../port-intel/port-intel.service';
import { PortCongestion as PortCongestionReading } from '../port-intel/port-intel.port';

/**
 * WORLD-CLASS VESSEL TRACKING + PORT INTELLIGENCE
 *
 * Features no African logistics platform has:
 * 1. Live vessel position from AIS data (MarineTraffic/VesselFinder free tier)
 * 2. Predicted ETA updates (compares carrier ETA vs actual vessel speed)
 * 3. Port congestion monitoring (estimated wait time at discharge port)
 * 4. Auto-alerts when vessel arrives / ETA changes significantly
 * 5. Demurrage countdown integration (auto-starts clock on vessel arrival)
 *
 * Data sources:
 * - Primary: AIS public data via free APIs (limited but useful)
 * - Secondary: Carrier website scraping for schedule updates
 * - Fallback: Manual milestone updates from operators
 */

export interface VesselPosition {
  vesselName: string;
  imo?: string;
  mmsi?: string;
  lat: number;
  lng: number;
  speed: number; // knots
  heading: number;
  destination?: string;
  eta?: string;
  lastUpdated: string;
  ageMinutes: number;   // how old this fix is (honest freshness)
  isStale: boolean;     // true when the fix is too old to be considered "live"
  source: string;       // 'AISStream (live)' etc.
}

/**
 * Port congestion, as handed to the tracking UI.
 *
 * `avgWaitDays` is nullable and `source` is mandatory on purpose. The previous
 * shape declared a non-null number and stamped `lastUpdated: new Date()`, which
 * made a hard-coded table indistinguishable from a live measurement — the exact
 * defect that discredits a logistics platform in front of a freight desk. A
 * caller must now decide what to render when there is no figure.
 */
export interface PortCongestion {
  portCode: string;
  portName: string;
  country: string;
  /** Null when no provider figure exists — never 0, never a static guess. */
  avgWaitDays: number | null;
  /** Vessels the figure was computed from. 0 = no estimate. */
  sampleSize: number;
  vesselQueue: number | null;
  congestionLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' | 'UNKNOWN';
  lastUpdated: string;
  /** 'datadocked' for a live reading, 'static' for the labelled fallback. */
  source: string;
  /** Vessels in port at the time of the reading. 0 when nothing was measured. */
  vesselsInPort: number;
  /** Why there is no figure, when there is not one. */
  unknownReason?: string;
  /**
   * Vessels announced as inbound at the port, or null.
   *
   * Null means "not known", and there are three different reasons for it: the
   * inbound question was never asked (off by default — it is a second paid call),
   * it was asked and failed (`expectedUnavailableReason` says so), or the port has
   * no reading at all (`source: 'static'`). It is never 0 unless the provider
   * genuinely reported no inbound vessels: 0 renders as "nothing is coming",
   * which is a claim, not an absence.
   */
  expectedArrivals: number | null;
  /**
   * Set when the count behind the figure did not cover the whole port — a later
   * page failed, or the daily budget stopped the walk. The level and the wait are
   * computed FROM this count, so an incomplete sample understates congestion; the
   * UI must be able to say "at least this many" instead of implying a total.
   */
  sampleTruncatedReason?: string;
  /**
   * Set when the inbound half was ASKED FOR and failed, as opposed to never
   * asked. `expectedArrivals: null` alone cannot tell those apart.
   */
  expectedUnavailableReason?: string;
}

export interface VesselTrackingResult {
  fileId: string;
  fileNumber: string;
  vesselVoyage: string;
  pol: string;
  pod: string;
  carrierEta: string | null;
  predictedEta: string | null;
  etaDifferenceDays: number | null;
  vesselPosition: VesselPosition | null;
  portCongestion: PortCongestion | null;
  distanceRemainingNm: number | null;
  percentComplete: number;
  daysAtSea: number;
  status: string;
  alerts: string[];
  // Honest tracking-quality signal for the UI:
  //  'LIVE'        — a fresh AIS fix
  //  'STALE'       — we have a position but it's old (mid-ocean gap etc.)
  //  'NO_MMSI'     — no MMSI on the file, so live tracking isn't possible
  //  'AWAITING'    — MMSI set + feed on, but no fix received yet
  //  'FEED_OFF'    — AISStream key not configured on this deployment
  trackingQuality: 'LIVE' | 'STALE' | 'NO_MMSI' | 'AWAITING' | 'FEED_OFF';
}

// Major African port reference data
/**
 * Port coordinates only. Reference data for the haversine ETA, nothing else.
 *
 * `avgWaitDays` USED TO LIVE HERE and was read straight into the API as though
 * it were an observation, timestamped `new Date()` on the way out. The field is
 * gone from the type, not merely ignored: `AFRICAN_PORTS[x].avgWaitDays` is now
 * a compile error, so no future caller can reintroduce that shortcut. Congestion
 * comes from `PortIntelService`, which either measured it or says it did not.
 */
const AFRICAN_PORTS: Record<string, { name: string; country: string; lat: number; lng: number }> = {
  // ── SOUTHERN AFRICA (SADC Gateway Corridor) ───────────────────────────────
  'NAWVB': { name: 'Walvis Bay (SADC Gateway)', country: 'NA', lat: -22.9575, lng: 14.5054 },
  'NALUD': { name: 'Lüderitz', country: 'NA', lat: -26.6481, lng: 15.1591 },
  'ZADUR': { name: 'Durban', country: 'ZA', lat: -29.8587, lng: 31.0218 },
  'ZACPT': { name: 'Cape Town', country: 'ZA', lat: -33.9021, lng: 18.4321 },
  'ZAPLZ': { name: 'Port Elizabeth / Gqeberha', country: 'ZA', lat: -33.7614, lng: 25.6307 },
  'ZANGQ': { name: 'Ngqura (Coega)', country: 'ZA', lat: -33.8000, lng: 25.6833 },
  'ZAREX': { name: 'Richards Bay', country: 'ZA', lat: -28.8000, lng: 32.0833 },
  'MZMPM': { name: 'Maputo', country: 'MZ', lat: -25.9653, lng: 32.5892 },
  'MZBEW': { name: 'Beira', country: 'MZ', lat: -19.8286, lng: 34.8587 },
  'MZNAK': { name: 'Nacala', country: 'MZ', lat: -14.5428, lng: 40.6728 },
  'AOLOW': { name: 'Lobito', country: 'AO', lat: -12.3481, lng: 13.5456 },
  'AOLAD': { name: 'Luanda', country: 'AO', lat: -8.7900, lng: 13.2344 },
  // ── EAST AFRICA ───────────────────────────────────────────────────────────
  'TZDRS': { name: 'Dar es Salaam', country: 'TZ', lat: -6.8235, lng: 39.2695 },
  'KEMBA': { name: 'Mombasa', country: 'KE', lat: -4.0435, lng: 39.6682 },
  'DJJIB': { name: 'Djibouti', country: 'DJ', lat: 11.5880, lng: 43.1456 },
  // ── WEST AFRICA ───────────────────────────────────────────────────────────
  'NGAPP': { name: 'Apapa (Lagos)', country: 'NG', lat: 6.4459, lng: 3.3582 },
  'NGTIN': { name: 'Tin Can Island (Lagos)', country: 'NG', lat: 6.4298, lng: 3.3418 },
  'GHTMA': { name: 'Tema', country: 'GH', lat: 5.6344, lng: -0.0052 },
  'CIDAB': { name: 'Abidjan', country: 'CI', lat: 5.2866, lng: -3.9816 },
  'SNDKR': { name: 'Dakar', country: 'SN', lat: 14.6928, lng: -17.4286 },
  // ── NORTH AFRICA ──────────────────────────────────────────────────────────
  'DZALG': { name: 'Algiers', country: 'DZ', lat: 36.7538, lng: 3.0588 },
  'EGPSD': { name: 'Port Said', country: 'EG', lat: 31.2653, lng: 32.3019 },
  'MATNG': { name: 'Tanger Med', country: 'MA', lat: 35.8853, lng: -5.5098 },
  // ── ASIA (major trade partners) ───────────────────────────────────────────
  'CNSHA': { name: 'Shanghai', country: 'CN', lat: 31.3497, lng: 121.5884 },
  'CNNGB': { name: 'Ningbo', country: 'CN', lat: 29.8683, lng: 121.5440 },
  'CNYTN': { name: 'Yantian (Shenzhen)', country: 'CN', lat: 22.5676, lng: 114.2829 },
  'HKHKG': { name: 'Hong Kong', country: 'HK', lat: 22.2793, lng: 114.1628 },
  'SGSIN': { name: 'Singapore', country: 'SG', lat: 1.2644, lng: 103.8200 },
  'AEJEA': { name: 'Jebel Ali (Dubai)', country: 'AE', lat: 25.0057, lng: 55.0621 },
  'INMUN': { name: 'Nhava Sheva (Mumbai)', country: 'IN', lat: 18.9500, lng: 72.9500 },
};

@Injectable()
export class VesselTrackingService {
  private readonly logger = new Logger(VesselTrackingService.name);

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    private ais: AisStreamService,
    private readonly cronLock: CronLockService,
    private readonly portIntel: PortIntelService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // VESSEL TRACKING — get position + predicted ETA for a shipment file
  // ══════════════════════════════════════════════════════════════════════════

  async trackVessel(companyId: string, fileId: string): Promise<VesselTrackingResult> {
    const file = await this.prisma.withTenant(companyId, (tx) =>
      tx.shipmentFile.findFirst({
      where: { id: fileId, companyId, mode: 'OCEAN' },
      select: {
        id: true, fileNumber: true, vesselVoyage: true, vesselMmsi: true,
        pol: true, pod: true, eta: true, etd: true, status: true,
        milestones: { orderBy: { reachedAt: 'desc' }, take: 1 },
      },
      }));

    if (!file) throw new Error('Shipment file not found or not ocean mode');

    const alerts: string[] = [];

    // Parse vessel name from vesselVoyage field
    const vesselName = this.parseVesselName(file.vesselVoyage || '');

    // Try to get a LIVE vessel position from the AIS feed (needs an MMSI on the file).
    const mmsi = String((file as any).vesselMmsi ?? '').trim();
    const vesselPosition = await this.getVesselPosition(mmsi, vesselName);

    // Honest tracking-quality signal (never present old/absent data as "live").
    let trackingQuality: VesselTrackingResult['trackingQuality'];
    if (!this.ais.isLive()) trackingQuality = 'FEED_OFF';
    else if (!/^\d{7,9}$/.test(mmsi)) trackingQuality = 'NO_MMSI';
    else if (!vesselPosition) trackingQuality = 'AWAITING';
    else if (vesselPosition.isStale) trackingQuality = 'STALE';
    else trackingQuality = 'LIVE';

    if (trackingQuality === 'NO_MMSI') {
      alerts.push('ℹ️ Add the vessel MMSI to enable live position tracking (find it on the vessel name at marinetraffic.com).');
    } else if (trackingQuality === 'STALE' && vesselPosition) {
      alerts.push(`⚠️ Last AIS position is ${vesselPosition.ageMinutes} min old — vessel may be out of receiver range (mid-ocean).`);
    } else if (trackingQuality === 'AWAITING') {
      alerts.push('ℹ️ Live tracking enabled — waiting for the first AIS position report for this vessel.');
    }

    // Get port congestion for discharge port. May come from the provider, from
    // cache, or — when neither is available — from the labelled static table
    // with `avgWaitDays: null`. Only a reading with a real figure produces an
    // alert: warning a customer about congestion nobody measured is worse than
    // saying nothing.
    const portCongestion = await this.getPortCongestion(file.pod || '');

    // Calculate predicted ETA
    const { predictedEta, etaDiff, distanceNm, percentComplete, daysAtSea } =
      this.calculatePredictedEta(file, vesselPosition, portCongestion);

    // Generate alerts
    if (etaDiff && etaDiff > 2) {
      alerts.push(`⚠️ ETA delayed by ${etaDiff} days vs carrier schedule`);
    }
    if (portCongestion?.avgWaitDays != null && portCongestion.congestionLevel === 'CRITICAL') {
      alerts.push(
        `🚨 ${portCongestion.portName} port is critically congested (${portCongestion.avgWaitDays}d, ${portCongestion.vesselsInPort} vessels in port — source: ${portCongestion.source})`,
      );
    }
    if (portCongestion?.avgWaitDays != null && portCongestion.congestionLevel === 'HIGH') {
      alerts.push(
        `⚠️ ${portCongestion.portName} port congestion HIGH (${portCongestion.avgWaitDays}d, ${portCongestion.vesselsInPort} vessels in port — source: ${portCongestion.source})`,
      );
    }
    if (portCongestion && portCongestion.avgWaitDays == null) {
      // Say what we do not know, rather than leaving the field blank and letting
      // the reader assume zero.
      alerts.push(
        `ℹ️ No live congestion figure for ${portCongestion.portName} — ${portCongestion.unknownReason ?? 'no reading available'}.`,
      );
    }
    if (file.status === 'DEPARTED' && daysAtSea > 35) {
      alerts.push(`⏰ Vessel has been at sea for ${daysAtSea} days — verify with carrier`);
    }

    return {
      fileId: file.id,
      fileNumber: file.fileNumber,
      vesselVoyage: file.vesselVoyage || '',
      pol: file.pol || '',
      pod: file.pod || '',
      carrierEta: file.eta?.toISOString() || null,
      predictedEta: predictedEta?.toISOString() || null,
      etaDifferenceDays: etaDiff,
      vesselPosition,
      portCongestion,
      distanceRemainingNm: distanceNm,
      percentComplete,
      daysAtSea,
      status: file.status,
      alerts,
      trackingQuality,
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // PORT INTELLIGENCE — congestion levels for major African ports
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * Port congestion for a discharge port, backed by the provider seam.
   *
   * WHAT WAS WRONG BEFORE
   * ---------------------
   * The previous version read `AFRICAN_PORTS[code].avgWaitDays` — a table typed
   * in by hand — then stamped `lastUpdated: new Date().toISOString()` and a
   * `vesselQueue` derived by multiplying the same guess by three. Every field
   * said "measured, just now"; nothing had been measured, ever. It also derived
   * `congestionLevel` by re-thresholding the same number, so the level and the
   * wait could never disagree and neither could ever be checked.
   *
   * WHAT IT DOES NOW
   * ----------------
   * Asks `PortIntelService`, which serves from cache, or from Data Docked, or —
   * when there is no key, no budget, or no reachable provider — from the same
   * static table, labelled `source: 'static'` with `sampleSize: 0` and a
   * `unknownReason`. `avgWaitDays` is null there, so a caller cannot render a
   * fabricated number without deciding to.
   *
   * Async because the answer may come from the network; the caller
   * (`trackVessel`) already is.
   */
  async getPortCongestion(portCode: string): Promise<PortCongestion | null> {
    const port = this.portIntel.resolvePort(portCode);
    if (!port) return null;

    const reading: PortCongestionReading = await this.portIntel.congestionForPort(port);
    return this.toPortCongestion(reading);
  }

  /**
   * The last known reading for a port, without touching the network.
   *
   * This is what a bulk sweep uses: the poller owns the provider, so a loop over
   * a thousand shipment files reads the cache a thousand times for free. When
   * there is no reading it returns a labelled static answer with
   * `avgWaitDays: null` — which callers must handle, rather than assume zero.
   */
  peekPortCongestion(portCode: string): PortCongestion | null {
    const port = this.portIntel.resolvePort(portCode);
    if (!port) return null;
    return this.toPortCongestion(this.portIntel.readCached(port));
  }

  /**
   * Static-only variant, for a caller that explicitly wants the reference
   * baseline (never a measurement). Kept because "what did we assume before we
   * had data" is a legitimate question — asked deliberately, not by accident.
   */
  getStaticPortCongestion(portCode: string): PortCongestion | null {
    const port = this.portIntel.resolvePort(portCode);
    if (!port) return null;
    return this.toPortCongestion(this.portIntel.staticReading(port, 'static table requested by caller'));
  }

  private toPortCongestion(reading: PortCongestionReading): PortCongestion {
    return {
      portCode: reading.port.code,
      portName: reading.port.name,
      country: reading.port.country,
      avgWaitDays: reading.avgWaitDays,
      sampleSize: reading.sampleSize,
      // A queue estimate is only meaningful when there is an observation behind
      // it; the old `avgWaitDays * 3` was a second fabrication on top of the
      // first. Null unless the provider gave us a reading.
      vesselQueue: reading.source === 'static' ? null : reading.vesselsInPort,
      vesselsInPort: reading.vesselsInPort,
      congestionLevel: reading.level,
      lastUpdated: reading.fetchedAt.toISOString(),
      source: reading.source,
      expectedArrivals: reading.expectedArrivals,
      ...(reading.unknownReason ? { unknownReason: reading.unknownReason } : {}),
      ...(reading.sampleTruncatedReason ? { sampleTruncatedReason: reading.sampleTruncatedReason } : {}),
      ...(reading.expectedUnavailableReason
        ? { expectedUnavailableReason: reading.expectedUnavailableReason }
        : {}),
    };
  }

  /**
   * Congestion for every port this deployment can speak about.
   *
   * Cache-first: the poller owns the network, this reads what it produced. A port
   * with no reading is returned with `avgWaitDays: null` and its reason — never
   * dropped from the list (a missing row reads as "no congestion") and never
   * filled with the old static guess.
   */
  getAllPortCongestion(): PortCongestion[] {
    // Cache-only. The poller owns the network; this endpoint is a read.
    return this.portIntel.congestionForAll().map((reading) => this.toPortCongestion(reading));
  }

  // ══════════════════════════════════════════════════════════════════════════
  // AIS VESSEL POSITION — live from the AISStream feed (real data)
  // ══════════════════════════════════════════════════════════════════════════

  // A fix older than this is flagged stale (AIS updates every few min near
  // coasts, but mid-ocean gaps happen — we're honest about it rather than
  // presenting an old fix as "live now").
  private static readonly STALE_AFTER_MINUTES = 180; // 3h

  /**
   * Live vessel position from AISStream, looked up by the file's MMSI.
   * Returns null (honest) when: no MMSI on the file, the AIS feed is disabled
   * (no key), or we haven't yet received a position for that vessel. The caller
   * then falls back to the carrier-ETA + port-congestion estimate.
   */
  private async getVesselPosition(mmsi?: string | null, vesselName = ''): Promise<VesselPosition | null> {
    const id = String(mmsi ?? '').trim();
    if (!/^\d{7,9}$/.test(id)) {
      // No usable MMSI — can't track live. This is expected for files where the
      // operator hasn't entered one; the ETA estimate still works.
      return null;
    }

    // Ask the feed to start streaming this vessel (idempotent), then read cache.
    this.ais.trackVessels([id]);
    const live = this.ais.getPosition(id);
    if (!live) {
      this.logger.debug(`No live AIS fix yet for MMSI ${id} (${vesselName || 'unknown'})`);
      return null;
    }

    const ageMinutes = Math.round((Date.now() - live.receivedAt) / 60000);
    const isStale = ageMinutes > VesselTrackingService.STALE_AFTER_MINUTES;

    return {
      vesselName: live.shipName || vesselName || 'Vessel',
      mmsi: id,
      lat: live.lat,
      lng: live.lng,
      speed: live.speed,
      heading: live.heading,
      lastUpdated: new Date(live.receivedAt).toISOString(),
      ageMinutes,
      isStale,
      source: 'AISStream (live)',
    };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // ETA PREDICTION ENGINE
  // ══════════════════════════════════════════════════════════════════════════

  private calculatePredictedEta(
    file: any,
    vesselPosition: VesselPosition | null,
    portCongestion: PortCongestion | null,
  ): { predictedEta: Date | null; etaDiff: number | null; distanceNm: number | null; percentComplete: number; daysAtSea: number } {
    const carrierEta = file.eta ? new Date(file.eta) : null;
    const etd = file.etd ? new Date(file.etd) : null;

    // Calculate days at sea
    const daysAtSea = etd && file.status === 'DEPARTED'
      ? Math.max(0, Math.floor((Date.now() - etd.getTime()) / 86_400_000))
      : 0;

    // If we have vessel position, calculate distance-based ETA
    if (vesselPosition && file.pod) {
      const podPort = AFRICAN_PORTS[file.pod.toUpperCase()] ||
        Object.values(AFRICAN_PORTS).find(p => p.name.toLowerCase().includes((file.pod || '').toLowerCase()));

      if (podPort) {
        const distanceNm = this.haversineNm(vesselPosition.lat, vesselPosition.lng, podPort.lat, podPort.lng);
        const avgSpeed = vesselPosition.speed > 0 ? vesselPosition.speed : 14; // Default 14 knots
        const hoursRemaining = distanceNm / avgSpeed;
        const daysRemaining = hoursRemaining / 24;

        // Add port congestion wait time. `?? 0` rather than `|| 0` so a genuine
        // 0 is kept, and a null (no reading) is the same as no buffer — the
        // difference is surfaced to the caller through portCongestion.avgWaitDays,
        // never silently claimed as "zero congestion".
        const waitDays = portCongestion?.avgWaitDays ?? 0;
        const totalDaysRemaining = daysRemaining + waitDays;

        const predictedEta = new Date(Date.now() + totalDaysRemaining * 86_400_000);
        const etaDiff = carrierEta
          ? Math.round((predictedEta.getTime() - carrierEta.getTime()) / 86_400_000)
          : null;

        // Calculate percent complete
        const totalDistanceEstimate = distanceNm + (daysAtSea * 14 * 24); // rough
        const percentComplete = totalDistanceEstimate > 0
          ? Math.min(95, Math.round((1 - distanceNm / totalDistanceEstimate) * 100))
          : 50;

        return { predictedEta, etaDiff, distanceNm: Math.round(distanceNm), percentComplete, daysAtSea };
      }
    }

    // Fallback: use carrier ETA + congestion buffer (only when a figure exists —
    // multiplying null by a day would give NaN and a NaN date is an ETA nobody
    // can act on).
    if (carrierEta && portCongestion && portCongestion.avgWaitDays != null) {
      const buffer = portCongestion.avgWaitDays * 86_400_000;
      const predictedEta = new Date(carrierEta.getTime() + buffer);
      const etaDiff = Math.round(buffer / 86_400_000);

      // Estimate percent complete from days at sea vs total transit
      const totalTransitDays = etd ? Math.max(1, Math.round((carrierEta.getTime() - etd.getTime()) / 86_400_000)) : 30;
      const percentComplete = Math.min(95, Math.round((daysAtSea / totalTransitDays) * 100));

      return { predictedEta, etaDiff, distanceNm: null, percentComplete, daysAtSea };
    }

    return { predictedEta: null, etaDiff: null, distanceNm: null, percentComplete: 0, daysAtSea };
  }

  // ══════════════════════════════════════════════════════════════════════════
  // AUTO-MONITORING CRON (every 6 hours — check all in-transit ocean shipments)
  // ══════════════════════════════════════════════════════════════════════════

  @Cron('0 */6 * * *')
  async monitorInTransitVessels() {
    const __cronResult = await this.cronLock.run('fwd:vessel-monitor', 21600 * 1000, async () => {
      this.logger.log('VESSEL INTELLIGENCE: Checking in-transit ocean shipments...');

      const departedFiles = await this.platform.shipmentFile.findMany({
        where: { mode: 'OCEAN', status: { in: ['DEPARTED', 'LOADED'] } },
        select: { id: true, companyId: true, fileNumber: true, vesselVoyage: true, pod: true, eta: true },
        take: 1000, // Cap to prevent unbounded loops
      });

      if (departedFiles.length === 0) return;

      // Filter to only those with CRITICAL congestion (in-memory, no extra queries)
      // The sweep itself is platform-wide on purpose: one vessel congestion feed
      // serves every tenant, and this cron has no tenant to scope by. The
      // companyId is therefore carried on every row so the writes that follow
      // can still be tenant-scoped — reading across tenants is the job, writing
      // across them is not.
      const criticalUpdates: Array<{ id: string; companyId: string; aiRiskScore: number; aiRiskNote: string }> = [];
      for (const file of departedFiles) {
        // CACHE-ONLY read, over up to 1,000 files. This must not spend a credit
        // per file — but it must also not be a static table, or this sweep can
        // never fire. (It did: `getStaticPortCongestion` always returns
        // `avgWaitDays: null`, so the risk score would have stopped updating
        // entirely while every test stayed green. The poller spends the credits;
        // this reads what the poller measured.)
        const congestion = this.peekPortCongestion(file.pod || '');
        if (congestion?.congestionLevel === 'CRITICAL' && file.eta) {
          // WHY THE SCORE IS NOT `avgWaitDays * 8`
          // --------------------------------------
          // `avgWaitDays` is (vessels - 8) x 0.1, i.e. 1.7 days at CRITICAL's
          // 25-vessel threshold. Times eight that is 13.6, and every CRITICAL
          // port scored 13-25 — while this note said "Demurrage risk HIGH".
          // `ForwardingOverviewService` treats >= 50 as at-risk and >= 75 as high
          // severity, so the platform under-reported the one case it had
          // measured. Reachable 100 was 133 vessels in port, which a real port
          // can hold but which no reading in this feed is likely to show.
          //
          // A port meeting our own CRITICAL threshold IS high risk; the sample
          // size then pushes it toward the ceiling. Anchored at 60 (>= 50 =
          // at-risk, >= 75 = high severity for a busy port) and proportional
          // beyond it, so the number and the sentence agree.
          const base = 60;
          const fromSample = Math.round(Math.min(40, congestion.sampleSize));
          const score = Math.min(100, base + fromSample);
          const truncated = congestion.sampleTruncatedReason
            ? ` Sample is a floor — ${congestion.sampleTruncatedReason}.`
            : '';
          criticalUpdates.push({
            id: file.id,
            companyId: file.companyId,
            aiRiskScore: score,
            // Provenance in the note, because a risk score an operator acts on
            // should say what moved it. And NO ETA DELTA: this service reads the
            // cache and knows nothing about the carrier's schedule, so the old
            // "Expect N additional days beyond carrier ETA" was asserting a
            // delay it had never compared. It names the observation instead.
            aiRiskNote:
              `Port ${congestion.portName} critically congested — ${congestion.sampleSize} vessels in port, ` +
              `occupancy pressure ${congestion.avgWaitDays}d, source: ${congestion.source}. ` +
              `Berth wait not measured. Demurrage risk HIGH.${truncated}`,
          });
        }
      }

      // Batch update only critical shipments (parallel, 10 at a time).
      // Each update enters the tenant of its own file, so a row cannot be
      // written by a connection that never named the tenant that owns it.
      if (criticalUpdates.length > 0) {
        for (let i = 0; i < criticalUpdates.length; i += 10) {
          const batch = criticalUpdates.slice(i, i + 10);
          await Promise.allSettled(batch.map(u =>
            this.prisma.withTenant(u.companyId, (tx) =>
              tx.shipmentFile.update({
                where: { id: u.id },
                data: { aiRiskScore: u.aiRiskScore, aiRiskNote: u.aiRiskNote },
              }),
            ),
          ));
        }
      }

      this.logger.log(`VESSEL INTELLIGENCE: Checked ${departedFiles.length} shipments, updated ${criticalUpdates.length} critical`);
    });
    return __cronResult ?? undefined;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // HELPERS
  // ══════════════════════════════════════════════════════════════════════════

  private parseVesselName(vesselVoyage: string): string {
    // "MSC GÜLSÜN / 123W" → "MSC GÜLSÜN"
    // "EVER GIVEN 456E" → "EVER GIVEN"
    const parts = vesselVoyage.split(/[/-]/);
    return (parts[0] || vesselVoyage).replace(/\d+[EWNS]?$/i, '').trim();
  }

  private haversineNm(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const R = 3440.065; // Earth radius in nautical miles
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
}
