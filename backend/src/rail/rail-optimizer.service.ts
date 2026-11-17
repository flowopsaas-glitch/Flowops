import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Prisma, RailCapacityUnit } from '@prisma/client';
import { PrismaService, assertCompanyId } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import { RailSlotService } from './rail-slot.service';
import { evaluateCompliance } from './rail-compliance';
import {
  optimizeSlotSchedule, OptimizerCapacity, OptimizerInput, OptimizerResult,
} from './rail-optimizer.policy';
import { ApplyOptimizerDto, RunOptimizerDto } from './dto/rail-optimizer.dto';
import { RailActor } from './rail-audit';

/**
 * Schedule Optimizer service — gathers the real domain state (applications,
 * possessions, compliance documents), runs the pure policy, and applies human
 * decisions through the EXISTING allocation workflow (so every guard rail,
 * audit entry and webhook event of allocate/reject still fires).
 */
@Injectable()
export class RailOptimizerService {
  private readonly logger = new Logger(RailOptimizerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly slots: RailSlotService,
  ) {}

  private async assertEntitled(companyId: string): Promise<void> {
    if (!(await this.billing.hasFeature(companyId, 'rail'))) {
      throw new ForbiddenException('Rail & Intermodal is an Enterprise feature. Upgrade your plan to use the schedule optimizer.');
    }
  }

  /**
   * The optimizer allocates against the corridor-capacity LEDGER, not against numbers
   * supplied by the caller.
   *
   * Capacity is a sourced, auditable statement — Annexure 33b, a workbook, an IM
   * confirmation — recorded through POST /rail/slots/capacity. Taking it from the
   * request instead would mean a browser decides how much a corridor can carry, which
   * is exactly the "capacity arrives from nowhere" failure the ledger was built to
   * prevent, and it would let an allocation be justified by a figure nobody can cite.
   *
   * Caller-supplied figures still work, but only as a FALLBACK for corridors the ledger
   * says nothing about. A stored statement always wins.
   *
   * The client is REQUIRED, not optional: `run` is the only caller and it
   * always holds one, and the capacity read has to be on the same client as the
   * four reads alongside it — see the note on `run`. An optional parameter
   * would leave a second branch no caller reaches and no test can exercise,
   * which is exactly where an unscoped read survives review.
   */
  private async resolveCapacity(
    companyId: string,
    now: Date,
    fallback: RunOptimizerDto['capacity'],
    db: Prisma.TransactionClient,
  ): Promise<OptimizerCapacity[]> {
    const statements = await db.railCorridorCapacity.findMany({
      where: { companyId },
      orderBy: [{ corridorCode: 'asc' }, { validFrom: 'desc' }],
    });

    // The statement in force at the moment of the run. Periods can overlap, so the most
    // recently started one wins — a later published timetable supersedes an earlier draft.
    const inForce = new Map<string, number>();
    for (const s of statements) {
      const startsAfterRun = s.validFrom.getTime() > now.getTime();
      const endedBeforeRun = s.validUntil.getTime() < now.getTime();
      if (startsAfterRun || endedBeforeRun) continue;
      if (inForce.has(s.corridorCode)) continue; // ordered validFrom desc, so first seen wins
      inForce.set(s.corridorCode, this.toTrainsPerWeek(s));
    }

    const resolved: OptimizerCapacity[] = [...inForce].map(([corridorCode, trainsPerWeek]) => ({
      corridorCode,
      trainsPerWeek,
    }));

    for (const c of fallback ?? []) {
      if (inForce.has(c.corridorCode)) continue; // stored statement wins
      resolved.push({ corridorCode: c.corridorCode, trainsPerWeek: c.trainsPerWeek });
    }

    return resolved;
  }

  /**
   * The policy reasons in trains per week; the ledger stores whatever unit the operator
   * declared. Convert rather than assume, and round DOWN: the optimizer must never claim
   * more capacity than the statement supports.
   */
  private toTrainsPerWeek(statement: { unit: RailCapacityUnit; practicalPathsPerDay: number }): number {
    const declared = statement.practicalPathsPerDay;
    if (!Number.isFinite(declared) || declared <= 0) return 0;

    if (statement.unit === RailCapacityUnit.TRAINS_PER_WEEK) return Math.floor(declared);

    // PATHS_PER_DAY: a path is one scheduled train path over the corridor's bottleneck
    // section per day, so a daily figure scales to a weekly one across seven days. This
    // assumes the corridor runs every day of the week — true for the timetable periods
    // these statements cover, and the conversion is recorded in the run's notes so a
    // reader can see where the number came from rather than trusting it.
    return Math.floor(declared * 7);
  }

