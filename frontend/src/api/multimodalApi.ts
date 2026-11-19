import { api } from "./client";

export type IntermodalLegMode = "ROAD" | "RAIL" | "PORT" | "INLAND_WATERWAY";
export type PropulsionFuelSource =
  | "DIESEL"
  | "ELECTRIC_GRID"
  | "ELECTRIC_RENEWABLE"
  | "MARINE_GAS_OIL"
  | "LNG"
  | "HVO_BIOFUEL"
  | "JET_A1"
  | "HYBRID";
export type FuelIndexProvenance =
  | "TENANT_OBSERVED"
  | "CARRIER_CONTRACT"
  | "REFERENCE_BENCHMARK"
  | "EXTERNAL_FEED";
export type FxRateProvenance =
  | "LIVE_ECB_FEED"
  | "TREASURY_CONTRACT"
  | "TENANT_OBSERVED"
  | "REFERENCE_BENCHMARK";
export type StandbySlotStatus = "ACTIVE" | "EXHAUSTED" | "PAUSED" | "EXPIRED";
export type SwitchTriggerKind =
  | "FUEL_SHOCK"
  | "TERMINAL_CONGESTION"
  | "POSSESSION_OUTAGE"
  | "LOW_WATER_REROUTE"
  | "MANUAL_HEDGING";
export type ModalSwitchTargetKind = "SHIPMENT_FILE" | "RAIL_CONSIGNMENT" | "WAYBILL";
export type ModalSwitchStatus = "EXECUTED" | "ROLLED_BACK";

export interface WaterwayTerminal {
  id: string;
  code: string;
  name: string;
  waterwayName: string;
  country: string;
  maxDraftMeters: number;
  currentWaterDepthMeters: number | null;
  lockDelayMinutes: number;
  berthCapacityTeu: number | null;
  craneCapacityTonnes: number | null;
  railConnected: boolean;
  roadGateAvailable: boolean;
  electrifiedShorePower: boolean;
  isActive: boolean;
  depthObservedAt: string | null;
}

export interface FuelPriceIndex {
  id: string;
  corridorCode: string;
  fuelType: PropulsionFuelSource;
  unitPrice: number;
  baselineUnitPrice: number | null;
  shockDeltaPct: number | null;
  currency: string;
  unitLabel: string;
  provenance: FuelIndexProvenance;
  sourceLabel: string;
  effectiveAt: string;
}

export interface FxRateSnapshot {
  id: string;
  baseCurrency: string;
  quoteCurrency: string;
  rate: number;
  provenance: FxRateProvenance;
  sourceLabel: string;
  effectiveAt: string;
  expiresAt: string | null;
}

export interface FxParityAssessment {
  status: "SAME_CURRENCY" | "CONVERTED" | "CONVERTED_STALE" | "MISSING_RATE";
  baseCurrency: string;
  quoteCurrency: string;
  rate: number | null;
  inverted: boolean;
  pivotCurrency: string | null;
  provenance: string;
  sourceLabel: string | null;
  effectiveAt: string | null;
  expiresAt: string | null;
  staleHours: number | null;
  isStale: boolean;
  isExpired: boolean;
  baselineCostNative: number;
  baselineCostConverted: number | null;
}

export interface FxSyncResult {
  syncedCount: number;
  provider: string;
  degraded: boolean;
  reason: string | null;
  baseCurrency: string;
  effectiveDate: string | null;
  rates: FxRateSnapshot[];
}

export interface StandbyModalSlot {
  id: string;
  code: string;
  corridorName: string;
  originHub: string;
  destinationHub: string;
  fromMode: IntermodalLegMode;
  toMode: IntermodalLegMode;
  propulsion: PropulsionFuelSource;
  terminalName: string;
  waterwayTerminalId: string | null;
  waterwayTerminal: WaterwayTerminal | null;
  railCorridorCode: string | null;
  carrierName: string;
  serviceFrequency: string;
  capacityTeu: number;
  reservedTeu: number;
  availableTeu: number;
  maxWeightKg: number | null;
  requiredDraftMeters: number | null;
  allowsDangerousGoods: boolean;
  baseFreightRate: number;
  modalTransferFee: number;
  fuelComponentRatio: number;
  co2GramsPerTonneKm: number;
  handoffLeadHours: number;
  cutoffLeadHours: number;
  nextWindowStart: string;
  nextWindowEnd: string;
  autoSwitchThresholdPct: number | null;
  currency: string;
  status: StandbySlotStatus;
}

export interface EligibleSwitchTarget {
  targetKind: ModalSwitchTargetKind;
  targetId: string;
  reference: string;
  currentMode: IntermodalLegMode;
  status: string;
  origin: string;
  destination: string;
  weightKg: number;
  estimatedTeu: number;
  summary: string;
}

