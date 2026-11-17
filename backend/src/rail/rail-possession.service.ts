import { CronLockService } from '../common/cron-lock/cron-lock.service';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma, RailPossessionStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from '../billing/billing.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../webhooks/outbox.service';
import {
  RAIL_AUDIT_ACTION, RAIL_AUDIT_TARGET, RailActor, railAuditEntry, railSystemAuditEntry, recordRailAudit,
} from './rail-audit';
import { CreatePossessionDto } from './dto/rail-possession.dto';
import { CORRIDOR_CATALOG } from './catalog/corridors.catalog';
import { CorridorIdentity } from './rail-reference';
import { ACTIVE_CONSIGNMENT_STATUSES, ConflictScan, detectPossessionConflicts, isEffectivelyLocked, possessionLockedFrom } from './rail-possession.rules';

/**
 * Possession windows (Annual Plan / 60-day Locked / Ad-hoc Emergency) and automatic conflict detection
 * against the tenant's ACTIVE consignments. Detection is advisory — it raises the alarm (audit + AiEvent
 * + banner); it never blocks a consignment. Consignments that cannot be checked are listed, not assumed clear.
 */
@Injectable()
export class RailPossessionService {
  private readonly logger = new Logger(RailPossessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly cronLock: CronLockService,
  ) {}

  private async assertEntitled(companyId: string): Promise<void> {
    if (!(await this.billing.hasFeature(companyId, 'rail'))) {
      throw new ForbiddenException('Rail & Intermodal is an Enterprise feature. Upgrade your plan to track possession windows.');
    }
  }
  private record(companyId: string, actor: RailActor, action: string, target: { type: string; id: string; name?: string | null }, metadata: Record<string, unknown> = {}) {
    return recordRailAudit(this.audit, this.logger, railAuditEntry(companyId, actor, action, target, metadata));
  }

  /**
   * Corridor identities (DB rows when seeded, otherwise the code catalog —
   * same fallback as the reference service).
   *
   * `tx` is threaded through because this is reached from inside an open
   * transaction as well as outside one, and the network lookup below opens a
   * context of its own. Joining the caller's transaction is what keeps that
   * from nesting — a nested one holds two pooled connections and, once the
   * pool is saturated, deadlocks waiting for the second connection the outer
   * transaction is still holding.
   */
  private async corridors(companyId?: string, tx?: Prisma.TransactionClient): Promise<CorridorIdentity[]> {
    const rows = await this.corridorRows(companyId, tx);
    const source: readonly CorridorIdentity[] = rows.length ? rows : CORRIDOR_CATALOG;
    return source.map((c) => ({ code: c.code, name: c.name, aliases: c.aliases ?? [], workbookRoutes: c.workbookRoutes ?? [] }));
  }

  /**
   * The corridors this tenant can book track on.
   *
   * A corridor belongs to a network, and a possession window is a booking of
   * track, so offering another network's corridors invites an operator to
   * book maintenance on a line that does not exist in their market.
   *
   * Rows with a NULL network are still offered. Those are corridors seeded
   * before this column existed, and treating NULL as "not mine" rather than
   * "not attributed yet" would make every existing corridor vanish the moment
   * this shipped.
   */
  private async corridorRows(companyId?: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? this.prisma;
    const networkId = companyId ? await this.defaultNetworkId(companyId, tx) : null;
    const where = networkId
      ? { isActive: true, OR: [{ networkId }, { networkId: null }] }
      : { isActive: true };
    return db.railCorridorNode.findMany({ where });
  }

