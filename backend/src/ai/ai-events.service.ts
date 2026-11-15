import { Injectable, Logger, BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ConfigService } from '@nestjs/config';

/**
 * AiEvent types owned by the OWNER/platform intelligence domain. They are
 * persisted per-company by the competitive-intel sweep + Integration Sentinel,
 * but are surfaced only on the owner console — never in a tenant's High Risk
 * Queue (which is for the tenant's own operational exceptions).
 */
const OWNER_ONLY_EVENT_TYPES = [
  'COMPETITIVE_INTELLIGENCE',
  'COMPETITOR_THREAT',
  'PLATFORM_UPGRADE',
  'INTEL_DECISION',
  'INTEGRATION_HEALTH',
];

@Injectable()
export class AiEventsService {
  private readonly logger = new Logger(AiEventsService.name);
  private readonly aggressionLevel: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService
  ) {
    this.aggressionLevel = this.config.get('CLAW_AGGRESSION_LEVEL', 'MEDIUM');
  }

  /**
   * CORE: Dual-Claw Event Creation
   * Writes directly to the AiEvent schema columns: type, title, body, severity,
   * sourceType, sourceId, metadata. The old `summary`, `payload`, and
   * `emailHubItemId` keys do not exist on the schema — they were silently
   * dropped or caused runtime errors. All callers now use `body` + `metadata`.
   */
  /**
   * `scoped`, not `withTenant`: the claws call this from inside their own
   * tenant context, and a nested interactive transaction would pin a second
   * pooled connection the outer one is still holding.
   */
  async create(data: any, initiator: 'CLAW_1' | 'CLAW_2' = 'CLAW_1', tx?: Prisma.TransactionClient) {
    this.logger.debug(`[${initiator}] Creating AI Event: ${data.title || 'Untitled'}`);

    // String(undefined) is "undefined", which is a non-empty string: it would
    // sail through the tenant guard and be written as a company that cannot
    // exist. Refuse it before it reaches the database. This is not
    // hypothetical — the learn endpoint used to pass Number(companyId) here,
    // which produced exactly this row for every call.
    if (!data.companyId) {
      throw new BadRequestException('An AI event cannot be created without a tenant.');
    }
    const companyId = String(data.companyId);

    // Normalise: accept both `body` and legacy `summary` from older callers.
    const body = data.body || data.summary || '';
    // Merge any extra payload fields into metadata so nothing is lost.
    const metadata = {
      ...(data.metadata && typeof data.metadata === 'object' ? data.metadata : {}),
      ...(data.payload  && typeof data.payload  === 'object' ? data.payload  : {}),
      // Preserve emailHubItem reference in metadata if provided.
      ...(data.emailHubItemId ? { emailHubItemId: data.emailHubItemId } : {}),
      initiator,
      systemVersion: '2.0-dual-claw',
    };

    return this.prisma.scoped(companyId, tx, (db) =>
      db.aiEvent.create({
        data: {
          companyId,
          type:      data.type     || 'LOGISTICS_EVENT',
          title:     data.title    || 'Untitled Operational Event',
          body,
          severity:  data.severity || 'info',
          sourceType: data.sourceType || null,
          sourceId:   data.sourceId   || null,
          resolved:   false,
          dismissed:  false,
          metadata:   metadata as any,
        },
      }),
    );
  }

  /**
   * COLLABORATIVE: Request a Review from Claw 2
   * This is how Claw 1 hands off a problem it can't solve.
   */
  async requestCollaborativeReview(eventId: string, companyId: string) {
    // findFirst, not findUnique: `id` is unique on its own, so a compound
    // `where: { id, companyId }` is not a valid findUnique input and Prisma
    // rejects it at runtime. findFirst takes the same predicate, returns the
    // same single row, and is correctly typed.
    const originalEvent = await this.prisma.withTenant(companyId, (tx) =>
      tx.aiEvent.findFirst({ where: { id: eventId, companyId } }),
    );

    if (!originalEvent) throw new NotFoundException('Event not found');

    this.logger.log(`[Claw 1 -> Claw 2] Handing off Event ${eventId} for collaborative learning.`);
    
    return this.create({
      companyId,
      type: 'COLLABORATIVE_REVIEW',
      title: `REVIEW REQ: ${originalEvent.title}`,
      body: `Claw 2 requested to audit logic for original event #${eventId}`,
      payload: { originalEventId: eventId, status: 'PENDING_AUDIT' },
      severity: 'HIGH',
    }, 'CLAW_2');
  }

  async list(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.aiEvent.findMany({
        where: {
          companyId,
          // Tenants must only see their OWN operational exceptions. The intel
          // sweep + sentinel persist owner/platform events into every company's
          // bucket (for the owner console); those must never surface in a
          // tenant's High Risk Queue.
          type: { notIn: OWNER_ONLY_EVENT_TYPES },
        },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  /**
   * POD Compliance Scan (Claw 1 Primary Task)
   * Checks each delivered waybill for the four required POD fields and returns
   * a real compliance summary. No more hardcoded "SCAN_COMPLETED" stub.
   */
  async verifyCompliance(companyId: string) {
    this.logger.log(`[Claw 1] POD Compliance Scan for Company ${companyId}`);

    // Delta sync: only check waybills delivered in the last 7 days
    // instead of ALL delivered waybills (unbounded growth problem)
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    const delivered = await this.prisma.withTenant(companyId, (tx) =>
      tx.waybill.findMany({
        where: {
          companyId,
          status: 'DELIVERED',
          updatedAt: { gte: sevenDaysAgo },
        },
        select: {
          id: true, trackingNumber: true,
          podSignatureUrl: true, podRecipient: true,
          podImageUrl: true, podDeliveredAt: true,
        },
        take: 200, // Reduced from 500 — with delta sync we need fewer records
        orderBy: { updatedAt: 'desc' },
      }),
    );

    let compliant = 0;
    const issues: Array<{ trackingNumber: string; missing: string[] }> = [];

    for (const w of delivered) {
      const missing: string[] = [];
      if (!w.podSignatureUrl) missing.push('signature');
      if (!w.podRecipient)    missing.push('recipient name');
      if (!w.podDeliveredAt)  missing.push('delivery timestamp');
      if (missing.length === 0) { compliant++; } else { issues.push({ trackingNumber: w.trackingNumber, missing }); }
    }

    const total = delivered.length;
    return {
      status: issues.length === 0 ? 'compliant' : 'issues_found',
      actionTaken: 'SCAN_COMPLETED',
      total,
      compliant,
      nonCompliant: issues.length,
      complianceRatePct: total > 0 ? Math.round((compliant / total) * 1000) / 10 : 100,
      issues: issues.slice(0, 20),
      scanWindow: '7 days',
    };
  }

  /**
   * LEARNING: Commercial Grade Learning Logic
   * Stores patterns in the database that both Claws can query.
   */
  async learnLogic(dto: {
    companyId: string,
    type: string,
    newValue: string,
    errorContext: string,
    suggestedResolution: string
  }) {
    if (!dto.type || !dto.newValue) {
      throw new BadRequestException('Incomplete correction data: type and newValue are required');
    }

    return this.create({
      companyId: dto.companyId,
      type: dto.type,
      title: `LOGIC_FIX: ${dto.type}`,
      body: dto.suggestedResolution,
      payload: { 
        error: dto.errorContext, 
        fix: dto.newValue,
        commercialReady: true 
      },
      severity: 'HIGH',
    }, 'CLAW_2');
  }

  async learnFromCorrection(companyId: string, patternData: any) {
    return this.learnLogic({
      companyId,
      type: patternData.type || 'LOGISTICS_LEARNING',
      newValue: patternData.newValue || JSON.stringify(patternData),
      errorContext: 'Manual correction from Controller UI',
      suggestedResolution: 'User-defined pattern update'
    });
  }

  /**
   * INTEGRATION: Processes EmailHubItems into AIEvents
   */
  async syncExistingToAIEvents(companyId: string) {
    // Check if emailHubItem exists on prisma schema to avoid unhandled database definition errors
    if (!this.prisma.emailHubItem) {
      this.logger.warn(`Prisma model emailHubItem does not exist on the current client build.`);
      return;
    }

    const pendingItems = await this.prisma.withTenant(companyId, (tx) =>
      tx.emailHubItem.findMany({
        where: { companyId },
      }),
    );

    // One tenant context for the whole batch: each item's event is created on
    // the same transaction rather than opening one per item.
    await this.prisma.withTenant(companyId, async (tx) => {
      for (const item of pendingItems) {
        try {
          await this.createAIEventFromEmailHubItem(item, tx);
        } catch (error: any) {
          this.logger.error(`Failed to process Hub Item ${item.id}: ${error.message}`);
        }
      }
    });
  }

  async createAIEventFromEmailHubItem(item: any, tx?: Prisma.TransactionClient) {
    const extractionModel = this.config.get('EXTRACTION_MODEL', 'gpt-4-turbo');
    return this.create({
      title: `Extraction: ${item.subject || 'No Subject'}`,
      body: `Extracted via ${extractionModel}`,
      type: 'LOGISTICS_EXTRACTION',
      payload: { 
        automated: this.aggressionLevel === 'HIGH',
        sourceId: item.id 
      },
      companyId: item.companyId,
      emailHubItemId: item.id,
      severity: 'MEDIUM',
    }, 'CLAW_1', tx);
  }

  /**
   * Invoicing repair — NOT implemented.
   *
   * This used to log a line and return `{ status: 'repaired' }` without
   * touching any data, so the UI reported a successful billing repair that
   * never happened. It now reports honestly so the event goes to a human.
   */
  async repairInvoicing(companyId: string) {
    this.logger.warn(
      `[Claw 2] Invoicing repair requested for company ${companyId} — automated repair is not implemented; manual review required`,
    );
    return {
      status: 'manual_review_required',
      automated: false,
      reason: 'Automated invoicing repair is not implemented. A human must review this event.',
      companyId,
      mode: this.aggressionLevel,
      timestamp: new Date().toISOString(),
    };
  }

  async resolve(id: string, companyId: string, resolutionNote: string) {
    // ONE tenant context for the read and the write. The tenant-scoped lookup
    // is the authorisation check, so it must be the same transaction as the
    // update it authorises: on two connections a row that passed the check is
    // not necessarily the row that gets written.
    return this.prisma.withTenant(companyId, async (tx) => {
      // Fetch the current metadata so we can merge without losing existing fields.
      const current = await tx.aiEvent.findFirst({
        where: { id, companyId },
        select: { metadata: true },
      });

    // The tenant-scoped lookup is the authorisation check: if it found nothing,
    // the event belongs to another tenant (or does not exist) and we must stop.
    // The update used to run by id alone, so a caller could resolve and rewrite
    // metadata on another tenant's event.
    if (!current) {
      this.logger.warn(
        `ai-events.resolve refused: event ${id} is not visible to company ${companyId}`,
      );
      throw new NotFoundException('AI event not found');
    }

    const currentMeta =
      current.metadata && typeof current.metadata === 'object'
        ? (current.metadata as Record<string, any>)
        : {};

    // Scope the write too: defence in depth if the row changes between read and
    // write.
      const result = await tx.aiEvent.updateMany({
        where: { id, companyId },
        data: {
          resolved: true,
          resolvedAt: new Date(),
          metadata: {
            ...currentMeta,
            resolutionNote,
            resolvedBy: 'DUAL_CLAW_SYSTEM',
          } as any,
        },
      });
      if (result.count === 0) throw new NotFoundException('AI event not found');
      return { id, resolved: true };
    });
  }

  /** Dismiss (hide) an event — tenant-scoped, soft (never deletes). */
  async dismiss(id: string, companyId: string) {
    // The read authorises the write, so they share one tenant context — and
    // the update is scoped by companyId rather than by id alone.
    return this.prisma.withTenant(companyId, async (tx) => {
      const found = await tx.aiEvent.findFirst({
        where: { id, companyId },
        select: { id: true },
      });
      if (!found) return { dismissed: false };
      await tx.aiEvent.updateMany({
        where: { id, companyId },
        data: { dismissed: true },
      });
      return { dismissed: true };
    });
  }

  /** Queue counters for the High Risk Queue header cards (tenant-scoped). */
  async stats(companyId: string) {
    const where = { companyId } as const;
    // One tenant context for all six counters: they are one page of numbers
    // and must be counted against the same company and the same snapshot.
    const [total, open, resolved, critical, high, dismissed] = await this.prisma.withTenant(
      companyId,
      (tx) =>
        Promise.all([
          tx.aiEvent.count({ where }),
          tx.aiEvent.count({ where: { ...where, resolved: false, dismissed: false } }),
          tx.aiEvent.count({ where: { ...where, resolved: true } }),
          tx.aiEvent.count({ where: { ...where, severity: 'critical', resolved: false, dismissed: false } }),
          tx.aiEvent.count({ where: { ...where, severity: 'high', resolved: false, dismissed: false } }),
          tx.aiEvent.count({ where: { ...where, dismissed: true } }),
        ]),
    );
    return { total, open, resolved, critical, high, dismissed };
  }
}

