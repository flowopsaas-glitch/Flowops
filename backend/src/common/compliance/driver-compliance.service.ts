import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService } from '../../audit/audit.service';
import { assertCompanyId, PrismaService } from '../../prisma/prisma.service';
import {
  DriverComplianceOptions,
  DriverComplianceResult,
  DriverComplianceSnapshot,
  describeCompliance,
  evaluateDriverCompliance,
} from './driver-compliance.policy';

/**
 * DriverComplianceService — the ONLY place compliance is decided.
 *
 * Every path that puts a driver on a parcel must call this service before it
 * writes:
 *   - AutoDispatchService.dispatch()/suggest()      (auto dispatch)
 *   - WaybillsService.assignDriver()                (manual assignment)
 *   - LogisticsOpsService.autoReassignAtDestination (hub auto-reassign)
 *   - DriverPortalService.confirmLinehaulDelivery()  (linehaul hand-off)
 *   - RoutingService.optimize*() when a driverId is given (route creation)
 *
 * The service is deliberately strict about tenancy: the driver is loaded with
 * `{ id, companyId }` and a driver that exists in another tenant is reported as
 * not found — never as "compliant" because the caller only passed an id.
 */
@Injectable()
export class DriverComplianceService {
  private readonly logger = new Logger(DriverComplianceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Operational policy switches come from the environment, read per call so a
   *  rollout decision does not need a redeploy on every node. */
  private options(overrides: DriverComplianceOptions = {}): DriverComplianceOptions {
    const requireDocuments =
      overrides.requireDocuments ?? process.env.DRIVER_REQUIRE_DOCUMENTS === 'true';
    const warningWindowDays = overrides.warningWindowDays ?? this.numberFromEnv('DRIVER_EXPIRY_WARNING_DAYS', 14);
    return { ...overrides, requireDocuments, warningWindowDays };
  }

  private numberFromEnv(name: string, fallback: number): number {
    const raw = process.env[name];
    if (raw == null || raw === '') return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  }

  /**
   * Load the compliance snapshot for one driver in one tenant.
   * Throws NotFoundException when the driver does not exist in that company.
   *
   * Pass `tx` when calling from inside an active `withTenant` block so both
   * the driver read and the critical safety-alert count join the caller's
   * transaction instead of opening a second pooled connection.
   */
  async snapshot(
    driverId: string,
    companyId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<DriverComplianceSnapshot> {
    if (
      typeof driverId !== 'string' ||
      !driverId.trim() ||
      typeof companyId !== 'string' ||
      !companyId.trim()
    ) {
      throw new NotFoundException('Driver not found');
    }

    const { driver, counts } = await this.prisma.scoped(companyId, tx, async (db) => {
      const driver = await db.driver.findFirst({
        where: { id: driverId, companyId },
        select: {
          id: true,
          name: true,
          companyId: true,
          isActive: true,
          status: true,
          licenseExpiry: true,
          insuranceExpiry: true,
          backgroundCheckExpiry: true,
          nextServiceDate: true,
          currentKm: true,
          nextServiceKm: true,
          complianceHold: true,
          complianceHoldReason: true,
        },
      });

      if (!driver) throw new NotFoundException('Driver not found');

      // Unresolved CRITICAL safety alerts are part of the snapshot: a driver
      // with an open critical alert must not be dispatched. One query, inside
      // the same tenant context, shared with the fleet report so the two can
      // never disagree.
      const counts = await this.criticalAlertCounts(companyId, [driverId], db);
      return { driver, counts };
    });

    const criticalSafetyAlerts = counts ? counts.get(driverId) ?? 0 : null;

    // `driverId` is the public shape of the snapshot; the row's `id` is the
    // same value, so callers never have to remember which to read.
    return { ...driver, driverId: driver.id, criticalSafetyAlerts };
  }

  /**
   * Unresolved CRITICAL safety alerts per driver, in one grouped query.
   *
   * Returns `null` — not an empty map — when the check could not run, because
   * "we could not check" and "there are none" must not collapse into the same
   * answer. The policy blocks on `null`.
   *
   * `db` is deliberately required (no bare `this.prisma` default) so callers
   * inside `snapshot` (`scoped`) and `fleetReport` (`withTenant`) always run
   * the read against `safety_alerts` under the active tenant context.
   */
  private async criticalAlertCounts(
    companyId: string,
    driverIds: string[],
    db: Prisma.TransactionClient,
  ): Promise<Map<string, number> | null> {
    if (!driverIds.length) return new Map();
    // Older schemas or minimal test doubles may not carry the model at all;
    // that is unavailability, not a clean record.
    if (typeof (db as any)?.safetyAlert?.groupBy !== 'function') return null;

    // On PostgreSQL, a failing statement inside an active transaction aborts
    // the entire transaction (25P02). Wrap in a SAVEPOINT when the tx exposes
    // `$executeRawUnsafe` so a degraded safety-alert check rolls back only to
    // the savepoint rather than poisoning subsequent writes on the same `tx`
    // (such as `recordEvidence` or `CollectionsService#confirmCollected`).
    const canSavepoint = typeof (db as any)?.$executeRawUnsafe === 'function';
    let savepointOpen = false;
    try {
      if (canSavepoint) {
        await (db as any).$executeRawUnsafe('SAVEPOINT flowops_compliance_alerts');
        savepointOpen = true;
      }
      const rows = await db.safetyAlert.groupBy({
        by: ['driverId'],
        where: { companyId, driverId: { in: driverIds }, riskLevel: 'CRITICAL', acknowledged: false },
        _count: { _all: true },
      });
      return new Map(
        (rows as Array<{ driverId: string; _count?: { _all?: number } }>).map((row) => [
          row.driverId,
          row._count?._all ?? 0,
        ]),
      );
    } catch (err: any) {
      if (savepointOpen) {
        await (db as any)
          .$executeRawUnsafe('ROLLBACK TO SAVEPOINT flowops_compliance_alerts')
          .catch(() => undefined);
      }
      this.logger.warn(`Safety-alert check unavailable for company ${companyId}: ${err?.message ?? err}`);
      return null;
    } finally {
      if (savepointOpen) {
        await (db as any)
          .$executeRawUnsafe('RELEASE SAVEPOINT flowops_compliance_alerts')
          .catch(() => undefined);
      }
    }
  }

  /** Evaluate without throwing — for filtering candidate lists. */
  async evaluate(
    driverId: string,
    companyId: string,
    options: DriverComplianceOptions = {},
    tx?: Prisma.TransactionClient,
  ): Promise<DriverComplianceResult> {
    const snapshot = await this.snapshot(driverId, companyId, tx);
    return evaluateDriverCompliance(snapshot, this.options(options));
  }

  /**
   * Evaluate a snapshot already in memory (e.g. the driver row a dispatch query
   * just returned) — avoids an extra round trip on hot paths.
   */
  evaluateSnapshot(
    snapshot: DriverComplianceSnapshot,
    options: DriverComplianceOptions = {},
  ): DriverComplianceResult {
    return evaluateDriverCompliance(snapshot, this.options(options));
  }

  /**
   * Throw unless the driver may be dispatched. Callers that mutate must call
   * this BEFORE writing anything, inside the same request that performs the
   * write, so a policy change cannot be raced by a long-lived UI session.
   */
  async assertDispatchable(
    driverId: string,
    companyId: string,
    options: DriverComplianceOptions = {},
    tx?: Prisma.TransactionClient,
  ): Promise<DriverComplianceResult> {
    const result = await this.evaluate(driverId, companyId, options, tx);
    if (!result.compliant) {
      // 403 + the exact policy reasons: a dispatcher must be able to fix the
      // cause without reading server logs.
      throw new ForbiddenException(
        `Driver ${driverId} is not dispatchable (${result.blockers
          .map((b) => b.code)
          .join(', ')}): ${describeCompliance(result)}`,
      );
    }
    return result;
  }

  /**
   * Filter a list of candidate snapshots (or ids) down to the dispatchable ones.
   * Used by auto-dispatch so a non-compliant driver is never even scored.
   */
  filterDispatchable<T extends DriverComplianceSnapshot>(
    snapshots: T[],
    options: DriverComplianceOptions = {},
  ): Array<{ snapshot: T; compliance: DriverComplianceResult }> {
    return snapshots
      .map((snapshot) => ({ snapshot, compliance: this.evaluateSnapshot(snapshot, options) }))
      .filter((row) => row.compliance.compliant);
  }

  // ── Fleet reporting & evidence capture (the ops-side of the policy) ─────────

  /**
   * A fleet-wide compliance report: exactly who is blocked and why, plus the
   * document coverage that says whether `DRIVER_REQUIRE_DOCUMENTS` can be
   * switched on yet.
   *
   * This is the screen operations uses to fix data, so it is deliberately
   * explicit about *what is missing* rather than only reporting a pass/fail.
   */
  async fleetReport(
    companyId: string,
    opts: { status?: string; onlyProblems?: boolean; take?: number } = {},
  ) {
    assertCompanyId(companyId);
    const take = Math.min(Math.max(Number(opts.take) || 200, 1), 500);
    // One context for the fleet read and its grouped critical-alert counts:
    // both `drivers` and `safety_alerts` enforce FORCE ROW LEVEL SECURITY, so
    // under Phase 2 either read outside `withTenant` returns empty or fails the
    // safety check across the entire fleet.
    const { drivers, alertCounts } = await this.prisma.withTenant(companyId, async (tx) => {
      const drivers = await tx.driver.findMany({
        where: { companyId, ...(opts.status ? { status: opts.status as any } : {}) },
        orderBy: [{ name: 'asc' }],
        take,
        select: {
          id: true,
          name: true,
          status: true,
          isActive: true,
          companyId: true,
          licenseExpiry: true,
          insuranceExpiry: true,
          backgroundCheckExpiry: true,
          nextServiceDate: true,
          currentKm: true,
          nextServiceKm: true,
          complianceHold: true,
          complianceHoldReason: true,
        },
      });

      // One grouped query for the whole page. Per-driver counts here would be an
      // N+1 on a 200-row list, and a page that silently omitted the check would
      // report every driver as clear — which is how a fleet report certifies a
      // driver nobody looked at.
      const alertCounts = await this.criticalAlertCounts(
        companyId,
        drivers.map((d) => d.id),
        tx,
      );
      return { drivers, alertCounts };
    });

    const policy = this.policy();
    const rows = drivers.map((driver) => {
      const snapshot: DriverComplianceSnapshot = {
        ...driver,
        driverId: driver.id,
        criticalSafetyAlerts: alertCounts ? alertCounts.get(driver.id) ?? 0 : null,
      };
      const compliance = this.evaluateSnapshot(snapshot, policy);
      return {
        driverId: driver.id,
        name: driver.name,
        status: driver.status,
        isActive: driver.isActive,
        compliant: compliance.compliant,
        dispatchable: compliance.dispatchable,
        blockerCodes: compliance.blockers.map((b) => b.code),
        blockers: compliance.blockers.map((b) => b.message),
        warnings: compliance.warnings.map((w) => w.message),
        unverifiedDocuments: compliance.unverifiedDocuments,
        documents: {
          licenseExpiry: driver.licenseExpiry,
          insuranceExpiry: driver.insuranceExpiry,
          backgroundCheckExpiry: driver.backgroundCheckExpiry,
        },
        service: { nextServiceDate: driver.nextServiceDate, currentKm: driver.currentKm, nextServiceKm: driver.nextServiceKm },
        complianceHold: driver.complianceHold,
      };
    });

    const visible = opts.onlyProblems ? rows.filter((r) => !r.compliant) : rows;

    // Coverage: a driver counts as documented only when all three files carry a
    // date. The percentage is null (not 0%) when the fleet is empty.
    const documented = rows.filter((r) => r.unverifiedDocuments.length === 0).length;
    return {
      generatedAt: new Date(),
      policy,
      summary: {
        drivers: rows.length,
        dispatchable: rows.filter((r) => r.dispatchable).length,
        blocked: rows.filter((r) => !r.compliant).length,
        withWarnings: rows.filter((r) => r.warnings.length > 0).length,
        documented,
        undocumented: rows.length - documented,
        documentCoveragePercentage: rows.length
          ? Math.round((documented / rows.length) * 1000) / 10
          : null,
      },
      /** Whether the fleet is ready for DRIVER_REQUIRE_DOCUMENTS=true. */
      readyToRequireDocuments: rows.length > 0 && documented === rows.length,
      drivers: visible,
    };
  }

  /** The active policy switches, so the UI can show how strict the account is. */
  policy(): { requireDocuments: boolean; warningWindowDays: number; availableStatuses: string[] } {
    const options = this.options();
    return {
      requireDocuments: options.requireDocuments === true,
      warningWindowDays: options.warningWindowDays ?? 14,
      availableStatuses: [...(options.availableStatuses ?? ['AVAILABLE'])],
    };
  }

  /**
   * Record the evidence the policy judges: document expiry dates, the next
   * service date/kms, and the operational hold.
   *
   * Deliberate properties:
   *  - every field is optional and only what was sent is written;
   *  - a null is an explicit "not on file" (it is what makes the policy report
   *    the document as unverified) — so clearing a date is possible and visible;
   *  - the change is audited with before/after, because "who cleared the
   *    insurance date" and "who lifted the hold" are the questions asked after
   *    an incident;
   *  - the response is the re-evaluated compliance result, so the caller sees
   *    the effect of what they just wrote.
   */
  async recordEvidence(
    driverId: string,
    companyId: string,
    patch: {
      licenseExpiry?: string | null;
      insuranceExpiry?: string | null;
      backgroundCheckExpiry?: string | null;
      nextServiceDate?: string | null;
      currentKm?: number | null;
      nextServiceKm?: number | null;
      complianceHold?: boolean | null;
      complianceHoldReason?: string | null;
    },
    actor?: { id?: string; email?: string; name?: string; role?: string },
  ) {
    if (
      typeof driverId !== 'string' ||
      !driverId.trim() ||
      typeof companyId !== 'string' ||
      !companyId.trim()
    ) {
      throw new NotFoundException('Driver not found');
    }
    if (!patch || Object.keys(patch).length === 0) {
      throw new BadRequestException('No compliance fields supplied');
    }

    // Read `before`, validate against it, write the update, and re-read `after`
    // inside ONE tenant context / pooled connection so all queries share
    // `app.company_id` (under Postgres default READ COMMITTED, `after` sees
    // this transaction's own write; `drivers` FORCE ROW LEVEL SECURITY still
    // binds the update to `companyId`).
    const { beforeName, changes, after } = await this.prisma.withTenant(companyId, async (tx) => {
      const before = await this.snapshot(driverId, companyId, tx);

      const data: Record<string, unknown> = {};
      const changes: Record<string, { from: unknown; to: unknown }> = {};

      const dateField = (key: keyof typeof patch & string, label: string) => {
        if (!(key in patch)) return;
        const raw = patch[key];
        let value: Date | null = null;
        if (raw != null && raw !== '') {
          const parsed = new Date(raw as string);
          if (Number.isNaN(parsed.getTime())) {
            throw new BadRequestException(`${label} is not a valid date`);
          }
          value = parsed;
        }
        data[key] = value;
        changes[key] = { from: (before as any)[key] ?? null, to: value };
      };

      dateField('licenseExpiry', 'Licence expiry');
      dateField('insuranceExpiry', 'Insurance expiry');
      dateField('backgroundCheckExpiry', 'Background-check expiry');
      dateField('nextServiceDate', 'Next service date');

      const numberField = (key: 'currentKm' | 'nextServiceKm', label: string) => {
        if (!(key in patch)) return;
        const raw = patch[key];
        if (raw == null || raw === ('' as any)) {
          data[key] = null;
          changes[key] = { from: (before as any)[key] ?? null, to: null };
          return;
        }
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 0) {
          throw new BadRequestException(`${label} must be a non-negative number`);
        }
        data[key] = parsed;
        changes[key] = { from: (before as any)[key] ?? null, to: parsed };
      };

      numberField('currentKm', 'Odometer reading');
      numberField('nextServiceKm', 'Next service odometer');

      if ('complianceHold' in patch) {
        if (patch.complianceHold == null) {
          throw new BadRequestException('complianceHold must be true or false when provided');
        }
        data.complianceHold = patch.complianceHold;
        changes.complianceHold = { from: before.complianceHold ?? false, to: patch.complianceHold };
      }
      if ('complianceHoldReason' in patch) {
        const reason = patch.complianceHoldReason?.toString().trim() || null;
        data.complianceHoldReason = reason;
        changes.complianceHoldReason = { from: before.complianceHoldReason ?? null, to: reason };
      }
      if (data.complianceHold === false && data.complianceHoldReason === undefined) {
        // Lifting a hold clears the stale reason, so the driver card is not left
        // showing why they were suspended after they were reinstated.
        data.complianceHoldReason = null;
        changes.complianceHoldReason = { from: before.complianceHoldReason ?? null, to: null };
      }
      // A hold without a reason is unactionable for the next person on shift —
      // reject both placing a hold with a blank reason and clearing the reason
      // while a hold remains active.
      const resultingHold =
        'complianceHold' in data ? (data.complianceHold as boolean) : Boolean(before.complianceHold);
      const resultingReason =
        'complianceHoldReason' in data ? data.complianceHoldReason : before.complianceHoldReason;
      if (resultingHold && !resultingReason) {
        throw new BadRequestException('A compliance hold requires a reason (complianceHoldReason)');
      }

      if (Object.keys(data).length === 0) {
        throw new BadRequestException('No compliance fields supplied');
      }

      await tx.driver.update({ where: { id: driverId }, data: data as any });
      const after = await this.snapshot(driverId, companyId, tx);
      return { beforeName: (before as any).name ?? null, changes, after };
    });

    void this.audit.record({
      action: 'driver.compliance_evidence_updated',
      actorType: 'tenant',
      actorId: actor?.id ?? null,
      actorEmail: actor?.email ?? null,
      targetType: 'driver',
      targetId: driverId,
      targetName: beforeName,
      metadata: { companyId, changes, actorRole: actor?.role ?? null, module: 'compliance' },
    });

    return {
      driverId,
      changed: Object.keys(changes),
      compliance: this.evaluateSnapshot(after),
    };
  }

}
