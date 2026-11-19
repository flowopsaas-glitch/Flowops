import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  FreightMode,
  FuelIndexProvenance,
  FxRateProvenance,
  IntermodalLegMode,
  IntermodalLegStatus,
  LoadType,
  ModalSwitchStatus,
  ModalSwitchTargetKind,
  Prisma,
  PropulsionFuelSource,
  RailConsignmentStatus,
  RailHoldStatus,
  ShipmentFileStatus,
  StandbySlotStatus,
  SwitchTriggerKind,
  UserRole,
  WaybillStatus,
} from '@prisma/client';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../webhooks/outbox.service';
import {
  CreateStandbySlotDto,
  CreateWaterwayTerminalDto,
  ExecuteModalSwitchDto,
  RecordFuelIndexDto,
  RecordFxRateDto,
  RollbackModalSwitchDto,
  SimulateModalSwitchDto,
  SyncLiveFxRatesDto,
  UpdateStandbySlotStatusDto,
  UpdateWaterwayDepthDto,
} from './dto/multimodal.dto';
import {
  computeFuelShockDeltaPct,
  DEFAULT_FUEL_RATIO_BY_MODE,
  defaultCo2PerTkm,
  evaluateModalSwitchReadiness,
  evaluateStandbyFuelAlerts,
  resolveFxQuoteFromSnapshots,
} from './multimodal-switch.rules';

export interface MultimodalActor {
  id?: string | null;
  userId?: string | null;
  email?: string | null;
  role: UserRole;
}

export interface ResolvedCargoContext {
  targetKind: ModalSwitchTargetKind;
  targetId: string;
  targetReference: string;
  currentStatus: string;
  fromMode: IntermodalLegMode;
  fromPropulsion: PropulsionFuelSource;
  baselineFreightCost: number;
  baselineCurrency: string;
  weightKg: number;
  teuCount: number;
  distanceKm: number;
  isDangerousGoods: boolean;
  hasDgDeclaration: boolean;
  weighbridgeHoldReason?: string | null;
  loadType?: LoadType;
  freightMode?: FreightMode;
  previousSnapshot: Record<string, unknown>;
}

@Injectable()
export class MultimodalService {
  private readonly logger = new Logger(MultimodalService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  private actorId(actor?: MultimodalActor | null): string | null {
    return actor?.userId ?? actor?.id ?? null;
  }

  private async bestEffortAudit(
    companyId: string,
    actor: MultimodalActor | null | undefined,
    action: string,
    targetType: string,
    targetId: string,
    targetName: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.audit.record({
        action,
        actorType: 'tenant',
        actorId: this.actorId(actor),
        actorEmail: actor?.email ?? null,
        targetType,
        targetId,
        targetName,
        metadata: { companyId, ...metadata },
      });
    } catch (err) {
      this.logger.warn(`Audit skipped for ${action}: ${err}`);
    }
  }

  private async bestEffortNotify(
    companyId: string,
    title: string,
    body: string,
    type: 'info' | 'warning' | 'success',
  ): Promise<void> {
    try {
      await this.notifications.broadcast(companyId, title, body, type, '/multimodal');
    } catch (err) {
      this.logger.warn(`Broadcast notification failed for ${companyId}: ${err}`);
    }
  }

  private freightModeToLegMode(mode: FreightMode): IntermodalLegMode {
    switch (mode) {
      case FreightMode.RAIL:
        return IntermodalLegMode.RAIL;
      case FreightMode.INLAND_WATERWAY:
        return IntermodalLegMode.INLAND_WATERWAY;
      case FreightMode.ROAD:
        return IntermodalLegMode.ROAD;
      default:
        return IntermodalLegMode.PORT;
    }
  }

  private legModeToFreightMode(mode: IntermodalLegMode): FreightMode {
    switch (mode) {
      case IntermodalLegMode.INLAND_WATERWAY:
        return FreightMode.INLAND_WATERWAY;
      case IntermodalLegMode.RAIL:
        return FreightMode.RAIL;
      case IntermodalLegMode.ROAD:
        return FreightMode.ROAD;
      case IntermodalLegMode.PORT:
        return FreightMode.OCEAN;
    }
  }

  private defaultPropulsionForMode(mode: IntermodalLegMode): PropulsionFuelSource {
    switch (mode) {
      case IntermodalLegMode.ROAD:
        return PropulsionFuelSource.DIESEL;
      case IntermodalLegMode.RAIL:
        return PropulsionFuelSource.ELECTRIC_GRID;
      case IntermodalLegMode.INLAND_WATERWAY:
        return PropulsionFuelSource.MARINE_GAS_OIL;
      case IntermodalLegMode.PORT:
        return PropulsionFuelSource.DIESEL;
    }
  }

  // ── Waterway terminals (river & canal ports) ─────────────────────────────

  async listWaterwayTerminals(companyId: string) {
    return this.prisma.withTenant(companyId, (tx) =>
      tx.waterwayTerminal.findMany({
        where: { companyId },
        orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
      }),
    );
  }

