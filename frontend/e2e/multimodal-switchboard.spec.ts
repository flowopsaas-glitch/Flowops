import { expect, test, type Page, type Route } from "@playwright/test";
import type {
  ModalSwitchOrder,
  MultimodalOverview,
  SimulationResponse,
} from "../src/api/multimodalApi";

const SAMPLE_OVERVIEW: MultimodalOverview = {
  kpis: {
    activeStandbySlots: 1,
    availableStandbyTeu: 12,
    activeWaterwayTerminals: 1,
    lowWaterRiskTerminals: 0,
    latestDieselShockPct: 24.5,
    latestElectricityShockPct: 2.1,
    triggeredAutoSwitchCount: 1,
    executedSwitchCount: 0,
    totalProjectedSavings: 0,
    totalCo2SavedKg: 0,
  },
  fuelAlerts: [
    {
      slotId: "slot-1",
      slotCode: "PO-RAIL-01",
      corridorName: "Durban–Gauteng Electrified Shuttle",
      toMode: "RAIL",
      propulsion: "ELECTRIC_RENEWABLE",
      thresholdPct: 15,
      observedShockPct: 24.5,
      availableTeu: 12,
      dieselSterilized: true,
    },
  ],
  waterwayTerminals: [
    {
      id: "wt-1",
      code: "IT-MAN-PO",
      name: "Mantova Valdaro Canal Port",
      waterwayName: "Po River Canal",
      country: "IT",
      maxDraftMeters: 2.5,
      currentWaterDepthMeters: 3.1,
      lockDelayMinutes: 20,
      berthCapacityTeu: 40,
      craneCapacityTonnes: 45,
      railConnected: true,
      roadGateAvailable: true,
      electrifiedShorePower: true,
      isActive: true,
      depthObservedAt: "2026-11-19T08:00:00.000Z",
    },
  ],
  fuelIndices: [
    {
      id: "fx-1",
      corridorCode: "ALL",
      fuelType: "DIESEL",
      unitPrice: 2.35,
      baselineUnitPrice: 1.89,
      shockDeltaPct: 24.5,
      currency: "ZAR",
      unitLabel: "L",
      provenance: "TENANT_OBSERVED",
      sourceLabel: "Fleet Fuel Card Settlement",
      effectiveAt: "2026-11-19T08:00:00.000Z",
    },
  ],
  standbySlots: [
    {
      id: "slot-1",
      code: "PO-RAIL-01",
      corridorName: "Durban–Gauteng Electrified Shuttle",
      originHub: "ZADUR",
      destinationHub: "ZAJNB",
      fromMode: "ROAD",
      toMode: "RAIL",
      propulsion: "ELECTRIC_RENEWABLE",
      terminalName: "Cato Ridge Electric Hub",
      waterwayTerminalId: null,
      waterwayTerminal: null,
      railCorridorCode: "ZA-CORRIDOR",
      carrierName: "Green Freight Rail",
      serviceFrequency: "Every 4h",
      capacityTeu: 12,
      reservedTeu: 0,
      availableTeu: 12,
      maxWeightKg: 50000,
      requiredDraftMeters: null,
      allowsDangerousGoods: false,
      baseFreightRate: 7200,
      modalTransferFee: 450,
      fuelComponentRatio: 0,
      co2GramsPerTonneKm: 11,
      handoffLeadHours: 3,
      cutoffLeadHours: 2,
      nextWindowStart: "2026-11-20T10:00:00.000Z",
      nextWindowEnd: "2026-11-20T20:00:00.000Z",
      autoSwitchThresholdPct: 15,
      currency: "ZAR",
      status: "ACTIVE",
    },
  ],
  recentSwitches: [],
  eligibleTargets: [
    {
      targetKind: "SHIPMENT_FILE",
      targetId: "sf-1",
      reference: "IMP-2026-0091",
      currentMode: "ROAD",
      status: "BOOKED",
      origin: "ZADUR",
      destination: "ZAJNB",
      weightKg: 18000,
      estimatedTeu: 1,
      summary: "ROAD · Containerized Industrial Cargo",
    },
  ],
};

function corsHeaders(pageOrigin: string) {
  return {
    "access-control-allow-origin": pageOrigin || "http://localhost:5173",
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
  };
}

function fulfillJson(route: Route, payload: unknown, status = 200) {
  const origin = route.request().headers().origin ?? "http://localhost:5173";
  return route.fulfill({
    status,
    headers: corsHeaders(origin),
    contentType: "application/json",
    body: JSON.stringify({ data: payload, statusCode: status, message: "success" }),
  });
}

