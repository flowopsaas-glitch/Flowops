import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Carrier & Procurement (buy-side): the shipping lines, airlines, road carriers
 * and broker/vendor partners a forwarder books space with, plus their negotiated
 * buy-rates. Distinct from the sell-side RateCard. Everything is strictly scoped
 * to the caller's companyId.
 */
@Injectable()
export class CarriersService {
  constructor(private readonly prisma: PrismaService) {}

  list(companyId: string, query?: { type?: string; active?: string; q?: string }) {
    const where: any = { companyId };
    if (query?.type) where.type = query.type;
    if (query?.active === 'true') where.isActive = true;
    if (query?.active === 'false') where.isActive = false;
    if (query?.q) {
      where.OR = [
        { name: { contains: query.q, mode: 'insensitive' } },
        { code: { contains: query.q, mode: 'insensitive' } },
      ];
    }
    return this.prisma.withTenant(companyId, (tx) =>
      tx.carrier.findMany({
        where,
        include: { rates: { orderBy: { createdAt: 'desc' } } },
        orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
        take: 500,
      }),
    );
  }

  async get(companyId: string, id: string) {
    const carrier = await this.prisma.withTenant(companyId, (tx) =>
      tx.carrier.findFirst({
        where: { id, companyId },
        include: { rates: { orderBy: { createdAt: 'desc' } } },
      }),
    );
    if (!carrier) throw new NotFoundException('Carrier not found');
    return carrier;
  }

