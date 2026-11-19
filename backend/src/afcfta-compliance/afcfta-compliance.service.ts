import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  AfcftaComplianceRecord,
  AfcftaComplianceStatus,
  AfcftaDocumentKind,
  AfcftaOriginRegime,
  PowerOutageEvent,
  PowerOutageSeverity,
  PowerOutageStatus,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { BillingService } from '../billing/billing.service';
import { EventsGateway } from '../gateway/events.gateway';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../webhooks/outbox.service';
import type { AuthenticatedUser } from '../common/types/authenticated-user';
import {
  complianceQuotaForPlan,
  computeResiliencePosture,
  evaluateOriginEligibility,
  isSafeDocumentUrl,
  normalizeCountryCode,
} from './afcfta-compliance.rules';
import {
  CreateAfcftaComplianceDto,
  LogPowerOutageDto,
  ResolvePowerOutageDto,
  VerifyAfcftaComplianceDto,
} from './dto/afcfta-compliance.dto';

/**
 * Bounded retries for sequential number allocation (`AFC-YYYY-NNNN` /
 * `PWR-YYYY-NNNN`). Two clerks creating in the same millisecond can compute
 * the same `latestSeq + 1`; the `@unique([companyId, recordNumber])` /
 * `@unique([companyId, eventCode])` constraint then raises P2002 and aborts
 * the transaction. Each retry runs in a fresh `withTenant` transaction and
 * recomputes the sequence, so the loser transparently gets the next number.
 * Matches the Claims number-allocation pattern (`MAX_NUMBER_ATTEMPTS = 5`).
 */
const MAX_NUMBER_ATTEMPTS = 5;

@Injectable()
export class AfcftaComplianceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly gateway: EventsGateway,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  async getOverview(companyId: string) {
    const [entitlements, records, outages] = await Promise.all([
      this.billing.getEntitlements(companyId),
      this.listComplianceRecords(companyId),
      this.listOutageEvents(companyId),
    ]);

    const quotaLimit = complianceQuotaForPlan(entitlements.effectivePlan);
    const activeOutages = outages.filter((o) => o.status !== PowerOutageStatus.RESOLVED);
    const posture = computeResiliencePosture(activeOutages);

    const verifiedCount = records.filter((r) => r.status === AfcftaComplianceStatus.VERIFIED).length;
    const pendingCount = records.filter((r) => r.status === AfcftaComplianceStatus.PENDING).length;
    const rejectedCount = records.filter((r) => r.status === AfcftaComplianceStatus.REJECTED).length;
    const estimatedDutySavingsTotal = records
      .filter((r) => r.status === AfcftaComplianceStatus.VERIFIED && r.estimatedDutySaving != null)
      .reduce((sum, r) => sum + Number(r.estimatedDutySaving || 0), 0);

    const preferentialCorridorsCount = new Set(
      records
        .filter((r) => r.originRegime !== AfcftaOriginRegime.MFN_STANDARD && r.ruleOfOriginMet)
        .map((r) => `${r.originCountry}->${r.destinationCountry}`),
    ).size;

