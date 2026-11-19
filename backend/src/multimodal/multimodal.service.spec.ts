import { ConflictException } from '@nestjs/common';
import {
  FreightDirection,
  FreightMode,
  FuelIndexProvenance,
  FxRateProvenance,
  IntermodalLegMode,
  IntermodalLegStatus,
  LoadType,
  ModalSwitchStatus,
  ModalSwitchTargetKind,
  PropulsionFuelSource,
  ShipmentFileStatus,
  StandbySlotStatus,
  SwitchTriggerKind,
  UserRole,
} from '@prisma/client';
import { MultimodalService } from './multimodal.service';

const ACTOR = {
  id: 'user-1',
  userId: 'user-1',
  email: 'ops@tenant-a.test',
  role: UserRole.ADMIN,
};

function makeHarness() {
  const state = {
    waterwayTerminals: [] as any[],
    fuelIndices: [] as any[],
    fxRates: [] as any[],
    standbySlots: [] as any[],
    modalSwitches: [] as any[],
    shipmentFiles: [
      {
        id: 'sf-1',
        companyId: 'co-a',
        fileNumber: 'IMP-2026-00012',
        mode: FreightMode.ROAD,
        direction: FreightDirection.IMPORT,
        loadType: LoadType.FCL,
        status: ShipmentFileStatus.BOOKED,
        carrierName: 'TruckLine A',
        pol: 'Milano Hub',
        pod: 'Mantova Hub',
        grossWeightKg: 24000,
        goodsDescription: 'Automotive parts',
        charges: [{ cost: 18500, sell: 21000, currency: 'EUR' }],
        containers: [],
        cargo: [],
        updatedAt: new Date('2026-11-20T07:00:00Z'),
      },
    ] as any[],
    shipmentMilestones: [] as any[],
    railConsignments: [
      {
        id: 'rc-1',
        companyId: 'co-a',
        consignmentNumber: 'RAIL-2026-00077',
        status: 'PLANNED',
        commodity: 'Copper coils',
        tonnage: 36,
        corridor: 'Po Valley',
        originSiding: 'Milano Yard',
        destinationSiding: 'Mantova Terminal',
        railOperator: 'Road Haulage Bridge',
        isDangerousGoods: false,
        unNumber: null,
        imdgClass: null,
        intermodalLegs: [{ id: 'leg-0', sequence: 1, mode: IntermodalLegMode.ROAD }],
        legs: [{ id: 'leg-0', sequence: 1, mode: IntermodalLegMode.ROAD }],
        updatedAt: new Date('2026-11-20T07:00:00Z'),
      },
    ] as any[],
    intermodalLegs: [{ id: 'leg-0', consignmentId: 'rc-1', sequence: 1, mode: IntermodalLegMode.ROAD, status: IntermodalLegStatus.IN_PROGRESS }] as any[],
    railConsignmentEvents: [] as any[],
    waybills: [
      {
        id: 'wb-1',
        companyId: 'co-a',
        trackingNumber: 'WB-2026-0501',
        status: 'IN_TRANSIT',
        weight: 16000,
        totalAmount: 16000,
        senderAddress: 'Milan Depot',
        recipientAddress: 'Mantova Port',
        description: 'Palletised machinery',
        updatedAt: new Date('2026-11-20T07:00:00Z'),
      },
    ] as any[],
    tripDocuments: [] as any[],
    outbox: [] as any[],
    audits: [] as any[],
    notifications: [] as any[],
    failNextSlotClaim: false,
  };

  let idSeq = 1;
  const nextId = (prefix: string) => `${prefix}-${idSeq++}`;

  const tx: any = {
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: any[]) => {
      const sql = strings.join(' ');
      if (sql.includes('pg_advisory_xact_lock')) return 0;
      if (sql.includes('UPDATE "standby_slots"') && sql.includes('"reservedTeu" +')) {
        if (state.failNextSlotClaim) {
          state.failNextSlotClaim = false;
          return 0;
        }
        const teu = Number(values[0]);
        const slotId = values[2];
        const companyId = values[3];
        const slot = state.standbySlots.find(
          (s) => s.id === slotId && s.companyId === companyId && s.status === StandbySlotStatus.ACTIVE,
        );
        if (!slot || slot.reservedTeu + teu > slot.capacityTeu) return 0;
        slot.reservedTeu += teu;
        if (slot.reservedTeu >= slot.capacityTeu) slot.status = StandbySlotStatus.EXHAUSTED;
        return 1;
      }
      if (sql.includes('UPDATE "standby_slots"') && sql.includes('GREATEST(0')) {
        const teu = Number(values[0]);
        const slotId = values[2];
        const companyId = values[3];
        const slot = state.standbySlots.find((s) => s.id === slotId && s.companyId === companyId);
        if (!slot) return 0;
        slot.reservedTeu = Math.max(0, slot.reservedTeu - teu);
        if (slot.status === StandbySlotStatus.EXHAUSTED && slot.reservedTeu < slot.capacityTeu) {
          slot.status = StandbySlotStatus.ACTIVE;
        }
        return 1;
      }
      return 0;
    }),
    company: {
      findFirst: jest.fn(async ({ where }: any) => ({
        id: where?.id ?? 'co-a',
        currency: 'EUR',
      })),
    },
    waterwayTerminal: {
      findMany: jest.fn(async ({ where }: any) =>
        state.waterwayTerminals.filter((t) => t.companyId === where.companyId),
      ),
      findFirst: jest.fn(async ({ where }: any) =>
        state.waterwayTerminals.find(
          (t) =>
            (!where.id || t.id === where.id) &&
            (!where.companyId || t.companyId === where.companyId),
        ) ?? null,
      ),
      findFirstOrThrow: jest.fn(async ({ where }: any) => {
        const row = await tx.waterwayTerminal.findFirst({ where });
        if (!row) throw new Error('Not found');
        return row;
      }),
      create: jest.fn(async ({ data }: any) => {
        const dup = state.waterwayTerminals.find(
          (t) => t.companyId === data.companyId && t.code === data.code,
        );
        if (dup) {
          const err: any = new Error('Unique violation');
          err.code = 'P2002';
          throw err;
        }
        const row = { id: nextId('wt'), isActive: true, ...data };
        state.waterwayTerminals.push(row);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const t of state.waterwayTerminals) {
          if (t.id === where.id && t.companyId === where.companyId) {
            Object.assign(t, data);
            count++;
          }
        }
        return { count };
      }),
    },
    fuelPriceIndex: {
      findMany: jest.fn(async ({ where }: any) =>
        [...state.fuelIndices]
          .filter((f) => f.companyId === where.companyId)
          .sort((a, b) => +new Date(b.effectiveAt) - +new Date(a.effectiveAt)),
      ),
      findFirst: jest.fn(async ({ where }: any) => {
        const fuelTypes = where.fuelType?.in ?? (where.fuelType ? [where.fuelType] : null);
        return (
          [...state.fuelIndices]
            .filter(
              (f) =>
                f.companyId === where.companyId &&
                (!fuelTypes || fuelTypes.includes(f.fuelType)) &&
                (!where.baselineUnitPrice?.not === null || f.baselineUnitPrice != null || where.baselineUnitPrice === undefined),
            )
            .sort((a, b) => +new Date(b.effectiveAt) - +new Date(a.effectiveAt))[0] ?? null
        );
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('fi'), createdAt: new Date(), ...data };
        state.fuelIndices.push(row);
        return row;
      }),
    },
    fxRateSnapshot: {
      findMany: jest.fn(async ({ where }: any) =>
        [...state.fxRates]
          .filter((r) => r.companyId === where.companyId)
          .sort((a, b) => +new Date(b.effectiveAt) - +new Date(a.effectiveAt)),
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('fx'), createdAt: new Date(), ...data };
        state.fxRates.push(row);
        return row;
      }),
    },
    standbyModalSlot: {
      findMany: jest.fn(async ({ where }: any) =>
        state.standbySlots
          .filter((s) => s.companyId === where.companyId && (!where.status || s.status === where.status))
          .map((s) => ({
            ...s,
            waterwayTerminal:
              state.waterwayTerminals.find((w) => w.id === s.waterwayTerminalId) ?? null,
          })),
      ),
      findFirst: jest.fn(async ({ where }: any) => {
        const s = state.standbySlots.find(
          (row) => row.id === where.id && row.companyId === where.companyId,
        );
        if (!s) return null;
        return {
          ...s,
          waterwayTerminal:
            state.waterwayTerminals.find((w) => w.id === s.waterwayTerminalId) ?? null,
        };
      }),
      findFirstOrThrow: jest.fn(async ({ where }: any) => {
        const row = await tx.standbyModalSlot.findFirst({ where });
        if (!row) throw new Error('Not found');
        return row;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = {
          id: nextId('slot'),
          reservedTeu: 0,
          status: StandbySlotStatus.ACTIVE,
          ...data,
        };
        state.standbySlots.push(row);
        return {
          ...row,
          waterwayTerminal:
            state.waterwayTerminals.find((w) => w.id === row.waterwayTerminalId) ?? null,
        };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const s of state.standbySlots) {
          if (s.id === where.id && s.companyId === where.companyId && (!where.status || s.status === where.status)) {
            Object.assign(s, data);
            count++;
          }
        }
        return { count };
      }),
    },
    modalSwitchOrder: {
      count: jest.fn(async ({ where }: any) =>
        state.modalSwitches.filter((m) => m.companyId === where.companyId).length,
      ),
      findMany: jest.fn(async ({ where }: any) =>
        [...state.modalSwitches]
          .filter((m) => m.companyId === where.companyId)
          .map((m) => ({
            ...m,
            standbySlot: state.standbySlots.find((s) => s.id === m.standbySlotId) ?? null,
            waterwayTerminal:
              state.waterwayTerminals.find((w) => w.id === m.waterwayTerminalId) ?? null,
          })),
      ),
      findFirst: jest.fn(async ({ where }: any) => {
        const m = state.modalSwitches.find(
          (row) => row.id === where.id && row.companyId === where.companyId,
        );
        if (!m) return null;
        return {
          ...m,
          standbySlot: state.standbySlots.find((s) => s.id === m.standbySlotId) ?? null,
          waterwayTerminal:
            state.waterwayTerminals.find((w) => w.id === m.waterwayTerminalId) ?? null,
        };
      }),
      findFirstOrThrow: jest.fn(async ({ where }: any) => {
        const row = await tx.modalSwitchOrder.findFirst({ where });
        if (!row) throw new Error('Not found');
        return row;
      }),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('msw'), executedAt: new Date(), ...data };
        state.modalSwitches.push(row);
        return {
          ...row,
          standbySlot: state.standbySlots.find((s) => s.id === row.standbySlotId) ?? null,
          waterwayTerminal:
            state.waterwayTerminals.find((w) => w.id === row.waterwayTerminalId) ?? null,
        };
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const m of state.modalSwitches) {
          if (m.id === where.id && m.companyId === where.companyId && (!where.status || m.status === where.status)) {
            Object.assign(m, data);
            count++;
          }
        }
        return { count };
      }),
    },
    shipmentFile: {
      findMany: jest.fn(async ({ where }: any) =>
        state.shipmentFiles.filter((f) => f.companyId === where.companyId),
      ),
      findFirst: jest.fn(async ({ where }: any) =>
        state.shipmentFiles.find((f) => f.id === where.id && f.companyId === where.companyId) ?? null,
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const f of state.shipmentFiles) {
          if (f.id === where.id && f.companyId === where.companyId && (!where.status || f.status === where.status)) {
            Object.assign(f, data);
            count++;
          }
        }
        return { count };
      }),
    },
    shipmentMilestone: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('sm'), ...data };
        state.shipmentMilestones.push(row);
        return row;
      }),
    },
    railConsignment: {
      findMany: jest.fn(async ({ where }: any) =>
        state.railConsignments.filter((r) => r.companyId === where.companyId),
      ),
      findFirst: jest.fn(async ({ where }: any) =>
        state.railConsignments.find((r) => r.id === where.id && r.companyId === where.companyId) ?? null,
      ),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const r of state.railConsignments) {
          if (r.id === where.id && r.companyId === where.companyId && (!where.status || r.status === where.status)) {
            Object.assign(r, data);
            count++;
          }
        }
        return { count };
      }),
    },
    intermodalLeg: {
      findFirst: jest.fn(async ({ where }: any) =>
        [...state.intermodalLegs]
          .filter((l) => l.consignmentId === where.consignmentId)
          .sort((a, b) => b.sequence - a.sequence)[0] ?? null,
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('leg'), ...data };
        state.intermodalLegs.push(row);
        return row;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const before = state.intermodalLegs.length;
        state.intermodalLegs = state.intermodalLegs.filter(
          (l) => !(l.id === where.id && l.consignmentId === where.consignmentId && l.status === where.status),
        );
        return { count: before - state.intermodalLegs.length };
      }),
    },
    railConsignmentEvent: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('rce'), ...data };
        state.railConsignmentEvents.push(row);
        return row;
      }),
    },
    waybill: {
      findMany: jest.fn(async ({ where }: any) =>
        state.waybills.filter((w) => w.companyId === where.companyId),
      ),
      findFirst: jest.fn(async ({ where }: any) =>
        state.waybills.find((w) => w.id === where.id && w.companyId === where.companyId) ?? null,
      ),
      findFirstOrThrow: jest.fn(async ({ where }: any) => {
        const row = await tx.waybill.findFirst({ where });
        if (!row) throw new Error('Not found');
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const w of state.waybills) {
          if (w.id === where.id && w.companyId === where.companyId && (!where.status || w.status === where.status)) {
            Object.assign(w, data);
            count++;
          }
        }
        return { count };
      }),
    },
    tripDocument: {
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('td'), ...data };
        state.tripDocuments.push(row);
        return row;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const before = state.tripDocuments.length;
        state.tripDocuments = state.tripDocuments.filter(
          (d) => !(d.id === where.id && d.companyId === where.companyId),
        );
        return { count: before - state.tripDocuments.length };
      }),
    },
  };

  const prisma: any = {
    withTenant: jest.fn(async (_companyId: string, fn: (t: any) => Promise<any>) => fn(tx)),
    scoped: jest.fn(async (_companyId: string, fn: (t: any) => Promise<any>) => fn(tx)),
  };

  const outbox: any = {
    enqueue: jest.fn(async (_db: any, companyId: string, event: string, payload: any) => {
      state.outbox.push({ companyId, event, payload });
      return { id: nextId('ob') };
    }),
  };

  const audit: any = {
    record: jest.fn(async (entry: any) => {
      state.audits.push(entry);
      return nextId('aud');
    }),
  };

  const notifications: any = {
    broadcast: jest.fn(async (companyId: string, title: string, body: string, type: string) => {
      state.notifications.push({ companyId, title, body, type });
      return { id: nextId('notif') };
    }),
  };

  const service = new MultimodalService(prisma, outbox, audit, notifications);
  return { service, state };
}