  create(companyId: string, dto: any) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.carrier.create({
        data: {
          companyId,
          name: dto.name,
          type: dto.type ?? 'OTHER',
          code: dto.code ?? null,
          contactName: dto.contactName ?? null,
          contactEmail: dto.contactEmail ?? null,
          contactPhone: dto.contactPhone ?? null,
          accountNumber: dto.accountNumber ?? null,
          notes: dto.notes ?? null,
          isActive: dto.isActive ?? true,
        },
      }),
    );
  }

  async update(companyId: string, id: string, dto: any) {
    // Ownership proof and write in ONE transaction. get() used to open and
    // close one, then this opened a second for the write.
    const { id: _omit, companyId: _omit2, rates: _omit3, ...data } = dto ?? {};
    return this.prisma.withTenant(companyId, async (tx) => {
      const owned = await tx.carrier.findFirst({
        where: { id, companyId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Carrier not found');
      return tx.carrier.update({ where: { id }, data });
    });
  }

  async remove(companyId: string, id: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      const owned = await tx.carrier.findFirst({
        where: { id, companyId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Carrier not found');
      await tx.carrier.delete({ where: { id } });
      return { deleted: true };
    });
  }

  // ── Buy-rate contracts ──────────────────────────────────────────────────

  /**
   * A buy rate, checked before it is stored.
   *
   * `Number(dto.buyRate ?? 0)` accepted whatever JavaScript would coerce.
   * Number('abc') is NaN, which landed in a Float column — a contract rate
   * that silently is not a number, and NaN then poisons every average,
   * comparison and sort it touches in the lane explorer. Number('') is 0,
   * which is worse in a way that looks harmless: an empty field on a form
   * became a free lane rather than a complaint.
   *
   * A genuine 0 is still allowed — a negotiated free leg is a real thing.
   */
  private toRate(value: unknown): number {
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value < 0) {
        throw new BadRequestException('Buy rate must be a positive number');
      }
      return value;
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed || !/^\d+(\.\d+)?$/.test(trimmed)) {
        throw new BadRequestException('Buy rate must be a positive number');
      }
      const n = Number(trimmed);
      if (!Number.isFinite(n)) throw new BadRequestException('Buy rate must be a positive number');
      return n;
    }
    throw new BadRequestException('Buy rate must be a positive number');
  }

  async addRate(companyId: string, carrierId: string, dto: any) {
    return this.prisma.withTenant(companyId, async (tx) => {
      // tenant-scope guard, now in the same transaction as the write
      const owned = await tx.carrier.findFirst({
        where: { id: carrierId, companyId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Carrier not found');
      return tx.carrierRate.create({
        data: {
          carrierId,
          companyId,
          lane: dto.lane ?? null,
          mode: dto.mode ?? null,
          containerType: dto.containerType ?? null,
          buyRate: this.toRate(dto.buyRate ?? 0),
          currency: dto.currency ?? 'USD',
          validFrom: dto.validFrom ? new Date(dto.validFrom) : null,
          validTo: dto.validTo ? new Date(dto.validTo) : null,
        },
      });
    });
  }

  async removeRate(companyId: string, carrierId: string, rateId: string) {
    // One transaction: prove the carrier is ours and the rate is attached to
    // it, then delete — rather than proving it on one connection and deleting
    // on another.
    return this.prisma.withTenant(companyId, async (tx) => {
      const owned = await tx.carrier.findFirst({
        where: { id: carrierId, companyId },
        select: { id: true },
      });
      if (!owned) throw new NotFoundException('Carrier not found');
      const rate = await tx.carrierRate.findFirst({
        where: { id: rateId, carrierId, companyId },
        select: { id: true },
      });
      if (!rate) throw new NotFoundException('Rate not found');
      await tx.carrierRate.delete({ where: { id: rateId } });
      return { deleted: true };
    });
  }

  async metrics(companyId: string) {
    // ONE context, and here it is arithmetic that depends on it: `active` is a
    // filtered subset of `total`. Read across two connections a carrier
    // toggling between the two can be counted in `total` but not in `active`,
    // so the pair stops being consistent. `rates` is independent, but it is in
    // the same context so the three describe one moment.
    const [total, active, rates] = await this.prisma.withTenant(companyId, (tx) =>
      Promise.all([
        tx.carrier.count({ where: { companyId } }),
        tx.carrier.count({ where: { companyId, isActive: true } }),
        tx.carrierRate.count({ where: { companyId } }),
      ]),
    );
    return { total, active, rates };
  }

  /** Normalise a lane string so "CNSHA → ZADUR", "cnsha->zadur" group together. */
  private normaliseLane(lane?: string | null): string {
    if (!lane) return '';
    return lane
      .toUpperCase()
      .replace(/[-=]+>|→|➔|»|>/g, '→') // unify any arrow form
      .replace(/\s+/g, ' ')
      .replace(/\s*→\s*/g, ' → ')
      .trim();
  }

  /**
   * Lane Rate Explorer — buy-side benchmarking.
   *
   * Groups every captured buy-rate by lane + container type + currency (never
   * across currencies — that would be a false comparison) and surfaces, per
   * lane, the cheapest carrier, the spread, the average, how many carriers quote
   * it, and the saving available vs the most expensive option. This is the
   * "where am I leaving money on the table?" view a procurement desk lives in.
   */
  async laneAnalysis(companyId: string) {
    const rates = await this.prisma.withTenant(companyId, (tx) =>
      tx.carrierRate.findMany({
        where: { companyId, lane: { not: null } },
        include: { carrier: { select: { id: true, name: true, type: true, isActive: true } } },
      }),
    );

    type Row = {
      lane: string; containerType: string | null; mode: string | null; currency: string;
      quotes: { carrierId: string; carrierName: string; buyRate: number; rateId: string; active: boolean }[];
    };
    const groups = new Map<string, Row>();

    for (const r of rates) {
      const lane = this.normaliseLane(r.lane);
      if (!lane) continue;
      const ct = (r.containerType || '').toUpperCase().trim() || null;
      const currency = (r.currency || 'USD').toUpperCase();
      const key = `${lane}|${ct ?? ''}|${currency}`;
      if (!groups.has(key)) {
        groups.set(key, { lane, containerType: ct, mode: r.mode ?? null, currency, quotes: [] });
      }
      groups.get(key)!.quotes.push({
        carrierId: r.carrierId,
        carrierName: r.carrier?.name ?? 'Unknown carrier',
        buyRate: r.buyRate,
        rateId: r.id,
        active: r.carrier?.isActive ?? true,
      });
    }

    const lanes = [...groups.values()].map((g) => {
      const sorted = [...g.quotes].sort((a, b) => a.buyRate - b.buyRate);
      const best = sorted[0];
      const worst = sorted[sorted.length - 1];
      const distinctCarriers = new Set(g.quotes.map((q) => q.carrierId)).size;
      const sum = g.quotes.reduce((s, q) => s + q.buyRate, 0);
      const avg = g.quotes.length ? sum / g.quotes.length : 0;
      const savings = +(worst.buyRate - best.buyRate).toFixed(2);
      const savingsPct = worst.buyRate > 0 ? +((savings / worst.buyRate) * 100).toFixed(1) : 0;
      return {
        lane: g.lane,
        containerType: g.containerType,
        mode: g.mode,
        currency: g.currency,
        carrierCount: distinctCarriers,
        quoteCount: g.quotes.length,
        best: { carrierId: best.carrierId, carrierName: best.carrierName, buyRate: +best.buyRate.toFixed(2), active: best.active },
        worstRate: +worst.buyRate.toFixed(2),
        avgRate: +avg.toFixed(2),
        savings,
        savingsPct,
        quotes: sorted.map((q) => ({ ...q, buyRate: +q.buyRate.toFixed(2) })),
      };
    });

    // Most actionable first: lanes with real competition + biggest savings.
    lanes.sort((a, b) => (b.carrierCount - a.carrierCount) || (b.savings - a.savings));

    const competitive = lanes.filter((l) => l.carrierCount > 1);
    const soleSource = lanes.filter((l) => l.carrierCount === 1);
    const totalSavings = competitive.reduce(
      (acc, l) => {
        acc[l.currency] = +((acc[l.currency] ?? 0) + l.savings).toFixed(2);
        return acc;
      },
      {} as Record<string, number>,
    );

    return {
      lanes,
      summary: {
        lanes: lanes.length,
        competitiveLanes: competitive.length,
        soleSourceLanes: soleSource.length,
        totalSavings, // per-currency map; never summed across currencies
      },
      note:
        'Buy-rates are grouped by lane, container type and currency — comparisons are never made across currencies. "Saving available" is the gap between the cheapest and most expensive quote you captured for the same lane.',
    };
  }
}
