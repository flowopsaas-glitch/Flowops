/**
 * Inland Waterways, Fuel-Shock Telemetry & 1-Click Multimodal Switching
 * integration suite against a real PostgreSQL database (CI: PostgreSQL 16 + RLS).
 *
 * Exercises:
 *   1. Waterway terminal registration & river draft vs water depth fail-closed gate.
 *   2. Provenance-tagged fuel price index & automatic outbox shock alert.
 *   3. Atomic TEU reservation, ShipmentFile mode/loadType conversion to
 *      INLAND_WATERWAY + BARGE, TripDocument sync, and OutboxEvent commit.
 *   4. Atomic rollback restoring ROAD mode & releasing standby slot capacity.
 *   5. Tenant isolation: Tenant B cannot read or mutate Tenant A's multimodal rows.
 */

import { ConflictException, NotFoundException } from '@nestjs/common';
import {
  FreightDirection,
  FreightMode,
  FuelIndexProvenance,
  FxRateProvenance,
  IntermodalLegMode,
  LoadType,
  ModalSwitchStatus,
  ModalSwitchTargetKind,
  PropulsionFuelSource,
  ShipmentFileStatus,
  StandbySlotStatus,
  SwitchTriggerKind,
  UserRole,
} from '@prisma/client';
import { MultimodalService } from '../../src/multimodal/multimodal.service';
import { seedTenant, truncateAll } from './support/db';
import { createIntegrationDatabase, type IntegrationDatabase } from './support/prisma-client';

jest.setTimeout(90_000);

