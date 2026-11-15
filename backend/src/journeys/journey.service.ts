import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import {
  JourneyStatus,
  JourneyStageStatus,
  JourneyUpdateStatus,
  JourneyUpdateType,
  JourneyStageType,
} from '@prisma/client';
import { chatMessageKey } from '../driver-portal/chat-idempotency';

type UpdatePayload = {
  type: JourneyUpdateType;
  message: string;
  clientMessageId?: string | undefined;
  deviceOccurredAt?: Date | null;
  stageId?: string | null;
};

/**
 * Journey truth + communication (WP2 slice).
 *
 * A Journey is a tenant-scoped container of ordered planned stages. A driver
 * assigned to a journey sends updates against stages; the dispatcher receives,
 * acknowledges, assigns and resolves. Times are labelled by provenance:
 * deviceOccurredAt (driver-claimed) vs serverReceivedAt (server-observed).
 * Corrections append; they never silently overwrite history.
 *
 * Tenant-scoped throughout: every operation filters by companyId so a driver
 * or dispatcher can only touch their own tenant's journeys.
 */
@Injectable()
export class JourneyService {
  private readonly logger = new Logger(JourneyService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  // ── Journey lifecycle (office/dispatch) ──────────────────────────────────

  async createJourney(companyId: string, data: {
    reference: string;
    driverId?: string | null;
    origin?: string | null;
    destination?: string | null;
    plannedStart?: Date | null;
    plannedEnd?: Date | null;
  }) {
    if (!data.reference || !data.reference.trim()) {
      throw new BadRequestException('Journey reference is required');
    }

    // The driver check authorises the journey, so the two share one tenant
    // context: on separate connections a driver that passed the check is not
    // guaranteed to still be in this company when the journey is written.
    const journey = await this.prisma.withTenant(companyId, async (tx) => {
      if (data.driverId) {
        const driver = await tx.driver.findFirst({
          where: { id: data.driverId, companyId },
          select: { id: true },
        });
        if (!driver) throw new NotFoundException('Driver not found in this company');
      }

      return tx.journey.create({
        data: {
          company: { connect: { id: companyId } },
          reference: data.reference.trim(),
          ...(data.driverId ? { driver: { connect: { id: data.driverId } } } : {}),
          origin: data.origin ?? null,
          destination: data.destination ?? null,
          plannedStart: data.plannedStart ?? null,
          plannedEnd: data.plannedEnd ?? null,
          status: JourneyStatus.PLANNED,
        },
        include: { driver: { select: { id: true, name: true, phone: true } } },
      });
    });

    await this.audit.record({
      actorId: null, // office/dispatch user id to be populated by caller
      actorType: 'tenant',
      action: 'journey.created',
      targetId: journey.id,
      targetType: 'journey',
      metadata: { reference: journey.reference },
    });

    return journey;
  }

  async addStage(companyId: string, journeyId: string, data: {
    stageNumber: number;
    type: JourneyStageType;
    locationName?: string | null;
    locationRef?: string | null;
    plannedAt?: Date | null;
    notes?: string | null;
  }) {
    // The journey check, the uniqueness check and the insert share one
    // transaction. The uniqueness check is a check-then-insert, so on separate
    // connections two concurrent adds for the same stage number can both read
    // "free" and both insert. One transaction narrows that window; closing it
    // properly needs a unique index on (journeyId, stageNumber), which is a
    // migration and out of scope here.
    const stage = await this.prisma.withTenant(companyId, async (tx) => {
      const journey = await tx.journey.findFirst({
        where: { id: journeyId, companyId },
        select: { id: true },
      });
      if (!journey) throw new NotFoundException('Journey not found');

      const existing = await tx.journeyStage.findFirst({
        where: { journeyId, companyId, stageNumber: data.stageNumber },
        select: { id: true },
      });
      if (existing) throw new ConflictException('Stage number already exists in this journey');

      return tx.journeyStage.create({
        data: {
          company: { connect: { id: companyId } },
          journey: { connect: { id: journeyId } },
          stageNumber: data.stageNumber,
          type: data.type,
          locationName: data.locationName ?? null,
          locationRef: data.locationRef ?? null,
          plannedAt: data.plannedAt ?? null,
          status: JourneyStageStatus.PLANNED,
          notes: data.notes ?? null,
        },
      });
    });

    await this.audit.record({
      actorId: null,
      actorType: 'tenant',
      action: 'journey.stage.added',
      targetId: stage.id,
      targetType: 'journey_stage',
      metadata: { journeyId, stageNumber: data.stageNumber, type: data.type },
    });

    return stage;
  }

  async assignDriver(companyId: string, journeyId: string, driverId: string) {
    // Both lookups authorise the assignment, so all three statements share one
    // tenant context: the driver approved by the check is the driver written.
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const journey = await tx.journey.findFirst({
        where: { id: journeyId, companyId },
        select: { id: true, driverId: true },
      });
      if (!journey) throw new NotFoundException('Journey not found');

      const driver = await tx.driver.findFirst({
        where: { id: driverId, companyId, isActive: true },
        select: { id: true },
      });
      if (!driver) throw new NotFoundException('Driver not found in this company');

      return tx.journey.update({
        where: { id: journeyId },
        data: { driverId },
        include: { driver: { select: { id: true, name: true, phone: true } } },
      });
    });

