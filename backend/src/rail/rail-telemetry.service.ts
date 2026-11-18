import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { Prisma, PrismaClient, RailAlertStatus, RailTelemetryAlertKind } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformPrismaService } from '../prisma/platform-prisma.service';
import { BillingService } from '../billing/billing.service';
import { AuditService } from '../audit/audit.service';
import { OutboxService } from '../webhooks/outbox.service';
import { RAIL_AUDIT_ACTION, RAIL_AUDIT_TARGET, RailActor, railAuditEntry, recordRailAudit } from './rail-audit';
import {
  CreateTelemetryDeviceDto, TelemetryPointDto, UpdateTelemetryDeviceDto,
} from './dto/rail-telemetry.dto';
import {
  distanceKmOver, evaluateIngestAlerts, isSilent, normalisePoint, shouldRaiseAlert, MAX_INGEST_BATCH, ProposedAlert,
} from './rail-telemetry.rules';

export interface IngestResult {
  accepted: number;
  rejected: Array<{ index: number; reasons: string[] }>;
  alertsRaised: string[];
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Telemetry foundations service.
 *
 * Devices authenticate ingest with a bearer token of which only the SHA-256
 * hash is stored — the plaintext is shown exactly once at creation or
 * rotation. Ingest validates every point through the pure rules before it can
 * touch the map, keeps a last-known-position snapshot per device, and raises
 * deduplicated health alerts through the outbox like every other rail event.
 */
@Injectable()
export class RailTelemetryService {
  private readonly logger = new Logger(RailTelemetryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: BillingService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    @Optional() private readonly platformPrisma?: PlatformPrismaService,
  ) {}

  private get platform(): PrismaClient {
    return (this.platformPrisma ?? this.prisma) as unknown as PrismaClient;
  }

  private async assertEntitled(companyId: string): Promise<void> {
    if (!(await this.billing.hasFeature(companyId, 'rail'))) {
      throw new ForbiddenException('Rail & Intermodal is an Enterprise feature. Upgrade your plan to track wagons and locomotives.');
    }
  }

  private record(companyId: string, actor: RailActor, action: string, target: { type: string; id: string; name?: string | null }, metadata: Record<string, unknown> = {}) {
    return recordRailAudit(this.audit, this.logger, railAuditEntry(companyId, actor, action, target, metadata));
  }

  private issueToken(): { token: string; hash: string; prefix: string } {
    const token = randomBytes(24).toString('base64url');
    return { token, hash: hashToken(token), prefix: token.slice(0, 8) };
  }

  // ── Device registry ──────────────────────────────────────────────────────

  async createDevice(companyId: string, dto: CreateTelemetryDeviceDto, actor: RailActor) {
    await this.assertEntitled(companyId);
    const cred = this.issueToken();
    let device;
    try {
      device = await this.prisma.withTenant(companyId, async (tx) => {
        const d = await tx.railDevice.create({
          data: {
            companyId,
            deviceCode: dto.deviceCode.trim(),
            kind: dto.kind ?? 'WAGON_TRACKER',
            label: dto.label ?? null,
            wagonNumber: dto.wagonNumber ?? null,
            locoReference: dto.locoReference ?? null,
            simRef: dto.simRef ?? null,
            speedLimitKph: dto.speedLimitKph ?? null,
            batteryThresholdPct: dto.batteryThresholdPct ?? null,
            notes: dto.notes ?? null,
            tokenHash: cred.hash,
            tokenPrefix: cred.prefix,
          },
        });
        await this.outbox.enqueue(tx, companyId, 'rail.telemetry.device_registered', {
          deviceId: d.id, deviceCode: d.deviceCode, kind: d.kind,
        });
        return d;
      });
    } catch (err: any) {
      if (err?.code === 'P2002') throw new BadRequestException(`Device code ${dto.deviceCode} already exists on this tenant.`);
      throw err;
    }
    await this.record(companyId, actor, RAIL_AUDIT_ACTION.TELEMETRY_DEVICE_REGISTERED,
      { type: RAIL_AUDIT_TARGET.TELEMETRY_DEVICE, id: device.id, name: device.deviceCode }, { kind: device.kind });
    // The plaintext token is returned exactly once — nothing stores it from here on.
    return { device, ingestToken: cred.token };
  }

