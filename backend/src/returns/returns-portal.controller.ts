import { Controller, Get, Post, Body, Param, Query, NotFoundException } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';
import { Public } from '../common/decorators/public.decorator';

/**
 * Consumer Returns Portal — PUBLIC endpoints (no auth required).
 *
 * End customers can:
 * 1. Initiate a return via a QR code link or direct URL
 * 2. Track their return status
 * 3. Find nearest drop-off locations
 *
 * The QR code contains: https://app.flowop.work/returns/{trackingNumber}
 * When scanned, the customer lands on the returns form pre-filled with their order.
 */
@ApiTags('Returns Portal (Public)')
@Public()
@Controller('returns-portal')
export class ReturnsPortalController {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Resolve a tracking number to the single waybill it can only mean.
   *
   * WHY THIS EXISTS — a tracking number is NOT globally unique.
   *
   * The schema's constraint is `@@unique([trackingNumber, companyId])`, and
   * `WaybillsService.generateTrackingNumber` allocates `FO<yy><6 digits>` from
   * a per-company count. So every company's first waybill is `FO25000001`,
   * every company's second is `FO25000002`, and so on — collisions across
   * tenants are the common case, not an edge case.
   *
   * These routes are public and carry no tenant, so the lookup cannot be
   * scoped: there is no companyId to filter on until a row has been read. A
   * bare `findFirst` therefore returns whichever colliding row Postgres hands
   * back first — which is to say, an arbitrary other tenant's recipient name,
   * phone number and delivery address, served to whoever asks.
   *
   * `take: 2` distinguishes "exactly one tenant" from "several". When the
   * number is ambiguous we refuse rather than guess, because guessing hands
   * one customer another company's data. A legitimate customer whose number
   * collides gets a 404 instead — worse for them, and the only safe answer
   * available without knowing the tenant.
   *
   * The durable fix is to key the portal on a globally unique, unguessable
   * token (Waybill already carries `liveTrackingToken @unique`) instead of the
   * printed tracking number. That changes the QR payload, so it is a product
   * decision and out of scope here; this guard is the safe behaviour until
   * then, and it is what makes the lookup below defensible.
   */
  //
  // THE GENERIC MUST BE CONSTRAINED, and it is worth saying why because the
  // failure is silent. Written as `<T>` — unconstrained — Prisma's conditional
  // select inference cannot bind to it, `findMany` falls back to its default
  // payload, and the result type collapses to the waybill's SCALARS ONLY: the
  // nested `company` relation vanishes from the type while still being
  // returned at runtime. That compiled locally and failed `nest build` in CI
  // with "Property 'company' does not exist".
  //
  // `T extends Prisma.WaybillSelect` lets `WaybillGetPayload` resolve, and the
  // return type is spelled out rather than inferred so that a mistake surfaces
  // HERE, in the helper, instead of as six errors at the call sites.
  private async resolveWaybillByTracking<T extends Prisma.WaybillSelect>(
    trackingNumber: string,
    select: T,
  ): Promise<
    | { kind: 'none' }
    | { kind: 'ambiguous' }
    | { kind: 'one'; waybill: Prisma.WaybillGetPayload<{ select: T }> }
  > {
    const matches = await this.prisma.waybill.findMany({
      where: { trackingNumber },
      select,
      take: 2,
    });
    if (matches.length === 0) return { kind: 'none' };
    if (matches.length > 1) return { kind: 'ambiguous' };
    // The cast is a type-level assertion, not a change in behaviour: `select`
    // is passed through verbatim, so the row really does carry what `T` says
    // it carries. It is here so the helper's contract does not depend on
    // Prisma's inference matching this shape exactly.
    return { kind: 'one', waybill: matches[0] as Prisma.WaybillGetPayload<{ select: T }> };
  }

