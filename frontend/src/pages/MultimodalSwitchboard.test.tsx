import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const h = vi.hoisted(() => {
  const showToast = vi.fn();
  return {
    showToast,
    getMultimodalOverview: vi.fn(),
    simulateModalSwitch: vi.fn(),
    executeModalSwitch: vi.fn(),
    rollbackModalSwitch: vi.fn(),
    createWaterwayTerminal: vi.fn(),
    updateWaterwayDepth: vi.fn(),
    createStandbySlot: vi.fn(),
    updateStandbySlotStatus: vi.fn(),
    recordFuelIndex: vi.fn(),
    recordFxRate: vi.fn(),
    syncLiveFxRates: vi.fn(),
  };
});

vi.mock("../components/toast-context", () => ({
  useToast: () => ({ showToast: h.showToast }),
}));

vi.mock("../api/multimodalApi", () => ({
  getMultimodalOverview: h.getMultimodalOverview,
  simulateModalSwitch: h.simulateModalSwitch,
  executeModalSwitch: h.executeModalSwitch,
  rollbackModalSwitch: h.rollbackModalSwitch,
  createWaterwayTerminal: h.createWaterwayTerminal,
  updateWaterwayDepth: h.updateWaterwayDepth,
  createStandbySlot: h.createStandbySlot,
  updateStandbySlotStatus: h.updateStandbySlotStatus,
  recordFuelIndex: h.recordFuelIndex,
  recordFxRate: h.recordFxRate,
  syncLiveFxRates: h.syncLiveFxRates,
}));

import MultimodalSwitchboard from "./MultimodalSwitchboard";

const STANDBY_SLOT = {
  id: "slot-1",
  code: "MIL-MAN-ELEC",
  corridorName: "Milano -> Mantova Electric Freight",
  originHub: "Milano Smistamento",
  destinationHub: "Mantova",
  fromMode: "ROAD" as const,
  toMode: "RAIL" as const,
  propulsion: "ELECTRIC_GRID" as const,
  terminalName: "Milano Smistamento",
  waterwayTerminalId: null,
  waterwayTerminal: null,
  railCorridorCode: "PO-NORTH",
  carrierName: "Mercitalia Rail",
  serviceFrequency: "Every 4h shuttle",
  capacityTeu: 20,
  reservedTeu: 6,
  availableTeu: 14,
  maxWeightKg: 50000,
  requiredDraftMeters: null,
  allowsDangerousGoods: false,
  baseFreightRate: 7100,
  modalTransferFee: 450,
  fuelComponentRatio: 0,
  co2GramsPerTonneKm: 11,
  handoffLeadHours: 3,
  cutoffLeadHours: 2,
  nextWindowStart: "2026-11-20T16:00:00.000Z",
  nextWindowEnd: "2026-11-20T22:00:00.000Z",
  autoSwitchThresholdPct: 15,
  currency: "EUR",
  status: "ACTIVE" as const,
};

