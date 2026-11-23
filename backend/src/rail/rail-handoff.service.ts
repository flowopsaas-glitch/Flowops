import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import {
  HandoffEvidenceStatus, HandoffEvidenceType, HandoffReadinessStatus, IntermodalLegMode,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import { AuditService } from '../audit/audit.service';
import { AddHandoffEvidenceDto, CreateHandoffReadinessDto } from './dto/handoff.dto';

const BASE_REQUIREMENTS: HandoffEvidenceType[] = [
  HandoffEvidenceType.RAIL_RELEASE,
  HandoffEvidenceType.WAREHOUSE_RECEIPT,
  HandoffEvidenceType.WAYBILL_SCAN,
  HandoffEvidenceType.CARRIER_ACCEPTANCE,
];

@Injectable()
export class RailHandoffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly audit: AuditService,
  ) {}

  private async assertEntitled(companyId: string): Promise<void> {
    if (!(await this.billing.hasFeature(companyId, 'rail'))) {
      throw new ForbiddenException(
        'Rail & Intermodal is an Enterprise feature. Upgrade your plan to manage final-mile handoffs.',
      );
    }
  }

  /**
   * Load one readiness record, or throw NotFound.
   *
   * NOT NULL IS THE CONTRACT. `findFirst` returns `T | null`, and every caller
   * of this method reads `.status` on the result immediately — so a missing id
   * (or one belonging to another tenant, which RLS also hides) used to become a
   * `TypeError: Cannot read properties of null` and surfaced as a 500. `get()`
   * was worse: it returned `null` with a 200, so the UI rendered an empty
   * record instead of saying the id was wrong.
   *
   * Throwing here rather than at each call site is deliberate: this is the one
   * path all five endpoints (`get`, `addEvidence`, `verifyEvidence`, `evaluate`,
   * `complete`) share, so the next caller cannot forget it. A cross-tenant id
   * and a nonexistent id give the same answer on purpose — the 404 must not
   * confirm that another tenant's record exists.
   *
   * `db` lets a caller that already holds a client read through it, so the
   * record it then writes is the record it inspected. Falls back to opening a
   * context when called without one.
   */
  private async getReadiness(companyId: string, id: string, db?: Prisma.TransactionClient) {
    const run = (client: Prisma.TransactionClient) =>
      client.railHandoffReadiness.findFirst({
        where: { id, companyId },
        include: {
          evidence: { orderBy: { capturedAt: 'asc' } },
          consignment: {
            include: {
              waybills: {
                select: { id: true, codAmount: true, totalAmount: true },
              },
            },
          },
          leg: true,
          warehouse: true,
        },
      });
    const readiness = db ? await run(db) : await this.prisma.withTenant(companyId, run);
    if (!readiness) throw new NotFoundException('Handoff readiness record not found');
    return readiness;
  }

  private requiredEvidence(readiness: Awaited<ReturnType<RailHandoffService['getReadiness']>>) {
    const required = [...BASE_REQUIREMENTS];
    if (readiness.consignment.waybills.some((waybill) => (waybill.codAmount ?? 0) > 0)) {
      required.push(HandoffEvidenceType.COD_RECONCILIATION);
    }
    if (readiness.consignment.waybills.some((waybill) => (waybill.totalAmount ?? 0) > 0)) {
      required.push(HandoffEvidenceType.BILLING_RELEASE);
    }
    return required;
  }

  private async auditTransition(
    action: string,
    companyId: string,
    readinessId: string,
    metadata: Record<string, unknown> = {},
  ) {
    await this.audit.record({
      action,
      actorType: 'tenant',
      targetType: 'rail_handoff_readiness',
      targetId: readinessId,
      metadata: { companyId, ...metadata },
    });
  }

  async create(companyId: string, consignmentId: string, dto: CreateHandoffReadinessDto) {
    await this.assertEntitled(companyId);

    // The consignment, road-leg and warehouse checks are what authorise this
    // write, so all of them belong in the same context as it — otherwise a
    // consignment deleted between the check and the create still gets one.
    //
    // `intermodalLeg` carries no companyId and is not behind RLS at all, so
    // it is read here for consistency rather than for isolation: the
    // `consignmentId` in its where clause is the tenant proof, because the
    // consignment that id belongs to is resolved as this tenant's just above.
    const readiness = await this.prisma.withTenant(companyId, async (tx) => {
      const consignment = await tx.railConsignment.findFirst({
        where: { id: consignmentId, companyId },
        select: { id: true },
      });
      if (!consignment) throw new NotFoundException('Rail consignment not found');

      if (dto.legId) {
        const leg = await tx.intermodalLeg.findFirst({
          where: { id: dto.legId, consignmentId, mode: IntermodalLegMode.ROAD },
          select: { id: true },
        });
        if (!leg) throw new BadRequestException('Final-mile road leg not found for this consignment');
      }
      if (dto.warehouseId) {
        const warehouse = await tx.warehouse.findFirst({
          where: { id: dto.warehouseId, companyId, isActive: true },
          select: { id: true },
        });
        if (!warehouse) throw new NotFoundException('Warehouse not found');
      }

      return tx.railHandoffReadiness.create({
        data: {
          companyId,
          consignmentId,
          legId: dto.legId ?? null,
          warehouseId: dto.warehouseId ?? null,
          notes: dto.notes ?? null,
        },
        include: { evidence: true },
      });
    });
    await this.auditTransition('rail.handoff.readiness.created', companyId, readiness.id, {
      consignmentId,
    });
    return readiness;
  }

  async list(companyId: string) {
    await this.assertEntitled(companyId);
    return this.prisma.withTenant(companyId, (tx) =>
      tx.railHandoffReadiness.findMany({
        where: { companyId },
        orderBy: { createdAt: 'desc' },
        include: {
          consignment: { select: { consignmentNumber: true, status: true } },
          leg: { select: { id: true, mode: true, status: true } },
          warehouse: { select: { id: true, name: true, code: true } },
          _count: { select: { evidence: true } },
        },
        take: 100,
      }),
    );
  }

  async get(companyId: string, id: string) {
    await this.assertEntitled(companyId);
    return this.getReadiness(companyId, id);
  }

  async addEvidence(companyId: string, readinessId: string, dto: AddHandoffEvidenceDto) {
    await this.assertEntitled(companyId);
    // The readiness record and the waybill link are both read inside the same
    // context as the create. A HANDED_OVER record must not gain evidence, and
    // that check is only worth anything if the status it tests is the status
    // at the moment of the write.
    const evidence = await this.prisma.withTenant(companyId, async (tx) => {
      const readiness = await this.getReadiness(companyId, readinessId, tx);
      if (readiness.status === HandoffReadinessStatus.HANDED_OVER) {
        throw new BadRequestException('A handed-over readiness record cannot be changed');
      }
      if (dto.waybillId) {
        const waybill = await tx.waybill.findFirst({
          where: { id: dto.waybillId, companyId, railConsignmentId: readiness.consignmentId },
          select: { id: true },
        });
        if (!waybill) throw new BadRequestException('Waybill is not linked to this rail consignment');
      }
      let metadata: Prisma.InputJsonObject | undefined;
      if (dto.metadataJson) {
        try {
          const parsed = JSON.parse(dto.metadataJson);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not an object');
          }
          metadata = parsed as Prisma.InputJsonObject;
        } catch {
          throw new BadRequestException('metadataJson must be a valid JSON object');
        }
      }
      return tx.railHandoffEvidence.create({
        data: {
          companyId,
          readinessId,
          waybillId: dto.waybillId ?? null,
          type: dto.type,
          reference: dto.reference ?? null,
          evidenceUrl: dto.evidenceUrl ?? null,
          metadata,
        },
      });
    });
    await this.auditTransition('rail.handoff.evidence.added', companyId, readinessId, {
      evidenceId: evidence.id,
      type: evidence.type,
      waybillId: evidence.waybillId,
    });
    return evidence;
  }

  async verifyEvidence(companyId: string, readinessId: string, evidenceId: string) {
    await this.assertEntitled(companyId);
    // Everything is inside the one context now. The HANDED_OVER check, the
    // PENDING check and the compare-and-set are a single authorisation: the
    // evidence is verified because it WAS pending and its readiness record
    // WAS open, at the instant of the write. Split across contexts, a
    // concurrent handover or verification lands in between, and each of the
    // three checks passes against a state that has already gone.
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const readiness = await this.getReadiness(companyId, readinessId, tx);
      if (readiness.status === HandoffReadinessStatus.HANDED_OVER) {
        throw new BadRequestException('A handed-over readiness record cannot be changed');
      }
      const evidence = await tx.railHandoffEvidence.findFirst({
        where: { id: evidenceId, readinessId, companyId },
      });
      if (!evidence) throw new NotFoundException('Handoff evidence not found');
      if (evidence.status !== HandoffEvidenceStatus.PENDING) {
        throw new BadRequestException('Only pending evidence can be verified');
      }
      // Compare-and-set on PENDING. Evidence is verified once — a second
      // verification used to overwrite `verifiedAt` and emit a second event,
      // so the handover record showed the document verified after the fact.
      const { count } = await tx.railHandoffEvidence.updateMany({
        where: { id: evidenceId, readinessId, companyId, status: HandoffEvidenceStatus.PENDING },
        data: { status: HandoffEvidenceStatus.VERIFIED, verifiedAt: new Date() },
      });
      if (count === 0) {
        throw new ConflictException('This evidence was already verified by someone else.');
      }
      const verified = await tx.railHandoffEvidence.findFirstOrThrow({ where: { id: evidenceId, companyId } });
      return { verified, type: evidence.type };
    });
    await this.auditTransition('rail.handoff.evidence.verified', companyId, readinessId, {
      evidenceId,
      type: updated.type,
    });
    return updated.verified;
  }

  async evaluate(companyId: string, id: string) {
    await this.assertEntitled(companyId);
    // Read and write in one context. `evaluate` decides READY or BLOCKED from
    // the evidence it reads, and stores that verdict — so the evidence it
    // judged has to be the evidence that was current when it wrote. Across
    // contexts, evidence verified between the two is invisible to the verdict
    // and the record is left BLOCKED for reasons already resolved.
    const result = await this.prisma.withTenant(companyId, async (tx) => {
      const readiness = await this.getReadiness(companyId, id, tx);
      // Already handed over: the record is immutable, so return it as-is
      // rather than re-deriving a verdict it can no longer act on.
      if (readiness.status === HandoffReadinessStatus.HANDED_OVER) {
        return { updated: readiness, status: readiness.status, blockedReasons: readiness.blockedReasons as string[] };
      }
      const required = this.requiredEvidence(readiness);
      const verifiedTypes = new Set(
        readiness.evidence
          .filter((evidence) => evidence.status === HandoffEvidenceStatus.VERIFIED)
          .map((evidence) => evidence.type),
      );
      const reasons: string[] = [];
      if (!['OFFLOADED', 'COMPLETED'].includes(readiness.consignment.status)) {
        reasons.push('Rail consignment must be OFFLOADED before final-mile handoff');
      }
      for (const type of required) {
        if (!verifiedTypes.has(type)) reasons.push(`Verified ${type.toLowerCase().replace(/_/g, ' ')} evidence is required`);
      }
      const status = reasons.length ? HandoffReadinessStatus.BLOCKED : HandoffReadinessStatus.READY;
      const updated = await tx.railHandoffReadiness.update({
        where: { id },
        data: { status, blockedReasons: reasons },
        include: { evidence: true },
      });
      return { updated, status, blockedReasons: reasons };
    });
    const { status, blockedReasons } = result;
    const updated = result.updated;
    await this.auditTransition('rail.handoff.readiness.evaluated', companyId, id, {
      status,
      blockedReasons,
    });
    return updated;
  }

  async complete(companyId: string, id: string, handedOverBy?: string) {
    await this.assertEntitled(companyId);
    // The status test and the update are one authorisation, so they belong in
    // one context: a handover is completed because the record WAS ready, not
    // because it was ready when a separate read happened to look. The
    // `status: READY` in the where clause is the real guard — it makes the
    // compare-and-set atomic — and the read inside the same context is what
    // picks the error the caller sees.
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const readiness = await this.getReadiness(companyId, id, tx);
      if (readiness.status !== HandoffReadinessStatus.READY) {
        throw new BadRequestException('Only READY handoffs can be marked HANDED_OVER');
      }
      return tx.railHandoffReadiness.update({
        where: { id, companyId, status: HandoffReadinessStatus.READY },
        data: {
          status: HandoffReadinessStatus.HANDED_OVER,
          handedOverAt: new Date(),
          handedOverBy: handedOverBy ?? null,
        },
        include: { evidence: true },
      });
    });
    await this.auditTransition('rail.handoff.completed', companyId, id, { handedOverBy });
    return updated;
  }
}
