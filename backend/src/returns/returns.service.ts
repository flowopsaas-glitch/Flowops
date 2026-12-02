import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, ReturnStatus } from '@prisma/client';
import { claimTransition } from '../common/state-transition';
import { Money } from '../common/money.util';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateReturnDto } from './dto/create-return.dto';
import { UpdateReturnDto, ReturnTransitionDto } from './dto/update-return.dto';

const INCLUDE = {
  items: true,
  assignedDriver: { select: { id: true, name: true, phone: true, status: true } },
  waybill: {
    select: {
      id: true, trackingNumber: true, recipientName: true,
      codAmount: true, totalAmount: true, status: true,
    },
  },
} as const;

/**
 * Non-negative, finite money to 2 decimals - or undefined.
 *
 * Clamped because this guards values that come out of the database (a waybill's
 * codAmount/totalAmount), where a historic bad row could still be negative, and
 * a refund is a summand of `openRefundExposure`: a negative one hides liability.
 *
 * Rounded via `Money.round`, NOT `Math.round`. `Math.round` takes a number of
 * rands and returns a whole rand, so it turns R1,499.99 into R1,500 and R100.49
 * into R100 - silently destroying cents on every refund. `Money.round` works in
 * integer cents and is the platform's one correct implementation. The
 * `Math.round` calls elsewhere in this file (`refundValue`, `openRefundExposure`)
 * are display-level roundings of an aggregate and are a separate question.
 *
 * Module scope because BOTH `create` and `transition` write caller money; the
 * original local copy guarded only `create`, leaving the resolve path - the one
 * that actually completes a refund - unclamped.
 */
const nonNegMoney = (v: number | null | undefined): number | undefined =>
  v == null || !Number.isFinite(v) ? undefined : Money.round(Math.max(0, v));

@Injectable()
export class ReturnsService {
  constructor(
    private prisma: PrismaService,
    private notifications: NotificationsService,
  ) {}

  // ── Reads ─────────────────────────────────────────────────────────────

