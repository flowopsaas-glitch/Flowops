import {
  FuelIndexProvenance,
  IntermodalLegMode,
  PropulsionFuelSource,
  StandbySlotStatus,
  SwitchTriggerKind,
} from '@prisma/client';
import {
  computeFuelShockDeltaPct,
  evaluateModalSwitchReadiness,
  evaluateStandbyFuelAlerts,
} from './multimodal-switch.rules';

const NOW = new Date('2026-11-20T08:00:00Z');

function baseCargo(overrides: Record<string, any> = {}) {
  return {
    targetReference: 'WB-2026-0091',
    currentStatus: 'IN_TRANSIT',
    fromMode: IntermodalLegMode.ROAD,
    fromPropulsion: PropulsionFuelSource.DIESEL,
    baselineFreightCost: 18000,
    weightKg: 20000,
    teuCount: 2,
    distanceKm: 450,
    isDangerousGoods: false,
    ...overrides,
  };
}

function baseSlot(overrides: Record<string, any> = {}) {
  return {
    code: 'SLOT-PO-RAIL-ELEC',
    corridorName: 'Milan–Mantova Dedicated Electric Corridor',
    fromMode: IntermodalLegMode.ROAD,
    toMode: IntermodalLegMode.RAIL,
    propulsion: PropulsionFuelSource.ELECTRIC_GRID,
    terminalName: 'Milano Smistamento Terminal',
    status: StandbySlotStatus.ACTIVE,
    capacityTeu: 20,
    reservedTeu: 4,
    maxWeightKg: 60000,
    requiredDraftMeters: null,
    allowsDangerousGoods: false,
    baseFreightRate: 7800,
    modalTransferFee: 900,
    fuelComponentRatio: 0,
    co2GramsPerTonneKm: 11,
    handoffLeadHours: 3,
    cutoffLeadHours: 2,
    nextWindowStart: new Date('2026-11-20T14:00:00Z'),
    nextWindowEnd: new Date('2026-11-20T15:00:00Z'),
    currency: 'EUR',
    ...overrides,
  };
}