  async createWaterwayTerminal(
    companyId: string,
    dto: CreateWaterwayTerminalDto,
    actor: MultimodalActor,
  ) {
    const code = dto.code.trim().toUpperCase();
    let created;
    try {
      created = await this.prisma.withTenant(companyId, (tx) =>
        tx.waterwayTerminal.create({
          data: {
            companyId,
            code,
            name: dto.name.trim(),
            waterwayName: dto.waterwayName.trim(),
            country: (dto.country ?? 'IT').trim().toUpperCase(),
            maxDraftMeters: dto.maxDraftMeters,
            currentWaterDepthMeters: dto.currentWaterDepthMeters ?? null,
            lockDelayMinutes: dto.lockDelayMinutes ?? 0,
            berthCapacityTeu: dto.berthCapacityTeu ?? null,
            craneCapacityTonnes: dto.craneCapacityTonnes ?? null,
            railConnected: dto.railConnected ?? false,
            roadGateAvailable: dto.roadGateAvailable ?? true,
            electrifiedShorePower: dto.electrifiedShorePower ?? false,
            depthObservedAt:
              dto.currentWaterDepthMeters != null ? new Date() : null,
          },
        }),
      );
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(`Waterway terminal code ${code} already exists`);
      }
      throw err;
    }

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.waterway_terminal.created',
      'waterway_terminal',
      created.id,
      created.name,
      { code, waterwayName: created.waterwayName, maxDraftMeters: created.maxDraftMeters },
    );
    return created;
  }

  async updateWaterwayDepth(
    companyId: string,
    terminalId: string,
    dto: UpdateWaterwayDepthDto,
    actor: MultimodalActor,
  ) {
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const existing = await tx.waterwayTerminal.findFirst({
        where: { id: terminalId, companyId },
      });
      if (!existing) throw new NotFoundException('Waterway terminal not found');
      const res = await tx.waterwayTerminal.updateMany({
        where: { id: terminalId, companyId },
        data: {
          currentWaterDepthMeters: dto.currentWaterDepthMeters,
          depthObservedAt: new Date(),
          ...(dto.lockDelayMinutes != null ? { lockDelayMinutes: dto.lockDelayMinutes } : {}),
          ...(dto.isActive != null ? { isActive: dto.isActive } : {}),
        },
      });
      if (res.count === 0) throw new NotFoundException('Waterway terminal not found');
      return tx.waterwayTerminal.findFirstOrThrow({
        where: { id: terminalId, companyId },
      });
    });

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.waterway_terminal.depth_updated',
      'waterway_terminal',
      updated.id,
      updated.name,
      {
        currentWaterDepthMeters: updated.currentWaterDepthMeters,
        lockDelayMinutes: updated.lockDelayMinutes,
        isActive: updated.isActive,
      },
    );
    return updated;
  }

  // ── Fuel & energy price telemetry (provenance-tagged) ────────────────────

  async listFuelIndices(companyId: string, limit = 40) {
    const take = Math.min(Math.max(1, Number(limit) || 40), 100);
    const rows = await this.prisma.withTenant(companyId, (tx) =>
      tx.fuelPriceIndex.findMany({
        where: { companyId },
        orderBy: [{ effectiveAt: 'desc' }, { createdAt: 'desc' }],
        take,
      }),
    );

    return rows.map((row) => ({
      ...row,
      shockDeltaPct: computeFuelShockDeltaPct(row.unitPrice, row.baselineUnitPrice),
    }));
  }

  async recordFuelIndex(
    companyId: string,
    dto: RecordFuelIndexDto,
    actor: MultimodalActor,
  ) {
    const corridorCode = (dto.corridorCode ?? 'ALL').trim().toUpperCase();
    const effectiveAt = dto.effectiveAt ? new Date(dto.effectiveAt) : new Date();
    if (Number.isNaN(effectiveAt.getTime())) {
      throw new BadRequestException('Invalid effectiveAt timestamp');
    }

    const result = await this.prisma.withTenant(companyId, async (tx) => {
      let baseline = dto.baselineUnitPrice ?? null;
      if (baseline == null) {
        const earlier = await tx.fuelPriceIndex.findFirst({
          where: {
            companyId,
            fuelType: dto.fuelType,
            baselineUnitPrice: { not: null },
          },
          orderBy: { effectiveAt: 'desc' },
          select: { baselineUnitPrice: true },
        });
        baseline = earlier?.baselineUnitPrice ?? null;
      }

      const index = await tx.fuelPriceIndex.create({
        data: {
          companyId,
          corridorCode,
          fuelType: dto.fuelType,
          unitPrice: dto.unitPrice,
          baselineUnitPrice: baseline,
          currency: (dto.currency ?? 'ZAR').trim().toUpperCase(),
          unitLabel: (dto.unitLabel ?? 'L').trim(),
          provenance: dto.provenance ?? FuelIndexProvenance.TENANT_OBSERVED,
          sourceLabel: dto.sourceLabel.trim(),
          effectiveAt,
          recordedByUserId: this.actorId(actor),
        },
      });

      const shockDeltaPct = computeFuelShockDeltaPct(
        index.unitPrice,
        index.baselineUnitPrice,
      );

      let alerts: ReturnType<typeof evaluateStandbyFuelAlerts> = [];
      if (
        index.fuelType === PropulsionFuelSource.DIESEL &&
        shockDeltaPct != null
      ) {
        const slots = await tx.standbyModalSlot.findMany({
          where: { companyId, status: StandbySlotStatus.ACTIVE },
        });
        alerts = evaluateStandbyFuelAlerts(slots, shockDeltaPct);
        if (alerts.length > 0) {
          await this.outbox.enqueue(tx as any, companyId, 'multimodal.fuel_shock_alert', {
            fuelIndexId: index.id,
            corridorCode: index.corridorCode,
            fuelType: index.fuelType,
            provenance: index.provenance,
            shockDeltaPct,
            triggeredSlots: alerts,
          });
        }
      }

      return { index, shockDeltaPct, alerts };
    });

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.fuel_index.recorded',
      'fuel_price_index',
      result.index.id,
      `${result.index.fuelType} @ ${result.index.corridorCode}`,
      {
        unitPrice: result.index.unitPrice,
        baselineUnitPrice: result.index.baselineUnitPrice,
        shockDeltaPct: result.shockDeltaPct,
        provenance: result.index.provenance,
      },
    );

    if (result.alerts.length > 0) {
      await this.bestEffortNotify(
        companyId,
        `Fuel Shock Alert (+${result.shockDeltaPct}% Diesel)`,
        `${result.alerts.length} standby multimodal corridor slot(s) crossed auto-switch threshold (${result.alerts.map((a) => a.slotCode).join(', ')}).`,
        'warning',
      );
    }

    return {
      ...result.index,
      shockDeltaPct: result.shockDeltaPct,
      triggeredAlerts: result.alerts,
    };
  }

  // ── Live & Treasury FX parity rates ──────────────────────────────────────

  async listFxRates(companyId: string, limit = 40) {
    const take = Math.min(200, Math.max(1, limit));
    return this.prisma.withTenant(companyId, (tx) =>
      tx.fxRateSnapshot.findMany({
        where: { companyId },
        orderBy: [{ effectiveAt: 'desc' }, { createdAt: 'desc' }],
        take,
      }),
    );
  }

  async recordFxRate(
    companyId: string,
    dto: RecordFxRateDto,
    actor: MultimodalActor,
  ) {
    const baseCurrency = dto.baseCurrency.trim().toUpperCase();
    const quoteCurrency = dto.quoteCurrency.trim().toUpperCase();
    if (!/^[A-Z]{3,6}$/.test(baseCurrency) || !/^[A-Z]{3,6}$/.test(quoteCurrency)) {
      throw new BadRequestException('Currencies must be valid ISO-4217 codes (e.g. ZAR, EUR, USD).');
    }
    if (baseCurrency === quoteCurrency) {
      throw new BadRequestException('baseCurrency and quoteCurrency must differ.');
    }
    const effectiveAt = dto.effectiveAt ? new Date(dto.effectiveAt) : new Date();
    if (Number.isNaN(effectiveAt.getTime())) {
      throw new BadRequestException('Invalid effectiveAt timestamp');
    }
    const expiresAt = dto.expiresAt ? new Date(dto.expiresAt) : null;
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      throw new BadRequestException('Invalid expiresAt timestamp');
    }

    const row = await this.prisma.withTenant(companyId, (tx) =>
      tx.fxRateSnapshot.create({
        data: {
          companyId,
          baseCurrency,
          quoteCurrency,
          rate: Number(dto.rate.toFixed(6)),
          provenance: dto.provenance ?? FxRateProvenance.TENANT_OBSERVED,
          sourceLabel: dto.sourceLabel.trim(),
          effectiveAt,
          expiresAt,
          recordedByUserId: this.actorId(actor),
        },
      }),
    );

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.fx_rate.recorded',
      'fx_rate_snapshot',
      row.id,
      `${row.baseCurrency}/${row.quoteCurrency}`,
      { rate: row.rate, provenance: row.provenance, sourceLabel: row.sourceLabel },
    );

    return row;
  }

  async syncLiveFxRates(
    companyId: string,
    dto: SyncLiveFxRatesDto,
    actor: MultimodalActor,
  ) {
    const baseCurrency = (dto.baseCurrency ?? 'EUR').trim().toUpperCase();
    const requested = (
      dto.currencies?.length
        ? dto.currencies
        : ['ZAR', 'USD', 'EUR', 'GBP', 'KES', 'ZMW', 'MZN', 'NAD', 'BWP']
    )
      .map((c) => c.trim().toUpperCase())
      .filter((c) => /^[A-Z]{3,6}$/.test(c) && c !== baseCurrency);
    const symbols = [...new Set(requested)];
    if (symbols.length === 0) {
      throw new BadRequestException('Specify at least one target currency distinct from baseCurrency.');
    }

    const url = `https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(baseCurrency)}&symbols=${encodeURIComponent(symbols.join(','))}`;
    let payload: { base?: string; date?: string; rates?: Record<string, number> } | null = null;
    try {
      // HTTP happens OUTSIDE any DB transaction so network latency never pins a pool connection.
      const res = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) {
        return {
          syncedCount: 0,
          provider: 'ECB / Frankfurter (api.frankfurter.dev)',
          degraded: true,
          reason: `Live ECB FX feed returned HTTP ${res.status} — retaining stored tenant/treasury FX snapshots.`,
          baseCurrency,
          effectiveDate: null,
          rates: [],
        };
      }
      payload = (await res.json()) as { base?: string; date?: string; rates?: Record<string, number> };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Live ECB FX feed unavailable for ${companyId}: ${msg}`);
      return {
        syncedCount: 0,
        provider: 'ECB / Frankfurter (api.frankfurter.dev)',
        degraded: true,
        reason: 'Live ECB FX feed unreachable — retaining stored tenant/treasury FX snapshots or manual input.',
        baseCurrency,
        effectiveDate: null,
        rates: [],
      };
    }

    const validEntries = Object.entries(payload?.rates ?? {}).filter(
      ([code, value]) =>
        code !== baseCurrency && typeof value === 'number' && Number.isFinite(value) && value > 0,
    );
    if (validEntries.length === 0) {
      return {
        syncedCount: 0,
        provider: 'ECB / Frankfurter (api.frankfurter.dev)',
        degraded: true,
        reason: 'Live ECB FX feed returned no usable currency pairs — retaining stored FX snapshots.',
        baseCurrency,
        effectiveDate: payload?.date ?? null,
        rates: [],
      };
    }

    const effectiveAt = payload?.date ? new Date(`${payload.date}T16:00:00Z`) : new Date();
    const validEff = Number.isNaN(effectiveAt.getTime()) ? new Date() : effectiveAt;

    const created = await this.prisma.withTenant(companyId, async (tx) => {
      const out = [];
      for (const [quote, rate] of validEntries) {
        const snap = await tx.fxRateSnapshot.create({
          data: {
            companyId,
            baseCurrency,
            quoteCurrency: quote.toUpperCase(),
            rate: Number(rate.toFixed(6)),
            provenance: FxRateProvenance.LIVE_ECB_FEED,
            sourceLabel: `ECB / Frankfurter (${payload?.date ?? 'latest'})`,
            effectiveAt: validEff,
            recordedByUserId: this.actorId(actor),
          },
        });
        out.push(snap);
      }
      return out;
    });

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.fx_rate.synced',
      'fx_rate_snapshot',
      baseCurrency,
      `ECB ${baseCurrency} basket`,
      { syncedCount: created.length, effectiveDate: payload?.date ?? null },
    );

    return {
      syncedCount: created.length,
      provider: 'ECB / Frankfurter (api.frankfurter.dev)',
      degraded: false,
      reason: null,
      baseCurrency,
      effectiveDate: payload?.date ?? validEff.toISOString(),
      rates: created,
    };
  }

  // ── Pre-wired standby modal capacity slots ───────────────────────────────

  async listStandbySlots(companyId: string) {
    const slots = await this.prisma.withTenant(companyId, (tx) =>
      tx.standbyModalSlot.findMany({
        where: { companyId },
        include: { waterwayTerminal: true },
        orderBy: [{ status: 'asc' }, { nextWindowStart: 'asc' }],
      }),
    );

    return slots.map((s) => ({
      ...s,
      availableTeu: Math.max(0, s.capacityTeu - s.reservedTeu),
    }));
  }

  async createStandbySlot(
    companyId: string,
    dto: CreateStandbySlotDto,
    actor: MultimodalActor,
  ) {
    const nextWindowStart = new Date(dto.nextWindowStart);
    const nextWindowEnd = new Date(dto.nextWindowEnd);
    if (
      Number.isNaN(nextWindowStart.getTime()) ||
      Number.isNaN(nextWindowEnd.getTime()) ||
      nextWindowEnd <= nextWindowStart
    ) {
      throw new BadRequestException(
        'nextWindowEnd must be a valid ISO date strictly after nextWindowStart',
      );
    }

    const code = dto.code.trim().toUpperCase();
    let created;
    try {
      created = await this.prisma.withTenant(companyId, async (tx) => {
        if (dto.waterwayTerminalId) {
          const wt = await tx.waterwayTerminal.findFirst({
            where: { id: dto.waterwayTerminalId, companyId },
          });
          if (!wt) {
            throw new BadRequestException('Referenced waterway terminal not found for tenant');
          }
        }
        return tx.standbyModalSlot.create({
          data: {
            companyId,
            code,
            corridorName: dto.corridorName.trim(),
            originHub: dto.originHub.trim(),
            destinationHub: dto.destinationHub.trim(),
            fromMode: dto.fromMode,
            toMode: dto.toMode,
            propulsion: dto.propulsion,
            terminalName: dto.terminalName.trim(),
            waterwayTerminalId: dto.waterwayTerminalId ?? null,
            railCorridorCode: dto.railCorridorCode?.trim() || null,
            carrierName: dto.carrierName.trim(),
            serviceFrequency: dto.serviceFrequency.trim(),
            capacityTeu: dto.capacityTeu,
            maxWeightKg: dto.maxWeightKg ?? null,
            requiredDraftMeters: dto.requiredDraftMeters ?? null,
            allowsDangerousGoods: dto.allowsDangerousGoods ?? false,
            baseFreightRate: dto.baseFreightRate,
            modalTransferFee: dto.modalTransferFee ?? 0,
            fuelComponentRatio: dto.fuelComponentRatio,
            co2GramsPerTonneKm: dto.co2GramsPerTonneKm,
            handoffLeadHours: dto.handoffLeadHours ?? 4,
            cutoffLeadHours: dto.cutoffLeadHours ?? 2,
            nextWindowStart,
            nextWindowEnd,
            autoSwitchThresholdPct: dto.autoSwitchThresholdPct ?? null,
            currency: (dto.currency ?? 'ZAR').trim().toUpperCase(),
          },
          include: { waterwayTerminal: true },
        });
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException(`Standby modal slot code ${code} already exists`);
      }
      throw err;
    }

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.standby_slot.created',
      'standby_slot',
      created.id,
      created.code,
      {
        corridorName: created.corridorName,
        fromMode: created.fromMode,
        toMode: created.toMode,
        propulsion: created.propulsion,
        capacityTeu: created.capacityTeu,
      },
    );

    return {
      ...created,
      availableTeu: Math.max(0, created.capacityTeu - created.reservedTeu),
    };
  }

  async updateStandbySlotStatus(
    companyId: string,
    slotId: string,
    dto: UpdateStandbySlotStatusDto,
    actor: MultimodalActor,
  ) {
    const updated = await this.prisma.withTenant(companyId, async (tx) => {
      const existing = await tx.standbyModalSlot.findFirst({
        where: { id: slotId, companyId },
      });
      if (!existing) throw new NotFoundException('Standby slot not found');

      if (
        dto.status === StandbySlotStatus.ACTIVE &&
        existing.reservedTeu >= existing.capacityTeu
      ) {
        throw new ConflictException(
          'Cannot re-activate an exhausted standby slot without available TEU headroom',
        );
      }

      const res = await tx.standbyModalSlot.updateMany({
        where: { id: slotId, companyId, status: existing.status },
        data: { status: dto.status },
      });
      if (res.count === 0) {
        throw new ConflictException('Standby slot status changed concurrently — refresh');
      }
      return tx.standbyModalSlot.findFirstOrThrow({
        where: { id: slotId, companyId },
        include: { waterwayTerminal: true },
      });
    });

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.standby_slot.status_updated',
      'standby_slot',
      updated.id,
      updated.code,
      { status: updated.status },
    );

    return {
      ...updated,
      availableTeu: Math.max(0, updated.capacityTeu - updated.reservedTeu),
    };
  }

  // ── Live cargo discovery & overview ──────────────────────────────────────

  async listEligibleTargets(companyId: string) {
    return this.prisma.withTenant(companyId, async (tx) => {
      const [shipmentFiles, railConsignments, waybills] = await Promise.all([
        tx.shipmentFile.findMany({
          where: {
            companyId,
            status: { notIn: [ShipmentFileStatus.DELIVERED, ShipmentFileStatus.CANCELLED] },
          },
          orderBy: { updatedAt: 'desc' },
          take: 25,
          select: {
            id: true,
            fileNumber: true,
            mode: true,
            loadType: true,
            status: true,
            carrierName: true,
            pol: true,
            pod: true,
            grossWeightKg: true,
            goodsDescription: true,
          },
        }),
        tx.railConsignment.findMany({
          where: {
            companyId,
            status: { notIn: [RailConsignmentStatus.COMPLETED, RailConsignmentStatus.CANCELLED] },
          },
          orderBy: { updatedAt: 'desc' },
          take: 25,
          select: {
            id: true,
            consignmentNumber: true,
            status: true,
            commodity: true,
            tonnage: true,
            corridor: true,
            originSiding: true,
            destinationSiding: true,
            railOperator: true,
            isDangerousGoods: true,
            unNumber: true,
            legs: {
              orderBy: { sequence: 'desc' },
              take: 1,
              select: { mode: true },
            },
          },
        }),
        tx.waybill.findMany({
          where: {
            companyId,
            status: { notIn: [WaybillStatus.DELIVERED, WaybillStatus.CANCELLED] },
          },
          orderBy: { updatedAt: 'desc' },
          take: 25,
          select: {
            id: true,
            trackingNumber: true,
            status: true,
            weight: true,
            totalAmount: true,
            senderAddress: true,
            recipientAddress: true,
            description: true,
          },
        }),
      ]);

      return [
        ...shipmentFiles.map((sf) => ({
          targetKind: ModalSwitchTargetKind.SHIPMENT_FILE,
          targetId: sf.id,
          reference: sf.fileNumber,
          currentMode: this.freightModeToLegMode(sf.mode),
          status: sf.status,
          origin: sf.pol ?? 'Origin Hub',
          destination: sf.pod ?? 'Destination Hub',
          weightKg: sf.grossWeightKg ?? 18000,
          estimatedTeu: Math.max(1, Math.ceil((sf.grossWeightKg ?? 18000) / 18000)),
          summary: `${sf.mode} · ${sf.goodsDescription ?? sf.carrierName ?? 'Containerized freight'}`,
        })),
        ...railConsignments.map((rc) => ({
          targetKind: ModalSwitchTargetKind.RAIL_CONSIGNMENT,
          targetId: rc.id,
          reference: rc.consignmentNumber,
          currentMode: rc.legs?.[0]?.mode ?? IntermodalLegMode.RAIL,
          status: rc.status,
          origin: rc.originSiding ?? 'Origin Yard',
          destination: rc.destinationSiding ?? 'Destination Port',
          weightKg: (rc.tonnage ?? 40) * 1000,
          estimatedTeu: Math.max(1, Math.ceil(((rc.tonnage ?? 40) * 1000) / 20000)),
          summary: `${rc.commodity} · ${rc.corridor ?? rc.railOperator ?? 'Rail consignment'}`,
        })),
        ...waybills.map((wb) => ({
          targetKind: ModalSwitchTargetKind.WAYBILL,
          targetId: wb.id,
          reference: wb.trackingNumber,
          currentMode: IntermodalLegMode.ROAD,
          status: wb.status,
          origin: wb.senderAddress,
          destination: wb.recipientAddress,
          weightKg: wb.weight ?? 12000,
          estimatedTeu: Math.max(1, Math.ceil((wb.weight ?? 12000) / 18000)),
          summary: wb.description ?? 'Road dispatch waybill',
        })),
      ];
    });
  }

  async getOverview(companyId: string) {
    const [terminals, fuelIndices, fxRates, slots, switches, targets, company] = await Promise.all([
      this.listWaterwayTerminals(companyId),
      this.listFuelIndices(companyId, 20),
      this.listFxRates(companyId, 40),
      this.listStandbySlots(companyId),
      this.listSwitches(companyId, 25),
      this.listEligibleTargets(companyId),
      this.prisma.withTenant(companyId, (tx) =>
        tx.company.findFirst({ where: { id: companyId }, select: { currency: true } }),
      ),
    ]);

    const savingsCurrency = (company?.currency ?? 'ZAR').trim().toUpperCase();
    const now = new Date();

    const latestDiesel = fuelIndices.find(
      (f) => f.fuelType === PropulsionFuelSource.DIESEL,
    );
    const latestElectric = fuelIndices.find(
      (f) =>
        f.fuelType === PropulsionFuelSource.ELECTRIC_GRID ||
        f.fuelType === PropulsionFuelSource.ELECTRIC_RENEWABLE,
    );

    const fuelAlerts = evaluateStandbyFuelAlerts(
      slots,
      latestDiesel?.shockDeltaPct ?? null,
    );

    const executedSwitches = switches.filter(
      (s) => s.status === ModalSwitchStatus.EXECUTED,
    );

    let totalProjectedSavings = 0;
    let unconvertedSavingsCount = 0;
    for (const s of executedSwitches) {
      const amount = Number(s.netSavingsAmount || 0);
      const cur = (s.costCurrency || savingsCurrency).trim().toUpperCase();
      if (cur === savingsCurrency) {
        totalProjectedSavings += amount;
      } else {
        const fx = resolveFxQuoteFromSnapshots(cur, savingsCurrency, fxRates, now);
        if (fx) {
          totalProjectedSavings += amount * fx.rate;
        } else {
          unconvertedSavingsCount++;
        }
      }
    }

    const kpis = {
      activeStandbySlots: slots.filter((s) => s.status === StandbySlotStatus.ACTIVE).length,
      availableStandbyTeu: slots
        .filter((s) => s.status === StandbySlotStatus.ACTIVE)
        .reduce((acc, s) => acc + s.availableTeu, 0),
      activeWaterwayTerminals: terminals.filter((t) => t.isActive).length,
      lowWaterRiskTerminals: terminals.filter(
        (t) =>
          t.currentWaterDepthMeters == null ||
          t.currentWaterDepthMeters < t.maxDraftMeters,
      ).length,
      latestDieselShockPct: latestDiesel?.shockDeltaPct ?? null,
      latestElectricityShockPct: latestElectric?.shockDeltaPct ?? null,
      triggeredAutoSwitchCount: fuelAlerts.length,
      executedSwitchCount: executedSwitches.length,
      totalProjectedSavings: Number(totalProjectedSavings.toFixed(2)),
      savingsCurrency,
      unconvertedSavingsCount,
      totalCo2SavedKg: Number(
        executedSwitches
          .reduce((acc, s) => acc + Number(s.co2DeltaKg || 0), 0)
          .toFixed(2),
      ),
    };

    return {
      kpis,
      waterwayTerminals: terminals,
      fuelIndices,
      fxRates,
      standbySlots: slots,
      fuelAlerts,
      recentSwitches: switches,
      eligibleTargets: targets,
    };
  }

  // ── Simulation + Atomic 1-click Execute + Rollback ───────────────────────

  async simulateSwitch(companyId: string, dto: SimulateModalSwitchDto) {
    return this.prisma.withTenant(companyId, (tx) =>
      this.evaluateInsideTx(tx, companyId, dto),
    );
  }

  async executeSwitch(
    companyId: string,
    dto: ExecuteModalSwitchDto,
    actor: MultimodalActor,
  ) {
    const executed = await this.prisma.withTenant(companyId, async (tx) => {
      // Serialise per-tenant sequence numbers cleanly (literal int4 matches pg_advisory_xact_lock(int4, int4))
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(641910, hashtext(${companyId}))`;

      const evalResult = await this.evaluateInsideTx(tx, companyId, dto);
      const { outcome, cargo, slot, waterwayTerminal, dieselShockPct, electricityShockPct } =
        evalResult;

      if (!outcome.canExecute) {
        throw new ConflictException({
          message: `Modal switch blocked: ${outcome.blockReasons.join(' | ')}`,
          gates: outcome.gates,
          blockReasons: outcome.blockReasons,
        });
      }

      // Atomic CAS capacity claim — prevents concurrent over-allocation
      const claimedRows = await tx.$executeRaw`
        UPDATE "standby_slots"
        SET
          "reservedTeu" = "reservedTeu" + CAST(${cargo.teuCount} AS integer),
          "status" = CASE
            WHEN ("reservedTeu" + CAST(${cargo.teuCount} AS integer)) >= "capacityTeu"
            THEN 'EXHAUSTED'::"StandbySlotStatus"
            ELSE "status"
          END,
          "updatedAt" = NOW()
        WHERE "id" = ${slot.id}
          AND "companyId" = ${companyId}
          AND "status" = 'ACTIVE'::"StandbySlotStatus"
          AND ("reservedTeu" + CAST(${cargo.teuCount} AS integer)) <= "capacityTeu"
      `;
      if (Number(claimedRows) === 0) {
        throw new ConflictException(
          `Standby slot ${slot.code} no longer has ${cargo.teuCount} TEU available — refresh and pick another corridor`,
        );
      }

      const year = new Date().getUTCFullYear();
      const existingCount = await tx.modalSwitchOrder.count({
        where: { companyId },
      });
      const switchNumber = `MSW-${year}-${String(existingCount + 1).padStart(5, '0')}`;

      let createdIntermodalLegId: string | null = null;
      let createdTripDocumentId: string | null = null;
      let documentPackSynced = false;

      if (cargo.targetKind === ModalSwitchTargetKind.SHIPMENT_FILE) {
        const nextFreightMode = this.legModeToFreightMode(slot.toMode);
        const nextLoadType =
          slot.toMode === IntermodalLegMode.INLAND_WATERWAY
            ? LoadType.BARGE
            : cargo.loadType;

        const sfUpd = await tx.shipmentFile.updateMany({
          where: {
            id: cargo.targetId,
            companyId,
            status: cargo.currentStatus as any,
          },
          data: {
            mode: nextFreightMode,
            ...(nextLoadType ? { loadType: nextLoadType } : {}),
            carrierName: slot.carrierName,
            pol: slot.originHub,
            pod: slot.destinationHub,
            vesselVoyage: slot.code,
            eta: slot.nextWindowEnd,
          },
        });
        if (sfUpd.count === 0) {
          throw new ConflictException(
            'Shipment file status changed concurrently during modal switch',
          );
        }

        await tx.shipmentMilestone.create({
          data: {
            fileId: cargo.targetId,
            status: cargo.currentStatus as any,
            note: `Modal switch ${switchNumber}: ${cargo.fromMode} -> ${slot.toMode} via ${slot.terminalName} (${dto.triggerReason.trim()})`,
          },
        });

        const doc = await tx.tripDocument.create({
          data: {
            companyId,
            tripId: cargo.targetId,
            documentType: 'MODAL_SWITCH_AUTH',
            documentRef: switchNumber,
            declarationRef: `${slot.toMode}:${slot.code}`,
            capturedBy: this.actorId(actor),
            capturedAt: new Date(),
          },
        });
        createdTripDocumentId = doc.id;
        documentPackSynced = true;
      } else if (cargo.targetKind === ModalSwitchTargetKind.RAIL_CONSIGNMENT) {
        const rcUpd = await tx.railConsignment.updateMany({
          where: {
            id: cargo.targetId,
            companyId,
            status: cargo.currentStatus as any,
          },
          data: {
            railOperator: slot.carrierName,
            serviceRef: slot.code,
            interchangePoint: slot.terminalName,
            plannedDeparture: slot.nextWindowStart,
            plannedArrival: slot.nextWindowEnd,
          },
        });
        if (rcUpd.count === 0) {
          throw new ConflictException(
            'Rail consignment status changed concurrently during modal switch',
          );
        }

        const lastLeg = await tx.intermodalLeg.findFirst({
          where: { consignmentId: cargo.targetId },
          orderBy: { sequence: 'desc' },
          select: { sequence: true },
        });
        const leg = await tx.intermodalLeg.create({
          data: {
            consignmentId: cargo.targetId,
            sequence: (lastLeg?.sequence ?? 0) + 1,
            mode: slot.toMode,
            status: IntermodalLegStatus.PENDING,
            fromLocation: slot.originHub,
            toLocation: slot.destinationHub,
            handler: slot.carrierName,
            plannedStart: slot.nextWindowStart,
            plannedEnd: slot.nextWindowEnd,
            note: `Pre-wired modal switch ${switchNumber} (${dto.triggerReason.trim()})`,
          },
        });
        createdIntermodalLegId = leg.id;

        await tx.railConsignmentEvent.create({
          data: {
            consignmentId: cargo.targetId,
            status: cargo.currentStatus as any,
            location: slot.terminalName,
            note: `Modal switch ${switchNumber}: ${cargo.fromMode} -> ${slot.toMode} (${slot.propulsion})`,
          },
        });

        const doc = await tx.tripDocument.create({
          data: {
            companyId,
            tripId: cargo.targetId,
            documentType: 'MODAL_SWITCH_AUTH',
            documentRef: switchNumber,
            declarationRef: `${slot.toMode}:${slot.code}`,
            capturedBy: this.actorId(actor),
            capturedAt: new Date(),
          },
        });
        createdTripDocumentId = doc.id;
        documentPackSynced = true;
      } else if (cargo.targetKind === ModalSwitchTargetKind.WAYBILL) {
        const existingWaybill = await tx.waybill.findFirstOrThrow({
          where: { id: cargo.targetId, companyId },
          select: { description: true, status: true },
        });
        const tag = `[SWITCH ${switchNumber}: ${cargo.fromMode}->${slot.toMode} @ ${slot.terminalName}]`;
        const nextDesc = existingWaybill.description
          ? `${existingWaybill.description} ${tag}`.slice(0, 500)
          : tag;
        const wbUpd = await tx.waybill.updateMany({
          where: {
            id: cargo.targetId,
            companyId,
            status: existingWaybill.status,
          },
          data: { description: nextDesc },
        });
        if (wbUpd.count === 0) {
          throw new ConflictException(
            'Waybill status changed concurrently during modal switch',
          );
        }

        const doc = await tx.tripDocument.create({
          data: {
            companyId,
            tripId: cargo.targetId,
            documentType: 'MODAL_SWITCH_AUTH',
            documentRef: switchNumber,
            declarationRef: `${slot.toMode}:${slot.code}`,
            capturedBy: this.actorId(actor),
            capturedAt: new Date(),
          },
        });
        createdTripDocumentId = doc.id;
        documentPackSynced = true;
      }

      const order = await tx.modalSwitchOrder.create({
        data: {
          companyId,
          switchNumber,
          targetKind: cargo.targetKind,
          targetId: cargo.targetId,
          targetReference: cargo.targetReference,
          fromMode: cargo.fromMode,
          toMode: slot.toMode,
          fromPropulsion: cargo.fromPropulsion,
          toPropulsion: slot.propulsion,
          standbySlotId: slot.id,
          waterwayTerminalId: waterwayTerminal?.id ?? null,
          cargoWeightKg: cargo.weightKg,
          teuCount: cargo.teuCount,
          distanceKm: cargo.distanceKm,
          triggerKind: dto.triggerKind ?? SwitchTriggerKind.FUEL_SHOCK,
          triggerReason: dto.triggerReason.trim(),
          fuelDeltaPct: dieselShockPct,
          electricityDeltaPct: electricityShockPct,
          baselineCost: outcome.baselineCost,
          switchedCost: outcome.switchedCost,
          netSavingsAmount: outcome.netSavingsAmount,
          dieselExposureReductionPct: outcome.dieselExposureReductionPct,
          co2DeltaKg: outcome.co2DeltaKg,
          costCurrency: slot.currency,
          baselineCurrency: outcome.fxParity.baseCurrency,
          baselineCostNative: outcome.fxParity.baselineCostNative,
          fxRateApplied: outcome.fxParity.rate,
          fxRateProvenance: outcome.fxParity.provenance,
          fxSourceLabel: outcome.fxParity.sourceLabel,
          fxEffectiveAt: outcome.fxParity.effectiveAt,
          drayageWindowStart: outcome.drayageWindowStart,
          drayageWindowEnd: outcome.drayageWindowEnd,
          createdIntermodalLegId,
          createdTripDocumentId,
          documentPackSynced,
          gatesJson: outcome.gates as unknown as Prisma.InputJsonValue,
          warningsJson: outcome.warnings as unknown as Prisma.InputJsonValue,
          previousSnapshotJson: cargo.previousSnapshot as unknown as Prisma.InputJsonValue,
          status: ModalSwitchStatus.EXECUTED,
          executedByUserId: this.actorId(actor),
        },
        include: {
          standbySlot: true,
          waterwayTerminal: true,
        },
      });

      await this.outbox.enqueue(tx as any, companyId, 'multimodal.switch_executed', {
        switchId: order.id,
        switchNumber: order.switchNumber,
        targetKind: order.targetKind,
        targetId: order.targetId,
        targetReference: order.targetReference,
        fromMode: order.fromMode,
        toMode: order.toMode,
        fromPropulsion: order.fromPropulsion,
        toPropulsion: order.toPropulsion,
        standbySlotCode: slot.code,
        netSavingsAmount: order.netSavingsAmount,
        costCurrency: order.costCurrency,
        baselineCurrency: order.baselineCurrency,
        fxRateApplied: order.fxRateApplied,
        fxRateProvenance: order.fxRateProvenance,
        dieselExposureReductionPct: order.dieselExposureReductionPct,
        co2DeltaKg: order.co2DeltaKg,
        drayageWindowStart: order.drayageWindowStart,
        drayageWindowEnd: order.drayageWindowEnd,
      });

      return { order, outcome };
    });

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.switch_executed',
      'modal_switch',
      executed.order.id,
      executed.order.switchNumber,
      {
        targetKind: executed.order.targetKind,
        targetReference: executed.order.targetReference,
        fromMode: executed.order.fromMode,
        toMode: executed.order.toMode,
        netSavingsAmount: executed.order.netSavingsAmount,
        co2DeltaKg: executed.order.co2DeltaKg,
      },
    );

    await this.bestEffortNotify(
      companyId,
      `Modal Switch Executed: ${executed.order.targetReference}`,
      `Shifted ${executed.order.fromMode} -> ${executed.order.toMode} via ${executed.order.standbySlot.terminalName} (${executed.outcome.classification}).`,
      'success',
    );

    return {
      order: executed.order,
      evaluation: executed.outcome,
    };
  }

  async rollbackSwitch(
    companyId: string,
    switchId: string,
    dto: RollbackModalSwitchDto,
    actor: MultimodalActor,
  ) {
    const rolled = await this.prisma.withTenant(companyId, async (tx) => {
      const existing = await tx.modalSwitchOrder.findFirst({
        where: { id: switchId, companyId },
        include: { standbySlot: true },
      });
      if (!existing) throw new NotFoundException('Modal switch record not found');
      if (existing.status !== ModalSwitchStatus.EXECUTED) {
        throw new ConflictException(
          `Modal switch ${existing.switchNumber} is already ${existing.status}`,
        );
      }

      const cas = await tx.modalSwitchOrder.updateMany({
        where: {
          id: switchId,
          companyId,
          status: ModalSwitchStatus.EXECUTED,
        },
        data: {
          status: ModalSwitchStatus.ROLLED_BACK,
          rolledBackAt: new Date(),
          rollbackReason: dto.reason.trim(),
        },
      });
      if (cas.count === 0) {
        throw new ConflictException('Modal switch was rolled back concurrently');
      }

      // Release reserved TEU back onto standby slot
      await tx.$executeRaw`
        UPDATE "standby_slots"
        SET
          "reservedTeu" = GREATEST(0, "reservedTeu" - CAST(${existing.teuCount} AS integer)),
          "status" = CASE
            WHEN "status" = 'EXHAUSTED'::"StandbySlotStatus"
             AND GREATEST(0, "reservedTeu" - CAST(${existing.teuCount} AS integer)) < "capacityTeu"
            THEN 'ACTIVE'::"StandbySlotStatus"
            ELSE "status"
          END,
          "updatedAt" = NOW()
        WHERE "id" = ${existing.standbySlotId}
          AND "companyId" = ${companyId}
      `;

      const snap =
        existing.previousSnapshotJson &&
        typeof existing.previousSnapshotJson === 'object' &&
        !Array.isArray(existing.previousSnapshotJson)
          ? (existing.previousSnapshotJson as Record<string, unknown>)
          : null;

      // Remove synthetic modal switch authorisation doc created during execution
      if (existing.createdTripDocumentId) {
        await tx.tripDocument.deleteMany({
          where: {
            id: existing.createdTripDocumentId,
            companyId,
          },
        });
      }

      // Revert cargo entity cleanly using exact pre-switch snapshot
      if (existing.targetKind === ModalSwitchTargetKind.SHIPMENT_FILE) {
        const sf = await tx.shipmentFile.findFirst({
          where: { id: existing.targetId, companyId },
          select: { id: true, status: true },
        });
        if (sf) {
          const prevLoadType =
            snap?.loadType && Object.values(LoadType).includes(snap.loadType as LoadType)
              ? (snap.loadType as LoadType)
              : existing.fromMode !== IntermodalLegMode.INLAND_WATERWAY
              ? LoadType.FCL
              : undefined;

          await tx.shipmentFile.updateMany({
            where: { id: sf.id, companyId, status: sf.status },
            data: {
              mode: this.legModeToFreightMode(existing.fromMode),
              ...(prevLoadType ? { loadType: prevLoadType } : {}),
              ...(snap
                ? {
                    carrierName: (snap.carrierName as string | null | undefined) ?? null,
                    pol: (snap.pol as string | null | undefined) ?? null,
                    pod: (snap.pod as string | null | undefined) ?? null,
                    vesselVoyage: (snap.vesselVoyage as string | null | undefined) ?? null,
                    eta: snap.eta ? new Date(String(snap.eta)) : null,
                  }
                : {}),
            },
          });
          await tx.shipmentMilestone.create({
            data: {
              fileId: sf.id,
              status: sf.status,
              note: `Modal switch ${existing.switchNumber} rolled back (${dto.reason.trim()})`,
            },
          });
        }
      } else if (existing.targetKind === ModalSwitchTargetKind.RAIL_CONSIGNMENT) {
        if (existing.createdIntermodalLegId) {
          await tx.intermodalLeg.deleteMany({
            where: {
              id: existing.createdIntermodalLegId,
              consignmentId: existing.targetId,
              status: IntermodalLegStatus.PENDING,
            },
          });
        }
        const rc = await tx.railConsignment.findFirst({
          where: { id: existing.targetId, companyId },
          select: { id: true, status: true },
        });
        if (rc) {
          if (snap) {
            await tx.railConsignment.updateMany({
              where: { id: rc.id, companyId, status: rc.status },
              data: {
                railOperator: (snap.railOperator as string | null | undefined) ?? null,
                serviceRef: (snap.serviceRef as string | null | undefined) ?? null,
                interchangePoint: (snap.interchangePoint as string | null | undefined) ?? null,
                plannedDeparture: snap.plannedDeparture
                  ? new Date(String(snap.plannedDeparture))
                  : null,
                plannedArrival: snap.plannedArrival
                  ? new Date(String(snap.plannedArrival))
                  : null,
              },
            });
          }
          await tx.railConsignmentEvent.create({
            data: {
              consignmentId: rc.id,
              status: rc.status,
              note: `Modal switch ${existing.switchNumber} rolled back (${dto.reason.trim()})`,
            },
          });
        }
      } else if (existing.targetKind === ModalSwitchTargetKind.WAYBILL && snap) {
        const wb = await tx.waybill.findFirst({
          where: { id: existing.targetId, companyId },
          select: { id: true, status: true },
        });
        if (wb) {
          await tx.waybill.updateMany({
            where: { id: wb.id, companyId, status: wb.status },
            data: {
              description: (snap.description as string | null | undefined) ?? null,
            },
          });
        }
      }

      if (existing.createdTripDocumentId) {
        await tx.modalSwitchOrder.updateMany({
          where: { id: switchId, companyId },
          data: { documentPackSynced: false },
        });
      }

      const updated = await tx.modalSwitchOrder.findFirstOrThrow({
        where: { id: switchId, companyId },
        include: { standbySlot: true, waterwayTerminal: true },
      });

      await this.outbox.enqueue(tx as any, companyId, 'multimodal.switch_rolled_back', {
        switchId: updated.id,
        switchNumber: updated.switchNumber,
        targetKind: updated.targetKind,
        targetReference: updated.targetReference,
        releasedTeu: updated.teuCount,
        reason: dto.reason.trim(),
      });

      return updated;
    });

    await this.bestEffortAudit(
      companyId,
      actor,
      'multimodal.switch_rolled_back',
      'modal_switch',
      rolled.id,
      rolled.switchNumber,
      { reason: dto.reason.trim(), releasedTeu: rolled.teuCount },
    );

    await this.bestEffortNotify(
      companyId,
      `Modal Switch Rolled Back: ${rolled.switchNumber}`,
      `${rolled.targetReference} restored to ${rolled.fromMode}; ${rolled.teuCount} TEU returned to standby slot ${rolled.standbySlot.code}.`,
      'info',
    );

    return rolled;
  }

  async listSwitches(companyId: string, limit = 40) {
    const take = Math.min(Math.max(1, Number(limit) || 40), 100);
    return this.prisma.withTenant(companyId, (tx) =>
      tx.modalSwitchOrder.findMany({
        where: { companyId },
        include: {
          standbySlot: true,
          waterwayTerminal: true,
        },
        orderBy: { executedAt: 'desc' },
        take,
      }),
    );
  }

  private async findPreferredFuelIndex(
    tx: Prisma.TransactionClient,
    companyId: string,
    fuelTypes: PropulsionFuelSource[],
    corridorHints: Array<string | null | undefined>,
  ) {
    const hints = [...new Set(corridorHints.map((h) => h?.trim().toUpperCase()).filter(Boolean))] as string[];
    if (hints.length > 0) {
      const corridorHit = await tx.fuelPriceIndex.findFirst({
        where: {
          companyId,
          fuelType: { in: fuelTypes },
          corridorCode: { in: hints },
        },
        orderBy: [{ effectiveAt: 'desc' }, { createdAt: 'desc' }],
      });
      if (corridorHit) return corridorHit;
    }

    const globalAllHit = await tx.fuelPriceIndex.findFirst({
      where: {
        companyId,
        fuelType: { in: fuelTypes },
        corridorCode: 'ALL',
      },
      orderBy: [{ effectiveAt: 'desc' }, { createdAt: 'desc' }],
    });
    if (globalAllHit) return globalAllHit;

    return tx.fuelPriceIndex.findFirst({
      where: {
        companyId,
        fuelType: { in: fuelTypes },
      },
      orderBy: [{ effectiveAt: 'desc' }, { createdAt: 'desc' }],
    });
  }

  // ── Internal evaluator shared identically by simulate & execute ──────────

  private async evaluateInsideTx(
    tx: Prisma.TransactionClient,
    companyId: string,
    dto: SimulateModalSwitchDto,
  ) {
    const slot = await tx.standbyModalSlot.findFirst({
      where: { id: dto.standbySlotId, companyId },
      include: { waterwayTerminal: true },
    });
    if (!slot) throw new NotFoundException('Standby modal slot not found');

    const cargo = await this.resolveCargoInsideTx(tx, companyId, dto);
    const now = new Date();
    const corridorHints = [slot.railCorridorCode, slot.code, slot.waterwayTerminal?.code];
    const [latestDiesel, latestElec, fxSnapshots] = await Promise.all([
      this.findPreferredFuelIndex(tx, companyId, [PropulsionFuelSource.DIESEL], corridorHints),
      this.findPreferredFuelIndex(
        tx,
        companyId,
        [PropulsionFuelSource.ELECTRIC_GRID, PropulsionFuelSource.ELECTRIC_RENEWABLE],
        corridorHints,
      ),
      tx.fxRateSnapshot.findMany({
        where: { companyId },
        orderBy: [{ effectiveAt: 'desc' }, { createdAt: 'desc' }],
        take: 100,
      }),
    ]);

    const effectiveBaselineCurrency = (
      dto.baselineCurrencyOverride?.trim() ||
      cargo.baselineCurrency ||
      slot.currency
    ).toUpperCase();
    const fxQuote = resolveFxQuoteFromSnapshots(
      effectiveBaselineCurrency,
      slot.currency,
      fxSnapshots,
      now,
      dto.fxRateOverride,
    );

    const dieselShockPct =
      dto.fuelShockPctOverride ??
      (latestDiesel
        ? computeFuelShockDeltaPct(
            latestDiesel.unitPrice,
            latestDiesel.baselineUnitPrice,
          )
        : null);

    const electricityShockPct =
      dto.electricityShockPctOverride ??
      (latestElec
        ? computeFuelShockDeltaPct(
            latestElec.unitPrice,
            latestElec.baselineUnitPrice,
          )
        : 0);

    const outcome = evaluateModalSwitchReadiness({
      now,
      cargo: {
        targetReference: cargo.targetReference,
        currentStatus: cargo.currentStatus,
        fromMode: cargo.fromMode,
        fromPropulsion: cargo.fromPropulsion,
        baselineFreightCost: cargo.baselineFreightCost,
        baselineCurrency: effectiveBaselineCurrency,
        fromFuelComponentRatio: DEFAULT_FUEL_RATIO_BY_MODE[cargo.fromMode],
        fromCo2GramsPerTonneKm: defaultCo2PerTkm(
          cargo.fromMode,
          cargo.fromPropulsion,
        ),
        weightKg: cargo.weightKg,
        teuCount: cargo.teuCount,
        distanceKm: cargo.distanceKm,
        isDangerousGoods: cargo.isDangerousGoods,
        hasDgDeclaration: cargo.hasDgDeclaration,
        weighbridgeHoldReason: cargo.weighbridgeHoldReason,
      },
      slot,
      waterwayTerminal: slot.waterwayTerminal,
      triggerKind: dto.triggerKind ?? SwitchTriggerKind.FUEL_SHOCK,
      dieselShockPct,
      electricityShockPct,
      fuelProvenance: latestDiesel?.provenance ?? null,
      fxQuote,
      fxSpotOverride: dto.fxRateOverride,
      forceCutoffOverride: dto.forceCutoffOverride,
      forceUnfavorableEconomics: dto.forceUnfavorableEconomics,
    });

    return {
      cargo: {
        ...cargo,
        baselineCurrency: outcome.fxParity.baseCurrency,
      },
      slot,
      waterwayTerminal: slot.waterwayTerminal,
      dieselShockPct,
      electricityShockPct,
      fuelProvenance: latestDiesel?.provenance ?? null,
      outcome,
    };
  }

  private async resolveCargoInsideTx(
    tx: Prisma.TransactionClient,
    companyId: string,
    dto: SimulateModalSwitchDto,
  ): Promise<ResolvedCargoContext> {
    const company = await tx.company.findFirst({
      where: { id: companyId },
      select: { currency: true },
    });
    const companyCurrency = company?.currency ?? 'ZAR';

    if (dto.targetKind === ModalSwitchTargetKind.SHIPMENT_FILE) {
      const sf = await tx.shipmentFile.findFirst({
        where: { id: dto.targetId, companyId },
        include: {
          charges: { select: { cost: true, sell: true, currency: true } },
          containers: { select: { isoType: true } },
          cargo: { select: { unNumber: true, dgClass: true } },
        },
      });
      if (!sf) throw new NotFoundException('Shipment file not found');
      const fromMode = dto.fromModeOverride ?? this.freightModeToLegMode(sf.mode);
      const fromPropulsion =
        dto.fromPropulsionOverride ?? this.defaultPropulsionForMode(fromMode);
      const weightKg = sf.grossWeightKg ?? 18000;
      const containerTeu = (sf.containers ?? []).reduce(
        (acc, ctr) => acc + (String(ctr.isoType || '').startsWith('4') ? 2 : 1),
        0,
      );
      const teuCount =
        dto.teuCount ??
        (containerTeu > 0 ? containerTeu : Math.max(1, Math.ceil(weightKg / 18000)));

      const charges = sf.charges ?? [];
      const chargesSum = charges.reduce(
        (acc, c) => acc + Number(c.cost > 0 ? c.cost : c.sell || 0),
        0,
      );
      const firstChargeCurrency = charges.find((c) => c.currency)?.currency;
      const dgLines = (sf.cargo ?? []).filter((l) => l.unNumber || l.dgClass);
      const isDg = dgLines.length > 0;
      const hasDgDecl = !isDg || dgLines.every((l) => Boolean(l.unNumber && l.dgClass));

      return {
        targetKind: ModalSwitchTargetKind.SHIPMENT_FILE,
        targetId: sf.id,
        targetReference: sf.fileNumber,
        currentStatus: sf.status,
        fromMode,
        fromPropulsion,
        baselineFreightCost:
          dto.baselineFreightCost ?? (chargesSum > 0 ? chargesSum : 16500 * teuCount),
        baselineCurrency: firstChargeCurrency ?? companyCurrency,
        weightKg,
        teuCount,
        distanceKm: dto.distanceKm ?? 420,
        isDangerousGoods: isDg,
        hasDgDeclaration: hasDgDecl,
        loadType: sf.loadType,
        freightMode: sf.mode,
        previousSnapshot: {
          mode: sf.mode,
          loadType: sf.loadType,
          carrierName: sf.carrierName ?? null,
          pol: sf.pol ?? null,
          pod: sf.pod ?? null,
          vesselVoyage: sf.vesselVoyage ?? null,
          eta: sf.eta ? sf.eta.toISOString() : null,
        },
      };
    }

    if (dto.targetKind === ModalSwitchTargetKind.RAIL_CONSIGNMENT) {
      const rc = await tx.railConsignment.findFirst({
        where: { id: dto.targetId, companyId },
        include: { legs: { orderBy: { sequence: 'asc' } } },
      });
      if (!rc) throw new NotFoundException('Rail consignment not found');
      const lastLeg = rc.legs[rc.legs.length - 1];
      const fromMode =
        dto.fromModeOverride ?? lastLeg?.mode ?? IntermodalLegMode.RAIL;
      const fromPropulsion =
        dto.fromPropulsionOverride ?? this.defaultPropulsionForMode(fromMode);
      const weightKg = Math.max(1000, (rc.tonnage ?? 40) * 1000);
      const teuCount = dto.teuCount ?? Math.max(1, Math.ceil(weightKg / 20000));
      const hasDgDecl = Boolean(
        !rc.isDangerousGoods || (rc.unNumber && rc.imdgClass),
      );
      return {
        targetKind: ModalSwitchTargetKind.RAIL_CONSIGNMENT,
        targetId: rc.id,
        targetReference: rc.consignmentNumber,
        currentStatus: rc.status,
        fromMode,
        fromPropulsion,
        baselineFreightCost: dto.baselineFreightCost ?? 18000 * teuCount,
        baselineCurrency: companyCurrency,
        weightKg,
        teuCount,
        distanceKm: dto.distanceKm ?? 520,
        isDangerousGoods: rc.isDangerousGoods,
        hasDgDeclaration: hasDgDecl,
        weighbridgeHoldReason:
          rc.holdStatus === RailHoldStatus.HOLD_FOR_LOAD_ADJUSTMENT
            ? rc.holdReason || 'Axle/wagon weight exceedance'
            : null,
        previousSnapshot: {
          railOperator: rc.railOperator ?? null,
          serviceRef: rc.serviceRef ?? null,
          interchangePoint: rc.interchangePoint ?? null,
          plannedDeparture: rc.plannedDeparture ? rc.plannedDeparture.toISOString() : null,
          plannedArrival: rc.plannedArrival ? rc.plannedArrival.toISOString() : null,
        },
      };
    }

    const wb = await tx.waybill.findFirst({
      where: { id: dto.targetId, companyId },
    });
    if (!wb) throw new NotFoundException('Waybill not found');
    const fromMode = dto.fromModeOverride ?? IntermodalLegMode.ROAD;
    const fromPropulsion =
      dto.fromPropulsionOverride ?? this.defaultPropulsionForMode(fromMode);
    const weightKg = wb.weight ?? 15000;
    const teuCount = dto.teuCount ?? Math.max(1, Math.ceil(weightKg / 18000));
    return {
      targetKind: ModalSwitchTargetKind.WAYBILL,
      targetId: wb.id,
      targetReference: wb.trackingNumber,
      currentStatus: wb.status,
      fromMode,
      fromPropulsion,
      baselineFreightCost:
        dto.baselineFreightCost ??
        (wb.totalAmount && wb.totalAmount > 0 ? wb.totalAmount : 15500 * teuCount),
      baselineCurrency: companyCurrency,
      weightKg,
      teuCount,
      distanceKm: dto.distanceKm ?? 360,
      isDangerousGoods: false,
      hasDgDeclaration: true,
      previousSnapshot: {
        description: wb.description ?? null,
      },
    };
  }
}