  async findAll(companyId: string, query: any = {}) {
    const where: any = { companyId };
    if (query.status) where.status = query.status;
    if (query.reason) where.reason = query.reason;
    if (query.resolution) where.resolution = query.resolution;
    if (query.driverId) where.assignedDriverId = query.driverId;
    if (query.search) {
      const s = String(query.search);
      where.OR = [
        { rmaNumber: { contains: s, mode: 'insensitive' } },
        { trackingNumber: { contains: s, mode: 'insensitive' } },
        { customerName: { contains: s, mode: 'insensitive' } },
        { customerPhone: { contains: s, mode: 'insensitive' } },
        { customerEmail: { contains: s, mode: 'insensitive' } },
      ];
    }
    return this.prisma.withTenant(companyId, (tx) =>
      tx.return.findMany({
        where,
        include: INCLUDE,
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    );
  }

  async findOne(id: string, companyId: string) {
    const r = await this.prisma.withTenant(companyId, (tx) =>
      tx.return.findFirst({
        where: { id, companyId },
        include: INCLUDE,
      }),
    );
    if (!r) throw new NotFoundException('Return not found');
    return r;
  }

  /**
   * Dashboard headline numbers for the Returns page.
   *
   * All four reads share ONE tenant context, which is about arithmetic rather
   * than tidiness: every figure below is derived from more than one of them.
   * `total` is the sum of the status buckets while `completed` is one of those
   * same buckets, and `refundsPaid` is a separate aggregate over COMPLETED
   * rows. Read in independent connections, a return finishing between the
   * groupBy and the aggregate lands in one figure and not the other, so the
   * page shows a `completed` count and a refund total that describe different
   * instants — and `refundsPaid` can exceed what `completed` implies. One
   * context makes them a single consistent snapshot.
   *
   * The cost is real and is the reason this is a choice rather than a rule:
   * the four queue on one connection instead of running across four. They are
   * four cheap indexed aggregates over one tenant's returns, so paying for
   * consistency with a little latency is the right trade here — the same call
   * email-hub's stats panel makes. A dashboard over a heavy table would want
   * the opposite.
   */
  async stats(companyId: string) {
    const [byStatus, byResolution, refundAgg, monthCount] = await this.prisma.withTenant(
      companyId,
      (tx) =>
        Promise.all([
          tx.return.groupBy({
            by: ['status'],
            where: { companyId },
            _count: { _all: true },
          }),
          tx.return.groupBy({
            by: ['resolution'],
            where: { companyId },
            _count: { _all: true },
          }),
          tx.return.aggregate({
            where: { companyId, status: ReturnStatus.COMPLETED },
            _sum: { refundAmount: true, restockFee: true },
          }),
          tx.return.count({
            where: {
              companyId,
              createdAt: { gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1) },
            },
          }),
        ]),
    );

    const statusCounts: Record<string, number> = {};
    for (const row of byStatus) statusCounts[row.status] = row._count._all;

    const resolutionCounts: Record<string, number> = {};
    for (const row of byResolution) resolutionCounts[row.resolution] = row._count._all;

    const total = byStatus.reduce((acc, r) => acc + r._count._all, 0);
    const open =
      (statusCounts.REQUESTED ?? 0) +
      (statusCounts.APPROVED ?? 0) +
      (statusCounts.SCHEDULED ?? 0) +
      (statusCounts.IN_TRANSIT ?? 0) +
      (statusCounts.RECEIVED ?? 0) +
      (statusCounts.INSPECTING ?? 0);

    return {
      total,
      open,
      thisMonth: monthCount,
      pendingApproval: statusCounts.REQUESTED ?? 0,
      awaitingCollection: (statusCounts.APPROVED ?? 0) + (statusCounts.SCHEDULED ?? 0),
      inInspection: statusCounts.INSPECTING ?? 0,
      completed: statusCounts.COMPLETED ?? 0,
      statusCounts,
      resolutionCounts,
      refundsPaid: refundAgg._sum.refundAmount ?? 0,
      restockFeesCollected: refundAgg._sum.restockFee ?? 0,
    };
  }

  /**
   * Returns intelligence — the "why are things coming back, how long does it
   * take, and how much do we recover?" view that the headline stats don't show.
   * - reasonMix: returns grouped by reason (the lever to actually reduce returns)
   * - avgCycleDays: request → completion turnaround
   * - restockRatePct: share of completed returns put back into sellable stock
   * - openRefundExposure: refund liability still owed on in-flight returns
   * All tenant-scoped, read-only.
   */
  async insights(companyId: string) {
    // One tenant context for the same reason as `stats`: the three reads are
    // combined into ratios, so they have to describe the same instant.
    // `restockRatePct` divides restocked rows by `completed.length`;
    // `reasonTotal` is the denominator of every `pct` in the mix; and
    // `openRefundExposure` is the complement of `completed` — the refund still
    // owed on everything not finished. A return completing between two
    // connections is counted as completed by one read and still open by
    // another, so it is charged to BOTH the restock rate and the open
    // exposure, and the two headings disagree about the same row.
    //
    // Same cost as `stats`, accepted for the same reason: the three serialise
    // on one connection rather than running in parallel. `completed` is the
    // one to watch — it selects every completed return in the tenant to
    // average cycle times in JS. On a tenant with a long returns history that
    // is a wide read, and doing it inside a transaction holds the connection
    // for its duration. Acceptable at the current shape of the data; if it
    // grows, the fix is to compute the averages in SQL, not to split the
    // context and reintroduce the inconsistency.
    const [byReason, completed, openAgg] = await this.prisma.withTenant(companyId, (tx) =>
      Promise.all([
        tx.return.groupBy({
          by: ['reason'],
          where: { companyId },
          _count: { _all: true },
          _sum: { refundAmount: true },
        }),
        tx.return.findMany({
          where: { companyId, status: ReturnStatus.COMPLETED },
          select: { createdAt: true, resolvedAt: true, receivedAt: true, restocked: true },
        }),
        tx.return.aggregate({
          where: {
            companyId,
            status: {
              notIn: [ReturnStatus.COMPLETED, ReturnStatus.CANCELLED, ReturnStatus.REJECTED],
            },
          },
          _sum: { refundAmount: true },
          _count: { _all: true },
        }),
      ]),
    );

    const reasonTotal = byReason.reduce((s, r) => s + r._count._all, 0);
    const reasonMix = byReason
      .map((r) => ({
        reason: r.reason,
        count: r._count._all,
        pct: reasonTotal ? Math.round((r._count._all / reasonTotal) * 1000) / 10 : 0,
        refundValue: Math.round(r._sum.refundAmount ?? 0),
      }))
      .sort((a, b) => b.count - a.count);

    const DAY = 86_400_000;
    let cycleSum = 0, cycleCount = 0;
    let inspectSum = 0, inspectCount = 0;
    let restocked = 0;
    for (const r of completed) {
      if (r.resolvedAt) {
        cycleSum += (new Date(r.resolvedAt).getTime() - new Date(r.createdAt).getTime()) / DAY;
        cycleCount += 1;
        if (r.receivedAt) {
          inspectSum += (new Date(r.resolvedAt).getTime() - new Date(r.receivedAt).getTime()) / DAY;
          inspectCount += 1;
        }
      }
      if (r.restocked) restocked += 1;
    }

    const round1 = (n: number) => Math.round(n * 10) / 10;

    return {
      reasonMix,
      reasonTotal,
      topReason: reasonMix[0]?.reason ?? null,
      avgCycleDays: cycleCount ? round1(cycleSum / cycleCount) : null,
      avgInspectToResolveDays: inspectCount ? round1(inspectSum / inspectCount) : null,
      completedCount: completed.length,
      restockRatePct: completed.length ? Math.round((restocked / completed.length) * 1000) / 10 : 0,
      restockedCount: restocked,
      openRefundExposure: Math.round(openAgg._sum.refundAmount ?? 0),
      openCount: openAgg._count._all,
      note:
        'Reason mix spans all returns; cycle time and restock rate are measured over completed returns; open refund exposure is the refund still owed on in-flight returns.',
    };
  }

  // ── Writes ────────────────────────────────────────────────────────────

  async create(companyId: string, dto: CreateReturnDto) {
    // Resolve the linked waybill (by id or tracking number) so we can carry
    // its tracking number + suggest a COD refund. Best-effort, never blocks.
    //
    // Everything happens in ONE transaction: the waybill lookup, the RMA
    // allocation and the insert. The RMA lock only means something if the row
    // that consumes the number is written inside the same transaction.
    return this.prisma.withTenant(companyId, async (tx) => {
      let waybillId = dto.waybillId ?? null;
      let trackingNumber = dto.trackingNumber ?? null;
      // Non-negative on BOTH paths. The DTO bound covers what the caller sends;
      // the waybill fallback below reads codAmount/totalAmount straight out of
      // the database, where a historic bad row could still be negative. A refund
      // is a summand of openRefundExposure, so a negative one hides liability.
      let suggestedRefund = nonNegMoney(dto.refundAmount);

      if (!waybillId && trackingNumber) {
        const wb = await tx.waybill.findFirst({
          where: { companyId, trackingNumber },
          select: { id: true, codAmount: true, totalAmount: true },
        });
        if (wb) {
          waybillId = wb.id;
          if (suggestedRefund == null) suggestedRefund = nonNegMoney(wb.codAmount ?? wb.totalAmount);
        }
      } else if (waybillId) {
        const wb = await tx.waybill.findFirst({
          where: { id: waybillId, companyId },
          select: { trackingNumber: true, codAmount: true, totalAmount: true },
        });
        if (!wb) throw new BadRequestException('Linked waybill not found for this company');
        trackingNumber = wb.trackingNumber;
        if (suggestedRefund == null) suggestedRefund = nonNegMoney(wb.codAmount ?? wb.totalAmount);
      }

      const rmaNumber = await this.allocateRmaNumber(tx, companyId, new Date());

      return tx.return.create({
        data: {
          rmaNumber,
          companyId,
          waybillId,
          trackingNumber,
          customerName: dto.customerName,
          customerPhone: dto.customerPhone,
          customerEmail: dto.customerEmail,
          pickupAddress: dto.pickupAddress,
          reason: dto.reason ?? 'OTHER',
          reasonNote: dto.reasonNote,
          status: dto.status ?? 'REQUESTED',
          resolution: dto.resolution ?? 'PENDING',
          refundAmount: suggestedRefund,
          restockFee: dto.restockFee,
          items: dto.items?.length
            ? {
                create: dto.items.map((it) => ({
                  description: it.description,
                  sku: it.sku,
                  quantity: it.quantity ?? 1,
                  unitValue: it.unitValue,
                  condition: it.condition,
                })),
              }
            : undefined,
        },
        include: INCLUDE,
      });
    });
  }

  /**
   * Edit the descriptive fields of a return. NOT its status.
   *
   * This used to spread `...dto`, and UpdateReturnDto declares
   * `status?: ReturnStatus` — so a PATCH could jump REQUESTED straight to
   * COMPLETED, skipping approval, collection and inspection, and attach a refund
   * to a return nobody had agreed to. The lifecycle in transition() was
   * therefore advisory: real only for callers who chose to use it.
   */
  async update(id: string, companyId: string, dto: UpdateReturnDto) {
    await this.findOne(id, companyId);
    const { status, resolution, ...editable } = dto as any;
    if (status !== undefined || resolution !== undefined) {
      throw new BadRequestException(
        'A return’s status and resolution are changed through the transition endpoint, ' +
          'so the lifecycle and its timestamps stay consistent. Use POST /returns/:id/transition.',
      );
    }
    return this.prisma.withTenant(companyId, (tx) =>
      tx.return.update({
        where: { id },
        data: {
          ...editable,
          scheduledAt: (editable as any).scheduledAt
            ? new Date((editable as any).scheduledAt)
            : undefined,
        },
        include: INCLUDE,
      }),
    );
  }

  /**
   * Drive the RMA through its lifecycle. Each action applies the right status
   * + side-effect timestamps so the UI/timeline stays consistent.
   */
  async transition(
    id: string,
    companyId: string,
    action: string,
    body: ReturnTransitionDto,
    userId?: string,
  ) {
    const current = await this.findOne(id, companyId);
    const data: any = {};
    // The statuses this action is legal from. Kept alongside `data` because the
    // write below has to claim on it, not just the check above.
    let allowed: ReturnStatus[] = [];

    switch (action) {
      case 'approve':
        allowed = ['REQUESTED'];
        data.status = 'APPROVED';
        data.approvedById = userId ?? null;
        data.approvedAt = new Date();
        break;
      case 'reject':
        allowed = ['REQUESTED', 'APPROVED'];
        data.status = 'REJECTED';
        data.resolution = 'PENDING';
        if (body.note) data.inspectionNotes = body.note;
        data.resolvedAt = new Date();
        break;
      case 'schedule':
        allowed = ['APPROVED', 'REQUESTED', 'SCHEDULED'];
        data.status = 'SCHEDULED';
        if (body.assignedDriverId) data.assignedDriverId = body.assignedDriverId;
        data.scheduledAt = body.scheduledAt ? new Date(body.scheduledAt) : new Date();
        break;
      case 'collect':
        allowed = ['SCHEDULED', 'APPROVED'];
        data.status = 'IN_TRANSIT';
        data.collectedAt = new Date();
        break;
      case 'receive':
        allowed = ['IN_TRANSIT', 'SCHEDULED'];
        data.status = 'RECEIVED';
        data.receivedAt = new Date();
        break;
      case 'inspect':
        allowed = ['RECEIVED', 'IN_TRANSIT'];
        data.status = 'INSPECTING';
        if (body.condition) data.condition = body.condition;
        if (body.note) data.inspectionNotes = body.note;
        break;
      // Braced block: `no-case-declarations` rejects lexical declarations in a
      // bare case, and the clamp below needs two of them.
      case 'resolve': {
        allowed = ['INSPECTING', 'RECEIVED'];
        if (!body.resolution || body.resolution === 'PENDING') {
          throw new BadRequestException('A concrete resolution is required to complete a return');
        }
        data.status = 'COMPLETED';
        data.resolution = body.resolution;
        data.resolvedAt = new Date();
        // Clamped here for the same reason `create` clamps: a refund is a summand
        // of openRefundExposure, so a negative one hides liability. The DTO bound
        // covers what a caller sends; this covers the path as a whole.
        const refund = nonNegMoney(body.refundAmount);
        const restock = nonNegMoney(body.restockFee);
        if (refund != null) data.refundAmount = refund;
        if (restock != null) data.restockFee = restock;
        if (body.condition) data.condition = body.condition;
        if (body.restocked != null) data.restocked = body.restocked;
        else if (body.resolution === 'RESTOCK') data.restocked = true;
        break;
      }
      case 'cancel':
        allowed = [
          'REQUESTED', 'APPROVED', 'SCHEDULED', 'IN_TRANSIT', 'RECEIVED', 'INSPECTING',
        ];
        if (['COMPLETED', 'CANCELLED'].includes(current.status)) {
          throw new BadRequestException(`Cannot cancel a return that is already ${current.status}`);
        }
        data.status = 'CANCELLED';
        if (body.note) data.inspectionNotes = body.note;
        break;
      default:
        throw new BadRequestException(`Unknown return action: ${action}`);
    }

    // Two guards, deliberately. assertFrom gives the caller a readable 400 for
    // an illegal action. The claim is what actually holds under concurrency: it
    // puts the expected statuses in the WHERE so the database decides, because
    // two staff approving at once both read the same committed row and both
    // passed the check above.
    this.assertFrom(current.status, allowed, action);

    // The claim AND the read-back share one transaction, so what we return is
    // the row this request just wrote. Read separately, the follow-up query
    // can run after another request has moved the return on again, and the
    // caller is handed a status it did not set — then emails the customer
    // about it. The claim is what makes the transition safe; sharing the
    // transaction is what makes the answer honest.
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      await claimTransition(
        () =>
          tx.return.updateMany({
            where: { id, companyId, status: { in: allowed } },
            data,
          }),
        `Return was ${action}d by someone else.`,
      );

      return tx.return.findFirst({ where: { id, companyId }, include: INCLUDE });
    });