  async updateDevice(companyId: string, id: string, dto: UpdateTelemetryDeviceDto, actor: RailActor) {
    await this.assertEntitled(companyId);
    // The device read belongs INSIDE the context: `before` is the status the
    // compare-and-set below is made against, so it has to be the status at
    // the instant of the write. Read first and a status change in between
    // makes the guard stale — the write then lands on a state nobody checked.
    const result = await this.prisma.withTenant(companyId, async (tx) => {
      const device = await this.deviceOrThrow(companyId, id, tx);
      const before = device.status;
      const data = {
        status: dto.status ?? undefined,
        label: dto.label ?? undefined,
        wagonNumber: dto.wagonNumber ?? undefined,
        locoReference: dto.locoReference ?? undefined,
        simRef: dto.simRef ?? undefined,
        speedLimitKph: dto.speedLimitKph ?? undefined,
        batteryThresholdPct: dto.batteryThresholdPct ?? undefined,
        notes: dto.notes ?? undefined,
      };
      let u;
      if (dto.status && dto.status !== before) {
        // A status change also emits an event, so it is compare-and-set on
        // the status this call read. Two operators setting a device to
        // different statuses used to both write and both publish — the
        // tracker was told the device moved to a state it never settled in.
        const { count } = await tx.railDevice.updateMany({
          where: { id, companyId, status: before as any },
          data,
        });
        if (count === 0) {
          throw new ConflictException(
            `This device was already moved from ${before} by someone else.`,
          );
        }
        u = await tx.railDevice.findFirstOrThrow({ where: { id, companyId } });
      } else {
        // No status change, so no event: a plain update is correct here.
        u = await tx.railDevice.update({ where: { id }, data });
      }
      if (dto.status && dto.status !== before) {
        await this.outbox.enqueue(tx, companyId, 'rail.telemetry.device_status_changed', {
          deviceId: u.id, deviceCode: u.deviceCode, from: before, to: dto.status,
        });
      }
      // deviceCode leaves the context because the audit line below names what
      // was updated and cannot read it from inside.
      return { updated: u, deviceCode: device.deviceCode };
    });
    await this.record(companyId, actor, RAIL_AUDIT_ACTION.TELEMETRY_DEVICE_UPDATED,
      { type: RAIL_AUDIT_TARGET.TELEMETRY_DEVICE, id, name: result.deviceCode }, { fields: Object.keys(dto), status: result.updated.status });
    return result.updated;
  }

  async rotateToken(companyId: string, id: string, actor: RailActor) {
    await this.assertEntitled(companyId);
    const cred = this.issueToken();
    // Token rotation replaces the only credential the device holds, so the
    // read that names it in the audit line and the write that replaces it are
    // one context: the device cannot be renamed or revoked in between.
    const { updated, deviceCode } = await this.prisma.withTenant(companyId, async (tx) => {
      const device = await this.deviceOrThrow(companyId, id, tx);
      const rotated = await tx.railDevice.update({
        where: { id }, data: { tokenHash: cred.hash, tokenPrefix: cred.prefix },
      });
      // deviceCode leaves the context because the audit line below needs the
      // name of what was rotated, not its new credential.
      return { updated: rotated, deviceCode: device.deviceCode };
    });
    await this.record(companyId, actor, RAIL_AUDIT_ACTION.TELEMETRY_DEVICE_TOKEN_ROTATED,
      { type: RAIL_AUDIT_TARGET.TELEMETRY_DEVICE, id, name: deviceCode }, {});
    return { device: updated, ingestToken: cred.token };
  }

  async listDevices(companyId: string) {
    // Both halves are counts of the same tenant's data, and the list is only
    // coherent if the device rows and the alert counts describe the same
    // instant. One context is also simply the correct scope for both.
    const [devices, openAlerts] = await this.prisma.withTenant(companyId, (tx) =>
      Promise.all([
        tx.railDevice.findMany({ where: { companyId }, orderBy: { deviceCode: 'asc' } }),
        tx.railTelemetryAlert.groupBy({
          by: ['deviceId'], where: { companyId, status: 'OPEN' }, _count: { _all: true },
        }),
      ]),
    );
    const alertCount = new Map(openAlerts.map((a) => [a.deviceId, a._count._all]));
    const now = new Date();
    return devices.map((d) => ({
      ...d,
      silent: isSilent(d.lastSeenAt, now),
      openAlerts: alertCount.get(d.id) ?? 0,
    }));
  }