  /**
   * The tenant's default network, or null when there is none. Never throws.
   *
   * `scoped` rather than `withTenant`: when a caller already holds a
   * transaction this joins it, and the network lookup stops being a second
   * connection held inside the first.
   */
  private async defaultNetworkId(companyId: string, tx?: Prisma.TransactionClient): Promise<string | null> {
    try {
      // Inside a tenant context, so RLS is active on rail_networks: a tenant
      // sees the shared presets and their own rows and nothing else.
      return await this.prisma.scoped(companyId, tx, async (db: any) => {
        const own = await db.railNetwork.findFirst({ where: { isDefault: true, companyId } });
        if (own?.id) return own.id;
        const preset = await db.railNetwork.findFirst({ where: { isDefault: true, companyId: null } });
        return preset?.id ?? null;
      });
    } catch {
      return null;
    }
  }

  private view<T extends { kind: any; startsAt: Date }>(w: T, now = new Date()) {
    return { ...w, locked: isEffectivelyLocked(w, now), lockedFrom: w.kind === 'ANNUAL_PLAN' ? possessionLockedFrom(w).toISOString() : null };
  }

  async list(companyId: string, filters: { corridorCode?: string; status?: string } = {}, now = new Date()) {
    await this.assertEntitled(companyId);
    const where: Prisma.RailPossessionWindowWhereInput = { companyId };
    if (filters.corridorCode) where.corridorCode = filters.corridorCode;
    if (filters.status) where.status = filters.status as RailPossessionStatus;
    // A possession board with no tenant context matches nothing under RLS, so
    // an operator would see an empty track-occupancy plan — and an empty plan
    // is read as "no engineering work booked", which is the one conclusion a
    // possession board must never invite.
    const rows = await this.prisma.withTenant(companyId, (tx) =>
      tx.railPossessionWindow.findMany({ where, orderBy: { startsAt: 'asc' }, take: 300 }));
    return rows.map((w) => this.view(w, now));
  }

  /** Conflicts between this tenant's live windows and its active consignments (optionally one consignment). */
  async conflicts(companyId: string, consignmentId?: string, now = new Date()): Promise<ConflictScan> {
    await this.assertEntitled(companyId);
    return this.scan(companyId, consignmentId, now);
  }

  /**
   * Both sides of the scan are read in ONE context.
   *
   * The two reads are a single judgement — which of this tenant's booked trains
   * are inside which of this tenant's track windows — and reading them in
   * separate connections lets them answer from different moments. A conflict
   * report assembled from two snapshots can miss a train that was booked
   * between them, and a missed possession conflict is a train routed onto track
   * that has been handed over for engineering work.
   */
  private async scan(companyId: string, consignmentId: string | undefined, now: Date): Promise<ConflictScan> {
    return this.prisma.withTenant(companyId, async (tx) => {
      const [windows, consignments, corridors] = await Promise.all([
        tx.railPossessionWindow.findMany({ where: { companyId, status: { in: ['PLANNED', 'ACTIVE'] } } }),
        tx.railConsignment.findMany({
          where: { companyId, status: { in: [...ACTIVE_CONSIGNMENT_STATUSES] }, ...(consignmentId ? { id: consignmentId } : {}) },
          select: { id: true, consignmentNumber: true, status: true, corridor: true, plannedDeparture: true, plannedArrival: true, actualDeparture: true, slaHours: true },
          take: 1000,
        }),
        this.corridors(companyId, tx),
      ]);
      return detectPossessionConflicts(windows, consignments, corridors, now);
    });
  }

  async create(companyId: string, dto: CreatePossessionDto, actor: RailActor, now = new Date()) {
    await this.assertEntitled(companyId);
    const corridors = await this.corridors(companyId);
    if (!corridors.some((c) => c.code === dto.corridorCode)) throw new BadRequestException(`Unknown corridor "${dto.corridorCode}".`);
    const startsAt = new Date(dto.startsAt);
    const endsAt = new Date(dto.endsAt);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) throw new BadRequestException('startsAt / endsAt must be valid dates.');
    if (endsAt.getTime() <= startsAt.getTime()) throw new BadRequestException('A possession window must end after it starts.');
    if (endsAt.getTime() < now.getTime() && dto.kind !== 'AD_HOC_EMERGENCY') throw new BadRequestException('A planned possession window cannot lie wholly in the past.');