const OVERVIEW = {
  kpis: {
    activeStandbySlots: 2,
    availableStandbyTeu: 14,
    activeWaterwayTerminals: 1,
    lowWaterRiskTerminals: 0,
    latestDieselShockPct: 22.5,
    latestElectricityShockPct: 0,
    triggeredAutoSwitchCount: 1,
    executedSwitchCount: 1,
    totalProjectedSavings: 2450,
    totalCo2SavedKg: 480,
  },
  waterwayTerminals: [
    {
      id: "wt-1",
      code: "IT-MAN-PO",
      name: "Mantova Inland Canal Port",
      waterwayName: "Po River / Fissero Canal",
      country: "IT",
      maxDraftMeters: 2.5,
      currentWaterDepthMeters: 3.05,
      lockDelayMinutes: 20,
      berthCapacityTeu: 40,
      craneCapacityTonnes: 45,
      railConnected: true,
      roadGateAvailable: true,
      electrifiedShorePower: true,
      isActive: true,
      depthObservedAt: "2026-11-20T07:00:00.000Z",
    },
  ],
  fuelIndices: [
    {
      id: "fi-1",
      corridorCode: "PO-VALLEY",
      fuelType: "DIESEL" as const,
      unitPrice: 2.205,
      baselineUnitPrice: 1.8,
      shockDeltaPct: 22.5,
      currency: "EUR",
      unitLabel: "L",
      provenance: "TENANT_OBSERVED" as const,
      sourceLabel: "Fleet Fuel Card Settlement",
      effectiveAt: "2026-11-20T07:30:00.000Z",
    },
  ],
  standbySlots: [STANDBY_SLOT],
  fuelAlerts: [
    {
      slotId: "slot-1",
      slotCode: "MIL-MAN-ELEC",
      corridorName: "Milano -> Mantova Electric Freight",
      toMode: "RAIL" as const,
      propulsion: "ELECTRIC_GRID" as const,
      thresholdPct: 15,
      observedShockPct: 22.5,
      availableTeu: 14,
      dieselSterilized: true,
    },
  ],
  recentSwitches: [
    {
      id: "msw-1",
      switchNumber: "MSW-2026-00001",
      targetKind: "SHIPMENT_FILE" as const,
      targetId: "sf-1",
      targetReference: "IMP-2026-00012",
      fromMode: "ROAD" as const,
      toMode: "RAIL" as const,
      fromPropulsion: "DIESEL" as const,
      toPropulsion: "ELECTRIC_GRID" as const,
      standbySlotId: "slot-1",
      standbySlot: STANDBY_SLOT,
      waterwayTerminal: null,
      cargoWeightKg: 18000,
      teuCount: 1,
      distanceKm: 420,
      triggerKind: "FUEL_SHOCK" as const,
      triggerReason: "Diesel spike hedge",
      fuelDeltaPct: 22.5,
      baselineCost: 18500,
      switchedCost: 16050,
      netSavingsAmount: 2450,
      dieselExposureReductionPct: 100,
      co2DeltaKg: 480,
      costCurrency: "EUR",
      drayageWindowStart: "2026-11-20T12:00:00.000Z",
      drayageWindowEnd: "2026-11-20T14:00:00.000Z",
      createdIntermodalLegId: null,
      createdTripDocumentId: "td-1",
      documentPackSynced: true,
      gatesJson: [],
      warningsJson: [],
      status: "EXECUTED" as const,
      executedAt: "2026-11-20T07:45:00.000Z",
      rolledBackAt: null,
      rollbackReason: null,
    },
  ],
  eligibleTargets: [
    {
      targetKind: "SHIPMENT_FILE" as const,
      targetId: "sf-1",
      reference: "IMP-2026-00012",
      currentMode: "ROAD" as const,
      status: "BOOKED",
      origin: "Milano",
      destination: "Mantova",
      weightKg: 18000,
      estimatedTeu: 1,
      summary: "ROAD · Automotive parts",
    },
  ],
};

const SIM_OK = {
  cargo: {
    targetKind: "SHIPMENT_FILE" as const,
    targetId: "sf-1",
    targetReference: "IMP-2026-00012",
    fromMode: "ROAD" as const,
    fromPropulsion: "DIESEL" as const,
    weightKg: 18000,
    teuCount: 1,
    distanceKm: 420,
    baselineFreightCost: 16500,
  },
  slot: OVERVIEW.standbySlots[0],
  waterwayTerminal: null,
  dieselShockPct: 22.5,
  electricityShockPct: 0,
  fuelProvenance: "TENANT_OBSERVED" as const,
  outcome: {
    canExecute: true,
    classification: "DIESEL_STERILIZED" as const,
    dieselSterilized: true,
    dieselExposureReductionPct: 100,
    baselineCost: 17836.5,
    switchedCost: 7550,
    netSavingsAmount: 10286.5,
    co2DeltaKg: 506.52,
    drayageWindowStart: "2026-11-20T12:00:00.000Z",
    drayageWindowEnd: "2026-11-20T14:00:00.000Z",
    gates: [
      { gate: "SLOT_CAPACITY", status: "PASS" as const, code: "OK", message: "14 TEU standby open" },
      { gate: "WATERWAY_DRAFT", status: "PASS" as const, code: "OK", message: "Navigable" },
    ],
    blockReasons: [],
    warnings: [],
    hedgeExplanation: "Electrified RAIL removes direct diesel-oil exposure (36% -> 0%).",
  },
};

