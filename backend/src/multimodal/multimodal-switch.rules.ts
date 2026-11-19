import {
  FuelIndexProvenance,
  IntermodalLegMode,
  PropulsionFuelSource,
  StandbySlotStatus,
  SwitchTriggerKind,
} from '@prisma/client';

/**
 * Pure domain rules for Inland Waterways & Fuel-Elastic Multimodal Switching.
 *
 * Deliberately free of database/Nest dependencies so every physics calculation,
 * draft-clearance gate, cutoff check, and economic classification is
 * deterministically testable.
 *
 * Domain honesty principles:
 *  - Only grid/renewable electric traction genuinely insulates cargo from
 *    petroleum fuel-oil shocks (0% diesel pass-through); diesel rail or marine
 *    gas oil inland barges *cushion* fuel volatility via lower fuel burn per
 *    tonne-km rather than neutralizing oil prices completely.
 *  - Missing baselines or missing river/canal water-depth readings are NEVER
 *    coerced to zero: missing river depth during an inland waterway evaluation
 *    fails closed (BLOCKED), and missing fuel baselines produce `null` % delta.
 */

export const DEFAULT_CO2_G_PER_TKM: Record<
  `${IntermodalLegMode}_${PropulsionFuelSource}` | string,
  number
> = {
  ROAD_DIESEL: 78,
  ROAD_HVO_BIOFUEL: 18,
  ROAD_ELECTRIC_GRID: 19,
  ROAD_ELECTRIC_RENEWABLE: 5,
  RAIL_DIESEL: 26,
  RAIL_ELECTRIC_GRID: 11,
  RAIL_ELECTRIC_RENEWABLE: 3,
  INLAND_WATERWAY_MARINE_GAS_OIL: 31,
  INLAND_WATERWAY_DIESEL: 31,
  INLAND_WATERWAY_LNG: 25,
  INLAND_WATERWAY_HVO_BIOFUEL: 9,
  INLAND_WATERWAY_HYBRID: 18,
  INLAND_WATERWAY_ELECTRIC_GRID: 8,
  INLAND_WATERWAY_ELECTRIC_RENEWABLE: 2,
  PORT_DIESEL: 45,
};

export const DEFAULT_FUEL_RATIO_BY_MODE: Record<IntermodalLegMode, number> = {
  ROAD: 0.36,
  RAIL: 0.16,
  INLAND_WATERWAY: 0.14,
  PORT: 0.22,
};

export function isElectrifiedPropulsion(propulsion: PropulsionFuelSource): boolean {
  return (
    propulsion === PropulsionFuelSource.ELECTRIC_GRID ||
    propulsion === PropulsionFuelSource.ELECTRIC_RENEWABLE
  );
}

export function isFuelOilExposed(propulsion: PropulsionFuelSource): boolean {
  return !isElectrifiedPropulsion(propulsion);
}

export function defaultCo2PerTkm(
  mode: IntermodalLegMode,
  propulsion: PropulsionFuelSource,
): number {
  const key = `${mode}_${propulsion}`;
  if (key in DEFAULT_CO2_G_PER_TKM) {
    return DEFAULT_CO2_G_PER_TKM[key];
  }
  if (mode === IntermodalLegMode.RAIL) return isElectrifiedPropulsion(propulsion) ? 11 : 26;
  if (mode === IntermodalLegMode.INLAND_WATERWAY) return 31;
  if (mode === IntermodalLegMode.ROAD) return 78;
  return 45;
}

/**
 * Returns observed fuel shock % relative to baseline (`+25.0` means +25%),
 * or `null` when baselineUnitPrice is missing/non-positive (never returns 0
 * when baseline is unknown).
 */
export function computeFuelShockDeltaPct(
  unitPrice: number,
  baselineUnitPrice: number | null | undefined,
): number | null {
  if (
    baselineUnitPrice == null ||
    !Number.isFinite(baselineUnitPrice) ||
    baselineUnitPrice <= 0 ||
    !Number.isFinite(unitPrice) ||
    unitPrice < 0
  ) {
    return null;
  }
  return Number((((unitPrice - baselineUnitPrice) / baselineUnitPrice) * 100).toFixed(2));
}

export type GateSeverity = 'PASS' | 'WARN' | 'BLOCK';