  /**
   * GET /returns-portal/:trackingNumber — Get waybill info for return initiation
   */
  @Get(':trackingNumber')
  @ApiOperation({ summary: 'Get order info for returns (public — via QR code link)' })
  async getOrderForReturn(@Param('trackingNumber') trackingNumber: string) {
    const resolved = await this.resolveWaybillByTracking(trackingNumber, {
      id: true, companyId: true, trackingNumber: true, status: true,
      recipientName: true, recipientPhone: true, recipientAddress: true,
      senderName: true, senderAddress: true,
      description: true, weight: true, podDeliveredAt: true,
      company: { select: { id: true, name: true, brandName: true, logoUrl: true, primaryColor: true, phone: true } },
    });

    if (resolved.kind === 'none') {
      throw new NotFoundException('Order not found. Please check your tracking number.');
    }
    if (resolved.kind === 'ambiguous') {
      throw new NotFoundException(
        'That tracking number is used by more than one company. Please open the return link sent with your order.',
      );
    }
    const waybill = resolved.waybill;

    // Only allow returns on delivered orders
    if (waybill.status !== 'DELIVERED') {
      return {
        error: true,
        message: 'Returns can only be initiated for delivered orders.',
        status: waybill.status,
        trackingNumber: waybill.trackingNumber,
      };
    }

    // Check if return already exists.
    //
    // Scoped to the waybill's tenant. It was not before: the read left the
    // whole table visible and relied entirely on `waybillId` happening to be
    // unique per waybill — which it is not guaranteed to be, because the
    // schema's only uniqueness on a return is its own id. Under strict RLS an
    // unscoped read returns NOTHING, so this would have emptied the portal's
    // "already requested" state rather than leaked it.
    const existingReturn = await this.prisma.withTenant(waybill.companyId, (tx) =>
      tx.return.findFirst({
        where: { waybillId: waybill.id },
        select: { id: true, status: true, createdAt: true },
      }),
    );

    return {
      trackingNumber: waybill.trackingNumber,
      waybillId: waybill.id,
      recipient: { name: waybill.recipientName, phone: waybill.recipientPhone, address: waybill.recipientAddress },
      sender: { name: waybill.senderName, address: waybill.senderAddress },
      item: { description: waybill.description, weight: waybill.weight },
      deliveredAt: waybill.podDeliveredAt,
      company: {
        id: waybill.company.id,
        name: waybill.company.brandName || waybill.company.name,
        logo: waybill.company.logoUrl,
        color: waybill.company.primaryColor || '#3b82f6',
        phone: waybill.company.phone,
      },
      existingReturn: existingReturn ? { id: existingReturn.id, status: existingReturn.status, createdAt: existingReturn.createdAt } : null,
      canReturn: !existingReturn || existingReturn.status === 'CANCELLED',
    };
  }

  /**
   * POST /returns-portal/initiate — Customer submits a return request
   */
  @Post('initiate')
  @ApiOperation({ summary: 'Customer initiates a return (public — from QR code flow)' })
  async initiateReturn(@Body() body: {
    waybillId: string;
    reason: string;
    description?: string;
    customerPhone: string;
    customerEmail?: string;
    preferredMethod?: 'PICKUP' | 'DROPOFF';
  }) {
    const waybill = await this.prisma.waybill.findFirst({
      where: { id: body.waybillId },
      select: { id: true, trackingNumber: true, companyId: true, status: true, recipientName: true },
    });

    if (!waybill) throw new NotFoundException('Order not found');
    if (waybill.status !== 'DELIVERED') {
      return { error: true, message: 'Returns can only be initiated for delivered orders.' };
    }

    // The duplicate check and the insert now share ONE transaction.
    //
    // They did not before, and that is a real bug rather than a scoping
    // nicety: a customer double-tapping submit, or scanning the same QR on
    // two devices, sent both requests through the check before either wrote,
    // and one waybill ended up with two open returns. Nothing in the schema
    // prevents it — there is no unique constraint on "an open return per
    // waybill" — so the transaction is the only thing that makes the check
    // mean anything.
    //
    // Scoping it also fixes a latent outage: the insert carries a companyId,
    // so under strict RLS the row's WITH CHECK rejects an unscoped write
    // outright. This endpoint would have started throwing on every submit.
    const outcome = await this.prisma.withTenant(waybill.companyId, async (tx) => {
      const existing = await tx.return.findFirst({
        where: { waybillId: waybill.id, status: { notIn: ['CANCELLED', 'COMPLETED'] } },
      });
      if (existing) {
        return {
          error: true as const,
          message: 'A return is already in progress for this order.',
          returnId: existing.id,
        };
      }

      const created = await tx.return.create({
        data: {
          waybillId: waybill.id,
          companyId: waybill.companyId,
          reason: body.reason as any,
          customerName: waybill.recipientName,
          customerPhone: body.customerPhone,
          customerEmail: body.customerEmail,
          status: 'REQUESTED',
        } as any,
      });
      return { error: false as const, record: created };
    });

    if (outcome.error) return outcome;
    const returnRecord = outcome.record;

    return {
      success: true,
      returnId: returnRecord.id,
      trackingNumber: waybill.trackingNumber,
      message: 'Your return request has been submitted. You will receive a confirmation shortly.',
      nextSteps: body.preferredMethod === 'DROPOFF'
        ? 'You will receive drop-off location details via WhatsApp/SMS.'
        : 'A driver will be dispatched to collect your return. You will be notified with a collection time.',
    };
  }