  /**
   * `db` lets a caller that already holds a client read through it, so the
   * device it then writes is the device it inspected. Falls back to opening a
   * context when called without one.
   */
  async deviceOrThrow(companyId: string, id: string, db?: Prisma.TransactionClient) {
    const run = (client: Prisma.TransactionClient) =>
      client.railDevice.findFirst({ where: { id, companyId } });
    const device = db ? await run(db) : await this.prisma.withTenant(companyId, run);
    if (!device) throw new NotFoundException('Telemetry device not found');
    return device;
  }

  /**
   * The one read with no tenant, and the reason it is isolated in a method.
   *
   * A device presents its ingest token and is looked up BY it: `companyId` is
   * a column on the row this returns, so there is nothing to open a context
   * to until it does. Possession of the hash is the entitlement. Everything
   * after this — the points, the last-known position, the alerts, the outbox
   * — runs scoped to the companyId this produced, via `ingestPoints`.
   *
   * Kept as its own method so the exemption is one auditable line rather than
   * an inline query indistinguishable from a scoping mistake.
   */
  private async lookupByTokenHash(hash: string) {
    return this.platform.railDevice.findUnique({ where: { tokenHash: hash } });
  }

  // ── Ingest ───────────────────────────────────────────────────────────────

  /** Device-token ingest (X-Device-Token). All points belong to that one device. */
  async ingestByToken(token: string, points: TelemetryPointDto[]): Promise<IngestResult> {
    if (!token) throw new UnauthorizedException('Missing X-Device-Token.');
    const hash = hashToken(token);
    const device = await this.lookupByTokenHash(hash);
    if (!device) throw new UnauthorizedException('Unknown device token.');
    if (device.status !== 'ACTIVE') throw new ForbiddenException(`Device ${device.deviceCode} is ${device.status}; ingest refused.`);
    return this.ingestPoints(device.companyId, [{ device, points }]);
  }

  /**
   * Bulk ingest on a user session (RAIL_WRITE): each point names its deviceCode.
   *
   * `_actor` is the caller's identity, accepted so the route reads the same as
   * every other write on this controller and so a future audit line has it to
   * hand. Device-token ingest (`ingestForToken`) attributes to the device; this
   * path currently writes no audit entry, and the underscore says that plainly
   * rather than leaving an unused name that looks like an oversight.
   */
  async ingestBulk(companyId: string, rows: Array<TelemetryPointDto & { deviceCode: string }>, _actor: RailActor): Promise<IngestResult> {
    await this.assertEntitled(companyId);
    const codes = [...new Set(rows.map((r) => r.deviceCode))];
    const devices = await this.prisma.withTenant(companyId, (tx) =>
      tx.railDevice.findMany({ where: { companyId, deviceCode: { in: codes } } }),
    );
    const byCode = new Map(devices.map((d) => [d.deviceCode, d]));
    const missing = codes.filter((c) => !byCode.has(c));
    if (missing.length) throw new BadRequestException(`Unknown device codes: ${missing.join(', ')}`);

    const grouped = new Map<string, { device: (typeof devices)[number]; points: TelemetryPointDto[] }>();
    for (const row of rows) {
      const device = byCode.get(row.deviceCode)!;
      if (device.status !== 'ACTIVE') continue; // silently skip inactive hardware in bulk
      const g = grouped.get(row.deviceCode) ?? { device, points: [] };
      g.points.push(row);
      grouped.set(row.deviceCode, g);
    }
    return this.ingestPoints(companyId, [...grouped.values()]);
  }

  private async ingestPoints(companyId: string, groups: Array<{ device: { id: string; companyId: string; deviceCode: string; speedLimitKph: number | null; batteryThresholdPct: number | null; lastSeenAt: Date | null }; points: TelemetryPointDto[] }>): Promise<IngestResult> {
    // Tenant context is established for the whole ingest transaction: the RLS
    // policies (migration 20261012210000_rls_tenant_isolation) make the DATABASE
    // refuse any row outside this companyId — defence in depth beneath the
    // device-token lookup. Everything (points, last-known-position, alerts,
    // outbox) stays one transaction.
    return this.prisma.withTenant(companyId, (tx) => this.ingestPointsIn(tx, companyId, groups));
  }

