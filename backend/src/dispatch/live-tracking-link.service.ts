import { Injectable, Logger, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { ConfigService } from '@nestjs/config';
import { v4 as uuid } from 'uuid';
import { randomBytes } from 'crypto';
import type { Prisma, PrismaClient } from '@prisma/client';

/**
 * CUSTOMER LIVE TRACKING — "Your driver is 3 stops away"
 *
 * Generates shareable links that show:
 * 1. Driver's live position on a map
 * 2. Predictive ETA (updates in real-time)
 * 3. Number of stops before yours
 * 4. Driver name and vehicle details
 * 5. Delivery status timeline
 *
 * Unique to FlowOps:
 * - Integrates with Predictive Intelligence for accurate ETAs
 * - Shows success probability ("87% on-time delivery expected")
 * - WhatsApp-native sharing (not just SMS)
 * - Branded page with company logo/colors
 *
 * Public endpoint — no auth required (token-based access).
 */

export interface LiveTrackingData {
  status: 'WAITING' | 'EN_ROUTE' | 'ARRIVING' | 'DELIVERED' | 'FAILED';
  trackingNumber: string;
  recipientName: string;
  driver?: {
    name: string;
    phone?: string;
    vehicleType?: string;
    lat?: number;
    lng?: number;
    lastUpdated?: string;
  };
  eta?: {
    estimated: string; // ISO datetime
    minutesRemaining: number;
    confidence: 'LOW' | 'MEDIUM' | 'HIGH';
    stopsAhead: number;
  };
  timeline: Array<{
    status: string;
    timestamp: string;
    label: string;
  }>;
  company: {
    name: string;
    logoUrl?: string;
    primaryColor?: string;
    phone?: string;
  };
  deliveredAt?: string;
  podSignatureUrl?: string;
  podImageUrl?: string;
}

@Injectable()
export class LiveTrackingLinkService {
  private readonly logger = new Logger('LIVE_TRACKING');

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  /**
   * One format, one place. The token is a bearer capability — anyone holding
   * it can view the parcel and its customer — so length and randomness are the
   * only thing standing between a customer and a stranger reading their
   * delivery address. Two callers minting their own would inevitably drift.
   */
  private mintToken(): string {
    return `flw_${uuid().replace(/-/g, '').slice(0, 16)}`;
  }

  /**
   * A return token is a capability: anyone holding it can open a return on one parcel. It is drawn
   * from the CSPRNG at 256 bits. The tracking token keeps its existing generator, because it is not
   * a capability to act.
   */
  private mintReturnToken(): string {
    return `flw_${randomBytes(32).toString('base64url')}`;
  }

  /**
   * The waybill's tracking token, minting one only if it has none.
   *
   * WHY IT NEVER ROTATES
   *
   * `generateLink` overwrites the token on every call, which is right for a
   * tracking link the operator is deliberately reissuing. It is wrong for a
   * return label. The column is single-slot and shared, so re-minting here
   * would silently break every link already handed out: the customer's live
   * tracking URL starts 404ing the moment someone reprints a return label for
   * the same parcel, and vice versa. Two printed artefacts, one token, so the
   * token has to be stable once it exists.
   *
   * WHY THE WRITE IS CONDITIONAL
   *
   * Two labels printed at once both read "no token" and both mint. A plain
   * update means the second write wins and the first QR code — already stuck
   * to a parcel — resolves to nothing forever. The update is therefore
   * `WHERE liveTrackingToken IS NULL`: the loser's write matches no row, and
   * it re-reads whichever token won instead.
   *
   * WHY IT TAKES A `tx`
   *
   * `withTenant` opens a real interactive transaction, and Prisma pins one to
   * a single pooled connection — so calling it from inside another
   * `withTenant` holds two connections for one request and deadlocks once the
   * pool is saturated. Every caller that mints a token is already inside a
   * transaction, so `scoped` joins theirs when there is one and opens one
   * only at the outermost point.
   */
  async ensureToken(
    companyId: string,
    waybillId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<string | null> {
    return this.prisma.scoped(companyId, tx, async (db) => {
      const waybill = await db.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: { id: true, liveTrackingToken: true },
      });
      if (!waybill) return null;
      if (waybill.liveTrackingToken) return waybill.liveTrackingToken;

      const token = this.mintToken();
      const claimed = await db.waybill.updateMany({
        where: { id: waybillId, companyId, liveTrackingToken: null },
        data: { liveTrackingToken: token },
      });
      if (claimed.count > 0) return token;

      // Lost the race by a row that committed in between. Theirs is the token
      // now, and returning ours would mint a QR code that never resolves.
      const after = await db.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: { liveTrackingToken: true },
      });
      return after?.liveTrackingToken ?? null;
    });
  }

  /**
   * The waybill's RETURN token, minted once and never rotated. Same contract as
   * ensureToken: a stable token once issued, a compare-and-swap on `returnToken IS
   * NULL` so two concurrent issuers converge on one value, and it joins the caller's
   * transaction when given one. It writes only `returnToken`, never liveTrackingToken.
   */
  async ensureReturnToken(
    companyId: string,
    waybillId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<string | null> {
    return this.prisma.scoped(companyId, tx, async (db) => {
      const waybill = await db.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: { id: true, returnToken: true },
      });
      if (!waybill) return null;
      if (waybill.returnToken) return waybill.returnToken;

      const token = this.mintReturnToken();
      const claimed = await db.waybill.updateMany({
        where: { id: waybillId, companyId, returnToken: null },
        data: { returnToken: token },
      });
      if (claimed.count > 0) return token;

      const after = await db.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: { returnToken: true },
      });
      return after?.returnToken ?? null;
    });
  }

  /**
   * Replaces the waybill's return token, so every link already emailed or printed stops resolving.
   * It swaps `returnToken` only, and only when the old value is still the one read: a concurrent
   * rotation loses cleanly and is reported as 'raced', not silently overwritten. The tracking token
   * is never touched.
   */
  async rotateReturnToken(
    companyId: string,
    waybillId: string,
  ): Promise<'not-found' | 'none-issued' | 'rotated' | 'raced'> {
    return this.prisma.scoped(companyId, undefined, async (db) => {
      const waybill = await db.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: { returnToken: true },
      });
      if (!waybill) return 'not-found';
      if (!waybill.returnToken) return 'none-issued';

      const swapped = await db.waybill.updateMany({
        where: { id: waybillId, companyId, returnToken: waybill.returnToken },
        data: { returnToken: this.mintReturnToken() },
      });
      return swapped.count === 1 ? 'rotated' : 'raced';
    });
  }

  /**
   * Staff-issued return link for a waybill. Authenticated (see the dispatch
   * controller). Idempotent: a reprint returns the same link, and nothing that is
   * already in a customer's hands is rotated.
   */
  async returnLinkFor(companyId: string, waybillId: string): Promise<{ url: string; token: string } | null> {
    const token = await this.ensureReturnToken(companyId, waybillId);
    if (!token) return null;
    const appUrl = this.config.get('APP_URL', 'https://app.flowop.work');
    // The token comes back too, so a caller can tie what it sent to the stored token later.
    return { url: `${appUrl}/returns/${token}`, token };
  }

  /**
   * Generate a live tracking link for a waybill.
   * Creates a unique token and optionally sends it via SMS/WhatsApp.
   */
  async generateLink(
    companyId: string,
    waybillId: string,
    _opts?: { sendSms?: boolean; sendWhatsApp?: boolean },
  ): Promise<{ url: string; token: string; sent: boolean }> {
    // The lookup authorises the write, so the two share one tenant context.
    const waybill = await this.prisma.withTenant(companyId, async (tx) => {
      const waybill = await tx.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: { id: true, trackingNumber: true, recipientPhone: true, recipientName: true },
      });

      if (!waybill) throw new Error('Waybill not found');

      // Generate unique tracking token.
      //
      // This REPLACES any token already on the waybill. That is correct for an
      // operator reissuing a tracking link. It no longer touches the return
      // capability: returns use `returnToken`, so reissuing a tracking link cannot
      // break a return link the customer already holds.
      //
      // It is not `ensureToken`, because it deliberately rotates.
      const token = this.mintToken();

      // Persist the token. This used to be `data: { liveTrackingToken: token } as
      // any` — the cast silenced the fact that the column did not exist, so the
      // write threw at runtime and the link below was handed out unresolvable.
      // The column is real now (migration
      // 20261117090000_waybill_live_tracking_token), so the cast is gone: if the
      // field name ever drifts again, TypeScript says so instead of production.
      await tx.waybill.update({
        where: { id: waybillId },
        data: { liveTrackingToken: token },
      });

      return { ...waybill, token };
    });

    const appUrl = this.config.get('APP_URL', 'https://app.flowop.work');
    const url = `${appUrl}/track/live/${waybill.token}`;

    this.logger.log(`Live tracking link generated: ${waybill.trackingNumber} → ${url}`);

    return { url, token: waybill.token, sent: false };
  }

  /**
   * Get live tracking data for a public tracking link.
   * No authentication required — token-based access.
   */
  /**
   * Who does this token belong to?
   *
   * The token-to-tenant step for callers that need to act, not just render.
   * `getTrackingData` is a display DTO — it deliberately carries no ids, and
   * deriving a tenant from it would mean inferring one from a rendered string.
   * This returns the minimum a write path needs: the row, its tenant, and
   * enough state to decide whether the action is allowed.
   *
   * Unscoped by construction: a token is the only way in, and the tenant is
   * the answer rather than a filter.
   */
  /**
   * Resolve a RETURN token. Separate column from the tracking token: a tracking SMS
   * carries liveTrackingToken, and that must never open a return. Same rules as
   * resolveToken: refuse absent input, and the unique column resolves one parcel.
   */
  async resolveReturnToken(token: string): Promise<{
    id: string;
    companyId: string;
    trackingNumber: string;
    status: string;
    recipientName: string;
    podDeliveredAt: Date | null;
  } | null> {
    if (typeof token !== 'string' || token.trim() === '') return null;
    return this.platform.waybill.findFirst({
      where: { returnToken: token },
      select: {
        id: true,
        companyId: true,
        trackingNumber: true,
        status: true,
        recipientName: true,
        podDeliveredAt: true,
      },
    });
  }

  async resolveToken(token: string): Promise<{
    id: string;
    companyId: string;
    trackingNumber: string;
    status: string;
    recipientName: string;
  } | null> {
    // Refuse a missing token before it reaches the query.
    //
    // Prisma reads `where: { liveTrackingToken: undefined }` as NO FILTER, not
    // as "is null" — so a body carrying no token at all would return an
    // arbitrary waybill rather than none, and the caller would be handed
    // permission over a parcel they never named. That is strictly worse than
    // the raw-id lookup this replaced, which at least required the attacker
    // to know which row they wanted. A capability check that fails open on
    // absent input is not a capability check.
    if (typeof token !== 'string' || token.trim() === '') return null;

    return this.platform.waybill.findFirst({
      where: { liveTrackingToken: token },
      select: {
        id: true,
        companyId: true,
        trackingNumber: true,
        status: true,
        recipientName: true,
      },
    });
  }

  async getTrackingData(token: string): Promise<LiveTrackingData | null> {
    const waybill = await this.platform.waybill.findFirst({
      where: { liveTrackingToken: token },
      select: {
        id: true, trackingNumber: true, status: true,
        recipientName: true, recipientAddress: true,
        recipientLat: true, recipientLng: true,
        podSignatureUrl: true, podImageUrl: true, podDeliveredAt: true,
        createdAt: true, updatedAt: true,
        companyId: true,
        shipments: {
          select: {
            status: true, driverId: true,
            driver: { select: { name: true, phone: true, vehicleType: true, lastLat: true, lastLng: true, updatedAt: true } },
          },
          orderBy: { createdAt: 'desc' as const },
          take: 1,
        },
      },
    });

    if (!waybill) return null;

    // Get company branding
    const company = await this.platform.company.findUnique({
      where: { id: waybill.companyId },
      select: { name: true, logoUrl: true, primaryColor: true, phone: true },
    });

    // Determine live status
    const shipment = waybill.shipments[0];
    const driver = shipment?.driver;

    let status: LiveTrackingData['status'] = 'WAITING';
    if (waybill.status === 'DELIVERED') status = 'DELIVERED';
    else if (waybill.status === 'FAILED_DELIVERY' || waybill.status === 'RETURNED') status = 'FAILED';
    else if (waybill.status === 'OUT_FOR_DELIVERY') status = 'EN_ROUTE';
    else if (waybill.status === 'IN_TRANSIT') status = 'EN_ROUTE';

    // Calculate ETA from driver position
    let eta: LiveTrackingData['eta'] | undefined;
    if (driver?.lastLat && driver?.lastLng && waybill.recipientLat && waybill.recipientLng && status === 'EN_ROUTE') {
      const distanceKm = this.haversineKm(driver.lastLat, driver.lastLng, waybill.recipientLat, waybill.recipientLng);
      const avgSpeedKmh = 30; // SA urban average
      const minutesRemaining = Math.round((distanceKm / avgSpeedKmh) * 60);
      const estimatedArrival = new Date(Date.now() + minutesRemaining * 60 * 1000);

      // Count stops ahead (other active shipments for this driver). Scoped to
      // the waybill's own company: the page is unauthenticated, so the only
      // tenant available is the one the token resolved to, and without it this
      // count ranged over every company's shipments for that driver id.
      const stopsAhead = await this.prisma.withTenant(waybill.companyId, (tx) =>
        tx.shipment.count({
          where: {
            companyId: waybill.companyId,
            driverId: driver?.name ? shipment.driverId : undefined,
            status: { in: ['PENDING', 'IN_TRANSIT'] },
          },
        }),
      );

      eta = {
        estimated: estimatedArrival.toISOString(),
        minutesRemaining,
        confidence: minutesRemaining < 30 ? 'HIGH' : minutesRemaining < 60 ? 'MEDIUM' : 'LOW',
        stopsAhead: Math.max(0, stopsAhead - 1),
      };
    }

    // Build timeline
    const timeline: LiveTrackingData['timeline'] = [
      { status: 'CREATED', timestamp: waybill.createdAt.toISOString(), label: 'Order placed' },
    ];
    if (['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(waybill.status)) {
      timeline.push({ status: 'DISPATCHED', timestamp: waybill.updatedAt.toISOString(), label: 'Driver assigned' });
    }
    if (['OUT_FOR_DELIVERY', 'DELIVERED'].includes(waybill.status)) {
      timeline.push({ status: 'EN_ROUTE', timestamp: waybill.updatedAt.toISOString(), label: 'Out for delivery' });
    }
    if (waybill.status === 'DELIVERED' && waybill.podDeliveredAt) {
      timeline.push({ status: 'DELIVERED', timestamp: waybill.podDeliveredAt.toISOString(), label: 'Delivered' });
    }

    return {
      status,
      trackingNumber: waybill.trackingNumber,
      recipientName: waybill.recipientName,
      driver: driver ? {
        name: driver.name,
        vehicleType: driver.vehicleType || undefined,
        lat: driver.lastLat || undefined,
        lng: driver.lastLng || undefined,
        lastUpdated: driver.updatedAt?.toISOString(),
      } : undefined,
      eta,
      timeline,
      company: {
        name: company?.name || '',
        logoUrl: company?.logoUrl || undefined,
        primaryColor: company?.primaryColor || undefined,
        phone: company?.phone || undefined,
      },
      deliveredAt: waybill.podDeliveredAt?.toISOString(),
      podSignatureUrl: waybill.podSignatureUrl || undefined,
      podImageUrl: waybill.podImageUrl || undefined,
    };
  }

  private haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const R = 6371;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLng = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  }
}