export interface SwitchGateResult {
  gate: string;
  status: "PASS" | "WARN" | "BLOCK";
  code: string;
  message: string;
}

export interface EvaluateSwitchOutcome {
  canExecute: boolean;
  classification: "DIESEL_STERILIZED" | "FUEL_CUSHIONED" | "HEDGE_UNFAVORABLE" | "BLOCKED";
  dieselSterilized: boolean;
  dieselExposureReductionPct: number;
  baselineCost: number;
  switchedCost: number;
  netSavingsAmount: number;
  co2DeltaKg: number;
  drayageWindowStart: string;
  drayageWindowEnd: string;
  fxParity?: FxParityAssessment;
  gates: SwitchGateResult[];
  blockReasons: string[];
  warnings: string[];
  hedgeExplanation: string;
}

export interface ModalSwitchOrder {
  id: string;
  switchNumber: string;
  targetKind: ModalSwitchTargetKind;
  targetId: string;
  targetReference: string;
  fromMode: IntermodalLegMode;
  toMode: IntermodalLegMode;
  fromPropulsion: PropulsionFuelSource;
  toPropulsion: PropulsionFuelSource;
  standbySlotId: string;
  standbySlot: StandbyModalSlot;
  waterwayTerminal: WaterwayTerminal | null;
  cargoWeightKg: number;
  teuCount: number;
  distanceKm: number;
  triggerKind: SwitchTriggerKind;
  triggerReason: string;
  fuelDeltaPct: number | null;
  baselineCost: number;
  switchedCost: number;
  netSavingsAmount: number;
  dieselExposureReductionPct: number;
  co2DeltaKg: number;
  costCurrency: string;
  baselineCurrency?: string | null;
  baselineCostNative?: number | null;
  fxRateApplied?: number | null;
  fxRateProvenance?: string | null;
  fxSourceLabel?: string | null;
  fxEffectiveAt?: string | null;
  drayageWindowStart: string | null;
  drayageWindowEnd: string | null;
  createdIntermodalLegId: string | null;
  createdTripDocumentId: string | null;
  documentPackSynced: boolean;
  gatesJson: SwitchGateResult[];
  warningsJson: string[];
  status: ModalSwitchStatus;
  executedAt: string;
  rolledBackAt: string | null;
  rollbackReason: string | null;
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

export interface MultimodalOverview {
  kpis: {
    activeStandbySlots: number;
    availableStandbyTeu: number;
    activeWaterwayTerminals: number;
    lowWaterRiskTerminals: number;
    latestDieselShockPct: number | null;
    latestElectricityShockPct: number | null;
    triggeredAutoSwitchCount: number;
    executedSwitchCount: number;
    totalProjectedSavings: number;
    /**
     * Executed switches whose savings could NOT be converted into
     * `savingsCurrency` because no usable FX quote was on hand. They are
     * deliberately excluded from `totalProjectedSavings` rather than silently
     * added at 1:1, so the console can say so instead of overstating savings.
     */
    unconvertedSavingsCount?: number;
    savingsCurrency?: string;
    totalCo2SavedKg: number;
  };
  waterwayTerminals: WaterwayTerminal[];
  fuelIndices: FuelPriceIndex[];
  fxRates?: FxRateSnapshot[];
  standbySlots: StandbyModalSlot[];
  fuelAlerts: FuelAlertRecommendation[];
  recentSwitches: ModalSwitchOrder[];
  eligibleTargets: EligibleSwitchTarget[];
}

export interface SimulationResponse {
  cargo: {
    targetKind: ModalSwitchTargetKind;
    targetId: string;
    targetReference: string;
    fromMode: IntermodalLegMode;
    fromPropulsion: PropulsionFuelSource;
    weightKg: number;
    teuCount: number;
    distanceKm: number;
    baselineFreightCost: number;
  };
  slot: StandbyModalSlot;
  waterwayTerminal: WaterwayTerminal | null;
  dieselShockPct: number | null;
  electricityShockPct: number | null;
  fuelProvenance: FuelIndexProvenance | null;
  outcome: EvaluateSwitchOutcome;
}

function unwrap<T>(res: unknown): T {
  if (res && typeof res === "object" && "data" in res) {
    return (res as { data: T }).data;
  }
  return res as T;
}

export async function getMultimodalOverview(): Promise<MultimodalOverview> {
  return unwrap<MultimodalOverview>(await api.get("/multimodal/overview"));
}

export async function createWaterwayTerminal(payload: {
  code: string;
  name: string;
  waterwayName: string;
  country?: string;
  maxDraftMeters: number;
  currentWaterDepthMeters?: number;
  lockDelayMinutes?: number;
  berthCapacityTeu?: number;
  craneCapacityTonnes?: number;
  railConnected?: boolean;
  roadGateAvailable?: boolean;
  electrifiedShorePower?: boolean;
}): Promise<WaterwayTerminal> {
  return unwrap<WaterwayTerminal>(await api.post("/multimodal/waterway-terminals", payload));
}

export async function updateWaterwayDepth(
  id: string,
  payload: { currentWaterDepthMeters: number; lockDelayMinutes?: number; isActive?: boolean },
): Promise<WaterwayTerminal> {
  return unwrap<WaterwayTerminal>(
    await api.patch(`/multimodal/waterway-terminals/${id}/depth`, payload),
  );
}

export async function recordFuelIndex(payload: {
  corridorCode?: string;
  fuelType: PropulsionFuelSource;
  unitPrice: number;
  baselineUnitPrice?: number;
  currency?: string;
  unitLabel?: string;
  provenance?: FuelIndexProvenance;
  sourceLabel: string;
}): Promise<FuelPriceIndex & { triggeredAlerts?: FuelAlertRecommendation[] }> {
  return unwrap(await api.post("/multimodal/fuel-indices", payload));
}

export async function listFxRates(): Promise<FxRateSnapshot[]> {
  return unwrap<FxRateSnapshot[]>(await api.get("/multimodal/fx-rates"));
}

export async function recordFxRate(payload: {
  baseCurrency: string;
  quoteCurrency: string;
  rate: number;
  provenance?: FxRateProvenance;
  sourceLabel: string;
  effectiveAt?: string;
  expiresAt?: string;
}): Promise<FxRateSnapshot> {
  return unwrap<FxRateSnapshot>(await api.post("/multimodal/fx-rates", payload));
}

export async function syncLiveFxRates(payload: {
  baseCurrency?: string;
  currencies?: string[];
} = {}): Promise<FxSyncResult> {
  return unwrap<FxSyncResult>(await api.post("/multimodal/fx-rates/sync", payload));
}

export async function createStandbySlot(payload: {
  code: string;
  corridorName: string;
  originHub: string;
  destinationHub: string;
  fromMode: IntermodalLegMode;
  toMode: IntermodalLegMode;
  propulsion: PropulsionFuelSource;
  terminalName: string;
  waterwayTerminalId?: string;
  carrierName: string;
  serviceFrequency: string;
  capacityTeu: number;
  requiredDraftMeters?: number;
  allowsDangerousGoods?: boolean;
  baseFreightRate: number;
  modalTransferFee?: number;
  fuelComponentRatio: number;
  co2GramsPerTonneKm: number;
  handoffLeadHours?: number;
  cutoffLeadHours?: number;
  nextWindowStart: string;
  nextWindowEnd: string;
  autoSwitchThresholdPct?: number;
  currency?: string;
}): Promise<StandbyModalSlot> {
  return unwrap<StandbyModalSlot>(await api.post("/multimodal/standby-slots", payload));
}

export async function updateStandbySlotStatus(
  id: string,
  status: StandbySlotStatus,
): Promise<StandbyModalSlot> {
  return unwrap<StandbyModalSlot>(
    await api.patch(`/multimodal/standby-slots/${id}/status`, { status }),
  );
}

export async function simulateModalSwitch(payload: {
  targetKind: ModalSwitchTargetKind;
  targetId: string;
  standbySlotId: string;
  teuCount?: number;
  distanceKm?: number;
  baselineFreightCost?: number;
  triggerKind?: SwitchTriggerKind;
  fuelShockPctOverride?: number;
  electricityShockPctOverride?: number;
  fxRateOverride?: number;
  baselineCurrencyOverride?: string;
  forceCutoffOverride?: boolean;
}): Promise<SimulationResponse> {
  return unwrap<SimulationResponse>(await api.post("/multimodal/switches/simulate", payload));
}

export async function executeModalSwitch(payload: {
  targetKind: ModalSwitchTargetKind;
  targetId: string;
  standbySlotId: string;
  teuCount?: number;
  distanceKm?: number;
  baselineFreightCost?: number;
  triggerKind?: SwitchTriggerKind;
  triggerReason: string;
  fuelShockPctOverride?: number;
  electricityShockPctOverride?: number;
  fxRateOverride?: number;
  baselineCurrencyOverride?: string;
  forceCutoffOverride?: boolean;
}): Promise<{ order: ModalSwitchOrder; evaluation: EvaluateSwitchOutcome }> {
  return unwrap(await api.post("/multimodal/switches/execute", payload));
}

export async function rollbackModalSwitch(
  id: string,
  reason: string,
): Promise<ModalSwitchOrder> {
  return unwrap<ModalSwitchOrder>(
    await api.post(`/multimodal/switches/${id}/rollback`, { reason }),
  );
}
