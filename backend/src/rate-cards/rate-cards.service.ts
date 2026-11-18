import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { pickAllowed } from '../common/pick-allowed.util';

/** Client-writable RateCard fields (excludes id/companyId/timestamps). */
const RATE_CARD_FIELDS = [
  'name', 'fromZone', 'toZone', 'minWeight', 'maxWeight',
  'basePrice', 'pricePerKg', 'currency', 'isActive',
] as const;

@Injectable()
export class RateCardsService {
  constructor(private prisma: PrismaService) {}

  async findAll(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.rateCard.findMany({ where: { companyId }, orderBy: { name: 'asc' } }),
    );
  }

  async create(companyId: string, dto: any) {
    // Allowlist client input — never let a client set id/companyId/timestamps.
    return this.prisma.withTenant(companyId, (tx) =>
      tx.rateCard.create({
        data: { ...pickAllowed(dto, RATE_CARD_FIELDS), companyId } as any,
      }),
    );
  }

  async update(id: string, companyId: string, dto: any) {
    // Tenant-scoped + allowlisted: only the owning company may edit, and only
    // whitelisted fields (no id/companyId/timestamp tampering).
    // The claim and the read-back share ONE transaction, so the row handed
    // back is the one this request wrote.
    return this.prisma.withTenant(companyId, async (tx) => {
      const res = await tx.rateCard.updateMany({
        where: { id, companyId },
        data: pickAllowed(dto, RATE_CARD_FIELDS),
      });
      if (res.count === 0) throw new NotFoundException('Rate card not found');
      return tx.rateCard.findFirst({ where: { id, companyId } });
    });
  }

  async remove(id: string, companyId: string) {
    const res = await this.prisma.withTenant(companyId, (tx) =>
      tx.rateCard.deleteMany({ where: { id, companyId } }),
    );
    if (res.count === 0) throw new NotFoundException('Rate card not found');
    return { deleted: true };
  }

  async calculate(
    companyId: string,
    dto: { fromZone?: string; toZone?: string; weight: number; contractCode?: string },
  ) {
    // `weight` arrives on an untyped body. Left unvalidated it reached Prisma as
    // `lte: undefined`, which Prisma drops — turning the filter into
    // "every active card" and pricing the job off whichever row came back first.
    const raw: unknown = dto?.weight;
    const weight = Number(typeof raw === 'string' ? raw.trim() : raw);
    const blank = raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '');
    if (blank || !Number.isFinite(weight) || weight < 0) {
      throw new BadRequestException('weight must be a non-negative number');
    }

    const fromZone = dto?.fromZone?.trim().toLowerCase() || undefined;
    const toZone = dto?.toZone?.trim().toLowerCase() || undefined;
    const contractCode = dto?.contractCode?.trim().toLowerCase() || undefined;

    // One context: the ranking below picks a single winner from this set, so
    // the set has to be one consistent read of the rate card table.
    const allWeightMatching = await this.prisma.withTenant(companyId, (tx) =>
      tx.rateCard.findMany({
        where: {
          companyId,
          isActive: true,
          AND: [
            { OR: [{ minWeight: null }, { minWeight: { lte: weight } }] },
            // The upper bound was missing entirely. A 500 kg consignment matched
            // a 0-5 kg parcel card, because only `minWeight <= weight` was
            // checked.
            { OR: [{ maxWeight: null }, { maxWeight: { gte: weight } }] },
          ],
        },
      }),
    );

    // Filter eligible cards by contract code and lane:
    // - A card with non-null fromZone/toZone only applies to that lane (case-insensitive).
    // - A card with null fromZone/toZone acts as a blanket/national tariff.
    // - When contractCode is specified, restrict to cards whose id or name matches.
    const cards = allWeightMatching.filter((c) => {
      if (contractCode) {
        const idHit = String(c.id).toLowerCase() === contractCode;
        const nameHit = String(c.name ?? '').trim().toLowerCase() === contractCode;
        if (!idHit && !nameHit) return false;
      }
      const cardFrom = c.fromZone ? String(c.fromZone).trim().toLowerCase() : null;
      const cardTo = c.toZone ? String(c.toZone).trim().toLowerCase() : null;
      if (cardFrom && cardFrom !== fromZone) return false;
      if (cardTo && cardTo !== toZone) return false;
      return true;
    });

    if (!cards.length) {
      return {
        price: 0,
        rateCardId: null,
        rateCardName: null,
        currency: null,
        message: 'No matching rate card',
      };
    }

    // Ranked rather than `cards[0]`: row order from the database is not a
    // contract. Exact lane match outranks blanket/national cards, then narrowest
    // weight band wins — highest floor, then lowest ceiling — so an
    // overlapping specific card beats a generic catch-all.
    const zoneSpecificity = (c: (typeof cards)[number]) =>
      (c.fromZone ? 1 : 0) + (c.toZone ? 1 : 0);

    const card = [...cards].sort(
      (a, b) =>
        zoneSpecificity(b) - zoneSpecificity(a) ||
        (b.minWeight ?? -Infinity) - (a.minWeight ?? -Infinity) ||
        (a.maxWeight ?? Infinity) - (b.maxWeight ?? Infinity) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    )[0];

    const price = Number((card.basePrice + card.pricePerKg * weight).toFixed(2));
    return {
      price,
      rateCardId: card.id,
      rateCardName: card.name,
      currency: card.currency ?? 'ZAR',
      fromZone: card.fromZone ?? null,
      toZone: card.toZone ?? null,
      breakdown: {
        base: card.basePrice,
        perKg: Number((card.pricePerKg * weight).toFixed(2)),
      },
    };
  }
}