describe('MultimodalService end-to-end procedures', () => {
  it('registers waterway terminal, emits fuel-shock alert, executes barge switch, and rolls back cleanly', async () => {
    const { service, state } = makeHarness();

    const terminal = await service.createWaterwayTerminal(
      'co-a',
      {
        code: 'IT-MAN-PO',
        name: 'Mantova Inland Canal Port',
        waterwayName: 'Fissero-Tartaro-Canalbianco / Po River',
        maxDraftMeters: 2.5,
        currentWaterDepthMeters: 3.0,
        lockDelayMinutes: 20,
        railConnected: true,
        roadGateAvailable: true,
        electrifiedShorePower: true,
      },
      ACTOR,
    );

    const windowStart = new Date(Date.now() + 8 * 3_600_000).toISOString();
    const windowEnd = new Date(Date.now() + 18 * 3_600_000).toISOString();

    const bargeSlot = await service.createStandbySlot(
      'co-a',
      {
        code: 'PO-BARGE-01',
        corridorName: 'Milan Gate -> Mantova Canal Port',
        originHub: 'Milano Terminal',
        destinationHub: 'Mantova Barge Berth 3',
        fromMode: IntermodalLegMode.ROAD,
        toMode: IntermodalLegMode.INLAND_WATERWAY,
        propulsion: PropulsionFuelSource.MARINE_GAS_OIL,
        terminalName: 'Mantova Inland Canal Port',
        waterwayTerminalId: terminal.id,
        carrierName: 'Po Valley Barge Line',
        serviceFrequency: 'Every 6h departure',
        capacityTeu: 2,
        requiredDraftMeters: 2.3,
        baseFreightRate: 6200,
        modalTransferFee: 450,
        fuelComponentRatio: 0.14,
        co2GramsPerTonneKm: 31,
        handoffLeadHours: 3,
        cutoffLeadHours: 2,
        nextWindowStart: windowStart,
        nextWindowEnd: windowEnd,
        autoSwitchThresholdPct: 15,
        currency: 'EUR',
      },
      ACTOR,
    );

    const fuel = await service.recordFuelIndex(
      'co-a',
      {
        fuelType: PropulsionFuelSource.DIESEL,
        unitPrice: 2.16,
        baselineUnitPrice: 1.8,
        currency: 'EUR',
        unitLabel: 'L',
        provenance: FuelIndexProvenance.TENANT_OBSERVED,
        sourceLabel: 'Tenant Fuel Card Feed',
      },
      ACTOR,
    );
    expect(fuel.shockDeltaPct).toBe(20);
    expect(fuel.triggeredAlerts).toHaveLength(1);
    expect(state.outbox.some((o) => o.event === 'multimodal.fuel_shock_alert')).toBe(true);

    // 1-click atomic switch of ShipmentFile (24t = 2 TEU -> exhausts 2 TEU capacity!)
    const { order, evaluation } = await service.executeSwitch(
      'co-a',
      {
        targetKind: ModalSwitchTargetKind.SHIPMENT_FILE,
        targetId: 'sf-1',
        standbySlotId: bargeSlot.id,
        triggerKind: SwitchTriggerKind.FUEL_SHOCK,
        triggerReason: 'Diesel spike +20% above corridor baseline',
      },
      ACTOR,
    );

    expect(evaluation.canExecute).toBe(true);
    expect(order.status).toBe(ModalSwitchStatus.EXECUTED);
    expect(order.toMode).toBe(IntermodalLegMode.INLAND_WATERWAY);
    expect(order.documentPackSynced).toBe(true);
    expect(state.shipmentFiles[0].mode).toBe(FreightMode.INLAND_WATERWAY);
    expect(state.shipmentFiles[0].loadType).toBe(LoadType.BARGE);
    expect(state.standbySlots[0].reservedTeu).toBe(2);
    expect(state.standbySlots[0].status).toBe(StandbySlotStatus.EXHAUSTED);
    expect(state.outbox.some((o) => o.event === 'multimodal.switch_executed')).toBe(true);

    // Atomic rollback restores FreightMode.ROAD and re-opens standby slot
    const rolled = await service.rollbackSwitch(
      'co-a',
      order.id,
      { reason: 'Shipper requested urgent road re-route' },
      ACTOR,
    );
    expect(rolled.status).toBe(ModalSwitchStatus.ROLLED_BACK);
    expect(rolled.documentPackSynced).toBe(false);
    expect(state.shipmentFiles[0].mode).toBe(FreightMode.ROAD);
    expect(state.shipmentFiles[0].carrierName).toBe('TruckLine A');
    expect(state.shipmentFiles[0].pol).toBe('Milano Hub');
    expect(state.shipmentFiles[0].pod).toBe('Mantova Hub');
    expect(state.shipmentFiles[0].loadType).toBe(LoadType.FCL);
    expect(state.tripDocuments).toHaveLength(0);
    expect(state.standbySlots[0].reservedTeu).toBe(0);
    expect(state.standbySlots[0].status).toBe(StandbySlotStatus.ACTIVE);
    expect(state.outbox.some((o) => o.event === 'multimodal.switch_rolled_back')).toBe(true);
  });

  it('blocks inland barge switch on low-water drought condition without consuming TEU capacity', async () => {
    const { service, state } = makeHarness();
    const terminal = await service.createWaterwayTerminal(
      'co-a',
      {
        code: 'IT-CRE-PO',
        name: 'Cremona River Port',
        waterwayName: 'Po River',
        maxDraftMeters: 2.5,
        currentWaterDepthMeters: 1.6,
        roadGateAvailable: true,
      },
      ACTOR,
    );

    const slot = await service.createStandbySlot(
      'co-a',
      {
        code: 'CRE-BARGE-01',
        corridorName: 'Cremona Barge Standby',
        originHub: 'Piacenza',
        destinationHub: 'Mantova',
        fromMode: IntermodalLegMode.ROAD,
        toMode: IntermodalLegMode.INLAND_WATERWAY,
        propulsion: PropulsionFuelSource.MARINE_GAS_OIL,
        terminalName: 'Cremona River Port',
        waterwayTerminalId: terminal.id,
        carrierName: 'Navigazione Po',
        serviceFrequency: 'Daily 14:00',
        capacityTeu: 6,
        requiredDraftMeters: 2.2,
        baseFreightRate: 5800,
        fuelComponentRatio: 0.14,
        co2GramsPerTonneKm: 31,
        nextWindowStart: new Date(Date.now() + 8 * 3_600_000).toISOString(),
        nextWindowEnd: new Date(Date.now() + 18 * 3_600_000).toISOString(),
      },
      ACTOR,
    );

    await expect(
      service.executeSwitch(
        'co-a',
        {
          targetKind: ModalSwitchTargetKind.WAYBILL,
          targetId: 'wb-1',
          standbySlotId: slot.id,
          triggerReason: 'Test drought enforcement',
        },
        ACTOR,
      ),
    ).rejects.toThrow(ConflictException);

    expect(state.standbySlots[0].reservedTeu).toBe(0);
    expect(state.modalSwitches).toHaveLength(0);
  });

  it('creates an IntermodalLeg on RailConsignment and fails cleanly on concurrent TEU exhaustion', async () => {
    const { service, state } = makeHarness();

    const slot = await service.createStandbySlot(
      'co-a',
      {
        code: 'RAIL-ELEC-02',
        corridorName: 'Milano -> Genova Electric Freight',
        originHub: 'Milano Smistamento',
        destinationHub: 'Genova Voltri',
        fromMode: IntermodalLegMode.ROAD,
        toMode: IntermodalLegMode.RAIL,
        propulsion: PropulsionFuelSource.ELECTRIC_GRID,
        terminalName: 'Milano Smistamento',
        carrierName: 'Mercitalia Rail',
        serviceFrequency: 'Every 4h shuttle',
        capacityTeu: 10,
        baseFreightRate: 7100,
        modalTransferFee: 400,
        fuelComponentRatio: 0,
        co2GramsPerTonneKm: 11,
        nextWindowStart: new Date(Date.now() + 6 * 3_600_000).toISOString(),
        nextWindowEnd: new Date(Date.now() + 14 * 3_600_000).toISOString(),
      },
      ACTOR,
    );

    const { order, evaluation } = await service.executeSwitch(
      'co-a',
      {
        targetKind: ModalSwitchTargetKind.RAIL_CONSIGNMENT,
        targetId: 'rc-1',
        standbySlotId: slot.id,
        triggerReason: 'Electric rail diesel-sterilization shift',
      },
      ACTOR,
    );

    expect(evaluation.dieselSterilized).toBe(true);
    expect(order.createdIntermodalLegId).toBeTruthy();
    expect(state.intermodalLegs).toHaveLength(2);
    expect(state.railConsignmentEvents).toHaveLength(1);

    // Simulate concurrent race claiming remaining TEU
    state.failNextSlotClaim = true;
    await expect(
      service.executeSwitch(
        'co-a',
        {
          targetKind: ModalSwitchTargetKind.WAYBILL,
          targetId: 'wb-1',
          standbySlotId: slot.id,
          triggerReason: 'Concurrent contention test',
        },
        ACTOR,
      ),
    ).rejects.toThrow(ConflictException);
  });

  it('records treasury FX rates, syncs ECB feed cleanly with offline degradation, and persists FX provenance across cross-currency switches', async () => {
    const { service, state } = makeHarness();

    // Update shipment file charge to ZAR (420,000 ZAR road baseline vs EUR slot)
    state.shipmentFiles[0].charges = [{ cost: 420000, sell: 460000, currency: 'ZAR' }];

    const slot = await service.createStandbySlot(
      'co-a',
      {
        code: 'EUR-FX-01',
        corridorName: 'Milano -> Duisburg Electric Freight',
        originHub: 'Milano',
        destinationHub: 'Duisburg',
        fromMode: IntermodalLegMode.ROAD,
        toMode: IntermodalLegMode.RAIL,
        propulsion: PropulsionFuelSource.ELECTRIC_GRID,
        terminalName: 'Milano Smistamento',
        carrierName: 'TX Logistik',
        serviceFrequency: 'Every 3h',
        capacityTeu: 8,
        baseFreightRate: 8000,
        modalTransferFee: 400,
        fuelComponentRatio: 0,
        co2GramsPerTonneKm: 11,
        nextWindowStart: new Date(Date.now() + 6 * 3_600_000).toISOString(),
        nextWindowEnd: new Date(Date.now() + 18 * 3_600_000).toISOString(),
        currency: 'EUR',
      },
      ACTOR,
    );

    // 1. Before any FX snapshot exists, simulation degrades safely (net savings held at 0 EUR)
    const missingSim = await service.simulateSwitch('co-a', {
      targetKind: ModalSwitchTargetKind.SHIPMENT_FILE,
      targetId: 'sf-1',
      standbySlotId: slot.id,
      triggerKind: SwitchTriggerKind.FUEL_SHOCK,
      fuelShockPctOverride: 25,
    });
    expect(missingSim.outcome.fxParity.status).toBe('MISSING_RATE');
    expect(missingSim.outcome.netSavingsAmount).toBe(0);

    // 2. Online ECB sync persists LIVE_ECB_FEED inverse EUR->ZAR (20.00) which converts ZAR->EUR @ 0.05
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          base: 'EUR',
          date: new Date().toISOString().slice(0, 10),
          rates: { ZAR: 20.0, USD: 1.08 },
        }),
      } as any)
      .mockRejectedValueOnce(new Error('Network offline'));

    try {
      const synced = await service.syncLiveFxRates('co-a', { baseCurrency: 'EUR', currencies: ['ZAR', 'USD'] }, ACTOR);
      expect(synced.degraded).toBe(false);
      expect(synced.syncedCount).toBe(2);

      // Offline graceful degradation returns degraded: true without throwing
      const offline = await service.syncLiveFxRates('co-a', { baseCurrency: 'EUR', currencies: ['ZAR'] }, ACTOR);
      expect(offline.degraded).toBe(true);
      expect(offline.syncedCount).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }

    // 3. Tenant can also record an explicit treasury forward quote (1 ZAR = 0.052 EUR)
    await service.recordFxRate(
      'co-a',
      {
        baseCurrency: 'ZAR',
        quoteCurrency: 'EUR',
        rate: 0.052,
        provenance: FxRateProvenance.TREASURY_CONTRACT,
        sourceLabel: 'RMB Corporate FX Desk',
      },
      ACTOR,
    );

    const { order, evaluation } = await service.executeSwitch(
      'co-a',
      {
        targetKind: ModalSwitchTargetKind.SHIPMENT_FILE,
        targetId: 'sf-1',
        standbySlotId: slot.id,
        triggerKind: SwitchTriggerKind.FUEL_SHOCK,
        fuelShockPctOverride: 25,
        triggerReason: 'Cross-currency ZAR->EUR diesel spike switch',
      },
      ACTOR,
    );

    expect(evaluation.fxParity.status).toBe('CONVERTED');
    expect(evaluation.fxParity.rate).toBe(0.052);
    expect(order.baselineCurrency).toBe('ZAR');
    expect(order.costCurrency).toBe('EUR');
    expect(order.fxRateApplied).toBe(0.052);
    expect(order.fxRateProvenance).toBe(FxRateProvenance.TREASURY_CONTRACT);
    expect(order.baselineCostNative).toBeCloseTo(457800, 1);

    const overview = await service.getOverview('co-a');
    expect(overview.fxRates.length).toBeGreaterThanOrEqual(3);
    expect(overview.kpis.savingsCurrency).toBe('EUR');
    expect(overview.kpis.totalProjectedSavings).toBeGreaterThan(0);
  });
});
