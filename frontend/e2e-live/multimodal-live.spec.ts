import { expect, test } from "@playwright/test";

/**
 * REAL FULL-STACK MULTIMODAL & WATERWAY SWITCHBOARD E2E (zero mocks):
 *   Chromium -> Vite proxy -> NestJS dist/main (RBAC_STRICT=true) -> PG16
 *   with Phase-2 RLS role split (flowops_app app.rls_strict=on).
 *
 * Covers the complete physical-gate-blocked -> gauge update -> atomic switch
 * -> persistence reload -> rollback capacity-release cycle.
 */
test.describe("Live Multimodal & Inland Waterway Switchboard E2E", () => {
  test("blocks low-draft barge switch, updates river depth gauge live, executes 1-click switch, and rolls back", async ({
    page,
  }) => {
    await page.goto("/login");
    await page.locator("#email").fill("admin@live-e2e.test");
    await page.locator("#password").fill("FlowOpsLive!2026");
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20000 });

    await page.goto("/multimodal");
    await expect(
      page.getByRole("heading", { name: /1-Click Fuel-Elastic Modal Switching/i }),
    ).toBeVisible({ timeout: 20000 });

    // 1. Register an inland waterway terminal with LOW initial water depth (1.9 m < 2.5 m draft)
    await page.getByRole("button", { name: /Waterway Terminals/i }).click();
    await page.getByRole("button", { name: /Register Waterway Terminal/i }).click();
    await page.getByPlaceholder("Code (e.g. IT-MAN-PO)").fill("ZA-NAT-CANAL");
    await page.getByPlaceholder("Terminal Name").fill("Durban Canal Transload Basin");
    await page.getByPlaceholder("River / Canal Name").fill("Natal Waterway Canal");
    await page.getByPlaceholder("Country ISO (IT, NL, DE, ZA)").fill("ZA");
    await page.getByPlaceholder("Max Draft (m)").fill("2.5");
    await page.getByPlaceholder("Observed Depth (m)").fill("1.9");
    await page.getByPlaceholder("Lock Delay (min)").fill("15");

    const createWtPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/multimodal/waterway-terminals") &&
        res.request().method() === "POST" &&
        res.status() === 201,
    );
    await page.getByRole("button", { name: "Save Terminal", exact: true }).click();
    await createWtPromise;
    await expect(page.getByText("ZA-NAT-CANAL").first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("LOW-WATER BLOCKED").first()).toBeVisible();

    // 2. Record real diesel fuel spike telemetry (+27.78%)
    await page.getByRole("button", { name: /Fuel & Grid Telemetry/i }).click();
    await page.getByRole("button", { name: /Record Fuel \/ Grid Observation/i }).click();
    await page.getByPlaceholder("Observed Unit Price").fill("2.30");
    await page.getByPlaceholder("Baseline Price (optional)").fill("1.80");
    await page.getByPlaceholder("Corridor (e.g. ALL or PO-VALLEY)").fill("ALL");
    await page.getByPlaceholder("Source Label").fill("SAPREF Durban Diesel Index");
    await page.getByPlaceholder("Currency / Unit (EUR)").fill("ZAR");

    const createFuelPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/multimodal/fuel-indices") &&
        res.request().method() === "POST" &&
        res.status() === 201,
    );
    await page.getByRole("button", { name: "Save Price Index", exact: true }).click();
    await createFuelPromise;
    await expect(page.getByText("SAPREF Durban Diesel Index").first()).toBeVisible({ timeout: 10000 });

    // 2b. Record real Treasury FX Rate quote (ZAR -> EUR @ 0.052) in FX Parity Desk
    await page.getByRole("button", { name: /Record FX Rate/i }).click();
    await page.getByPlaceholder("Base Currency (ZAR)").fill("ZAR");
    await page.getByPlaceholder("Quote Currency (EUR)").fill("EUR");
    await page.getByPlaceholder("FX Rate (e.g. 0.052)").fill("0.052");
    await page.getByPlaceholder("FX Source Label").fill("PG16 Live Treasury Quote");
    const createFxPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/multimodal/fx-rates") &&
        res.request().method() === "POST" &&
        res.status() === 201,
    );
    await page.getByRole("button", { name: "Save FX Rate", exact: true }).click();
    await createFxPromise;
    await expect(page.getByText(/1 ZAR = 0\.052000 EUR/i).first()).toBeVisible({ timeout: 10000 });

    // 3. Publish pre-wired inland waterway barge standby slot linked to ZA-NAT-CANAL
    await page.getByRole("button", { name: /Standby Corridors/i }).click();
    await page.getByRole("button", { name: /Publish Standby Corridor/i }).click();
    await page.getByPlaceholder("Slot Code (e.g. PO-BARGE-01)").fill("ZA-BARGE-01");
    await page.getByPlaceholder("Corridor Name").fill("Durban Barge Hedge Corridor");
    await page.getByPlaceholder("Origin Hub").fill("ZAJNB");
    await page.getByPlaceholder("Destination Hub").fill("ZADUR");

    const slotPanel = page.locator("div").filter({ hasText: "Publish Slot" }).last();
    const slotSelects = slotPanel.locator("select");
    await slotSelects.nth(0).selectOption("ROAD");
    await slotSelects.nth(1).selectOption("INLAND_WATERWAY");
    await slotSelects.nth(2).selectOption("ELECTRIC_RENEWABLE");
    await page.getByPlaceholder("Carrier / Barge / Rail Line").fill("Umgeni Electric Barge Co");
    await page.getByPlaceholder("Terminal Name").fill("Durban Canal Transload Basin");
    const wtOpt = await slotSelects
      .nth(3)
      .locator("option", { hasText: "ZA-NAT-CANAL" })
      .getAttribute("value");
    expect(wtOpt).toBeTruthy();
    await slotSelects.nth(3).selectOption(wtOpt!);

    await page.getByPlaceholder("Capacity TEU").fill("10");
    await page.getByPlaceholder("Base Rate / TEU").fill("6200");
    await page.getByPlaceholder("Currency (e.g. EUR, ZAR)").fill("ZAR");
    await page.getByPlaceholder("Required Draft (m)").fill("2.3");
    await page.getByPlaceholder("Fuel Sensitivity Ratio (0-1)").fill("0");
    await page.getByPlaceholder("CO2 g / t-km").fill("14");
    await page.getByPlaceholder("Auto-Switch Threshold (%)").fill("15");

    const createSlotPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/multimodal/standby-slots") &&
        res.request().method() === "POST" &&
        res.status() === 201,
    );
    await page.getByRole("button", { name: "Publish Slot", exact: true }).click();
    await createSlotPromise;
    await expect(page.getByText("ZA-BARGE-01").first()).toBeVisible({ timeout: 10000 });

    // 4. Switchboard evaluates 7 gates -> WATERWAY_DRAFT must BLOCK while depth is 1.9 m
    await page.getByRole("button", { name: /1-Click Switchboard/i }).click();
    const targetSelect = page.locator("#msw-target");
    const targetVal = await targetSelect
      .locator("option", { hasText: "IMP-2026-LIVE-001" })
      .getAttribute("value");
    expect(targetVal).toBeTruthy();
    await targetSelect.selectOption(targetVal!);

    const slotSelect = page.locator("#msw-slot");
    const slotVal = await slotSelect
      .locator("option", { hasText: "ZA-BARGE-01" })
      .getAttribute("value");
    expect(slotVal).toBeTruthy();
    await slotSelect.selectOption(slotVal!);

    const simBlockedPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/multimodal/switches/simulate") &&
        res.request().method() === "POST" &&
        res.status() < 400,
    );
    await page.getByRole("button", { name: "Re-Evaluate Gates", exact: true }).click();
    await simBlockedPromise;

    await expect(page.getByText(/low-water block/i).first()).toBeVisible({
      timeout: 10000,
    });
    await expect(page.getByText("Resolve all BLOCKED gates before execution.")).toBeVisible({
      timeout: 10000,
    });
    const executeBtn = page.getByRole("button", { name: /Execute 1-Click Modal Switch/i });
    await expect(executeBtn).toBeDisabled();

    // 5. Update canal gauge depth to 3.1 m -> low-water block clears live
    await page.getByRole("button", { name: /Waterway Terminals/i }).click();
    await page.getByPlaceholder("New depth (m)").first().fill("3.1");
    const depthPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/waterway-terminals/") &&
        res.url().endsWith("/depth") &&
        res.request().method() === "PATCH" &&
        res.status() < 400,
    );
    await page.getByRole("button", { name: "Update Depth", exact: true }).first().click();
    await depthPromise;
    await expect(page.getByText("NAVIGABLE").first()).toBeVisible({ timeout: 10000 });

    // 6. Back to Switchboard -> Re-evaluate -> ALL gates pass -> Execute 1-Click Switch
    await page.getByRole("button", { name: /1-Click Switchboard/i }).click();
    const simReadyPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/multimodal/switches/simulate") &&
        res.request().method() === "POST" &&
        res.status() < 400,
    );
    await page.getByRole("button", { name: "Re-Evaluate Gates", exact: true }).click();
    await simReadyPromise;

    await expect(page.getByText(/Navigable depth 3\.10m/i).first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("DIESEL STERILIZED").first()).toBeVisible({ timeout: 10000 });
    await expect(executeBtn).toBeEnabled();

    const executePromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/multimodal/switches/execute") &&
        res.request().method() === "POST" &&
        res.status() === 201,
    );
    await executeBtn.click();
    await executePromise;

    await expect(page.getByText("EXECUTED").first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("Doc Pack Synced").first()).toBeVisible();

    // 7. Reload browser to prove real PG16 persistence under flowops_app (strict=on), then Rollback
    await page.reload();
    await expect(page.getByText("EXECUTED").first()).toBeVisible({ timeout: 15000 });

    const rollbackPromise = page.waitForResponse(
      (res) =>
        res.url().includes("/api/v1/multimodal/switches/") &&
        res.url().endsWith("/rollback") &&
        res.request().method() === "POST" &&
        res.status() < 400,
    );
    await page.getByRole("button", { name: "Rollback Switch", exact: true }).first().click();
    await rollbackPromise;

    await expect(page.getByText("ROLLED_BACK").first()).toBeVisible({ timeout: 10000 });
  });
});