    // ── Close the loop ───────────────────────────────────────────────────
    // Surface the transition to staff (notification bell) and email the
    // customer a branded update. Best-effort — never blocks the transition.
    void this.notifications.notifyReturnStatus({
      companyId,
      rmaNumber: updated.rmaNumber,
      trackingNumber: updated.trackingNumber,
      customerName: updated.customerName,
      customerEmail: updated.customerEmail,
      status: updated.status,
      resolution: updated.resolution,
      refundAmount: updated.refundAmount,
    });

    return updated;
  }

  /**
   * Delete a return that never went anywhere.
   *
   * A COMPLETED return is the record that a refund was agreed, carrying the
   * refund amount and any restock fee. Deleting it removes the only evidence
   * that money moved, so it is refused — cancel the return instead, which keeps
   * the audit trail.
   */
  async remove(id: string, companyId: string) {
    const existing = await this.findOne(id, companyId);
    if (existing.status === 'COMPLETED') {
      throw new BadRequestException(
        'A completed return records an agreed refund and cannot be deleted. Cancel it instead.',
      );
    }
    await this.prisma.withTenant(companyId, (tx) => tx.return.delete({ where: { id } }));
    return { deleted: true };
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  private assertFrom(current: ReturnStatus, allowed: ReturnStatus[] | string[], action: string) {
    if (!(allowed as string[]).includes(current)) {
      throw new BadRequestException(
        `Cannot ${action} a return in status ${current}. Allowed from: ${allowed.join(', ')}`,
      );
    }
  }

  /**
   * RMA-YYMM-#### sequential per company per calendar month.
   *
   * Counting rows and adding one is not allocation: two returns created together
   * read the same count and are handed the same number. The count and the insert
   * now share one transaction holding a transaction-scoped advisory lock keyed
   * on company and month, so concurrent callers queue instead of colliding.
   *
   * Taking the lock in its own transaction would release it before the row that
   * consumed the number is written, which fixes nothing. See courier-management,
   * where that exact mistake was made first.
   */
  private async allocateRmaNumber(
    tx: Prisma.TransactionClient,
    companyId: string,
    now: Date,
  ): Promise<string> {
    const yy = String(now.getFullYear()).slice(-2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rma:${companyId}:${yy}${mm}`}))`;
    const seq = await tx.return.count({
      where: { companyId, createdAt: { gte: monthStart } },
    });
    return `RMA-${yy}${mm}-${String(seq + 1).padStart(4, '0')}`;
  }
}