    await this.audit.record({
      actorId: null,
      actorType: 'tenant',
      action: 'journey.driver.assigned',
      targetId: journeyId,
      targetType: 'journey',
      metadata: { driverId },
    });

    return updated;
  }

  async getJourney(companyId: string, journeyId: string) {
    const journey = await this.prisma.withTenant(companyId, (tx) =>
      tx.journey.findFirst({
        where: { id: journeyId, companyId },
        include: {
          driver: { select: { id: true, name: true, phone: true, vehicleReg: true } },
          stages: {
            orderBy: { stageNumber: 'asc' },
            include: {
              updates: {
                orderBy: { createdAt: 'desc' },
                take: 5,
              },
            },
          },
          updates: {
            orderBy: { createdAt: 'desc' },
            take: 10,
          },
        },
      }),
    );
    if (!journey) throw new NotFoundException('Journey not found');
    return journey;
  }

  async listJourneys(companyId: string, status?: JourneyStatus) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.journey.findMany({
        where: { companyId, ...(status ? { status } : {}) },
        include: {
          driver: { select: { id: true, name: true, vehicleReg: true, status: true } },
          _count: { select: { stages: true, updates: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  /**
   * The driver's own journeys.
   *
   * Scoped by companyId AND the assigned driver, so a driver sees their work
   * and nothing else. Unassigned journeys are not listed here: a journey only
   * becomes a driver's when dispatch assigns it.
   */
  /**
   * The driver's own journeys.
   *
   * Scoped by companyId AND the assigned driver, so a driver sees their work
   * and nothing else. Unassigned journeys are not listed here: a journey only
   * becomes a driver's when dispatch assigns it.
   *
   * Runs inside withTenant so the session carries app.company_id alongside the
   * explicit where clause. The where clause is what isolates today; the context
   * is what lets this query keep working once RLS is enforced under a
   * non-superuser role. New tenant queries are required to be contextualised —
   * see scripts/tenant-context-coverage.mjs.
   */
  async listDriverJourneys(driverId: string, companyId: string, status?: JourneyStatus) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.journey.findMany({
        where: {
          companyId,
          driverId,
          ...(status ? { status } : {}),
          // Completed and cancelled journeys stay readable for the shift so the
          // driver can still read back what they ran. Filtering is the caller's
          // choice, not ours.
        },
        include: {
          stages: {
            orderBy: { stageNumber: 'asc' },
            // Field names must match the model exactly: a `select` naming a
            // column that does not exist is a type error under the real
            // client, but not under the offline stub — so it would otherwise
            // reach production and quietly evaluate to undefined.
            select: {
              id: true,
              stageNumber: true,
              type: true,
              locationName: true,
              plannedAt: true,
              status: true,
            },
          },
          _count: { select: { updates: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    );
  }

  // ── Driver-originated update (with idempotency + time provenance) ────────

  async sendUpdate(
    driverId: string,
    companyId: string,
    journeyId: string,
    data: UpdatePayload,
  ) {
    if (!data.message || !data.message.trim()) {
      throw new BadRequestException('Update message is required');
    }
    if (data.message.length > 4000) {
      throw new BadRequestException('Update message is too long');
    }

    // The three authorisation reads share one tenant context, so the
    // assignment, the journey and the stage are all judged against one
    // snapshot rather than three.
    await this.prisma.withTenant(companyId, async (tx) => {
      const driver = await tx.driver.findFirst({
        where: { id: driverId, companyId, isActive: true },
        select: { id: true },
      });
      if (!driver) throw new NotFoundException('Driver not found');

      const journey = await tx.journey.findFirst({
        where: { id: journeyId, companyId },
        select: { id: true, driverId: true },
      });
      if (!journey) throw new NotFoundException('Journey not found');
      if (journey.driverId && journey.driverId !== driverId) {
        throw new BadRequestException('Driver is not assigned to this journey');
      }

      // Validate stage belongs to this journey if provided
      if (data.stageId) {
        const stage = await tx.journeyStage.findFirst({
          where: { id: data.stageId, journeyId, companyId },
          select: { id: true },
        });
        if (!stage) throw new NotFoundException('Stage not found in this journey');
      }
    });

    const key = data.clientMessageId ? chatMessageKey(data.clientMessageId) : undefined;
    const payload: UpdatePayload & { serverReceivedAt: Date } = {
      type: data.type,
      message: data.message.trim(),
      clientMessageId: key,
      deviceOccurredAt: data.deviceOccurredAt ?? null,
      stageId: data.stageId ?? null,
      serverReceivedAt: new Date(),
    };

    try {
      // Its own short context rather than the one above: a P2002 aborts the
      // transaction it happens in, and the catch below then has to read the
      // conflicting row on a fresh connection.
      const update = await this.prisma.withTenant(companyId, (tx) =>
        tx.journeyUpdate.create({
          data: {
            journeyId,
            companyId,
            type: payload.type,
            message: payload.message,
            ...(key ? { clientMessageId: key } : {}),
            deviceOccurredAt: payload.deviceOccurredAt,
            stageId: payload.stageId,
            status: JourneyUpdateStatus.PENDING,
          },
          include: {
            stage: { select: { id: true, stageNumber: true, type: true, locationName: true } },
          },
        }),
      );

      await this.audit.record({
        actorId: driverId,
        actorType: 'tenant',
        action: 'journey.update.sent',
        targetId: update.id,
        targetType: 'journey_update',
        metadata: {
          journeyId,
          type: payload.type,
          deviceOccurredAt: payload.deviceOccurredAt,
        },
      });

      return update;
    } catch (error) {
      // Database unique index is the concurrency barrier for idempotent retries.
      if (!key || (error as { code?: string })?.code !== 'P2002') throw error;
      const existing = await this.prisma.withTenant(companyId, (tx) =>
        tx.journeyUpdate.findFirst({
          where: { journeyId, companyId, clientMessageId: key },
          include: {
            stage: { select: { id: true, stageNumber: true, type: true, locationName: true } },
          },
        }),
      );
      if (!existing) throw error;
      if (existing.message !== payload.message) {
        throw new ConflictException('clientMessageId was already used for a different message');
      }
      return existing;
    }
  }

  // ── Dispatcher acknowledgment / resolution ───────────────────────────────

  async acknowledgeUpdate(
    companyId: string,
    updateId: string,
    acknowledgedBy: string,
  ) {
    // The lookup authorises the write, so the two share one tenant context.
    // The row that was read is handed back out because the audit trail below
    // records its journeyId — kept inside the closure it would be out of scope
    // there, and the audit would have nothing to name.
    const { existing: update, acknowledged } = await this.prisma.withTenant(companyId, async (tx) => {
      const existing = await tx.journeyUpdate.findFirst({
        where: { id: updateId, companyId },
        include: { journey: { select: { id: true, driverId: true } } },
      });
      if (!existing) throw new NotFoundException('Journey update not found');

      return {
        existing,
        acknowledged: await tx.journeyUpdate.update({
          where: { id: updateId },
          data: {
            status: JourneyUpdateStatus.ACKNOWLEDGED,
          },
          include: {
            stage: { select: { id: true, stageNumber: true, type: true, locationName: true } },
          },
        }),
      };
    });

    await this.audit.record({
      actorId: acknowledgedBy,
      actorType: 'tenant',
      action: 'journey.update.acknowledged',
      targetId: updateId,
      targetType: 'journey_update',
      metadata: { journeyId: update.journeyId },
    });

    return acknowledged;
  }

  async resolveUpdate(
    companyId: string,
    updateId: string,
    resolvedBy: string,
    resolutionNote?: string | null,
  ) {
    // The lookup authorises the write, so the two share one tenant context.
    // The row that was read is handed back out because the audit trail below
    // records its journeyId — kept inside the closure it would be out of scope
    // there, and the audit would have nothing to name.
    const { existing: update, resolved } = await this.prisma.withTenant(companyId, async (tx) => {
      const existing = await tx.journeyUpdate.findFirst({
        where: { id: updateId, companyId },
        include: { journey: { select: { id: true, driverId: true } } },
      });
      if (!existing) throw new NotFoundException('Journey update not found');

      return {
        existing,
        resolved: await tx.journeyUpdate.update({
          where: { id: updateId },
          data: {
            status: JourneyUpdateStatus.RESOLVED,
          },
          include: {
            stage: { select: { id: true, stageNumber: true, type: true, locationName: true } },
          },
        }),
      };
    });

    await this.audit.record({
      actorId: resolvedBy,
      actorType: 'tenant',
      action: 'journey.update.resolved',
      targetId: updateId,
      targetType: 'journey_update',
      metadata: { journeyId: update.journeyId, resolutionNote },
    });

    return resolved;
  }

  async getJourneyUpdates(
    companyId: string,
    journeyId: string,
    limit = 50,
    skip = 0,
  ) {
    // The journey check authorises the listing, so both share one context.
    const { journey, updates } = await this.prisma.withTenant(companyId, async (tx) => {
      const journey = await tx.journey.findFirst({
        where: { id: journeyId, companyId },
        select: {
          id: true,
          driver: { select: { id: true, name: true } },
        },
      });
      if (!journey) throw new NotFoundException('Journey not found');

      const updates = await tx.journeyUpdate.findMany({
        where: { journeyId, companyId },
        include: {
          stage: { select: { id: true, stageNumber: true, type: true, locationName: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: Math.min(Math.max(limit, 1), 100),
        skip: Math.max(skip, 0),
      });
      return { journey, updates };
    });
    return updates.map((update) => ({ ...update, driver: journey.driver }));
  }

  // ── Journey status transitions (office) ──────────────────────────────────

  async updateJourneyStatus(
    companyId: string,
    journeyId: string,
    status: JourneyStatus,
  ) {
    // One tenant context for the read and the write: the timestamps are only
    // stamped if the row read here does not already have them, so the read and
    // the write must see the same row. On two connections a concurrent
    // transition could set actualStart in between and this would re-stamp it.
    return this.prisma.withTenant(companyId, async (tx) => {
      const journey = await tx.journey.findFirst({
        where: { id: journeyId, companyId },
        select: { id: true, status: true, actualStart: true, actualEnd: true },
      });
      if (!journey) throw new NotFoundException('Journey not found');

      const data: { status: JourneyStatus; actualStart?: Date; actualEnd?: Date } = { status };
      if (status === JourneyStatus.IN_TRANSIT && !journey.actualStart) {
        data.actualStart = new Date();
      }
      if (status === JourneyStatus.COMPLETED && !journey.actualEnd) {
        data.actualEnd = new Date();
      }

      return tx.journey.update({
        where: { id: journeyId },
        data,
        include: { driver: { select: { id: true, name: true, vehicleReg: true } } },
      });
    });
  }
}
// CI re-trigger
