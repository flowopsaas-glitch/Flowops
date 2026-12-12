import { Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { GeocodingService } from '../geocoding/geocoding.service';
import { BillingService } from '../billing/billing.service';
import { deliveryAnchor, isWithinReturnWindow, returnWindowEndsAt } from '../returns/return-window';

const STATUS_LABELS: Record<string, string> = {
  PENDING: 'Order received',
  COLLECTED: 'Picked up',
  IN_TRANSIT: 'In transit',
  OUT_FOR_DELIVERY: 'Out for delivery',
  DELIVERED: 'Delivered',
  FAILED_DELIVERY: 'Delivery attempt failed',
  RETURNED: 'Returned to sender',
  CANCELLED: 'Cancelled',
};

@Injectable()
export class TrackingService {
  constructor(
    private prisma: PrismaService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
    private readonly billing?: BillingService,
  ) {}

  /**
   * When a delivered parcel's return window closes, for a tenant that offers returns. Null in every
   * other case. It is a date only: the return link itself is emailed to the recipient, never shown
   * on a public page, because anyone with the tracking number can read this response.
   */
  private async returnsAvailableUntil(
    companyId: string,
    waybillId: string,
    podDeliveredAt: Date | null,
  ): Promise<string | null> {
    if (!this.billing) return null;
    if (!(await this.billing.hasFeature(companyId, 'returns'))) return null;
    const scan = podDeliveredAt
      ? null
      : await this.prisma.withTenant(companyId, (tx) =>
          tx.trackingEvent.findFirst({
            where: { waybillId, companyId, event: 'DELIVERED' },
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
          }),
        );
    const anchor = deliveryAnchor(podDeliveredAt, scan?.createdAt);
    if (!isWithinReturnWindow(anchor)) return null;
    return returnWindowEndsAt(anchor)?.toISOString() ?? null;
  }

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  private firstName(full?: string | null) {
    return (full || '').trim().split(/\s+/)[0] || '';
  }

  /**
   * Resolve a tracking number to the single waybill it can only refer to.
   *
   * A tracking number is `@@unique([trackingNumber, companyId])`, not globally
   * unique. Reading `take: 2` refuses cross-tenant collisions instead of picking
   * whichever tenant created the number most recently. Only `(id, companyId)`
   * is selected here; all branding and shipment telemetry is loaded afterwards
   * inside `withTenant(companyId)`.
   */
  private async resolveSingleWaybill(
    trackingNumber: string,
  ): Promise<{ kind: 'none' } | { kind: 'ambiguous' } | { kind: 'one'; id: string; companyId: string }> {
    const matches = await this.platform.waybill.findMany({
      where: { trackingNumber },
      select: { id: true, companyId: true },
      take: 2,
    });
    if (matches.length === 0) return { kind: 'none' };
    if (matches.length > 1) return { kind: 'ambiguous' };
    return { kind: 'one', id: matches[0].id, companyId: matches[0].companyId };
  }

  /**
   * Public tracking payload for a tracking number. Returns only what a customer
   * needs to follow their parcel (status, ETA, live position, branding) — no
   * sensitive PII such as full addresses or phone numbers.
   */
  async track(trackingNumber: string) {
    const trimmed = typeof trackingNumber === 'string' ? trackingNumber.trim() : '';
    if (!trimmed) {
      throw new NotFoundException('Tracking number not found.');
    }

    const resolved = await this.resolveSingleWaybill(trimmed);
    if (resolved.kind === 'none') {
      throw new NotFoundException('Tracking number not found.');
    }
    if (resolved.kind === 'ambiguous') {
      throw new NotFoundException(
        'That tracking number is used by more than one company. Please use the direct tracking link sent with your order.',
      );
    }

    const waybill = await this.prisma.withTenant(resolved.companyId, (tx) =>
      tx.waybill.findFirst({
        where: { id: resolved.id, companyId: resolved.companyId },
        include: {
          company: {
            select: { brandName: true, name: true, logoUrl: true, primaryColor: true },
          },
          shipments: {
            orderBy: { updatedAt: 'desc' },
            take: 1,
            include: { driver: { select: { name: true, vehicleReg: true } } },
          },
        },
      }),
    );

    if (!waybill) {
      throw new NotFoundException('Tracking number not found.');
    }

    const shipment = waybill.shipments[0] ?? null;
    const status = waybill.status;
    const delivered = status === 'DELIVERED' || Boolean(waybill.podDeliveredAt);

    const current =
      shipment?.currentLat != null && shipment?.currentLng != null
        ? { lat: shipment.currentLat, lng: shipment.currentLng }
        : null;
    const destination =
      waybill.recipientLat != null && waybill.recipientLng != null
        ? { lat: waybill.recipientLat, lng: waybill.recipientLng }
        : null;

    // ── Predictive ETA via OSRM (traffic-aware road routing) ─────────────
    // OSRM public demo used when OSRM_BASE_URL is not set — works well for
    // testing. Set OSRM_BASE_URL to a self-hosted instance for production.
    // Falls back to great-circle approximation on any network error.
    let etaMinutes: number | null = null;
    let remainingKm: number | null = null;
    // Provenance of the estimate, disclosed to the customer: "osrm" is a
    // road-route estimate; "haversine" is a straight-line approximation used
    // only when the routing service is unavailable. Never present the
    // fallback as if it were a road distance.
    let etaSource: 'osrm' | 'haversine' | null = null;
    if (!delivered && current && destination) {
      try {
        const osrmBase = process.env.OSRM_BASE_URL ?? 'https://router.project-osrm.org';
        const url =
          `${osrmBase}/route/v1/driving/` +
          `${current.lng},${current.lat};${destination.lng},${destination.lat}` +
          `?overview=false&annotations=false`;

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 4000);
        try {
          const res = await fetch(url, { signal: ctrl.signal });
          if (res.ok) {
            const data: any = await res.json();
            const route = data?.routes?.[0];
            if (route?.distance != null && route?.duration != null) {
              remainingKm  = Math.round((route.distance / 1000) * 10) / 10;
              etaMinutes   = Math.max(1, Math.round(route.duration / 60));
              etaSource    = 'osrm';
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch { /* fall through to haversine */ }

      // Haversine fallback if OSRM failed / timed out
      if (remainingKm == null) {
        const gc = GeocodingService.haversineKm(
          current.lat, current.lng,
          destination.lat, destination.lng,
        );
        remainingKm = Math.round(gc * 10) / 10;
        etaMinutes  = Math.max(1, Math.round((gc / 35) * 60));
        etaSource   = 'haversine';
      }
    }

    const timeline = [
      { status: 'PENDING', label: STATUS_LABELS.PENDING, at: waybill.createdAt },
      delivered
        ? { status: 'DELIVERED', label: STATUS_LABELS.DELIVERED, at: waybill.podDeliveredAt }
        : null,
    ].filter(Boolean);

    const brand = waybill.company;
    return {
      trackingNumber: waybill.trackingNumber,
      status,
      statusLabel: STATUS_LABELS[status] ?? status,
      delivered,
      recipientName: this.firstName(waybill.recipientName),
      driver: shipment?.driver
        ? { name: this.firstName(shipment.driver.name), vehicleReg: shipment.driver.vehicleReg ?? null }
        : null,
      current,
      destination,
      remainingKm,
      etaMinutes,
      etaSource,
      estimatedDelivery: shipment?.estimatedDelivery ?? null,
      deliveredAt: waybill.podDeliveredAt ?? null,
      // Availability only: the date the return window closes, or null. No link and no token.
      // Only a parcel whose status is DELIVERED. The return portal refuses any other status, and a
      // status-only change (warn mode) can leave podDeliveredAt set on a parcel that is no longer delivered.
      returns: {
        availableUntil: status === 'DELIVERED'
          ? await this.returnsAvailableUntil(resolved.companyId, waybill.id, waybill.podDeliveredAt)
          : null,
      },
      // The rating token is NOT returned here. Tracking is open to anyone who knows a
      // tracking number, and the token also opens the POD detail (recipient address, signature,
      // images). The rating link is sent to the customer on delivery instead.
      timeline,
      branding: {
        brandName: brand?.brandName || brand?.name || 'FlowOps',
        logoUrl: brand?.logoUrl || null,
        primaryColor: brand?.primaryColor || '#10b981',
      },
      updatedAt: shipment?.updatedAt ?? waybill.updatedAt,
    };
  }
}