describe("MultimodalSwitchboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.getMultimodalOverview.mockResolvedValue(OVERVIEW);
    h.simulateModalSwitch.mockResolvedValue(SIM_OK);
    h.executeModalSwitch.mockResolvedValue({
      order: { ...OVERVIEW.recentSwitches[0], switchNumber: "MSW-2026-00002" },
      evaluation: SIM_OK.outcome,
    });
    h.rollbackModalSwitch.mockResolvedValue({
      ...OVERVIEW.recentSwitches[0],
      status: "ROLLED_BACK",
    });
  });

  it("renders live fuel-shock alert, 7-gate evaluation, executes 1-click switch, and supports rollback", async () => {
    render(
      <MemoryRouter>
        <MultimodalSwitchboard />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/1-Click Fuel-Elastic Modal Switching/i)).toBeInTheDocument();
    expect(screen.getByText(/Diesel Shock Trigger Crossed/i)).toBeInTheDocument();
    expect(await screen.findByText(/DIESEL STERILIZED/i)).toBeInTheDocument();

    const execBtn = await screen.findByRole("button", { name: /Execute 1-Click Modal Switch/i });
    expect(execBtn).not.toBeDisabled();
    fireEvent.click(execBtn);

    await waitFor(() => expect(h.executeModalSwitch).toHaveBeenCalledTimes(1));

    const rollbackBtn = screen.getByRole("button", { name: /Rollback Switch/i });
    fireEvent.click(rollbackBtn);
    await waitFor(() => expect(h.rollbackModalSwitch).toHaveBeenCalledWith("msw-1", expect.any(String)));
  });

  it("switches to Waterway Terminals tab and shows river depth status", async () => {
    render(
      <MemoryRouter>
        <MultimodalSwitchboard />
      </MemoryRouter>,
    );

    const wtTab = await screen.findByRole("button", { name: /Waterway Terminals/i });
    fireEvent.click(wtTab);

    expect(await screen.findByText("Mantova Inland Canal Port")).toBeInTheDocument();
    expect(screen.getByText("NAVIGABLE")).toBeInTheDocument();
  });

  it("exposes editable currency and requiredDraftMeters fields on Standby Corridors", async () => {
    h.createStandbySlot.mockResolvedValue({ ...STANDBY_SLOT, id: "slot-2", code: "ZA-BARGE-01", currency: "ZAR" });

    render(
      <MemoryRouter>
        <MultimodalSwitchboard />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Standby Corridors/i }));
    fireEvent.click(screen.getByRole("button", { name: /Publish Standby Corridor/i }));

    fireEvent.change(screen.getByPlaceholderText("Slot Code (e.g. PO-BARGE-01)"), { target: { value: "ZA-BARGE-01" } });
    fireEvent.change(screen.getByPlaceholderText("Corridor Name"), { target: { value: "Durban Canal Corridor" } });
    fireEvent.change(screen.getByPlaceholderText("Carrier / Barge / Rail Line"), { target: { value: "Umgeni Barge" } });
    fireEvent.change(screen.getByDisplayValue("To: RAIL"), { target: { value: "INLAND_WATERWAY" } });
    fireEvent.change(screen.getByPlaceholderText("Currency (e.g. EUR, ZAR)"), { target: { value: "zar" } });
    fireEvent.change(screen.getByPlaceholderText("Required Draft (m)"), { target: { value: "2.8" } });

    fireEvent.click(screen.getByRole("button", { name: "Publish Slot" }));

    await waitFor(() =>
      expect(h.createStandbySlot).toHaveBeenCalledWith(
        expect.objectContaining({
          code: "ZA-BARGE-01",
          toMode: "INLAND_WATERWAY",
          currency: "ZAR",
          requiredDraftMeters: 2.8,
        }),
      ),
    );
  });

  it("renders cross-currency FX parity desk, handles missing/degraded FX cleanly, and passes spot FX overrides", async () => {
    h.simulateModalSwitch.mockResolvedValue({
      ...SIM_OK,
      outcome: {
        ...SIM_OK.outcome,
        classification: "HEDGE_UNFAVORABLE",
        baselineCost: 0,
        netSavingsAmount: 0,
        fxParity: {
          status: "MISSING_RATE",
          baseCurrency: "ZAR",
          quoteCurrency: "EUR",
          rate: null,
          inverted: false,
          pivotCurrency: null,
          provenance: "MISSING_RATE",
          sourceLabel: null,
          effectiveAt: null,
          expiresAt: null,
          staleHours: null,
          isStale: false,
          isExpired: false,
          baselineCostNative: 420000,
          baselineCostConverted: null,
        },
        warnings: ["No FX rate for ZAR->EUR"],
      },
    });
    h.syncLiveFxRates.mockResolvedValue({
      syncedCount: 0,
      provider: "ECB / Frankfurter",
      degraded: true,
      reason: "Offline fallback notice",
      baseCurrency: "EUR",
      effectiveDate: null,
      rates: [],
    });
    h.recordFxRate.mockResolvedValue({
      id: "fx-1",
      baseCurrency: "ZAR",
      quoteCurrency: "EUR",
      rate: 0.052,
      provenance: "TREASURY_CONTRACT",
      sourceLabel: "RMB Desk",
      effectiveAt: "2026-11-20T08:00:00.000Z",
      expiresAt: null,
    });

    render(
      <MemoryRouter>
        <MultimodalSwitchboard />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Unconverted → EUR FX needed/i)).toBeInTheDocument();
    expect(screen.getByText("N/A (EUR)")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Baseline Currency/i), { target: { value: "zar" } });
    fireEvent.change(screen.getByLabelText(/Spot FX Rate Override/i), { target: { value: "0.052" } });

    await waitFor(() =>
      expect(h.simulateModalSwitch).toHaveBeenCalledWith(
        expect.objectContaining({
          baselineCurrencyOverride: "ZAR",
          fxRateOverride: 0.052,
        }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: /Fuel & Grid Telemetry/i }));
    fireEvent.click(screen.getByRole("button", { name: /Sync Live ECB Rates/i }));
    await waitFor(() => expect(h.syncLiveFxRates).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: /Record FX Rate/i }));
    fireEvent.change(screen.getByPlaceholderText("Base Currency (ZAR)"), { target: { value: "zar" } });
    fireEvent.change(screen.getByPlaceholderText("Quote Currency (EUR)"), { target: { value: "eur" } });
    fireEvent.change(screen.getByPlaceholderText("FX Rate (e.g. 0.052)"), { target: { value: "0.052" } });
    fireEvent.click(screen.getByRole("button", { name: "Save FX Rate" }));

    await waitFor(() =>
      expect(h.recordFxRate).toHaveBeenCalledWith(
        expect.objectContaining({
          baseCurrency: "ZAR",
          quoteCurrency: "EUR",
          rate: 0.052,
        }),
      ),
    );
  });

  // ── Savings-total honesty badge (PR #604 deferred note) ──────────────────
  //
  // The backend excludes a switch from `totalProjectedSavings` when it cannot
  // convert that switch's currency into the reporting currency. Excluding it is
  // correct — adding it at 1:1 would overstate savings — but excluding it
  // SILENTLY is not: dispatch would read "Net 2,450 EUR saved" as complete when
  // it is not. These two tests pin both halves of that contract.

  it("badges the savings KPI when switches were excluded for lack of FX", async () => {
    h.getMultimodalOverview.mockResolvedValue({
      ...OVERVIEW,
      kpis: { ...OVERVIEW.kpis, unconvertedSavingsCount: 2 },
    });

    render(
      <MemoryRouter>
        <MultimodalSwitchboard />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/2 switches excluded \(no FX\)/i)).toBeInTheDocument();
  });

  it("shows no honesty badge when every switch converted cleanly", async () => {
    h.getMultimodalOverview.mockResolvedValue({
      ...OVERVIEW,
      kpis: { ...OVERVIEW.kpis, unconvertedSavingsCount: 0 },
    });

    render(
      <MemoryRouter>
        <MultimodalSwitchboard />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Net 2,450 saved/i)).toBeInTheDocument();
    expect(screen.queryByText(/excluded \(no FX\)/i)).not.toBeInTheDocument();
  });
});
