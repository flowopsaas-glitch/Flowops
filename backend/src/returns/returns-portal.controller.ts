import { Controller, Get, Post, Body, Param, Query, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { Prisma, PrismaClient } from '@prisma/client';
import { Public } from '../common/decorators/public.decorator';
import { LiveTrackingLinkService } from '../dispatch/live-tracking-link.service';
import { BillingService } from '../billing/billing.service';
import { deliveryAnchor, isWithinReturnWindow, RETURN_WINDOW_DAYS } from './return-window';
import { validateReturnRequest } from './return-request.validation';
import { allocateRmaNumber } from './rma-number';
import { CLOSED_RETURN_STATUSES, openReturnLockKey } from './open-return';

/**
 * Consumer Returns Portal — PUBLIC endpoints (no auth required).
 *
 * End customers can:
 * 1. Initiate a return via a QR code link or direct URL
 * 2. Track their return status
 * 3. Find nearest drop-off locations
 *
 * WHAT IDENTIFIES A PARCEL HERE, AND WHY IT IS NOT THE TRACKING NUMBER
 *
 * The QR code and the return link contain
 * `https://app.flowop.work/returns/{returnToken}`, where the token is the
 * waybill's `returnToken` — random, unguessable, never printed on the
 * parcel, and unique across every tenant.
 *
 * The tracking number cannot do that job. It is `FO<yy><6 digits>` off a
 * per-company counter and is printed on the box, so it is both guessable and
 * public: anyone who can read a label, or walk a sequence, can name one. It
 * is accepted on the lookup routes for the customer who is typing a number
 * they were given, and those routes are rate-limited accordingly — but they
 * hand back a token, and only the token opens a return.
 */
/**
 * Per-route limits, because these routes are not equally exposed.
 *
 * The tracker is the real client: authenticated user id where there is one,
 * else CF-Connecting-IP, else the left-most X-Forwarded-For hop (see
 * ThrottlerProxyGuard). Behind Cloudflare + nginx the raw socket address is
 * the tunnel's, so without that guard every customer would share one bucket
 * and throttle each other.
 *
 * The limits are not uniform on purpose. A tracking number is `FO<yy><6
 * digits>` allocated from a per-company count, so it is effectively a
 * sequence: an attacker can walk it. A tracking token is 16 random hex-ish
 * characters and cannot be walked at all. Enumeration gets the tight limit;
 * the token gets a looser one, because a customer reloading their return page
 * must not be locked out by their own refresh.
 */
const ENUMERABLE_LOOKUP = { limit: 10, ttl: 60_000 };
const TOKEN_LOOKUP = { limit: 30, ttl: 60_000 };
const WRITE = { limit: 5, ttl: 60_000 };

@ApiTags('Returns Portal (Public)')
@Public()
@Throttle({ default: TOKEN_LOOKUP })
@Controller('returns-portal')
export class ReturnsPortalController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly trackingLinks: LiveTrackingLinkService,
    private readonly billing: BillingService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  /** Said to the customer when the tenant has no returns entitlement. No detail about the parcel. */
  private static readonly RETURNS_UNAVAILABLE_MESSAGE =
    'Returns are not available for this order. Please contact the company that sent it.';

  private static readonly WINDOW_CLOSED_MESSAGE =
    `The ${RETURN_WINDOW_DAYS}-day return window for this order has closed. Please contact the company that sent it.`;

  /** The delivery time is missing from both the proof of delivery and the delivery scans. */
  private static readonly NO_DELIVERY_TIME_MESSAGE =
    'We could not find the delivery time for this order, so the return window cannot be checked. Please contact the company that sent it.';

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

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
   * The durable fix is a globally unique, unguessable token, and it now
   * exists: `return/:returnToken` resolves a `returnToken`, and only
   * that token can open a return. A tracking SMS carries a different token and
   * cannot. This lookup remains for the customer who was given a tracking
   * number rather than a link. It answers without a token (`returnTokenRequired`),
   * so the enumerable route never hands out the capability.
   *
   * A customer whose number collides across companies still gets a 404 here.
   * That is the only safe answer while the tenant is unknown, and it is not a
   * dead end: the link sent with their order carries the token, which is
   * unambiguous by construction.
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
    const matches = await this.platform.waybill.findMany({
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
   * GET /returns-portal/return/:returnToken — the same view, keyed by token.
   *
   * This is where a QR or a link in an SMS lands, and it must be declared
   * BEFORE the `:trackingNumber` route below: Nest matches in declaration
   * order, and a leading `:trackingNumber` would swallow this path and read
   * the token as a number — every return link 404s, silently, and nothing in
   * a unit test that calls the method directly would notice.
   *
   * The token is also the one key here that cannot be enumerated, so it gets
   * the looser class-level limit rather than the enumerable one.
   */
  @Get('return/:returnToken')
  @ApiOperation({ summary: 'Get order info for returns by return token (public — from QR code)' })
  async getOrderForReturnByToken(@Param('returnToken') returnToken: string) {
    const waybill = await this.trackingLinks.resolveReturnToken(returnToken);
    if (!waybill) throw new NotFoundException('Order not found');

    return this.buildReturnContext(waybill.id, waybill.companyId, 'token', returnToken);
  }

  /**
   * GET /returns-portal/:trackingNumber — Get waybill info for return initiation
   */
  @Get(':trackingNumber')
  @Throttle({ default: ENUMERABLE_LOOKUP })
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

    const context = await this.buildReturnContext(
      resolved.waybill.id,
      resolved.waybill.companyId,
      'tracking',
    );
    return context ?? { error: true, message: 'Order not found.' };
  }

  /**
   * Everything the return screen shows, resolved from a waybill the caller is
   * already entitled to — by tracking number above, by token here.
   *
   * WHY IT RE-READS INSIDE THE TENANT
   *
   * Both entry points resolve a waybill with an unscoped read, because a
   * tracking number or a token is the only thing a public caller can offer and
   * neither names a tenant. That read is the lookup; it is not the load. What
   * follows runs inside `withTenant`, so the address, the item and the
   * company branding all come back through RLS rather than on the strength of
   * one row having matched. If the two ever disagree, this returns nothing
   * instead of serving another tenant's customer data.
   */
  private async buildReturnContext(
    waybillId: string,
    companyId: string,
    access: 'token' | 'tracking',
    presentedToken?: string,
  ) {
    // A token is the capability: it authorises a return and unlocks contact details.
    // A tracking number is only a label, printed on the parcel and visible to everyone
    // who handles it. So the tracking path gets no contact details and no token.
    const full = access === 'token';
    // A tenant without the returns entitlement gets no customer return requests on either path.
    // Checked before the tenant read below, so the two never nest a connection.
    if (!(await this.billing.hasFeature(companyId, 'returns'))) {
      return { error: true, message: ReturnsPortalController.RETURNS_UNAVAILABLE_MESSAGE };
    }
    return this.prisma.withTenant(companyId, async (tx) => {
      const waybill = await tx.waybill.findFirst({
        where: { id: waybillId, companyId },
        select: {
          id: true, trackingNumber: true, status: true, returnToken: true,
          recipientName: true, recipientPhone: true, recipientAddress: true,
          senderName: true, senderAddress: true,
          description: true, weight: true, podDeliveredAt: true,
          company: { select: { id: true, name: true, brandName: true, logoUrl: true, primaryColor: true, phone: true } },
        },
      });
      if (!waybill) return null;
      // The token must still be the one that was presented. A rotation between the lookup and this
      // read replaces it; answering would then hand the replacement to a caller who held the revoked one.
      if (full && (!presentedToken || waybill.returnToken !== presentedToken)) {
        throw new NotFoundException('Order not found');
      }

      // Only allow returns on delivered orders
      if (waybill.status !== 'DELIVERED') {
        return {
          error: true,
          message: 'Returns can only be initiated for delivered orders.',
          status: waybill.status,
          trackingNumber: waybill.trackingNumber,
        };
      }
      // The window runs from delivery. The proof-of-delivery time is preferred; when it is missing,
      // the first DELIVERED scan stands in for it. Read inside the tenant, so it is scoped too.
      const deliveredScan = waybill.podDeliveredAt
        ? null
        : await tx.trackingEvent.findFirst({
            where: { waybillId: waybill.id, companyId, event: 'DELIVERED' },
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
          });
      const anchor = deliveryAnchor(waybill.podDeliveredAt, deliveredScan?.createdAt);
      if (!anchor) {
        return {
          error: true,
          message: ReturnsPortalController.NO_DELIVERY_TIME_MESSAGE,
          status: waybill.status,
          trackingNumber: waybill.trackingNumber,
        };
      }
      // Past the window the link still resolves but refuses, so an old link stops working without
      // anyone revoking it.
      if (!isWithinReturnWindow(anchor)) {
        return {
          error: true,
          message: ReturnsPortalController.WINDOW_CLOSED_MESSAGE,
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
      // Only an OPEN return blocks a new request. This is the same rule as the
      // duplicate check in initiateReturn. Matching it matters: a COMPLETED or
      // CANCELLED return used to make this page report "already in progress"
      // while the POST would have accepted a new request.
      const existingReturn = await tx.return.findFirst({
        where: { waybillId: waybill.id, status: { notIn: [...CLOSED_RETURN_STATUSES] } },
        select: { id: true, status: true, createdAt: true },
      });

      return {
        trackingNumber: waybill.trackingNumber,
        recipient: full
          ? { name: waybill.recipientName, phone: waybill.recipientPhone, address: waybill.recipientAddress }
          : { name: waybill.recipientName },
        sender: full ? { name: waybill.senderName, address: waybill.senderAddress } : { name: waybill.senderName },
        item: { description: waybill.description, weight: waybill.weight },
        deliveredAt: waybill.podDeliveredAt,
        company: {
          id: waybill.company.id,
          name: waybill.company.brandName || waybill.company.name,
          logo: waybill.company.logoUrl,
          color: waybill.company.primaryColor || '#3b82f6',
          phone: waybill.company.phone,
        },
        existingReturn: existingReturn
          ? (full
            ? { id: existingReturn.id, status: existingReturn.status, createdAt: existingReturn.createdAt }
            : { status: existingReturn.status, createdAt: existingReturn.createdAt })
          : null,
        canReturn: !existingReturn,
        // What the client sends back to act on this parcel. Only the token path
        // gets it, and it is the token that was just verified against the stored
        // one, so a rotation cannot change what is returned. A tracking-number
        // caller must never receive a token.
        ...(full
          ? { returnToken: presentedToken as string }
          : { returnTokenRequired: true as const }),
      };
    });
  }

  /**
   * POST /returns-portal/initiate — Customer submits a return request
   */
  @Post('initiate')
  @ApiOperation({ summary: 'Customer initiates a return (public — from QR code flow)' })
  @Throttle({ default: WRITE })
  async initiateReturn(@Body() body: {
    returnToken: string;
    reason: string;
    description?: string;
    customerPhone: string;
    customerEmail?: string;
    preferredMethod?: 'PICKUP' | 'DROPOFF';
  }) {
    // The token is the only thing identifying the parcel, and it names its own
    // tenant. This replaced a raw `waybillId` taken straight from the body,
    // which was a cross-tenant write: any caller could name any waybill in any
    // tenant and open a return against it, collect the recipient's name and
    // phone off the response, and leave the real customer with a return they
    // never asked for. No identifier the client can guess is a permission.
    if (typeof body.returnToken !== 'string' || body.returnToken.trim() === '') {
      // 400 rather than 404: the request is malformed, and saying "not found"
      // for a missing field makes a client bug look like a wrong QR code.
      throw new BadRequestException('A return token is required');
    }
    // Validated before any lookup, so a bad body costs no database work and
    // never reaches the insert. See return-request.validation.ts.
    const input = validateReturnRequest(body as unknown as Record<string, unknown>);
    const waybill = await this.trackingLinks.resolveReturnToken(body.returnToken);

    if (!waybill) throw new NotFoundException('Order not found');
    if (waybill.status !== 'DELIVERED') {
      return { error: true, message: 'Returns can only be initiated for delivered orders.' };
    }
    // Refused before any write, so a closed window or a disabled tenant opens nothing.
    if (!(await this.billing.hasFeature(waybill.companyId, 'returns'))) {
      return { error: true, message: ReturnsPortalController.RETURNS_UNAVAILABLE_MESSAGE };
    }
    // The anchor is read before any write. A missing delivery time refuses, and so does a closed window.
    const deliveredScan = waybill.podDeliveredAt
      ? null
      : await this.prisma.withTenant(waybill.companyId, (tx) =>
          tx.trackingEvent.findFirst({
            where: { waybillId: waybill.id, companyId: waybill.companyId, event: 'DELIVERED' },
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
          }),
        );
    const anchor = deliveryAnchor(waybill.podDeliveredAt, deliveredScan?.createdAt);
    if (!anchor) {
      return { error: true, message: ReturnsPortalController.NO_DELIVERY_TIME_MESSAGE };
    }
    if (!isWithinReturnWindow(anchor)) {
      return { error: true, message: ReturnsPortalController.WINDOW_CLOSED_MESSAGE };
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
      // Serialises submissions for one parcel. At the default isolation level, two
      // requests from two devices could both pass the check below before either
      // committed, and both would create an open return. The lock is taken first,
      // so the second request's check runs after the first has committed.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${openReturnLockKey(waybill.id)}))`;
      const existing = await tx.return.findFirst({
        where: { waybillId: waybill.id, status: { notIn: [...CLOSED_RETURN_STATUSES] } },
      });
      if (existing) {
        return {
          error: true as const,
          message: 'A return is already in progress for this order.',
          returnId: existing.id,
        };
      }

      // rmaNumber is required and has no default. It is allocated here, inside the
      // same transaction as the duplicate check and the insert, so the number is
      // unique and the row is never written without one.
      const rmaNumber = await allocateRmaNumber(tx, waybill.companyId, new Date());
      const created = await tx.return.create({
        data: {
          rmaNumber,
          waybillId: waybill.id,
          trackingNumber: waybill.trackingNumber,
          companyId: waybill.companyId,
          reason: input.reason,
          reasonNote: input.description ?? null,
          customerName: waybill.recipientName,
          customerPhone: input.customerPhone,
          customerEmail: input.customerEmail ?? null,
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
    const ret = await this.platform.return.findFirst({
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
  @Throttle({ default: ENUMERABLE_LOOKUP })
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

    // This route used to mint and return the return token, and build the return URL from it.
    // A tracking number is printed on the parcel, so that handed a return-authorising
    // capability to anyone who could read a label. The QR on a printed label and the link
    // sent to the customer are issued by an authenticated staff route instead
    // (POST /dispatch/return-link/:waybillId). This endpoint now confirms the parcel and
    // points the customer to the link they were sent.
    return {
      trackingNumber: waybill.trackingNumber,
      returnLinkRequired: true as const,
      instructions: [
        'Open the return link sent with your order',
        'Select your reason for return',
        'Choose pickup or drop-off',
      ],
    };
  }
}