  /**
   * GET /returns-portal/status/:returnId — Track return status
   */
  @Get('status/:returnId')
  @ApiOperation({ summary: 'Track return status (public)' })
  async getReturnStatus(@Param('returnId') returnId: string) {
    const ret = await this.prisma.return.findFirst({
      where: { id: returnId },
      include: {
        waybill: { select: { trackingNumber: true } },
        company: { select: { brandName: true, name: true, logoUrl: true, primaryColor: true } },
      },
    });

    if (!ret) throw new NotFoundException('Return not found');

    const statusSteps = [
      { key: 'REQUESTED', label: 'Return Requested', done: true },
      { key: 'APPROVED', label: 'Approved', done: ['APPROVED', 'SCHEDULED', 'IN_TRANSIT', 'RECEIVED', 'INSPECTING', 'COMPLETED'].includes(ret.status) },
      { key: 'SCHEDULED', label: 'Collection Scheduled', done: ['SCHEDULED', 'IN_TRANSIT', 'RECEIVED', 'INSPECTING', 'COMPLETED'].includes(ret.status) },
      { key: 'IN_TRANSIT', label: 'In Transit', done: ['IN_TRANSIT', 'RECEIVED', 'INSPECTING', 'COMPLETED'].includes(ret.status) },
      { key: 'RECEIVED', label: 'Received at Warehouse', done: ['RECEIVED', 'INSPECTING', 'COMPLETED'].includes(ret.status) },
      { key: 'COMPLETED', label: 'Resolved', done: ret.status === 'COMPLETED' },
    ];

    return {
      returnId: ret.id,
      trackingNumber: ret.waybill?.trackingNumber,
      status: ret.status,
      reason: ret.reason,
      customerName: ret.customerName,
      createdAt: ret.createdAt,
      statusSteps,
      company: {
        name: ret.company?.brandName || ret.company?.name,
        logo: ret.company?.logoUrl,
        color: ret.company?.primaryColor || '#3b82f6',
      },
    };
  }

  /**
   * GET /returns-portal/dropoff-locations/:companyId — Find drop-off points
   */
  @Get('dropoff-locations/:companyId')
  @ApiOperation({ summary: 'Find nearest drop-off locations (branches)' })
  async getDropoffLocations(
    @Param('companyId') companyId: string,
    @Query('lat') lat?: string,
    @Query('lng') lng?: string,
  ) {
    // The tenant is in the URL, so this one is simply scoped — no exemption
    // and no judgement call. `branch` is a tenant table; an unscoped read
    // returns nothing under strict RLS, which would have shown every customer
    // an empty drop-off list.
    const branches = await this.prisma.withTenant(companyId, (tx) =>
      tx.branch.findMany({
        where: { companyId },
        select: { id: true, name: true, address: true, city: true, lat: true, lng: true },
      }),
    );

    // Sort by distance if coordinates provided
    if (lat && lng) {
      const userLat = parseFloat(lat);
      const userLng = parseFloat(lng);
      branches.sort((a, b) => {
        const distA = a.lat && a.lng ? Math.hypot(a.lat - userLat, a.lng - userLng) : 999;
        const distB = b.lat && b.lng ? Math.hypot(b.lat - userLat, b.lng - userLng) : 999;
        return distA - distB;
      });
    }

    return {
      locations: branches.map((b) => ({
        id: b.id,
        name: b.name,
        address: [b.address, b.city].filter(Boolean).join(', '),
        lat: b.lat,
        lng: b.lng,
      })),
      count: branches.length,
    };
  }

  /**
   * GET /returns-portal/qr/:trackingNumber — Generate QR code data for return label
   */
  @Get('qr/:trackingNumber')
  @ApiOperation({ summary: 'Generate return QR code data (for labels/emails)' })
  async getQrData(@Param('trackingNumber') trackingNumber: string) {
    const resolved = await this.resolveWaybillByTracking(trackingNumber, {
      id: true, trackingNumber: true, recipientName: true, companyId: true,
    });

    if (resolved.kind === 'none') throw new NotFoundException('Order not found');
    if (resolved.kind === 'ambiguous') {
      throw new NotFoundException(
        'That tracking number is used by more than one company. Please open the return link sent with your order.',
      );
    }
    const waybill = resolved.waybill;

    const returnUrl = `https://app.flowop.work/returns/${trackingNumber}`;

    return {
      trackingNumber: waybill.trackingNumber,
      returnUrl,
      qrContent: returnUrl,
      recipientName: waybill.recipientName,
      instructions: [
        'Scan this QR code with your phone camera',
        'Select your reason for return',
        'Choose pickup or drop-off',
        'You will receive confirmation via WhatsApp',
      ],
    };
  }
}