export interface SwitchGateResult {
  gate:
    | 'SLOT_CAPACITY'
    | 'GATE_CUTOFF'
    | 'WATERWAY_DRAFT'
    | 'DANGEROUS_GOODS'
    | 'CARGO_ELIGIBILITY'
    | 'FUEL_PROVENANCE_AND_ECONOMICS'
    | 'TERMINAL_HANDOFF';
  status: GateSeverity;
  code: string;
  message: string;
}

export type SwitchHedgeClassification =
  | 'DIESEL_STERILIZED'
  | 'FUEL_CUSHIONED'
  | 'HEDGE_UNFAVORABLE'
  | 'BLOCKED';

export interface EvaluateSwitchInput {
  now: Date;
  cargo: {
    targetReference: string;
    currentStatus: string;
    fromMode: IntermodalLegMode;
    fromPropulsion: PropulsionFuelSource;
    baselineFreightCost: number;
    baselineCurrency?: string | null;
    fromFuelComponentRatio?: number | null;
    fromCo2GramsPerTonneKm?: number | null;
    weightKg: number;
    teuCount: number;
    distanceKm: number;
    isDangerousGoods: boolean;
    hasDgDeclaration?: boolean;
    weighbridgeHoldReason?: string | null;
  };
  slot: {
    code: string;
    corridorName: string;
    serviceFrequency?: string;
    fromMode: IntermodalLegMode;
    toMode: IntermodalLegMode;
    propulsion: PropulsionFuelSource;
    terminalName: string;
    status: StandbySlotStatus;
    capacityTeu: number;
    reservedTeu: number;
    maxWeightKg: number | null;
    requiredDraftMeters: number | null;
    allowsDangerousGoods: boolean;
    baseFreightRate: number;
    modalTransferFee: number;
    fuelComponentRatio: number;
    co2GramsPerTonneKm: number;
    handoffLeadHours: number;
    cutoffLeadHours: number;
    nextWindowStart: Date;
    nextWindowEnd: Date;
    currency: string;
  };
  waterwayTerminal: {
    code: string;
    name: string;
    isActive: boolean;
    maxDraftMeters: number;
    currentWaterDepthMeters: number | null;
    lockDelayMinutes: number;
    roadGateAvailable: boolean;
    railConnected: boolean;
    electrifiedShorePower: boolean;
  } | null;
  triggerKind: SwitchTriggerKind;
  dieselShockPct: number | null;
  electricityShockPct?: number | null;
  fuelProvenance?: FuelIndexProvenance | null;
  forceCutoffOverride?: boolean;
  forceUnfavorableEconomics?: boolean;
}

export interface EvaluateSwitchOutcome {
  canExecute: boolean;
  classification: SwitchHedgeClassification;
  dieselSterilized: boolean;
  dieselExposureReductionPct: number;
  baselineCost: number;
  switchedCost: number;
  netSavingsAmount: number;
  co2DeltaKg: number;
  drayageWindowStart: Date;
  drayageWindowEnd: Date;
  gates: SwitchGateResult[];
  blockReasons: string[];
  warnings: string[];
  hedgeExplanation: string;
}

const TERMINAL_CARGO_STATUSES = new Set(['DELIVERED', 'COMPLETED', 'CANCELLED']);

