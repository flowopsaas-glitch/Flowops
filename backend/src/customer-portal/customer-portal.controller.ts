import { BadRequestException, Controller, Get, Post, Body, Headers, Param, Query, NotFoundException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { PrismaService } from '../prisma/prisma.service';
import { GeocodingService } from '../geocoding/geocoding.service';
import { Public } from '../common/decorators/public.decorator';
import { buildWaybillTrackWhere } from '../common/security/portal-lookup.util';
import { InvoiceAccessService, INVOICE_SESSION_HEADER, invoiceIdsForAddress, sameAddress } from './invoice-access.service';

/**
 * Customer Self-Service Portal — PUBLIC endpoints (no auth).
 * Accessed via a branded link containing the company's portalSubdomain or ID.
 * Clients can: track shipments, view invoices, book pickups.
 */
@ApiTags('Customer Portal')
@Public()
@Controller('portal')
export class CustomerPortalController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly geo: GeocodingService,
    private readonly invoiceAccess: InvoiceAccessService,
  ) {}

  private requireCompanyId(companyId: string): string {
    const trimmed = typeof companyId === 'string' ? companyId.trim() : '';
    if (!trimmed) throw new NotFoundException('Company not found');
    return trimmed;
  }

  /**
   * GET /portal/:companyId/branding
   * Returns public branding info for the portal header.
   */
  @Get(':companyId/branding')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async getBranding(@Param('companyId') companyId: string) {
    const id = this.requireCompanyId(companyId);
    const company = await this.prisma.withTenant(id, (tx) => tx.company.findUnique({
      where: { id },
      select: {
        id: true, name: true, tradingName: true, brandName: true,
        logoUrl: true, primaryColor: true, portalPrimaryColor: true,
        portalBrandName: true, portalLogoUrl: true, phone: true, email: true,
        whatsappNumber: true,
      },
    }));
    if (!company) throw new NotFoundException('Company not found');
    return {
      companyId: company.id,
      name: company.portalBrandName || company.brandName || company.tradingName || company.name,
      logo: company.portalLogoUrl || company.logoUrl,
      color: company.portalPrimaryColor || company.primaryColor || '#3b82f6',
      phone: company.phone,
      email: company.email,
      whatsapp: company.whatsappNumber,
    };
  }

  /**
   * GET /portal/:companyId/track?phone=...&email=...
   * Returns all waybills for a given client (by phone or email match on sender fields).
   */
  @Get(':companyId/track')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async trackShipments(
    @Param('companyId') companyId: string,
    @Query('phone') phone?: string,
    @Query('email') email?: string,
    @Query('tracking') tracking?: string,
  ) {
    const id = this.requireCompanyId(companyId);
    if (!phone && !email && !tracking) {
      return { waybills: [], message: 'Provide phone, email, or tracking number to search.' };
    }

    // Unauthenticated endpoint: the filter is the only thing protecting a
    // tenant's shipment data. buildWaybillTrackWhere returns null when the
    // caller supplied no usable filter (a whitespace-only phone used to
    // normalise to `contains: ''` and match every row in the tenant).
    const where = buildWaybillTrackWhere(id, { phone, email, tracking });
    if (!where) {
      return {
        waybills: [],
        count: 0,
        message: 'Provide a tracking number, a full phone number, or the exact client email.',
      };
    }

    const waybills = await this.prisma.withTenant(id, (tx) =>
      tx.waybill.findMany({
        where,
        // Public response: progress, and the names a sender or recipient already knows.
        // Addresses, weight, contents and COD are NOT returned on a phone or email lookup.
        // DHL's public tier works the same way: sender and recipient names and shipment
        // progress are public; addresses need a second factor (postcode) or a logged-in
        // recipient. Here the second factor is the tokenised link, not this endpoint.
        select: {
          id: true, trackingNumber: true, status: true,
          senderName: true, recipientName: true,
          podDeliveredAt: true, createdAt: true, updatedAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
    );

    return { waybills, count: waybills.length };
  }

  /**
   * POST /portal/:companyId/invoice-access/request-code
   * Mails a one-time code to the address on file for this tenant. The response is
   * the same whether or not the email has invoices.
   */
  @Post(':companyId/invoice-access/request-code')
  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  async requestInvoiceCode(
    @Param('companyId') companyId: string,
    @Body() body: { email?: string },
  ) {
    const id = this.requireCompanyId(companyId);
    return this.invoiceAccess.requestCode(id, body?.email);
  }

  /**
   * POST /portal/:companyId/invoice-access/verify
   * Exchanges a correct code for a 15-minute session token. The token goes back in
   * the x-invoice-session header, never in a URL.
   */
  @Post(':companyId/invoice-access/verify')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async verifyInvoiceCode(
    @Param('companyId') companyId: string,
    @Body() body: { email?: string; code?: string },
  ) {
    const id = this.requireCompanyId(companyId);
    return this.invoiceAccess.verifyCode(id, body?.email, body?.code);
  }

  /**
   * GET /portal/:companyId/invoices
   * Requires a session from invoice-access/verify. An email on its own no longer
   * opens the list: the session is what proves the caller controls that address.
   */
  @Get(':companyId/invoices')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async getInvoices(
    @Param('companyId') companyId: string,
    @Headers(INVOICE_SESSION_HEADER) sessionToken?: string,
  ) {
    const id = this.requireCompanyId(companyId);
    const { email } = await this.invoiceAccess.resolveSession(id, sessionToken);

    const candidates = await this.prisma.withTenant(id, async (tx) => {
      const ids = await invoiceIdsForAddress(tx, id, email);
      if (ids.length === 0) return [];
      return tx.invoice.findMany({
        where: { companyId: id, id: { in: ids } },
        // clientEmail is selected only to confirm the exact match, and is removed below.
        select: {
          id: true, invoiceNumber: true, status: true,
          subtotal: true, tax: true, total: true,
          dueDate: true, paidAt: true, sentAt: true, createdAt: true,
          clientEmail: true,
        },
        orderBy: { createdAt: 'desc' },
      });
    });

    // The SQL match is already exact (lower/trim, not ILIKE). sameAddress() stays as the last check.
    // The client name and email are not echoed back.
    const invoices = candidates
      .filter((inv) => sameAddress(inv.clientEmail, email))
      .slice(0, 30)
      .map(({ clientEmail: _matched, ...rest }) => rest);

    return { invoices, count: invoices.length };
  }

  /**
   * POST /portal/:companyId/book-pickup
   * Client books a new collection/pickup request.
   */
  @Post(':companyId/book-pickup')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async bookPickup(
    @Param('companyId') companyId: string,
    @Body() body: {
      clientName: string;
      clientPhone: string;
      clientEmail?: string;
      pickupAddress: string;
      recipientName: string;
      recipientPhone: string;
      recipientAddress: string;
      notes?: string;
    },
  ) {
    const id = this.requireCompanyId(companyId);
    const clientName = typeof body?.clientName === 'string' ? body.clientName.trim() : '';
    const clientPhone = typeof body?.clientPhone === 'string' ? body.clientPhone.trim() : '';
    const pickupAddress = typeof body?.pickupAddress === 'string' ? body.pickupAddress.trim() : '';
    const recipientName = typeof body?.recipientName === 'string' ? body.recipientName.trim() : '';
    const recipientPhone = typeof body?.recipientPhone === 'string' ? body.recipientPhone.trim() : '';
    const recipientAddress = typeof body?.recipientAddress === 'string' ? body.recipientAddress.trim() : '';
    if (!clientName || !clientPhone || !pickupAddress || !recipientName || !recipientPhone || !recipientAddress) {
      throw new BadRequestException('Client, pickup address, and recipient details are required.');
    }

    // Verify company exists and is active
    const company = await this.prisma.withTenant(id, (tx) => tx.company.findUnique({
      where: { id },
      select: { id: true, isActive: true, country: true },
    }));
    if (!company || company.isActive === false) throw new NotFoundException('Company not found');

    // Geocode pickup address strictly outside DB transaction / withTenant
    let pickupLat: number | undefined;
    let pickupLng: number | undefined;
    const point = await this.geo.geocode(pickupAddress, company.country ?? undefined);
    if (point) { pickupLat = point.lat; pickupLng = point.lng; }

    const trimmedEmail = typeof body?.clientEmail === 'string' ? body.clientEmail.trim() || undefined : undefined;
    const trimmedNotes = typeof body?.notes === 'string' ? body.notes.trim() : '';

    // Create collection inside tenant RLS scope
    const collection = await this.prisma.withTenant(id, (tx) =>
      tx.collection.create({
        data: {
          companyId: id,
          clientName,
          clientPhone,
          clientEmail: trimmedEmail,
          pickupAddress,
          notes: trimmedNotes
            ? `[Portal] ${trimmedNotes}\nRecipient: ${recipientName} (${recipientPhone}) at ${recipientAddress}`
            : `[Portal] Recipient: ${recipientName} (${recipientPhone}) at ${recipientAddress}`,
          pickupLat,
          pickupLng,
        },
      }),
    );

    return {
      success: true,
      collectionId: collection.id,
      message: 'Pickup request submitted. You will be contacted to confirm a collection time.',
    };
  }
}