describe('Multimodal switching physics & readiness gates', () => {
  it('sterilizes diesel-oil spike when shifting Road Diesel -> Electrified Freight Rail', () => {
    const out = evaluateModalSwitchReadiness({
      now: NOW,
      cargo: baseCargo(),
      slot: baseSlot(),
      waterwayTerminal: null,
      triggerKind: SwitchTriggerKind.FUEL_SHOCK,
      dieselShockPct: 40,
      electricityShockPct: 0,
      fuelProvenance: FuelIndexProvenance.TENANT_OBSERVED,
    });

    expect(out.canExecute).toBe(true);
    expect(out.classification).toBe('DIESEL_STERILIZED');
    expect(out.dieselSterilized).toBe(true);
    expect(out.dieselExposureReductionPct).toBe(100);
    // Baseline 18,000 * (1 + 0.36 * 0.40) = 20,592; Rail = 7800*2 + 900*2 = 17,400
    expect(out.baselineCost).toBeCloseTo(20592, 2);
    expect(out.switchedCost).toBeCloseTo(17400, 2);
    expect(out.netSavingsAmount).toBeCloseTo(3192, 2);
    expect(out.co2DeltaKg).toBeGreaterThan(500);
  });

  it('cushions (rather than sterilizes) diesel volatility on diesel/MGO inland waterway barge', () => {
    const out = evaluateModalSwitchReadiness({
      now: NOW,
      cargo: baseCargo({ baselineFreightCost: 20000 }),
      slot: baseSlot({
        code: 'SLOT-PO-BARGE',
        toMode: IntermodalLegMode.INLAND_WATERWAY,
        propulsion: PropulsionFuelSource.MARINE_GAS_OIL,
        terminalName: 'Mantova Inland Canal Port',
        requiredDraftMeters: 2.3,
        baseFreightRate: 7400,
        modalTransferFee: 800,
        fuelComponentRatio: 0.14,
        co2GramsPerTonneKm: 31,
      }),
      waterwayTerminal: {
        code: 'IT-MAN-PO',
        name: 'Mantova Inland Canal Port',
        isActive: true,
        maxDraftMeters: 3.0,
        currentWaterDepthMeters: 3.1,
        lockDelayMinutes: 25,
        roadGateAvailable: true,
        railConnected: true,
        electrifiedShorePower: true,
      },
      triggerKind: SwitchTriggerKind.FUEL_SHOCK,
      dieselShockPct: 35,
      fuelProvenance: FuelIndexProvenance.CARRIER_CONTRACT,
    });

    expect(out.canExecute).toBe(true);
    expect(out.classification).toBe('FUEL_CUSHIONED');
    expect(out.dieselSterilized).toBe(false);
    expect(out.dieselExposureReductionPct).toBeCloseTo(61.1, 1);
    expect(out.netSavingsAmount).toBeGreaterThan(0);
    expect(out.co2DeltaKg).toBeGreaterThan(300);
  });

  it('BLOCKS inland waterway switching when river water depth is below barge draft (drought gate)', () => {
    const out = evaluateModalSwitchReadiness({
      now: NOW,
      cargo: baseCargo(),
      slot: baseSlot({
        toMode: IntermodalLegMode.INLAND_WATERWAY,
        propulsion: PropulsionFuelSource.MARINE_GAS_OIL,
        requiredDraftMeters: 2.3,
        fuelComponentRatio: 0.14,
      }),
      waterwayTerminal: {
        code: 'IT-MAN-PO',
        name: 'Mantova Inland Canal Port',
        isActive: true,
        maxDraftMeters: 3.0,
        currentWaterDepthMeters: 1.9,
        lockDelayMinutes: 20,
        roadGateAvailable: true,
        railConnected: true,
        electrifiedShorePower: false,
      },
      triggerKind: SwitchTriggerKind.FUEL_SHOCK,
      dieselShockPct: 35,
    });

    expect(out.canExecute).toBe(false);
    expect(out.classification).toBe('BLOCKED');
    expect(out.blockReasons.join(' ')).toMatch(/below required barge draft 2\.30m/i);
  });

  it('fails closed when waterway depth has never been measured', () => {
    const out = evaluateModalSwitchReadiness({
      now: NOW,
      cargo: baseCargo(),
      slot: baseSlot({
        toMode: IntermodalLegMode.INLAND_WATERWAY,
        propulsion: PropulsionFuelSource.MARINE_GAS_OIL,
        requiredDraftMeters: 2.0,
        fuelComponentRatio: 0.14,
      }),
      waterwayTerminal: {
        code: 'IT-CRE-PO',
        name: 'Cremona River Port',
        isActive: true,
        maxDraftMeters: 2.5,
        currentWaterDepthMeters: null,
        lockDelayMinutes: 0,
        roadGateAvailable: true,
        railConnected: false,
        electrifiedShorePower: false,
      },
      triggerKind: SwitchTriggerKind.MANUAL_HEDGING,
      dieselShockPct: 20,
    });

    expect(out.canExecute).toBe(false);
    expect(out.blockReasons.join(' ')).toMatch(/no measured river\/canal depth/i);
  });

  it('blocks when terminal gate cutoff has closed or TEU headroom is exhausted or DG is unauthorized', () => {
    const out = evaluateModalSwitchReadiness({
      now: NOW,
      cargo: baseCargo({ teuCount: 5, isDangerousGoods: true }),
      slot: baseSlot({
        capacityTeu: 10,
        reservedTeu: 8,
        cutoffLeadHours: 4,
        nextWindowStart: new Date('2026-11-20T10:30:00Z'), // only 2.5h away
        allowsDangerousGoods: false,
      }),
      waterwayTerminal: null,
      triggerKind: SwitchTriggerKind.TERMINAL_CONGESTION,
      dieselShockPct: null,
    });

    expect(out.canExecute).toBe(false);
    expect(out.blockReasons).toHaveLength(3);
    expect(out.warnings.join(' ')).toMatch(/No diesel baseline/i);
  });

  it('computes honest fuel shock delta (null when baseline absent) and evaluates threshold alerts', () => {
    expect(computeFuelShockDeltaPct(2.4, null)).toBeNull();
    expect(computeFuelShockDeltaPct(2.4, 2.0)).toBe(20);

    const alerts = evaluateStandbyFuelAlerts(
      [
        {
          id: 's-1',
          code: 'RAIL-ELEC-1',
          corridorName: 'North Corridor',
          toMode: IntermodalLegMode.RAIL,
          propulsion: PropulsionFuelSource.ELECTRIC_GRID,
          status: StandbySlotStatus.ACTIVE,
          capacityTeu: 10,
          reservedTeu: 2,
          autoSwitchThresholdPct: 15,
        },
        {
          id: 's-2',
          code: 'BARGE-EXHAUSTED',
          corridorName: 'Po Canal',
          toMode: IntermodalLegMode.INLAND_WATERWAY,
          propulsion: PropulsionFuelSource.MARINE_GAS_OIL,
          status: StandbySlotStatus.EXHAUSTED,
          capacityTeu: 4,
          reservedTeu: 4,
          autoSwitchThresholdPct: 10,
        },
      ],
      20,
    );

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      slotCode: 'RAIL-ELEC-1',
      dieselSterilized: true,
      availableTeu: 8,
    });
  });

  it('blocks RAIL -> INLAND_WATERWAY when barge terminal has no rail siding, blocks weighbridge hold, and prevents window inversion on cutoff override', () => {
    const blockedRailToBarge = evaluateModalSwitchReadiness({
      now: NOW,
      cargo: baseCargo({
        fromMode: IntermodalLegMode.RAIL,
        weighbridgeHoldReason: 'Axle overweight 4.2t',
      }),
      slot: baseSlot({
        fromMode: IntermodalLegMode.RAIL,
        toMode: IntermodalLegMode.INLAND_WATERWAY,
        propulsion: PropulsionFuelSource.MARINE_GAS_OIL,
        requiredDraftMeters: 2.3,
        cutoffLeadHours: 4,
        nextWindowStart: new Date('2026-11-20T10:00:00Z'), // 2h away (< 4h cutoff)
      }),
      waterwayTerminal: {
        code: 'IT-NORAIL',
        name: 'Road-Only Canal Berth',
        isActive: true,
        maxDraftMeters: 2.8,
        currentWaterDepthMeters: 3.1,
        lockDelayMinutes: 15,
        roadGateAvailable: true,
        railConnected: false,
        electrifiedShorePower: false,
      },
      triggerKind: SwitchTriggerKind.FUEL_SHOCK,
      dieselShockPct: 25,
      forceCutoffOverride: true,
    });

    expect(blockedRailToBarge.canExecute).toBe(false);
    expect(blockedRailToBarge.gates.find((g) => g.gate === 'CARGO_ELIGIBILITY')?.code).toBe(
      'WEIGHBRIDGE_HOLD_ACTIVE',
    );
    expect(blockedRailToBarge.gates.find((g) => g.gate === 'TERMINAL_HANDOFF')?.code).toBe(
      'NO_RAIL_SIDING_AT_BARGE_TERMINAL',
    );
    expect(
      blockedRailToBarge.drayageWindowStart.getTime(),
    ).toBeLessThanOrEqual(blockedRailToBarge.drayageWindowEnd.getTime());
  });
});
