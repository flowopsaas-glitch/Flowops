import { expect, test } from "@playwright/test";

test.describe("AfCFTA compliance & power-outage resilience workflow", () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem("flowops.access_token", "test-jwt-token");
      window.localStorage.setItem("flowops.login_mode", "tenant");
      window.localStorage.setItem(
        "flowops.user",
        JSON.stringify({
          id: "u-mgr",
          email: "mgr@flowops.africa",
          role: "MANAGER",
          companyId: "comp-e2e-1",
          company: { id: "comp-e2e-1", name: "Cape Corridor Co", isActive: true },
        }),
      );
    });
  });

  test("creates & verifies AfCFTA compliance proof and logs & resolves power outage", async ({
    page,
  }) => {
    const records: Array<Record<string, unknown>> = [
      {
        id: "rec-1",
        companyId: "comp-e2e-1",
        recordNumber: "AFC-2026-0001",
        documentKind: "CERTIFICATE_OF_ORIGIN",
        originRegime: "AFCFTA_PREFERENTIAL",
        status: "PENDING",
        originCountry: "ZA",
        destinationCountry: "KE",
        corridorCode: "NS-BEITBRIDGE-NAIROBI",
        hsCode: "870421",
        documentUrl: "https://cdn.flowops.africa/afc/coo-1.pdf",
        ruleOfOriginMet: true,
        valueAddedPct: 60,
        estimatedDutySaving: 48000,
        currency: "ZAR",
        createdAt: "2026-11-23T09:00:00.000Z",
        updatedAt: "2026-11-23T09:00:00.000Z",
      },
    ];
    const outages: Array<Record<string, unknown>> = [];

    await page.route("**/api/v1/auth/me", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "u-mgr",
          email: "mgr@flowops.africa",
          role: "MANAGER",
          companyId: "comp-e2e-1",
          company: { id: "comp-e2e-1", name: "Cape Corridor Co", plan: "professional" },
        }),
      }),
    );

    await page.route("**/api/v1/billing/entitlements", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          effectivePlan: "professional",
          features: { afcftaCompliance: true },
        }),
      }),
    );

    await page.route("**/api/v1/afcfta/overview", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          kpis: {
            totalRecords: records.length,
            verifiedCount: records.filter((r) => r.status === "VERIFIED").length,
            pendingCount: records.filter((r) => r.status === "PENDING").length,
            rejectedCount: records.filter((r) => r.status === "REJECTED").length,
            preferentialCorridorsCount: 1,
            estimatedDutySavingsTotal: 48000,
            quotaUsed: records.length,
            quotaLimit: 250,
            quotaRemaining: 250 - records.length,
            activeOutagesCount: outages.filter((o) => o.status !== "RESOLVED").length,
            criticalOutagesCount: 0,
          },
          resilience: {
            mode: outages.some((o) => o.status !== "RESOLVED") ? "OFFLINE_CONTINUITY" : "NORMAL",
            offlineFallbackRecommended: outages.some((o) => o.status !== "RESOLVED"),
            criticalOutages: 0,
          },
          records,
          outages,
        }),
      }),
    );

    await page.route("**/api/v1/afcfta/compliance/*/verify", async (route) => {
      records[0].status = "VERIFIED";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(records[0]),
      });
    });

    await page.route("**/api/v1/afcfta/outage", async (route) => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        const created = {
          id: "out-1",
          companyId: "comp-e2e-1",
          eventCode: "PWR-2026-0001",
          siteName: body.siteName,
          borderPostCode: body.borderPostCode,
          regionCountry: body.regionCountry ?? "ZA",
          utilityStage: body.utilityStage,
          severity: body.severity ?? "HIGH",
          status: "ACTIVE",
          backupPowerMode: body.backupPowerMode ?? "GENERATOR",
          offlineQueueFallback: true,
          affectedSystemsJson: body.affectedSystems ?? [],
          startTime: "2026-11-23T10:00:00.000Z",
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z",
        };
        outages.unshift(created);
        await route.fulfill({
          status: 201,
          contentType: "application/json",
          body: JSON.stringify(created),
        });
      }
    });

    await page.route("**/api/v1/afcfta/outage/*/resolve", async (route) => {
      outages[0].status = "RESOLVED";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(outages[0]),
      });
    });

    await page.goto("/afcfta/compliance");
    await expect(page.getByText("AFC-2026-0001")).toBeVisible();
    await page.getByRole("button", { name: /^Verify$/i }).click();
    await expect(page.getByText("VERIFIED", { exact: true })).toBeVisible();

    await page.getByRole("link", { name: /Grid Resilience/i }).click();
    await expect(page).toHaveURL(/\/afcfta\/outage/);
    await page.getByPlaceholder("Beitbridge North Clearing Yard").fill("Beitbridge Gate South");
    await page.getByRole("button", { name: /Log & Broadcast Power Outage/i }).click();
    await expect(page.getByText("PWR-2026-0001")).toBeVisible();

    await page.getByRole("button", { name: /Grid Restored/i }).click();
    await expect(page.getByText("RESOLVED", { exact: true })).toBeVisible();
  });
});