  private async ingestPointsIn(tx: Prisma.TransactionClient, companyId: string, groups: Array<{ device: { id: string; companyId: string; deviceCode: string; speedLimitKph: number | null; batteryThresholdPct: number | null; lastSeenAt: Date | null }; points: TelemetryPointDto[] }>): Promise<IngestResult> {
    const total = groups.reduce((n, g) => n + g.points.length, 0);
    if (total === 0) throw new BadRequestException('Batch is empty.');
    if (total > MAX_INGEST_BATCH) throw new BadRequestException(`Batch too large: ${total} points (max ${MAX_INGEST_BATCH}).`);

    const now = new Date();
    const acceptedRows: Prisma.RailTelemetryPointCreateManyInput[] = [];
    const rejected: IngestResult['rejected'] = [];
    const alertsRaised = new Set<string>();
    let index = 0;

    for (const { device, points } of groups) {
      // Existing open alerts for dedupe (fresh read per device).
      const open = await tx.railTelemetryAlert.findMany({
        where: { deviceId: device.id, status: 'OPEN' },
        select: { kind: true, status: true, raisedAt: true },
      });
      const pending: Array<{ kind: RailTelemetryAlertKind; p: ProposedAlert }> = [];
      let latest: { at: Date; lat: number; lng: number; speedKph: number | null; batteryPct: number | null } | null = null;

      for (const raw of points) {
        const check = normalisePoint(raw, now);
        if ('reasons' in check) {
          rejected.push({ index, reasons: check.reasons });
          index += 1;
          continue;
        }
        const p = check.point;
        acceptedRows.push({
          companyId, deviceId: device.id,
          recordedAt: p.recordedAt, lat: p.lat, lng: p.lng,
          speedKph: p.speedKph, headingDeg: p.headingDeg, odometerKm: p.odometerKm,
          batteryPct: p.batteryPct, temperatureC: p.temperatureC, doorOpen: p.doorOpen,
          raw: p.raw === undefined ? undefined : (p.raw as Prisma.InputJsonValue),
        });
        if (!latest || p.recordedAt > latest.at) {
          latest = { at: p.recordedAt, lat: p.lat, lng: p.lng, speedKph: p.speedKph, batteryPct: p.batteryPct };
        }
        for (const alert of evaluateIngestAlerts(device, p)) {
          if (shouldRaiseAlert([...open, ...pending.map((x) => ({ ...x.p, kind: x.kind, status: 'OPEN', raisedAt: now }))], alert.kind, now)) {
            pending.push({ kind: alert.kind as RailTelemetryAlertKind, p: alert });
          }
        }
        index += 1;
      }

      const deviceRows = acceptedRows.filter((r) => r.deviceId === device.id);
      if (deviceRows.length) {
        await tx.railTelemetryPoint.createMany({ data: deviceRows });
        if (latest) {
          await tx.railDevice.update({
            where: { id: device.id },
            data: {
              lastSeenAt: latest.at, lastLat: latest.lat, lastLng: latest.lng,
              lastSpeedKph: latest.speedKph, lastBatteryPct: latest.batteryPct,
            },
          });
        }
        for (const { kind, p } of pending) {
          const alert = await tx.railTelemetryAlert.create({
            data: {
              companyId, deviceId: device.id, kind, status: 'OPEN',
              message: p.message, value: p.value, threshold: p.threshold,
            },
          });
          await this.outbox.enqueue(tx, companyId, 'rail.telemetry.alert_raised', {
            alertId: alert.id, deviceId: device.id, deviceCode: device.deviceCode,
            kind, message: p.message, value: p.value, threshold: p.threshold,
          });
          alertsRaised.add(kind);
        }
      }
    }

    return { accepted: acceptedRows.length, rejected, alertsRaised: [...alertsRaised] };
  }

  // ── Queries ──────────────────────────────────────────────────────────────

  async points(companyId: string, deviceId: string, opts: { from?: Date; to?: Date; limit?: number }) {
    // The device check authorises the read, so both are one context: a device
    // revoked after the check must not still serve a page of its trail.
    return this.prisma.withTenant(companyId, async (tx) => {
      await this.deviceOrThrow(companyId, deviceId, tx);
      return tx.railTelemetryPoint.findMany({
        where: {
          companyId, deviceId,
          ...(opts.from || opts.to ? { recordedAt: { ...(opts.from ? { gte: opts.from } : {}), ...(opts.to ? { lte: opts.to } : {}) } } : {}),
        },
        orderBy: { recordedAt: 'desc' },
        take: Math.min(opts.limit ?? 200, 2000),
      });
    });
  }