export function evaluateModalSwitchReadiness(
  input: EvaluateSwitchInput,
): EvaluateSwitchOutcome {
  const { now, cargo, slot, waterwayTerminal } = input;
  const gates: SwitchGateResult[] = [];
  const blockReasons: string[] = [];
  const warnings: string[] = [];

  const pushGate = (g: SwitchGateResult) => {
    gates.push(g);
    if (g.status === 'BLOCK') blockReasons.push(g.message);
    if (g.status === 'WARN') warnings.push(g.message);
  };

  // 1. Target cargo operational eligibility
  if (TERMINAL_CARGO_STATUSES.has(String(cargo.currentStatus).toUpperCase())) {
    pushGate({
      gate: 'CARGO_ELIGIBILITY',
      status: 'BLOCK',
      code: 'CARGO_TERMINAL_STATUS',
      message: `Cargo ${cargo.targetReference} is already ${cargo.currentStatus} and cannot switch modes.`,
    });
  } else if (cargo.weighbridgeHoldReason) {
    pushGate({
      gate: 'CARGO_ELIGIBILITY',
      status: 'BLOCK',
      code: 'WEIGHBRIDGE_HOLD_ACTIVE',
      message: `Cargo ${cargo.targetReference} is on weighbridge load-adjustment hold (${cargo.weighbridgeHoldReason}) — clear hold before switching modes.`,
    });
  } else if (cargo.fromMode !== slot.fromMode) {
    pushGate({
      gate: 'CARGO_ELIGIBILITY',
      status: 'BLOCK',
      code: 'SOURCE_MODE_MISMATCH',
      message: `Standby slot ${slot.code} expects source mode ${slot.fromMode}, but cargo is currently on ${cargo.fromMode}.`,
    });
  } else {
    pushGate({
      gate: 'CARGO_ELIGIBILITY',
      status: 'PASS',
      code: 'CARGO_ACTIVE',
      message: `Cargo ${cargo.targetReference} (${cargo.weightKg} kg, ${cargo.teuCount} TEU) is eligible to switch from ${cargo.fromMode}.`,
    });
  }

  // 2. Pre-wired slot status, TEU headroom & max cargo weight
  const availableTeu = slot.capacityTeu - slot.reservedTeu;
  if (slot.status !== StandbySlotStatus.ACTIVE) {
    pushGate({
      gate: 'SLOT_CAPACITY',
      status: 'BLOCK',
      code: `SLOT_${slot.status}`,
      message: `Standby slot ${slot.code} is ${slot.status}, not ACTIVE.`,
    });
  } else if (availableTeu < cargo.teuCount) {
    pushGate({
      gate: 'SLOT_CAPACITY',
      status: 'BLOCK',
      code: 'INSUFFICIENT_TEU_CAPACITY',
      message: `Standby slot ${slot.code} has ${Math.max(0, availableTeu)} TEU available, below requested ${cargo.teuCount} TEU.`,
    });
  } else if (slot.maxWeightKg != null && cargo.weightKg > slot.maxWeightKg) {
    pushGate({
      gate: 'SLOT_CAPACITY',
      status: 'BLOCK',
      code: 'EXCEEDS_SLOT_WEIGHT',
      message: `Cargo mass ${cargo.weightKg} kg exceeds slot ${slot.code} limit of ${slot.maxWeightKg} kg.`,
    });
  } else {
    pushGate({
      gate: 'SLOT_CAPACITY',
      status: 'PASS',
      code: 'SLOT_HEADROOM_OK',
      message: `${availableTeu} TEU standby capacity open on ${slot.corridorName} (${slot.serviceFrequency}).`,
    });
  }

  // 3. Departure cutoff & pre-wired handoff window
  const msUntilWindowStart = slot.nextWindowStart.getTime() - now.getTime();
  const hoursUntilStart = msUntilWindowStart / 3_600_000;
  if (msUntilWindowStart <= 0) {
    pushGate({
      gate: 'GATE_CUTOFF',
      status: 'BLOCK',
      code: 'WINDOW_EXPIRED',
      message: `Standby departure window on ${slot.code} has already passed (${slot.nextWindowStart.toISOString()}).`,
    });
  } else if (hoursUntilStart < slot.cutoffLeadHours) {
    if (input.forceCutoffOverride) {
      pushGate({
        gate: 'GATE_CUTOFF',
        status: 'WARN',
        code: 'CUTOFF_OVERRIDDEN',
        message: `Gate cutoff buffer violated (${hoursUntilStart.toFixed(1)}h < ${slot.cutoffLeadHours}h) — dispatcher override recorded.`,
      });
    } else {
      pushGate({
        gate: 'GATE_CUTOFF',
        status: 'BLOCK',
        code: 'CUTOFF_MISSED',
        message: `Only ${hoursUntilStart.toFixed(1)}h before window start (requires ${slot.cutoffLeadHours}h terminal gate cutoff).`,
      });
    }
  } else {
    pushGate({
      gate: 'GATE_CUTOFF',
      status: 'PASS',
      code: 'CUTOFF_CLEAR',
      message: `${hoursUntilStart.toFixed(1)}h until departure window (cutoff requires ${slot.cutoffLeadHours}h, handoff lead ${slot.handoffLeadHours}h).`,
    });
  }

  // 4. Inland Waterway physical draft, terminal availability & lock transit
  if (slot.toMode === IntermodalLegMode.INLAND_WATERWAY) {
    if (!waterwayTerminal || !waterwayTerminal.isActive) {
      pushGate({
        gate: 'WATERWAY_DRAFT',
        status: 'BLOCK',
        code: 'NO_ACTIVE_WATERWAY_TERMINAL',
        message: `Inland waterway switch requires an active river/canal terminal linked to slot ${slot.code}.`,
      });
    } else {
      const requiredDraft = slot.requiredDraftMeters ?? waterwayTerminal.maxDraftMeters;
      const depth = waterwayTerminal.currentWaterDepthMeters;
      if (depth == null) {
        pushGate({
          gate: 'WATERWAY_DRAFT',
          status: 'BLOCK',
          code: 'WATER_DEPTH_UNKNOWN',
          message: `Terminal ${waterwayTerminal.name} has no measured river/canal depth observation — inland barge dispatch failed closed.`,
        });
      } else if (depth < requiredDraft) {
        pushGate({
          gate: 'WATERWAY_DRAFT',
          status: 'BLOCK',
          code: 'INSUFFICIENT_DRAFT_DEPTH',
          message: `Water depth ${depth.toFixed(2)}m at ${waterwayTerminal.name} is below required barge draft ${requiredDraft.toFixed(2)}m (low-water block).`,
        });
      } else {
        const keelClearance = Number((depth - requiredDraft).toFixed(2));
        if (keelClearance < 0.3 || waterwayTerminal.lockDelayMinutes >= 90) {
          pushGate({
            gate: 'WATERWAY_DRAFT',
            status: 'WARN',
            code: 'TIGHT_WATERWAY_CLEARANCE',
            message: `Navigable depth ${depth.toFixed(2)}m leaves ${keelClearance.toFixed(2)}m under-keel clearance; lock delay ${waterwayTerminal.lockDelayMinutes} min.`,
          });
        } else {
          pushGate({
            gate: 'WATERWAY_DRAFT',
            status: 'PASS',
            code: 'WATERWAY_NAVIGABLE',
            message: `Navigable depth ${depth.toFixed(2)}m clears ${requiredDraft.toFixed(2)}m barge draft (+${keelClearance.toFixed(2)}m margin, lock delay ${waterwayTerminal.lockDelayMinutes}m).`,
          });
        }
      }

      if (cargo.fromMode === IntermodalLegMode.ROAD && !waterwayTerminal.roadGateAvailable) {
        pushGate({
          gate: 'TERMINAL_HANDOFF',
          status: 'BLOCK',
          code: 'NO_ROAD_GATE_AT_BARGE_TERMINAL',
          message: `Waterway terminal ${waterwayTerminal.name} does not have an active truck drop-off gate.`,
        });
      } else if (cargo.fromMode === IntermodalLegMode.RAIL && !waterwayTerminal.railConnected) {
        pushGate({
          gate: 'TERMINAL_HANDOFF',
          status: 'BLOCK',
          code: 'NO_RAIL_SIDING_AT_BARGE_TERMINAL',
          message: `Waterway terminal ${waterwayTerminal.name} has no rail-to-barge transload siding.`,
        });
      } else {
        pushGate({
          gate: 'TERMINAL_HANDOFF',
          status: 'PASS',
          code: 'TERMINAL_GATE_READY',
          message: `Drayage arrival slot reserved at ${slot.terminalName} (${waterwayTerminal.electrifiedShorePower ? 'electrified shore power available' : 'standard berth'}).`,
        });
      }
    }
  } else {
    pushGate({
      gate: 'WATERWAY_DRAFT',
      status: 'PASS',
      code: 'NOT_APPLICABLE',
      message: `Physical draft check skipped for non-waterway target mode ${slot.toMode}.`,
    });
    pushGate({
      gate: 'TERMINAL_HANDOFF',
      status: 'PASS',
      code: 'TERMINAL_GATE_READY',
      message: `Pre-wired intermodal terminal slot at ${slot.terminalName} (${slot.handoffLeadHours}h turnaround SLA).`,
    });
  }

  // 5. Dangerous Goods compatibility
  if (cargo.isDangerousGoods) {
    if (!slot.allowsDangerousGoods) {
      pushGate({
        gate: 'DANGEROUS_GOODS',
        status: 'BLOCK',
        code: 'DG_NOT_PERMITTED_ON_SLOT',
        message: `Cargo carries Dangerous Goods and standby slot ${slot.code} is not DG-certified.`,
      });
    } else if (cargo.hasDgDeclaration === false) {
      pushGate({
        gate: 'DANGEROUS_GOODS',
        status: 'BLOCK',
        code: 'DG_DECLARATION_MISSING',
        message: `Cargo carries Dangerous Goods without complete UN/IMDG declaration for modal transfer.`,
      });
    } else {
      pushGate({
        gate: 'DANGEROUS_GOODS',
        status: 'PASS',
        code: 'DG_COMPATIBLE',
        message: `Dangerous goods certified on ${slot.code}.`,
      });
    }
  } else {
    pushGate({
      gate: 'DANGEROUS_GOODS',
      status: 'PASS',
      code: 'NO_DG_RESTRICTION',
      message: 'General cargo — no hazmat transfer restriction.',
    });
  }

  // 6. Fuel-oil exposure, economics & provenance honesty
  const dieselShock = input.dieselShockPct ?? 0;
  const elecShock = input.electricityShockPct ?? 0;
  const fromRatio = clampRatio(
    cargo.fromFuelComponentRatio ?? DEFAULT_FUEL_RATIO_BY_MODE[cargo.fromMode],
  );
  const toRatio = clampRatio(slot.fuelComponentRatio);

  const fromRelevantShock = isFuelOilExposed(cargo.fromPropulsion) ? dieselShock : elecShock;
  const toRelevantShock = isFuelOilExposed(slot.propulsion) ? dieselShock : elecShock;

  const baselineBase = Number.isFinite(cargo.baselineFreightCost) && cargo.baselineFreightCost > 0
    ? cargo.baselineFreightCost
    : Number((slot.baseFreightRate * cargo.teuCount * 1.15).toFixed(2));

  const baselineCost = Number(
    (baselineBase * (1 + fromRatio * (fromRelevantShock / 100))).toFixed(2),
  );
  const switchedFreightBase = slot.baseFreightRate * cargo.teuCount;
  const switchedCost = Number(
    (
      switchedFreightBase * (1 + toRatio * (toRelevantShock / 100)) +
      slot.modalTransferFee * cargo.teuCount
    ).toFixed(2),
  );
  const netSavingsAmount = Number((baselineCost - switchedCost).toFixed(2));

  const fromExposure = isFuelOilExposed(cargo.fromPropulsion) ? fromRatio * 100 : 0;
  const toExposure = isFuelOilExposed(slot.propulsion) ? toRatio * 100 : 0;
  const dieselExposureReductionPct =
    fromExposure > 0
      ? Number((((fromExposure - toExposure) / fromExposure) * 100).toFixed(1))
      : 0;

  const dieselSterilized =
    isFuelOilExposed(cargo.fromPropulsion) && isElectrifiedPropulsion(slot.propulsion);

  const fromCo2 =
    cargo.fromCo2GramsPerTonneKm ?? defaultCo2PerTkm(cargo.fromMode, cargo.fromPropulsion);
  const tonnes = Math.max(0.1, cargo.weightKg / 1000);
  const dist = Math.max(1, cargo.distanceKm);
  const co2DeltaKg = Number(
    (((fromCo2 - slot.co2GramsPerTonneKm) * tonnes * dist) / 1000).toFixed(2),
  );

  if (input.fuelProvenance === FuelIndexProvenance.REFERENCE_BENCHMARK) {
    warnings.push(
      'Fuel pricing benchmark uses a REFERENCE curve rather than tenant fuel-card or carrier contract data.',
    );
  }
  if (input.dieselShockPct == null) {
    warnings.push(
      'No diesel baseline vs current index delta supplied — fuel shock treated as 0% advisory baseline.',
    );
  }
  if (
    cargo.baselineCurrency &&
    cargo.baselineCurrency.toUpperCase() !== slot.currency.toUpperCase()
  ) {
    warnings.push(
      `Cargo baseline currency (${cargo.baselineCurrency.toUpperCase()}) differs from standby slot currency (${slot.currency.toUpperCase()}) — review FX parity before arbitrage decision.`,
    );
  }

  let classification: SwitchHedgeClassification;
  let hedgeExplanation: string;

  if (blockReasons.length > 0) {
    classification = 'BLOCKED';
    hedgeExplanation = blockReasons[0];
  } else if (
    netSavingsAmount < 0 &&
    input.triggerKind === SwitchTriggerKind.FUEL_SHOCK &&
    !input.forceUnfavorableEconomics
  ) {
    classification = 'HEDGE_UNFAVORABLE';
    hedgeExplanation = `Modal transfer costs exceed fuel savings (${netSavingsAmount.toFixed(2)} ${slot.currency}) at ${dieselShock.toFixed(1)}% fuel shock.`;
    pushGate({
      gate: 'FUEL_PROVENANCE_AND_ECONOMICS',
      status: 'WARN',
      code: 'NEGATIVE_FUEL_ARBITRAGE',
      message: hedgeExplanation,
    });
  } else if (dieselSterilized) {
    classification = 'DIESEL_STERILIZED';
    hedgeExplanation = `Electrified ${slot.toMode} removes direct diesel-oil exposure (${fromExposure.toFixed(0)}% -> 0% diesel exposure; net ${netSavingsAmount >= 0 ? 'savings' : 'cost'} ${netSavingsAmount.toFixed(2)} ${slot.currency}).`;
    pushGate({
      gate: 'FUEL_PROVENANCE_AND_ECONOMICS',
      status: 'PASS',
      code: 'DIESEL_EXPOSURE_STERILIZED',
      message: hedgeExplanation,
    });
  } else {
    classification = netSavingsAmount >= 0 ? 'FUEL_CUSHIONED' : 'HEDGE_UNFAVORABLE';
    hedgeExplanation =
      `${slot.toMode} (${slot.propulsion}) reduces diesel/bunker cost share from ${fromExposure.toFixed(0)}% to ${toExposure.toFixed(0)}% ` +
      `(cushions fuel volatility by ${dieselExposureReductionPct.toFixed(1)}% rather than fully eliminating oil exposure).`;
    pushGate({
      gate: 'FUEL_PROVENANCE_AND_ECONOMICS',
      status: netSavingsAmount >= 0 ? 'PASS' : 'WARN',
      code: netSavingsAmount >= 0 ? 'FUEL_VOLATILITY_CUSHIONED' : 'NEGATIVE_FUEL_ARBITRAGE',
      message: hedgeExplanation,
    });
  }

  // Reserve terminal gate drayage delivery window immediately ahead of cutoff;
  // when a dispatcher overrides cutoff inside the buffer, bound inside [now, nextWindowStart].
  const cutoffMs = Math.max(0.5, slot.cutoffLeadHours) * 3_600_000;
  const rawWindowEnd = new Date(slot.nextWindowStart.getTime() - cutoffMs);
  const drayageWindowEnd =
    rawWindowEnd.getTime() <= now.getTime()
      ? new Date(Math.max(now.getTime(), slot.nextWindowStart.getTime()))
      : rawWindowEnd;
  const drayageWindowStart = new Date(
    Math.min(
      drayageWindowEnd.getTime(),
      Math.max(now.getTime(), drayageWindowEnd.getTime() - 2 * 3_600_000),
    ),
  );

  return {
    canExecute: blockReasons.length === 0,
    classification,
    dieselSterilized,
    dieselExposureReductionPct,
    baselineCost,
    switchedCost,
    netSavingsAmount,
    co2DeltaKg,
    drayageWindowStart,
    drayageWindowEnd,
    gates,
    blockReasons,
    warnings,
    hedgeExplanation,
  };
}

