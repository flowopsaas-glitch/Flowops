import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class QuotesService {
  constructor(private prisma: PrismaService) {}

  async findAll(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.quote.findMany({ where: { companyId }, orderBy: { createdAt: 'desc' }, take: 100 }),
    );
  }

  /**
   * `clientName` accepts `null` as well as `undefined`.
   *
   * `CreateQuoteDto` declares it `@IsOptional() @IsString() clientName?:
   * string | null` — `@IsOptional()` in class-validator skips validation for
   * BOTH `null` and `undefined`, so an explicit `{"clientName": null}` is a
   * valid body the controller will forward. The parameter type used to say
   * `clientName?: string`, which excludes that, and a strictNullChecks pass
   * flagged the call site as TS2345.
   *
   * The runtime was never at risk: the write below is `dto.clientName ?? null`,
   * which maps both absences onto the same nullable column (verified by
   * capturing the `create` payload: `clientName` arrives as `null`, never
   * `undefined`, so Prisma's "undefined means omit" rule cannot change the
   * statement). This is a signature that under-described what it accepts —
   * corrected so the type matches the contract instead of the compiler being
   * silenced at the caller.
   */
  async create(
    companyId: string,
    dto: { fromAddress: string; toAddress: string; weight: number; clientName?: string | null },
  ) {
    // Simple pricing calculation — replace with rate-card lookup in production
    const basePrice = 80;
    const pricePerKg = 15;

    // `weight` arrives on an untyped body (`@Body() body: any`) and went
    // straight into the money maths. Two consequences:
    //   - a negative weight produced a negative quote (-100 kg -> -R1420);
    //   - `price` used `dto.weight || 1` while the breakdown used the bare
    //     `dto.weight`, so a weight of 0 produced { base: 80, perKg: 0,
    //     total: 95 } — a breakdown that does not sum to its own total, shown
    //     to the customer as the explanation of the price.
    // Validate once, then use the one value everywhere.
    // Same rule as rate-cards: a missing/blank weight is absent, not zero.
    // `Number(null)` and `Number('')` are both 0, which would otherwise price
    // an unspecified weight as a free 0 kg shipment.
    const raw: unknown = dto?.weight;
    const weight = Number(typeof raw === 'string' ? raw.trim() : raw);
    const blank = raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '');
    if (blank || !Number.isFinite(weight) || weight < 0) {
      throw new BadRequestException('weight must be a non-negative number');
    }

    const perKg = pricePerKg * weight;
    const price = basePrice + perKg;

    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 48);

    return this.prisma.withTenant(companyId, (tx) =>
      tx.quote.create({
        data: {
          fromAddress: dto.fromAddress,
          toAddress:   dto.toAddress,
          weight,
          clientName:  dto.clientName ?? null,
          price,
          expiresAt,
          companyId,
          breakdown: { base: basePrice, perKg, total: price },
        },
      }),
    );
  }

  async accept(id: string, companyId: string) {
    // Tenant-scoped: only accept a quote belonging to the caller's company.
    //
    // The claim and the read-back share ONE transaction, so what the caller
    // gets back is the row this request wrote. Read on a second connection it
    // can run after another request has moved the quote again and return a
    // state this request did not set.
    return this.prisma.withTenant(companyId, async (tx) => {
      const res = await tx.quote.updateMany({
        where: { id, companyId },
        data: { accepted: true },
      });
      if (res.count === 0) throw new NotFoundException('Quote not found');
      return tx.quote.findFirst({ where: { id, companyId } });
    });
  }

  /**
   * Quote conversion / pipeline analytics. A quote is WON when accepted, LOST
   * when it expired un-accepted, and OPEN (pipeline) while still live. Win rate
   * is measured over decided quotes only (won + lost) so undecided pipeline
   * doesn't dilute it. All values are the quoted price, tenant-scoped.
   */
  async metrics(companyId: string) {
    const now = new Date();
    // ONE context: every figure below is derived from this single set, and
    // win rate is one count over another from the same rows. Sampled across
    // connections a quote expiring mid-read is counted in `total` and in
    // neither `accepted` nor `expired`, so the pipeline stops summing.
    const quotes = await this.prisma.withTenant(companyId, (tx) =>
      tx.quote.findMany({
        where: { companyId },
        select: { price: true, accepted: true, expiresAt: true },
      }),
    );

    let accepted = 0, pending = 0, expired = 0;
    let wonValue = 0, pipelineValue = 0, lostValue = 0, totalValue = 0;

    for (const q of quotes) {
      const price = q.price || 0;
      totalValue += price;
      if (q.accepted) { accepted++; wonValue += price; }
      else if (q.expiresAt && new Date(q.expiresAt) < now) { expired++; lostValue += price; }
      else { pending++; pipelineValue += price; }
    }

    const total = quotes.length;
    const decided = accepted + expired;
    const round = (n: number) => Math.round(n);
    const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

    return {
      total,
      accepted,
      pending,
      expired,
      winRatePct: pct(accepted, decided),       // of decided quotes
      acceptRatePct: pct(accepted, total),       // of all quotes
      wonValue: round(wonValue),
      pipelineValue: round(pipelineValue),
      lostValue: round(lostValue),
      totalValue: round(totalValue),
      avgQuoteValue: total > 0 ? round(totalValue / total) : 0,
      avgWonValue: accepted > 0 ? round(wonValue / accepted) : 0,
      note:
        'Win rate is won quotes over decided quotes (won + expired); open pipeline is excluded. Values are the quoted price.',
    };
  }
}