async function setupMockedMultimodal(page: Page) {
  let overview: MultimodalOverview = structuredClone(SAMPLE_OVERVIEW);

  await page.addInitScript(() => {
    localStorage.setItem("flowops.access_token", "msw-e2e-token");
    localStorage.setItem("flowops.login_mode", "tenant");
    localStorage.setItem(
      "flowops.user",
      JSON.stringify({ id: "u-1", email: "ops@flowops.local", name: "Ops Lead", role: "ADMIN", companyId: "c-1" }),
    );
  });

  await page.route("**/api/v1/**", async (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") {
      const origin = req.headers().origin ?? "http://localhost:5173";
      return route.fulfill({ status: 204, headers: corsHeaders(origin) });
    }
    const pathname = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");

    if (pathname === "/auth/me") {
      return fulfillJson(route, {
        id: "u-1",
        email: "ops@flowops.local",
        name: "Ops Lead",
        role: "ADMIN",
        companyId: "c-1",
      });
    }
    if (pathname === "/companies/my-company") {
      return fulfillJson(route, {
        id: "c-1",
        name: "FlowOps QA",
        brandName: "FlowOps QA",
        country: "ZA",
        currency: "ZAR",
      });
    }
    if (pathname === "/billing/entitlements") {
      return fulfillJson(route, {
        plan: "enterprise",
        effectivePlan: "enterprise",
        planName: "Enterprise",
        onTrial: false,
        trialEndsAt: null,
        trialDaysLeft: 0,
        features: { rail: true },
        limits: { waybillsPerMonth: 1000, drivers: 100, users: 100, branches: 100 },
        usage: {},
      });
    }
    if (pathname === "/multimodal/overview") {
      return fulfillJson(route, overview);
    }
    if (pathname === "/multimodal/switches/simulate") {
      const sim: SimulationResponse = {
        cargo: {
          targetKind: "SHIPMENT_FILE",
          targetId: "sf-1",
          targetReference: "IMP-2026-0091",
          fromMode: "ROAD",
          fromPropulsion: "DIESEL",
          weightKg: 18000,
          teuCount: 1,
          distanceKm: 420,
          baselineFreightCost: 19850,
        },
        slot: overview.standbySlots[0],
        waterwayTerminal: null,
        dieselShockPct: 24.5,
        electricityShockPct: 2.1,
        fuelProvenance: "TENANT_OBSERVED",
        outcome: {
          canExecute: true,
          classification: "DIESEL_STERILIZED",
          dieselSterilized: true,
          dieselExposureReductionPct: 100,
          baselineCost: 19850,
          switchedCost: 7650,
          netSavingsAmount: 12200,
          co2DeltaKg: 492,
          drayageWindowStart: "2026-11-20T06:00:00.000Z",
          drayageWindowEnd: "2026-11-20T09:00:00.000Z",
          hedgeExplanation: "Electric rail corridor removes 100% of diesel shock pass-through.",
          blockReasons: [],
          warnings: [],
          gates: [
            { gate: "SLOT_CAPACITY", status: "PASS", code: "OK", message: "12 TEU available" },
            { gate: "GATE_CUTOFF", status: "PASS", code: "OK", message: "Handoff within departure cutoff" },
            { gate: "WATERWAY_DRAFT", status: "PASS", code: "OK", message: "Not a waterway slot" },
          ],
        },
      };
      return fulfillJson(route, sim);
    }
    if (pathname === "/multimodal/switches/execute" && req.method() === "POST") {
      const order: ModalSwitchOrder = {
        id: "sw-1",
        switchNumber: "MSW-2026-0001",
        targetKind: "SHIPMENT_FILE",
        targetId: "sf-1",
        targetReference: "IMP-2026-0091",
        fromMode: "ROAD",
        toMode: "RAIL",
        fromPropulsion: "DIESEL",
        toPropulsion: "ELECTRIC_RENEWABLE",
        standbySlotId: "slot-1",
        standbySlot: overview.standbySlots[0],
        waterwayTerminal: null,
        cargoWeightKg: 18000,
        teuCount: 1,
        distanceKm: 420,
        triggerKind: "FUEL_SHOCK",
        triggerReason: "Diesel hedge execution",
        fuelDeltaPct: 24.5,
        baselineCost: 19850,
        switchedCost: 7650,
        netSavingsAmount: 12200,
        dieselExposureReductionPct: 100,
        co2DeltaKg: 492,
        costCurrency: "ZAR",
        drayageWindowStart: "2026-11-20T06:00:00.000Z",
        drayageWindowEnd: "2026-11-20T09:00:00.000Z",
        createdIntermodalLegId: null,
        createdTripDocumentId: "doc-1",
        documentPackSynced: true,
        gatesJson: [],
        warningsJson: [],
        status: "EXECUTED",
        executedAt: "2026-11-19T10:00:00.000Z",
        rolledBackAt: null,
        rollbackReason: null,
      };
      overview = {
        ...overview,
        kpis: {
          ...overview.kpis,
          availableStandbyTeu: 11,
          executedSwitchCount: 1,
          totalProjectedSavings: 12200,
          totalCo2SavedKg: 492,
        },
        recentSwitches: [order],
      };
      return fulfillJson(route, { order, evaluation: { canExecute: true } }, 201);
    }
    if (pathname === "/multimodal/fx-rates" && req.method() === "POST") {
      const body = JSON.parse(req.postData() ?? "{}");
      const snap = {
        id: "fx-snap-1",
        baseCurrency: String(body.baseCurrency ?? "ZAR").toUpperCase(),
        quoteCurrency: String(body.quoteCurrency ?? "EUR").toUpperCase(),
        rate: Number(body.rate ?? 0.052),
        provenance: body.provenance ?? "TREASURY_CONTRACT",
        sourceLabel: body.sourceLabel ?? "RMB Desk",
        effectiveAt: "2026-11-19T10:00:00.000Z",
        expiresAt: null,
      };
      overview = {
        ...overview,
        fxRates: [snap, ...(overview.fxRates ?? [])],
      };
      return fulfillJson(route, snap, 201);
    }
    if (pathname === "/multimodal/fx-rates/sync" && req.method() === "POST") {
      return fulfillJson(route, {
        syncedCount: 0,
        provider: "ECB / Frankfurter (api.frankfurter.dev)",
        degraded: true,
        reason: "Offline fallback",
        baseCurrency: "EUR",
        effectiveDate: null,
        rates: [],
      });
    }
    if (pathname === "/multimodal/switches/sw-1/rollback" && req.method() === "POST") {
      const rolled: ModalSwitchOrder = {
        ...overview.recentSwitches[0],
        status: "ROLLED_BACK",
        documentPackSynced: false,
        rolledBackAt: "2026-11-19T10:05:00.000Z",
        rollbackReason: "Operator rollback",
      };
      overview = {
        ...overview,
        kpis: {
          ...overview.kpis,
          availableStandbyTeu: 12,
          executedSwitchCount: 0,
          totalProjectedSavings: 0,
          totalCo2SavedKg: 0,
        },
        recentSwitches: [rolled],
      };
      return fulfillJson(route, rolled);
    }

    return fulfillJson(route, {});
  });
}

