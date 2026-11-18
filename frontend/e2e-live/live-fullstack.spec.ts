import { expect, test } from "@playwright/test";

/**
 * REAL FULL-STACK BROWSER E2E (zero mocks):
 *   Chromium -> Vite dev proxy (/api) -> NestJS dist/main (RBAC_STRICT=true)
 *   -> PostgreSQL 16 (flowops_app strict=on / flowops_platform strict=off) + Redis 7.
 *
 * Requires backend seeded via `backend/scripts/seed-fullstack-e2e.mjs`.
 */
test.describe("Live full-stack browser-to-Postgres logistics E2E", () => {
  test("logs in via UI, resolves live DB rate-card tariff, saves COD waybill, and verifies DB persistence", async ({ page }) => {
    await page.goto("/login");

    await page.locator("#email").fill("admin@live-e2e.test");
    await page.locator("#password").fill("FlowOpsLive!2026");
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    await expect(page).toHaveURL(/\/dashboard/, { timeout: 20000 });

    // Confirm Rate Cards page loads live seeded contract card from PostgreSQL 16
    await page.goto("/rate-cards");
    await expect(page.getByRole("cell", { name: "ACME-CORRIDOR" })).toBeVisible({ timeout: 15000 });

    // Navigate to Waybills -> trigger real DB rate-cards/calculate -> save real COD waybill
    await page.goto("/waybills");
    await expect(page.getByLabel(/Client Contract Code/i)).toBeVisible({ timeout: 15000 });

    await page.getByLabel(/Client Contract Code/i).fill("ACME-CORRIDOR");
    await page.getByRole("button", { name: /Cash on Delivery/i }).click();
    await page.getByLabel(/COD Amount/i).fill("850");

    // Fill Parties with Johannesburg -> Cape Town lane (matches ACME-CORRIDOR) + 4 kg weight
    await page.getByRole("button", { name: /^Parties$/i }).click();
    const names = page.getByPlaceholder("Full Name");
    const cities = page.getByPlaceholder("City");
    await names.nth(0).fill("Thabo LiveSender");
    await cities.nth(0).fill("Johannesburg");
    await names.nth(1).fill("Nomsa LiveReceiver");
    await cities.nth(1).fill("Cape Town");

    // Check Billing & AI tab receives real DB calculation (base 120 + 2.5kg * 25 = 182.50)
    await page.getByRole("button", { name: /Billing & AI/i }).click();
    await expect(page.getByText(/Contract Tariff Applied:/i).first()).toBeVisible({ timeout: 15000 });
    await expect(page.getByText("ACME-CORRIDOR", { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/R\s*182[.,]50/).first()).toBeVisible();

    // Save Draft -> real POST /api/v1/waybills persisted in PostgreSQL 16 under flowops_app (strict=on)
    const savePromise = page.waitForResponse(
      (res) => res.url().endsWith("/api/v1/waybills") && res.request().method() === "POST" && res.status() === 201,
    );
    await page.getByRole("button", { name: /Save Draft/i }).click();
    await savePromise;
    await expect(page.getByText(/Waybill .+ saved successfully!/i).first()).toBeVisible({ timeout: 15000 });

    // Dispatch queue loads pending waybill + driver from PostgreSQL and assigns via POST /waybills/:id/assign
    await page.goto("/dispatch");
    const pendingRow = page.getByText("Nomsa LiveReceiver").first();
    await expect(pendingRow).toBeVisible({ timeout: 15000 });
    await pendingRow.click();
    await expect(page.getByText("Sipho LiveDriver").first()).toBeVisible({ timeout: 15000 });
    const assignPromise = page.waitForResponse(
      (res) => res.url().includes("/assign") && res.request().method() === "POST" && res.status() < 400,
    );
    await page.getByRole("button", { name: /Assign Sipho LiveDriver|Manual Assign/i }).first().click();
    await assignPromise;
    await expect(page.getByText(/Assigned /i).first()).toBeVisible({ timeout: 10000 });

    // Shipments board confirms Shipment persisted in PostgreSQL 16 linked to Sipho LiveDriver
    await page.goto("/shipments");
    await expect(page.getByText("Nomsa LiveReceiver").first()).toBeVisible({ timeout: 15000 });
    await expect(page.getByText("Sipho LiveDriver").first()).toBeVisible({ timeout: 15000 });
  });
});