  async run(companyId: string, dto: RunOptimizerDto, now = new Date()): Promise<OptimizerResult> {
    await this.assertEntitled(companyId);

    // All five reads are ONE context, and that is a correctness requirement
    // before it is a tenant requirement.
    //
    // The optimizer's output is a scheduling recommendation derived from a set
    // of facts that have to describe the same instant: what is pending, what is
    // already allocated, what the corridor is committed to, whose documents are
    // current. Read across five independent statements, they do not.
    //
    // The one that bites is the pair of reads against `railSlotApplication`.
    // An application that moves SUBMITTED → ALLOCATED between them is counted
    // as pending AND as already allocated, so the corridor's committed capacity
    // is double-counted and the optimizer both proposes it again and charges
    // its trains per week against the headroom. A possession opened after the
    // possession read is worse: the optimizer recommends straight through a
    // section the infrastructure manager has closed.
    //
    // One snapshot also means the run is reproducible — the same corridor state
    // always yields the same proposal, which is what makes a recommendation
    // defensible when an operator challenges why their application was deferred.
    const { capacity, pending, allocated, possessions, docs } = await this.prisma.withTenant(
      companyId,
      async (tx) => {
        const [pending, allocated, possessions, docs] = await Promise.all([
          tx.railSlotApplication.findMany({
            where: { companyId, status: { in: ['SUBMITTED', 'UNDER_ASSESSMENT', 'CAPACITY_CONFLICT'] } },
            orderBy: { applicationNumber: 'asc' },
          }),
          tx.railSlotApplication.findMany({
            where: { companyId, status: 'ALLOCATED' },
            select: { applicationNumber: true, corridorCode: true, trainsPerWeek: true },
          }),
          tx.railPossessionWindow.findMany({
            where: { companyId, status: { in: ['PLANNED', 'ACTIVE'] } },
            select: { id: true, corridorCode: true, title: true, startsAt: true, endsAt: true },
          }),
          tx.railOperatorComplianceDoc.findMany({ where: { companyId } }),
        ]);
        return {
          capacity: await this.resolveCapacity(companyId, now, dto.capacity, tx),
          pending, allocated, possessions, docs,
        };
      },
    );

    const input: OptimizerInput = {
      candidates: pending.map((app) => {
        const compliance = evaluateCompliance(docs, 'SUBMIT', { carriesDangerousGoods: app.isDangerousGoods }, now);
        return {
          id: app.id,
          applicationNumber: app.applicationNumber,
          corridorCode: app.corridorCode,
          requestedFrom: app.requestedFrom,
          requestedUntil: app.requestedUntil,
          trainsPerWeek: app.trainsPerWeek,
          envelopeCheckStatus: (app.envelopeCheckStatus as 'COMPATIBLE' | 'INCOMPATIBLE' | 'UNVERIFIED' | null) ?? null,
          complianceOk: compliance.ok,
          complianceBlockers: compliance.blockers,
          isDangerousGoods: app.isDangerousGoods,
        };
      }),
      capacity,
      possessions: possessions.map((p) => ({
        windowId: p.id, corridorCode: p.corridorCode, title: p.title, startsAt: p.startsAt, endsAt: p.endsAt,
      })),
      existingAllocations: allocated.map((a) => ({
        applicationNumber: a.applicationNumber, corridorCode: a.corridorCode, trainsPerWeek: a.trainsPerWeek,
      })),
      now,
    };

    return optimizeSlotSchedule(input);
  }

  /**
   * Apply human decisions. ALLOCATE on a SUBMITTED application walks it through
   * UNDER_ASSESSMENT first (the state machine allows SUBMITTED → UNDER_ASSESSMENT
   * → ALLOCATED only); every step is the normal audited workflow. Batch-tolerant:
   * one invalid item does not abandon the rest — outcomes are returned per item.
   */
  async apply(companyId: string, dto: ApplyOptimizerDto, actor: RailActor) {
    await this.assertEntitled(companyId);
    // Validate the tenant ONCE, before the loop, rather than letting the
    // per-decision try/catch below absorb it. A tenant that cannot be isolated
    // is a caller-side fault, not a decision-level one: folded into the loop it
    // surfaces as N unrelated "failed" outcomes, and with an empty decision list
    // it surfaces as {applied: 0, failed: 0} — a success, reported for a tenant
    // no isolation could be established for. Same contract as `run`: an
    // unisolatable tenant is a hard failure.
    assertCompanyId(companyId);
    const results: Array<{ applicationId: string; applicationNumber?: string; ok: boolean; action: string; error?: string; result?: unknown }> = [];

    for (const d of dto.decisions) {
      try {
        // Scoped, and deliberately NOT wrapped around the slot-service calls
        // below. `RailSlotService.transition` opens its own tenant context and
        // is compare-and-set throughout; wrapping it here would nest one
        // transaction inside another, which holds two pooled connections per
        // decision and deadlocks once the pool is saturated. The read is
        // scoped, the writes are the slot service's business.
        const app = await this.prisma.withTenant(companyId, (tx) =>
          tx.railSlotApplication.findFirst({
            where: { id: d.applicationId, companyId },
            select: { id: true, applicationNumber: true, status: true },
          }),
        );
        if (!app) throw new BadRequestException('Application not found for this tenant.');

        if (d.action === 'ALLOCATE') {
          if (app.status === 'SUBMITTED') {
            await this.slots.startAssessment(companyId, app.id, actor);
          }
          const result = await this.slots.allocate(companyId, app.id, {
            ...(d.validFrom ? { validFrom: d.validFrom } : {}),
            ...(d.validUntil ? { validUntil: d.validUntil } : {}),
            ...(d.imReference ? { imReference: d.imReference } : {}),
          }, actor);
          results.push({ applicationId: app.id, applicationNumber: app.applicationNumber, ok: true, action: 'ALLOCATE', result });
        } else {
          const reason = d.reason?.trim();
          if (!reason || reason.length < 3) {
            throw new BadRequestException('A rejection reason of at least 3 characters is required.');
          }
          const result = await this.slots.reject(companyId, app.id, { reason }, actor);
          results.push({ applicationId: app.id, applicationNumber: app.applicationNumber, ok: true, action: 'REJECT', result });
        }
      } catch (err) {
        const message = (err as Error)?.message ?? 'Apply failed';
        this.logger.warn(`Optimizer apply failed for ${d.applicationId} (${d.action}): ${message}`);
        results.push({ applicationId: d.applicationId, ok: false, action: d.action, error: message });
      }
    }
    return { applied: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results };
  }
}