    return {
      kpis: {
        totalRecords: records.length,
        verifiedCount,
        pendingCount,
        rejectedCount,
        preferentialCorridorsCount,
        estimatedDutySavingsTotal: Math.round(estimatedDutySavingsTotal * 100) / 100,
        quotaUsed: records.length,
        quotaLimit,
        quotaRemaining: quotaLimit === -1 ? -1 : Math.max(0, quotaLimit - records.length),
        activeOutagesCount: activeOutages.length,
        criticalOutagesCount: posture.criticalOutages,
      },
      resilience: posture,
      records: records.slice(0, 50),
      outages: outages.slice(0, 50),
    };
  }

  async listComplianceRecords(companyId: string, status?: AfcftaComplianceStatus) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.afcftaComplianceRecord.findMany({
        where: { companyId, ...(status ? { status } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 200,
      }),
    );
  }

  async getComplianceRecord(companyId: string, id: string) {
    const row = await this.prisma.withTenant(companyId, (tx) =>
      tx.afcftaComplianceRecord.findFirst({ where: { id, companyId } }),
    );
    if (!row) throw new NotFoundException('AfCFTA compliance record not found');
    return row;
  }

  async createComplianceRecord(
    companyId: string,
    dto: CreateAfcftaComplianceDto,
    actor?: Partial<AuthenticatedUser>,
  ) {
    const entitled = await this.billing.hasFeature(companyId, 'afcftaCompliance');
    if (!entitled) {
      throw new ForbiddenException(
        'AfCFTA Compliance & Power-Outage Resilience is available on the Professional plan. Upgrade to unlock it.',
      );
    }

    if (!isSafeDocumentUrl(dto.documentUrl)) {
      throw new BadRequestException(
        'documentUrl must be an HTTPS/HTTP URL, S3 URI, or tenant /uploads/ path',
      );
    }

    const entitlements = await this.billing.getEntitlements(companyId);
    const quotaLimit = complianceQuotaForPlan(entitlements.effectivePlan);
    if (quotaLimit === 0) {
      throw new ForbiddenException('Trial expired or quota is zero — upgrade to create compliance records.');
    }

    const originCountry = normalizeCountryCode(dto.originCountry);
    const destinationCountry = normalizeCountryCode(dto.destinationCountry);
    const documentKind = dto.documentKind ?? AfcftaDocumentKind.CERTIFICATE_OF_ORIGIN;
    const originRegime = dto.originRegime ?? AfcftaOriginRegime.AFCFTA_PREFERENTIAL;

    const eligibility = evaluateOriginEligibility({
      originCountry,
      destinationCountry,
      originRegime,
      ruleOfOriginMet: dto.ruleOfOriginMet,
      valueAddedPct: dto.valueAddedPct,
    });

    let created: AfcftaComplianceRecord | undefined;
    for (let attempt = 1; attempt <= MAX_NUMBER_ATTEMPTS; attempt += 1) {
      try {
        created = await this.prisma.withTenant(companyId, async (tx) => {
          const existingCount = await tx.afcftaComplianceRecord.count({ where: { companyId } });
          if (quotaLimit !== -1 && existingCount >= quotaLimit) {
            throw new ForbiddenException(
              `AfCFTA compliance record quota reached (${existingCount}/${quotaLimit}). Upgrade plan for higher capacity.`,
            );
          }

          if (dto.shipmentFileId) {
            const sf = await tx.shipmentFile.findFirst({
              where: { id: dto.shipmentFileId, companyId },
              select: { id: true },
            });
            if (!sf) throw new NotFoundException('Linked shipment file not found in tenant');
          }

          if (dto.tripId) {
            const trip = await tx.trip.findFirst({
              where: { id: dto.tripId, companyId },
              select: { id: true },
            });
            if (!trip) throw new NotFoundException('Linked trip not found in tenant');
          }

          const year = new Date().getUTCFullYear();
          const prefix = `AFC-${year}-`;
          const latest = await tx.afcftaComplianceRecord.findFirst({
            where: { companyId, recordNumber: { startsWith: prefix } },
            orderBy: { recordNumber: 'desc' },
            select: { recordNumber: true },
          });
          const latestSeq = latest?.recordNumber
            ? Number.parseInt(latest.recordNumber.slice(prefix.length), 10) || 0
            : 0;
          const recordNumber = `${prefix}${String(latestSeq + 1).padStart(4, '0')}`;

          const row = await tx.afcftaComplianceRecord.create({
            data: {
              companyId,
              recordNumber,
              documentKind,
              originRegime,
              status: AfcftaComplianceStatus.PENDING,
              originCountry,
              destinationCountry,
              corridorCode: dto.corridorCode?.trim() || null,
              hsCode: dto.hsCode?.trim() || null,
              certificateRef: dto.certificateRef?.trim() || null,
              documentUrl: dto.documentUrl.trim(),
              ruleOfOriginMet: dto.ruleOfOriginMet ?? eligibility.eligibleForPreference,
              valueAddedPct: dto.valueAddedPct ?? null,
              tariffStandardPct: dto.tariffStandardPct ?? null,
              tariffPreferentialPct: dto.tariffPreferentialPct ?? null,
              estimatedDutySaving: dto.estimatedDutySaving ?? null,
              currency: (dto.currency || 'ZAR').toUpperCase(),
              shipmentFileId: dto.shipmentFileId || null,
              tripId: dto.tripId || null,
              expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : null,
              notes: dto.notes?.trim() || null,
              createdByUserId: actor?.id ?? null,
            },
          });

          await this.outbox.enqueue(
            tx,
            companyId,
            'afcfta.compliance.created',
            {
              id: row.id,
              recordNumber: row.recordNumber,
              originCountry: row.originCountry,
              destinationCountry: row.destinationCountry,
              originRegime: row.originRegime,
              status: row.status,
            },
          );

          return row;
        });
        break;
      } catch (error: any) {
        // Unique violation on (companyId, recordNumber) — two records created
        // at once computed the same latestSeq + 1. Recompute in a fresh
        // transaction and retry; anything else is a real failure.
        if (error?.code === 'P2002' && attempt < MAX_NUMBER_ATTEMPTS) continue;
        if (error?.code === 'P2002') {
          throw new ConflictException('Could not allocate a compliance record number. Please retry.');
        }
        throw error;
      }
    }
    if (!created) {
      throw new ConflictException('Could not allocate a compliance record number. Please retry.');
    }

    await this.audit.record({
      action: 'AFCFTA_COMPLIANCE_CREATED',
      actorType: 'tenant',
      actorId: actor?.id ?? null,
      actorEmail: actor?.email ?? null,
      targetType: 'AfcftaComplianceRecord',
      targetId: created.id,
      targetName: created.recordNumber,
      metadata: {
        companyId,
        originCountry,
        destinationCountry,
        originRegime,
        warnings: eligibility.warnings,
      },
    });

    this.gateway.broadcastToCompany(companyId, 'afcfta-compliance-updated', {
      id: created.id,
      recordNumber: created.recordNumber,
      status: created.status,
      originCountry,
      destinationCountry,
    });

    return { ...created, eligibility };
  }

  async verifyComplianceRecord(
    companyId: string,
    id: string,
    dto: VerifyAfcftaComplianceDto,
    actor?: Partial<AuthenticatedUser>,
  ) {
    if (dto.decision === 'REJECT' && !dto.rejectionReason?.trim()) {
      throw new BadRequestException('rejectionReason is required when rejecting a compliance document');
    }

    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const existing = await tx.afcftaComplianceRecord.findFirst({ where: { id, companyId } });
      if (!existing) throw new NotFoundException('AfCFTA compliance record not found');

      const nextStatus =
        dto.decision === 'VERIFY'
          ? AfcftaComplianceStatus.VERIFIED
          : AfcftaComplianceStatus.REJECTED;

      const row = await tx.afcftaComplianceRecord.update({
        where: { id: existing.id },
        data: {
          status: nextStatus,
          verifiedByUserId: actor?.id ?? null,
          verifiedAt: new Date(),
          rejectionReason: dto.decision === 'REJECT' ? dto.rejectionReason!.trim() : null,
          certificateRef: dto.certificateRef?.trim() || existing.certificateRef,
          notes: dto.notes?.trim() ?? existing.notes,
        },
      });

      await this.outbox.enqueue(
        tx,
        companyId,
        dto.decision === 'VERIFY' ? 'afcfta.compliance.verified' : 'afcfta.compliance.rejected',
        {
          id: row.id,
          recordNumber: row.recordNumber,
          status: row.status,
          verifiedByUserId: row.verifiedByUserId,
          rejectionReason: row.rejectionReason,
        },
      );

      return row;
    });

    await this.audit.record({
      action: dto.decision === 'VERIFY' ? 'AFCFTA_COMPLIANCE_VERIFIED' : 'AFCFTA_COMPLIANCE_REJECTED',
      actorType: 'tenant',
      actorId: actor?.id ?? null,
      actorEmail: actor?.email ?? null,
      targetType: 'AfcftaComplianceRecord',
      targetId: updated.id,
      targetName: updated.recordNumber,
      metadata: { companyId, status: updated.status, rejectionReason: updated.rejectionReason },
    });

    this.gateway.broadcastToCompany(companyId, 'afcfta-compliance-updated', {
      id: updated.id,
      recordNumber: updated.recordNumber,
      status: updated.status,
      verifiedAt: updated.verifiedAt,
    });

    return updated;
  }

  async listOutageEvents(companyId: string, activeOnly = false) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.powerOutageEvent.findMany({
        where: {
          companyId,
          ...(activeOnly ? { status: { not: PowerOutageStatus.RESOLVED } } : {}),
        },
        orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
        take: 100,
      }),
    );
  }

  async logOutageEvent(
    companyId: string,
    dto: LogPowerOutageDto,
    actor?: Partial<AuthenticatedUser>,
  ) {
    const entitled = await this.billing.hasFeature(companyId, 'afcftaCompliance');
    if (!entitled) {
      throw new ForbiddenException(
        'AfCFTA Compliance & Power-Outage Resilience is available on the Professional plan. Upgrade to unlock it.',
      );
    }

    let created: PowerOutageEvent | undefined;
    for (let attempt = 1; attempt <= MAX_NUMBER_ATTEMPTS; attempt += 1) {
      try {
        created = await this.prisma.withTenant(companyId, async (tx) => {
          const year = new Date().getUTCFullYear();
          const prefix = `PWR-${year}-`;
          const latest = await tx.powerOutageEvent.findFirst({
            where: { companyId, eventCode: { startsWith: prefix } },
            orderBy: { eventCode: 'desc' },
            select: { eventCode: true },
          });
          const latestSeq = latest?.eventCode
            ? Number.parseInt(latest.eventCode.slice(prefix.length), 10) || 0
            : 0;
          const eventCode = `${prefix}${String(latestSeq + 1).padStart(4, '0')}`;

          const row = await tx.powerOutageEvent.create({
            data: {
              companyId,
              eventCode,
              siteName: dto.siteName.trim(),
              borderPostCode: dto.borderPostCode?.trim() || null,
              regionCountry: normalizeCountryCode(dto.regionCountry || 'ZA'),
              utilityStage: dto.utilityStage?.trim() || null,
              severity: dto.severity ?? PowerOutageSeverity.MODERATE,
              status: PowerOutageStatus.ACTIVE,
              backupPowerMode: dto.backupPowerMode || 'UPS',
              offlineQueueFallback: dto.offlineQueueFallback ?? true,
              affectedSystemsJson: dto.affectedSystems?.length ? dto.affectedSystems : undefined,
              startTime: dto.startTime ? new Date(dto.startTime) : new Date(),
              expectedRestoreAt: dto.expectedRestoreAt ? new Date(dto.expectedRestoreAt) : null,
              description: dto.description?.trim() || null,
              reportedByUserId: actor?.id ?? null,
            },
          });

          await this.outbox.enqueue(
            tx,
            companyId,
            'afcfta.outage.logged',
            {
              id: row.id,
              eventCode: row.eventCode,
              siteName: row.siteName,
              severity: row.severity,
              status: row.status,
              offlineQueueFallback: row.offlineQueueFallback,
            },
          );

          return row;
        });
        break;
      } catch (error: any) {
        // Unique violation on (companyId, eventCode) — two outages logged at
        // once computed the same latestSeq + 1. Recompute in a fresh
        // transaction and retry; anything else is a real failure.
        if (error?.code === 'P2002' && attempt < MAX_NUMBER_ATTEMPTS) continue;
        if (error?.code === 'P2002') {
          throw new ConflictException('Could not allocate an outage event code. Please retry.');
        }
        throw error;
      }
    }
    if (!created) {
      throw new ConflictException('Could not allocate an outage event code. Please retry.');
    }

    await this.audit.record({
      action: 'POWER_OUTAGE_LOGGED',
      actorType: 'tenant',
      actorId: actor?.id ?? null,
      actorEmail: actor?.email ?? null,
      targetType: 'PowerOutageEvent',
      targetId: created.id,
      targetName: created.eventCode,
      metadata: {
        companyId,
        siteName: created.siteName,
        severity: created.severity,
        utilityStage: created.utilityStage,
      },
    });

    this.gateway.broadcastToCompany(companyId, 'afcfta-power-outage', {
      type: 'LOGGED',
      event: created,
    });

    return created;
  }

  async resolveOutageEvent(
    companyId: string,
    id: string,
    dto: ResolvePowerOutageDto,
    actor?: Partial<AuthenticatedUser>,
  ) {
    const nextStatus =
      dto.status === 'MITIGATED' ? PowerOutageStatus.MITIGATED : PowerOutageStatus.RESOLVED;

    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const existing = await tx.powerOutageEvent.findFirst({ where: { id, companyId } });
      if (!existing) throw new NotFoundException('Power outage event not found');

      const row = await tx.powerOutageEvent.update({
        where: { id: existing.id },
        data: {
          status: nextStatus,
          backupPowerMode:
            dto.backupPowerMode ??
            (nextStatus === PowerOutageStatus.RESOLVED ? 'GRID_RESTORED' : existing.backupPowerMode),
          offlineQueueFallback:
            dto.offlineQueueFallback ??
            (nextStatus === PowerOutageStatus.RESOLVED ? false : existing.offlineQueueFallback),
          mitigationNotes: dto.mitigationNotes?.trim() ?? existing.mitigationNotes,
          endTime:
            nextStatus === PowerOutageStatus.RESOLVED
              ? dto.endTime
                ? new Date(dto.endTime)
                : new Date()
              : existing.endTime,
          resolvedByUserId:
            nextStatus === PowerOutageStatus.RESOLVED ? (actor?.id ?? null) : existing.resolvedByUserId,
        },
      });

      await this.outbox.enqueue(
        tx,
        companyId,
        'afcfta.outage.updated',
        {
          id: row.id,
          eventCode: row.eventCode,
          status: row.status,
          backupPowerMode: row.backupPowerMode,
          endTime: row.endTime,
        },
      );

      return row;
    });

    await this.audit.record({
      action: nextStatus === PowerOutageStatus.RESOLVED ? 'POWER_OUTAGE_RESOLVED' : 'POWER_OUTAGE_MITIGATED',
      actorType: 'tenant',
      actorId: actor?.id ?? null,
      actorEmail: actor?.email ?? null,
      targetType: 'PowerOutageEvent',
      targetId: updated.id,
      targetName: updated.eventCode,
      metadata: { companyId, status: updated.status, backupPowerMode: updated.backupPowerMode },
    });

    this.gateway.broadcastToCompany(companyId, 'afcfta-power-outage', {
      type: nextStatus === PowerOutageStatus.RESOLVED ? 'RESOLVED' : 'MITIGATED',
      event: updated,
    });

    return updated;
  }
}