describe('MultimodalService (PostgreSQL)', () => {
  let db: IntegrationDatabase;
  let service: MultimodalService;

  const actorA = { id: 'usr-a', userId: 'usr-a', email: 'ops@a.test', role: UserRole.ADMIN };
  const actorB = { id: 'usr-b', userId: 'usr-b', email: 'ops@b.test', role: UserRole.ADMIN };

  beforeEach(async () => {
    db = await createIntegrationDatabase();
    await truncateAll(db.prisma);

    const outbox = {
      enqueue: async (tx: any, companyId: string, event: string, payload: Record<string, unknown>) =>
        tx.outboxEvent.create({
          data: {
            companyId,
            event,
            payload: JSON.stringify(payload),
          },
          select: { id: true },
        }),
    };
    const audit = { record: jest.fn().mockResolvedValue('aud-1') };
    const notifications = { broadcast: jest.fn().mockResolvedValue({ id: 'notif-1' }) };

    service = new MultimodalService(
      db.prisma as any,
      outbox as any,
      audit as any,
      notifications as any,
    );
  });

  afterEach(async () => {
    await db.shutdown();
  });

  it('enforces river draft, emits fuel-shock outbox event, switches live cargo atomically, rolls back cleanly, and isolates tenants', async () => {
    const tenantA = await seedTenant(db.prisma, 'Tenant Alpha Waterways');
    const tenantB = await seedTenant(db.prisma, 'Tenant Beta Waterways');

    const sfA = await db.prisma.shipmentFile.create({
      data: {
        companyId: tenantA.companyId,
        fileNumber: 'IMP-2026-90001',
        mode: FreightMode.ROAD,
        direction: FreightDirection.IMPORT,
        loadType: LoadType.FCL,
        status: ShipmentFileStatus.BOOKED,
        carrierName: 'Road Haulier Alpha',
        pol: 'Milano Gate',
        pod: 'Mantova Hub',
        grossWeightKg: 24000,
      },
    });

    const terminal = await service.createWaterwayTerminal(
      tenantA.companyId,
      {
        code: 'IT-MAN-PO',
        name: 'Mantova Inland Canal Port',
        waterwayName: 'Fissero-Tartaro-Canalbianco',
        country: 'IT',
        maxDraftMeters: 2.5,
        currentWaterDepthMeters: 1.8, // Drought initially!
        lockDelayMinutes: 25,
        railConnected: true,
        roadGateAvailable: true,
        electrifiedShorePower: true,
      },
      actorA,
    );

    const slot = await service.createStandbySlot(
      tenantA.companyId,
      {
        code: 'PO-BARGE-01',
        corridorName: 'Milano Gate -> Mantova Canal Port',
        originHub: 'Milano Gate',
        destinationHub: 'Mantova Berth 2',
        fromMode: IntermodalLegMode.ROAD,
        toMode: IntermodalLegMode.INLAND_WATERWAY,
        propulsion: PropulsionFuelSource.MARINE_GAS_OIL,
        terminalName: 'Mantova Inland Canal Port',
        waterwayTerminalId: terminal.id,
        carrierName: 'Po Canal Barge Co',
        serviceFrequency: 'Every 6h departure',
        capacityTeu: 2,
        requiredDraftMeters: 2.3,
        baseFreightRate: 6200,
        modalTransferFee: 450,
        fuelComponentRatio: 0.14,
        co2GramsPerTonneKm: 31,
        handoffLeadHours: 3,
        cutoffLeadHours: 2,
        nextWindowStart: new Date(Date.now() + 8 * 3_600_000).toISOString(),
        nextWindowEnd: new Date(Date.now() + 18 * 3_600_000).toISOString(),
        autoSwitchThresholdPct: 15,
        currency: 'EUR',
      },
      actorA,
    );

    const fuel = await service.recordFuelIndex(
      tenantA.companyId,
      {
        corridorCode: 'PO-VALLEY',
        fuelType: PropulsionFuelSource.DIESEL,
        unitPrice: 2.25,
        baselineUnitPrice: 1.8,
        currency: 'EUR',
        unitLabel: 'L',
        provenance: FuelIndexProvenance.TENANT_OBSERVED,
        sourceLabel: 'Tenant Fuel Card Feed',
      },
      actorA,
    );
    expect(fuel.shockDeltaPct).toBe(25);
    expect(fuel.triggeredAlerts).toHaveLength(1);

    // Drought depth (1.8m < 2.3m required draft) blocks execution atomically
    await expect(
      service.executeSwitch(
        tenantA.companyId,
        {
          targetKind: ModalSwitchTargetKind.SHIPMENT_FILE,
          targetId: sfA.id,
          standbySlotId: slot.id,
          triggerKind: SwitchTriggerKind.FUEL_SHOCK,
          triggerReason: 'Diesel spike +25%',
        },
        actorA,
      ),
    ).rejects.toThrow(ConflictException);

    // Water depth recovers to 3.1m -> switch executes cleanly
    await service.updateWaterwayDepth(
      tenantA.companyId,
      terminal.id,
      { currentWaterDepthMeters: 3.1 },
      actorA,
    );

    const { order } = await service.executeSwitch(
      tenantA.companyId,
      {
        targetKind: ModalSwitchTargetKind.SHIPMENT_FILE,
        targetId: sfA.id,
        standbySlotId: slot.id,
        triggerKind: SwitchTriggerKind.FUEL_SHOCK,
        triggerReason: 'Diesel spike +25% on Po Valley corridor',
      },
      actorA,
    );

    expect(order.status).toBe(ModalSwitchStatus.EXECUTED);
    const updatedSf = await db.prisma.shipmentFile.findUniqueOrThrow({ where: { id: sfA.id } });
    expect(updatedSf.mode).toBe(FreightMode.INLAND_WATERWAY);
    expect(updatedSf.loadType).toBe(LoadType.BARGE);

    const updatedSlot = await db.prisma.standbyModalSlot.findUniqueOrThrow({ where: { id: slot.id } });
    expect(updatedSlot.reservedTeu).toBe(2);
    expect(updatedSlot.status).toBe(StandbySlotStatus.EXHAUSTED);

    const docs = await db.prisma.tripDocument.findMany({
      where: { companyId: tenantA.companyId, tripId: sfA.id },
    });
    expect(docs.some((d) => d.documentType === 'MODAL_SWITCH_AUTH')).toBe(true);

    // Tenant B cannot see or roll back Tenant A's switch or terminal
    expect(await service.listWaterwayTerminals(tenantB.companyId)).toHaveLength(0);
    await expect(
      service.rollbackSwitch(tenantB.companyId, order.id, { reason: 'Cross-tenant probe' }, actorB),
    ).rejects.toThrow(NotFoundException);

    // Tenant A rolls back switch cleanly
    const rolled = await service.rollbackSwitch(
      tenantA.companyId,
      order.id,
      { reason: 'Shipper requested urgent road slot' },
      actorA,
    );
    expect(rolled.status).toBe(ModalSwitchStatus.ROLLED_BACK);
    expect(rolled.documentPackSynced).toBe(false);
    const revertedSf = await db.prisma.shipmentFile.findUniqueOrThrow({ where: { id: sfA.id } });
    expect(revertedSf.mode).toBe(FreightMode.ROAD);
    expect(revertedSf.loadType).toBe(LoadType.FCL);
    expect(revertedSf.carrierName).toBe('Road Haulier Alpha');
    expect(revertedSf.pol).toBe('Milano Gate');
    expect(revertedSf.pod).toBe('Mantova Hub');
    const docsAfterRollback = await db.prisma.tripDocument.findMany({
      where: { companyId: tenantA.companyId, tripId: sfA.id, documentType: 'MODAL_SWITCH_AUTH' },
    });
    expect(docsAfterRollback).toHaveLength(0);

    const reopenedSlot = await db.prisma.standbyModalSlot.findUniqueOrThrow({ where: { id: slot.id } });
    expect(reopenedSlot.reservedTeu).toBe(0);
    expect(reopenedSlot.status).toBe(StandbySlotStatus.ACTIVE);

    const outboxEvents = await db.prisma.outboxEvent.findMany({
      where: { companyId: tenantA.companyId },
      orderBy: { createdAt: 'asc' },
    });
    expect(outboxEvents.map((e) => e.event)).toEqual(
      expect.arrayContaining([
        'multimodal.fuel_shock_alert',
        'multimodal.switch_executed',
        'multimodal.switch_rolled_back',
      ]),
    );

    // Cross-currency FX conversion parity & RLS tenant isolation on fx_rate_snapshots
    const sfZar = await db.prisma.shipmentFile.create({
      data: {
        companyId: tenantA.companyId,
        fileNumber: 'IMP-2026-90099',
        mode: FreightMode.ROAD,
        direction: FreightDirection.IMPORT,
        loadType: LoadType.FCL,
        status: ShipmentFileStatus.BOOKED,
        carrierName: 'SA Longhaul',
        pol: 'Johannesburg',
        pod: 'Durban',
        grossWeightKg: 20000,
        charges: {
          create: {
            companyId: tenantA.companyId,
            description: 'Road linehaul ZAR',
            cost: 400000,
            sell: 440000,
            currency: 'ZAR',
          },
        },
      },
    });

    await service.recordFxRate(
      tenantA.companyId,
      {
        baseCurrency: 'ZAR',
        quoteCurrency: 'EUR',
        rate: 0.052,
        provenance: FxRateProvenance.TREASURY_CONTRACT,
        sourceLabel: 'PG16 Integration Treasury Quote',
      },
      actorA,
    );
    expect(await service.listFxRates(tenantB.companyId)).toHaveLength(0);

    const fxSlot = await service.createStandbySlot(
      tenantA.companyId,
      {
        code: 'EUR-RAIL-FX',
        corridorName: 'Durban -> Port Rail Electric',
        originHub: 'Cato Ridge',
        destinationHub: 'Durban Terminal',
        fromMode: IntermodalLegMode.ROAD,
        toMode: IntermodalLegMode.RAIL,
        propulsion: PropulsionFuelSource.ELECTRIC_GRID,
        terminalName: 'Cato Ridge Terminal',
        carrierName: 'Electric Rail Co',
        serviceFrequency: 'Every 4h',
        capacityTeu: 4,
        baseFreightRate: 7000,
        modalTransferFee: 400,
        fuelComponentRatio: 0,
        co2GramsPerTonneKm: 11,
        nextWindowStart: new Date(Date.now() + 8 * 3_600_000).toISOString(),
        nextWindowEnd: new Date(Date.now() + 16 * 3_600_000).toISOString(),
        currency: 'EUR',
      },
      actorA,
    );

    const fxSwitch = await service.executeSwitch(
      tenantA.companyId,
      {
        targetKind: ModalSwitchTargetKind.SHIPMENT_FILE,
        targetId: sfZar.id,
        standbySlotId: fxSlot.id,
        triggerKind: SwitchTriggerKind.FUEL_SHOCK,
        triggerReason: 'Live FX ZAR->EUR arbitrage switch',
      },
      actorA,
    );
    expect(fxSwitch.order.baselineCurrency).toBe('ZAR');
    expect(fxSwitch.order.costCurrency).toBe('EUR');
    expect(fxSwitch.order.fxRateApplied).toBe(0.052);
    expect(fxSwitch.order.fxRateProvenance).toBe(FxRateProvenance.TREASURY_CONTRACT);
    expect(fxSwitch.evaluation.fxParity.status).toBe('CONVERTED');
  });
});