  /** Movement summary over a window: distance (haversine over the trail), speeds, freshness. */
  async summary(companyId: string, deviceId: string, sinceHours = 24) {
    const since = new Date(Date.now() - Math.min(Math.max(sinceHours, 1), 24 * 30) * 3_600_000);
    // The summary describes one device over one window, so the device and its
    // trail are read together — a trail read against a device that has since
    // been reassigned would be a summary of somebody else's movement.
    const { device, rows } = await this.prisma.withTenant(companyId, async (tx) => {
      const d = await this.deviceOrThrow(companyId, deviceId, tx);
      const trail = await tx.railTelemetryPoint.findMany({
        where: { companyId, deviceId, recordedAt: { gte: since } },
        orderBy: { recordedAt: 'asc' },
        select: { lat: true, lng: true, speedKph: true, recordedAt: true },
      });
      return { device: d, rows: trail };
    });
    const speeds = rows.map((r) => r.speedKph).filter((s): s is number => s != null);
    return {
      deviceId, deviceCode: device.deviceCode, sinceHours,
      pointCount: rows.length,
      distanceKm: distanceKmOver(rows),
      maxSpeedKph: speeds.length ? Math.max(...speeds) : null,
      avgSpeedKph: speeds.length ? Math.round((speeds.reduce((a, b) => a + b, 0) / speeds.length) * 10) / 10 : null,
      lastSeenAt: device.lastSeenAt,
      silent: isSilent(device.lastSeenAt),
    };
  }

  listAlerts(companyId: string, filters: { status?: RailAlertStatus; deviceId?: string } = {}) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.railTelemetryAlert.findMany({
        where: {
          companyId,
          ...(filters.status ? { status: filters.status } : { status: { in: ['OPEN', 'ACKNOWLEDGED'] } }),
          ...(filters.deviceId ? { deviceId: filters.deviceId } : {}),
        },
        orderBy: { raisedAt: 'desc' },
        take: 200,
        include: { device: { select: { deviceCode: true, label: true, wagonNumber: true } } },
      }),
    );
  }

  async acknowledgeAlert(companyId: string, id: string, actor: RailActor, note?: string) {
    return this.alertTransition(companyId, id, actor, 'ACKNOWLEDGED', { acknowledgedAt: new Date(), acknowledgedBy: actor.email ?? actor.name ?? 'unknown' }, note);
  }

  async resolveAlert(companyId: string, id: string, actor: RailActor, note?: string) {
    return this.alertTransition(companyId, id, actor, 'RESOLVED', { resolvedAt: new Date() }, note);
  }

  private async alertTransition(companyId: string, id: string, actor: RailActor, to: 'ACKNOWLEDGED' | 'RESOLVED', patch: Prisma.RailTelemetryAlertUpdateInput, note?: string) {
    // The alert read belongs INSIDE the context: `alert.status` is the state
    // the compare-and-set below is made against, so it has to be the state at
    // the instant of the write. Read first and a concurrent acknowledgement
    // makes the guard stale — the write then lands on a state nobody checked.
    const result = await this.prisma.withTenant(companyId, async (tx) => {
      const alert = await tx.railTelemetryAlert.findFirst({ where: { id, companyId } });
      if (!alert) throw new NotFoundException('Alert not found');
      if (alert.status === 'RESOLVED' || (to === 'ACKNOWLEDGED' && alert.status === 'ACKNOWLEDGED')) {
        throw new BadRequestException(`A ${alert.status} alert cannot become ${to}.`);
      }
      // Compare-and-set on the status the guard above was checked against.
      // Two controllers acknowledging the same alert used to both write and
      // both publish, so the same alert went out twice with different
      // `resolvedAt` timestamps on it.
      const { count } = await tx.railTelemetryAlert.updateMany({
        where: { id, companyId, status: alert.status },
        data: { status: to, ...patch },
      });
      if (count === 0) {
        throw new ConflictException(
          `This alert was already moved from ${alert.status} by someone else.`,
        );
      }
      const u = await tx.railTelemetryAlert.findFirstOrThrow({ where: { id, companyId } });
      await this.outbox.enqueue(tx, companyId, 'rail.telemetry.alert_updated', {
        alertId: id, kind: alert.kind, from: alert.status, to, note: note ?? null,
      });
      // `kind` and the prior status leave the context because the audit line
      // below names what moved and from where, and cannot read them inside.
      return { updated: u, kind: alert.kind, from: alert.status };
    });
    await this.record(companyId, actor,
      to === 'RESOLVED' ? RAIL_AUDIT_ACTION.TELEMETRY_ALERT_RESOLVED : RAIL_AUDIT_ACTION.TELEMETRY_ALERT_ACKNOWLEDGED,
      { type: RAIL_AUDIT_TARGET.TELEMETRY_ALERT, id, name: result.kind }, { from: result.from, to, note: note ?? null });
    return result.updated;
  }
}
