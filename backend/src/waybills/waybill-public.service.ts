import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';

/**
 * The three waybill endpoints a member of the public can reach.
 *
 * WHY THIS IS A SEPARATE FILE
 *
 * These are the only waybill operations with no tenant in scope. A customer
 * opens a rating link, or a recipient checks a proof-of-delivery page; there is
 * no session, no JWT and no companyId. The credential is the link itself — an
 * unguessable `ratingToken` — so the row has to be found by that token before
 * any company is known, which is the same shape as a Paystack callback arriving
 * with a reference, or a password reset arriving with a token.
 *
 * That makes them unreachable by the rule the rest of the module follows: a
 * query with no `app.company_id` set returns nothing once RLS is enforced. Left
 * inside waybills.service.ts they were also invisible as exceptions — three
 * unscoped reads hiding in a 1,000-line file that is otherwise fully tenant
 * scoped, so the module could never honestly report 100% coverage.
 *
 * Isolating them here means the platform-scoped surface is small, named and
 * auditable, exactly as src/auth, src/webhooks and src/paystack are treated.
 * Everything else in the waybills module now runs inside a tenant context.
 *
 * WHAT IS STILL SCOPED HERE
 *
 * Only the token lookups are unscoped, because only those have no tenant yet.
 * The moment a row is found, its `companyId` is known and every later query in
 * the request runs through `withTenant` like anywhere else. submitRating does
 * exactly that: it resolves by token, then writes the rating inside the
 * tenant context of the waybill it just found.
 */
@Injectable()
export class WaybillPublicService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  /** Public — returns waybill info for the rating page (no auth needed). */
  async getPublicRating(token: string) {
    // Unscoped by necessity: the token IS the credential, and the company is
    // not known until this row is read.
    const waybill = await this.platform.waybill.findUnique({
      where: { ratingToken: token },
      select: {
        id: true, trackingNumber: true, status: true,
        recipientName: true,
        company: { select: { name: true, logoUrl: true, primaryColor: true, brandName: true } },
      },
    });
    if (!waybill) throw new NotFoundException('Rating link not found or expired');
    return waybill;
  }

  /** Public — submits a delivery rating. */
  async submitRating(token: string, dto: { rating: number; note?: string }) {
    // Resolved by token, for the same reason as above — there is nothing else
    // to look it up by.
    const waybill = await this.platform.waybill.findUnique({ where: { ratingToken: token } });
    if (!waybill) throw new NotFoundException('Rating link not found or expired');
    if (waybill.customerRating) {
      throw new BadRequestException('Rating already submitted');
    }
    if (dto.rating < 1 || dto.rating > 5) {
      throw new BadRequestException('Rating must be between 1 and 5');
    }

    // From here the tenant IS known, so the write is scoped to it like any
    // other. The update is also a compare-and-set on customerRating being
    // empty: a double-submitted form (or a retry) would otherwise stamp the
    // rating twice, and the second stamp would replace the first score the
    // customer actually chose.
    const { count } = await this.prisma.withTenant(waybill.companyId, (tx) =>
      tx.waybill.updateMany({
        where: { id: waybill.id, companyId: waybill.companyId, customerRating: null },
        data: { customerRating: dto.rating, customerRatingNote: dto.note ?? null },
      }));
    if (count === 0) {
      throw new BadRequestException('Rating already submitted');
    }

    return { success: true, message: 'Thank you for your feedback!' };
  }

  /**
   * Public POD view — unauthenticated.
   *
   * It used to return recipient name/address, sender name and POD signature and
   * image URLs for ANY waybill id: a customer PII leak. Without the share token
   * it now returns tracking status only; full detail requires the token.
   *
   * The lookup is by id and carries no tenant, so it is unscoped by necessity —
   * which is precisely why it lives in this file and not in the main service.
   */
  async getPublicView(id: string, token?: string) {
    const waybill = await this.platform.waybill.findFirst({
      where: { id },
      select: {
        id: true, trackingNumber: true, status: true,
        ratingToken: true,
        recipientName: true, recipientAddress: true,
        senderName: true, podDeliveredAt: true,
        podSignatureUrl: true, podImageUrl: true, podRecipient: true,
        company: { select: { name: true, logoUrl: true, primaryColor: true } },
      },
    });
    if (!waybill) throw new NotFoundException('Waybill not found');

    const { ratingToken, ...rest } = waybill;
    if (token && ratingToken && token === ratingToken) return rest;

    return {
      id: rest.id,
      trackingNumber: rest.trackingNumber,
      status: rest.status,
      podDeliveredAt: rest.podDeliveredAt,
      company: rest.company,
      restricted: true,
      message: 'Proof of delivery detail requires the share token from your delivery link.',
    };
  }
}