test.describe("Multimodal Switchboard UI (mocked API)", () => {
  test("displays fuel shock alert, executes 1-click switch, exposes draft/currency inputs, and rolls back", async ({
    page,
  }) => {
    await setupMockedMultimodal(page);
    await page.goto("/multimodal");

    await expect(
      page.getByText(/Diesel Shock Trigger Crossed on 1 Pre-Wired Standby Corridor/i),
    ).toBeVisible();
    await page.getByRole("button", { name: /Load Top Hedge Corridor/i }).click();

    await expect(page.getByText("DIESEL STERILIZED").first()).toBeVisible();
    await page.getByRole("button", { name: /Execute 1-Click Modal Switch/i }).click();
    await expect(page.getByText("MSW-2026-0001").first()).toBeVisible();
    await expect(page.getByText("EXECUTED").first()).toBeVisible();

    await page.getByRole("button", { name: /Standby Corridors/i }).click();
    await page.getByRole("button", { name: /Publish Standby Corridor/i }).click();
    await expect(page.getByPlaceholder("Currency (e.g. EUR, ZAR)")).toBeVisible();
    await expect(page.getByPlaceholder("Required Draft (m)")).toBeVisible();

    await page.getByRole("button", { name: /Fuel & Grid Telemetry/i }).click();
    await page.getByRole("button", { name: /Record FX Rate/i }).click();
    await page.getByPlaceholder("FX Rate (e.g. 0.052)").fill("0.052");
    await page.getByRole("button", { name: "Save FX Rate", exact: true }).click();
    await expect(page.getByText(/1 ZAR = 0\.052000 EUR/i).first()).toBeVisible();

    await page.getByRole("button", { name: /1-Click Switchboard/i }).click();
    await page.getByRole("button", { name: /Rollback Switch/i }).click();
    await expect(page.getByText("ROLLED_BACK").first()).toBeVisible();
  });
});