    const row = await this.prisma.withTenant(companyId, async (tx) => {
      const created = await tx.railPossessionWindow.create({
        data: {
          companyId, corridorCode: dto.corridorCode, kind: dto.kind, status: 'PLANNED', title: dto.title.trim(), location: dto.location ?? null,
          description: dto.description ?? null, imReference: dto.imReference ?? null, startsAt, endsAt,
          noticeGivenAt: dto.noticeGivenAt ? new Date(dto.noticeGivenAt) : null, createdById: actor.id, createdByEmail: actor.email,
        },
      });
      await this.outbox.enqueue(tx, companyId, 'rail.possession.created', {
        windowId: created.id, title: created.title, corridorCode: created.corridorCode,
        kind: created.kind, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
      });
      return created;
    });
    await this.record(companyId, actor, RAIL_AUDIT_ACTION.POSSESSION_CREATED, { type: RAIL_AUDIT_TARGET.POSSESSION, id: row.id, name: row.title },
      { corridorCode: row.corridorCode, kind: row.kind, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() });

    // Automatic detection: does the new window clash with a consignment that is already booked?
    const scan = await this.scan(companyId, undefined, now);
    const mine = scan.conflicts.filter((c) => c.windowId === row.id);
    if (mine.length) {
      await this.record(companyId, actor, RAIL_AUDIT_ACTION.POSSESSION_CONFLICT_DETECTED, { type: RAIL_AUDIT_TARGET.POSSESSION, id: row.id, name: row.title },
        { conflicts: mine.map((c) => ({ consignment: c.consignmentNumber, overlapHours: c.overlapHours, severity: c.severity })) });
      try {
        // The alarm is best-effort — a possession is not lost because its
        // banner failed — but "best-effort" describes the FAILURE, not the
        // tenant. The row still carries this tenant's companyId, so it is still
        // written inside this tenant's context: under RLS an insert with no
        // app.company_id set is refused outright, and the alarm would simply
        // never appear, silently, from Phase 2 onward.
        await this.prisma.scoped(companyId, undefined, (db) =>
          db.aiEvent.create({
            data: {
              companyId, type: 'RAIL_POSSESSION_CONFLICT', severity: mine.some((c) => c.severity === 'HARD') ? 'high' : 'medium', sourceType: 'RAIL_POSSESSION', sourceId: row.id,
              title: `Possession "${row.title}" overlaps ${mine.length} consignment(s)`,
              body: mine.map((c) => `${c.consignmentNumber}: ${c.overlapHours} h (${c.severity})`).join('; '),
            },
          }));
      } catch { /* best-effort */ }
    }
    return { window: this.view(row, now), conflicts: mine, unscheduled: scan.unscheduled, unresolved: scan.unresolved };
  }

  private async setStatus(companyId: string, id: string, to: RailPossessionStatus, from: RailPossessionStatus[], actor: RailActor, action: string) {
    await this.assertEntitled(companyId);
    // The guard and the write share ONE transaction.
    //
    // The guard asks "may this window become `to`?" and the write has to be
    // answered against the same state that question was asked of. Read the
    // window in one connection and write it in another, and an operator who
    // moves the window in between is overwritten by a decision made about a
    // status that no longer exists — a possession window is a safety boundary,
    // so the cost is not a stale row but a crew told the track state is
    // something it is not. The compare-and-set below would still catch it;
    // reading in the same snapshot is what makes the two agree rather than
    // merely collide.
    const { window: w, updated } = await this.prisma.withTenant(companyId, async (tx) => {
      const window = await this.prisma.scoped(companyId, tx, (db) =>
        db.railPossessionWindow.findFirst({ where: { id, companyId } }));
      if (!window) throw new NotFoundException('Possession window not found');
      if (!from.includes(window.status)) throw new BadRequestException(`A ${window.status} possession window cannot become ${to}.`);
      // Compare-and-set on the status the guard above accepted. A possession
      // window is a safety boundary — the track is handed over for
      // engineering work — so two operators cancelling and completing the
      // same window must not both publish.
      const { count } = await tx.railPossessionWindow.updateMany({
        where: { id, companyId, status: window.status },
        data: { status: to },
      });
      if (count === 0) {
        throw new ConflictException(
          `This possession window was already moved from ${window.status} by someone else.`,
        );
      }
      const u = await tx.railPossessionWindow.findFirstOrThrow({ where: { id, companyId } });
      await this.outbox.enqueue(tx, companyId, 'rail.possession.status_changed', {
        windowId: id, title: window.title, corridorCode: window.corridorCode, from: window.status, to,
      });
      return { window, updated: u };
    });
    await this.record(companyId, actor, action, { type: RAIL_AUDIT_TARGET.POSSESSION, id, name: w.title }, { from: w.status, to });
    return this.view(updated);
  }

  cancel(companyId: string, id: string, actor: RailActor) {
    return this.setStatus(companyId, id, 'CANCELLED', ['PLANNED', 'ACTIVE'], actor, RAIL_AUDIT_ACTION.POSSESSION_CANCELLED);
  }
  complete(companyId: string, id: string, actor: RailActor) {
    return this.setStatus(companyId, id, 'COMPLETED', ['PLANNED', 'ACTIVE'], actor, RAIL_AUDIT_ACTION.POSSESSION_COMPLETED);
  }

  /** PLANNED → ACTIVE when its time arrives, ACTIVE/PLANNED → COMPLETED once it has passed. Hourly, platform-wide. */
  async runStatusSweep(now = new Date()) {
    const due = await this.prisma.railPossessionWindow.findMany({ where: { status: { in: ['PLANNED', 'ACTIVE'] }, startsAt: { lt: now } } });
    let activated = 0;
    let completed = 0;
    for (const w of due) {
      const to: RailPossessionStatus = w.endsAt.getTime() < now.getTime() ? 'COMPLETED' : 'ACTIVE';
      if (to === w.status) continue;
      // Pin the status this sweep read. `setStatus` already compares-and-sets,
      // but this path did not, and the gap is a real one: the sweep reads every
      // PLANNED/ACTIVE window and writes them one at a time, so an operator who
      // cancels a window while the sweep is mid-run has that cancellation
      // overwritten. A window cancelled and then swept back to ACTIVE is a
      // safety signal reversing itself, which is worse than a missed sweep —
      // the next hour tries again.
      const moved = await this.prisma.railPossessionWindow.updateMany({
        // `companyId` is named even though this sweep runs across every tenant
        // and the id alone is unique. It costs nothing and it is the whole
        // difference if that ever stops being true — an id reused across
        // tenants, or a sweep rewritten to run inside one — at which point a
        // bare `where: { id }` reaches into another tenant's safety boundary.
        where: { id: w.id, companyId: w.companyId, status: w.status },
        data: { status: to },
      });
      if (moved.count === 0) continue; // someone moved it first — theirs wins
      to === 'ACTIVE' ? (activated += 1) : (completed += 1);
      await recordRailAudit(this.audit, this.logger, railSystemAuditEntry(w.companyId, to === 'ACTIVE' ? RAIL_AUDIT_ACTION.POSSESSION_ACTIVATED : RAIL_AUDIT_ACTION.POSSESSION_COMPLETED,
        { type: RAIL_AUDIT_TARGET.POSSESSION, id: w.id, name: w.title }, { from: w.status, to }));
    }
    return { activated, completed };
  }

  @Cron(CronExpression.EVERY_HOUR)
  async scheduledSweep() {
    const __cronResult = await this.cronLock.run('rail:possession-sweep', 3600 * 1000, async () => {
      try { await this.runStatusSweep(); } catch (err) { this.logger.warn(`Possession status sweep failed: ${err}`); }
    });
    return __cronResult ?? undefined;
  }
}