export interface FuelAlertRecommendation {
  slotId: string;
  slotCode: string;
  corridorName: string;
  toMode: IntermodalLegMode;
  propulsion: PropulsionFuelSource;
  thresholdPct: number;
  observedShockPct: number;
  availableTeu: number;
  dieselSterilized: boolean;
}

export function evaluateStandbyFuelAlerts(
  slots: Array<{
    id: string;
    code: string;
    corridorName: string;
    toMode: IntermodalLegMode;
    propulsion: PropulsionFuelSource;
    status: StandbySlotStatus;
    capacityTeu: number;
    reservedTeu: number;
    autoSwitchThresholdPct: number | null;
  }>,
  observedDieselShockPct: number | null,
): FuelAlertRecommendation[] {
  if (observedDieselShockPct == null || !Number.isFinite(observedDieselShockPct)) {
    return [];
  }
  const out: FuelAlertRecommendation[] = [];
  for (const s of slots) {
    if (s.status !== StandbySlotStatus.ACTIVE) continue;
    if (s.autoSwitchThresholdPct == null) continue;
    const availableTeu = s.capacityTeu - s.reservedTeu;
    if (availableTeu <= 0) continue;
    if (observedDieselShockPct >= s.autoSwitchThresholdPct) {
      out.push({
        slotId: s.id,
        slotCode: s.code,
        corridorName: s.corridorName,
        toMode: s.toMode,
        propulsion: s.propulsion,
        thresholdPct: s.autoSwitchThresholdPct,
        observedShockPct: observedDieselShockPct,
        availableTeu,
        dieselSterilized: isElectrifiedPropulsion(s.propulsion),
      });
    }
  }
  return out;
}

function clampRatio(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}
