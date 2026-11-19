import { expect, test, type Route } from "@playwright/test";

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

test.describe("AfCFTA compliance & power-outage resilience workflow", () => {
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

    await page.addInitScript(() => {
      localStorage.setItem("flowops.access_token", "afcfta-e2e-token");
      localStorage.setItem("flowops.login_mode", "tenant");
      localStorage.setItem(
        "flowops.user",
        JSON.stringify({
          id: "u-mgr",
          email: "mgr@flowops.africa",
          name: "Corridor Manager",
          role: "MANAGER",
          companyId: "comp-e2e-1",
          company: { id: "comp-e2e-1", name: "Cape Corridor Co", isActive: true, plan: "professional" },
        }),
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
          id: "u-mgr",
          email: "mgr@flowops.africa",
          name: "Corridor Manager",
          role: "MANAGER",
          companyId: "comp-e2e-1",
          company: { id: "comp-e2e-1", name: "Cape Corridor Co", isActive: true, plan: "professional" },
        });
      }
      if (pathname === "/companies/my-company") {
        return fulfillJson(route, {
          id: "comp-e2e-1",
          name: "Cape Corridor Co",
          brandName: "Cape Corridor Co",
          country: "ZA",
          currency: "ZAR",
        });
      }
      if (pathname === "/billing/entitlements") {
        return fulfillJson(route, {
          plan: "professional",
          effectivePlan: "professional",
          planName: "Professional",
          onTrial: false,
          trialEndsAt: null,
          trialDaysLeft: 0,
          features: { afcftaCompliance: true },
          limits: { waybillsPerMonth: 1000, drivers: 100, users: 100, branches: 100 },
          usage: {},
        });
      }
      if (pathname === "/afcfta/overview" && req.method() === "GET") {
        return fulfillJson(route, {
          kpis: {
            totalRecords: records.length,
            verifiedCount: records.filter((r) => r.status === "VERIFIED").length,
            pendingCount: records.filter((r) => r.status === "PENDING").length,
            rejectedCount: records.filter((r) => r.status === "REJECTED").length,
            preferentialCorridorsCount: 1,
            estimatedDutySavingsTotal: records.some((r) => r.status === "VERIFIED") ? 48000 : 0,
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
        });
      }
      if (pathname.startsWith("/afcfta/compliance/") && pathname.endsWith("/verify") && req.method() === "PATCH") {
        records[0].status = "VERIFIED";
        return fulfillJson(route, records[0]);
      }
      if (pathname === "/afcfta/outage" && req.method() === "POST") {
        const body = req.postDataJSON() as Record<string, unknown>;
        const created = {
          id: "out-1",
          companyId: "comp-e2e-1",
          eventCode: "PWR-2026-0001",
          siteName: body.siteName,
          borderPostCode: body.borderPostCode,
          regionCountry: body.regionCountry ?? "ZA",
          utilityStage: body.utilityStage,
          severity: body.severity ?? "MODERATE",
          status: "ACTIVE",
          backupPowerMode: body.backupPowerMode ?? "GENERATOR",
          offlineQueueFallback: true,
          affectedSystemsJson: body.affectedSystems ?? [],
          startTime: "2026-11-23T10:00:00.000Z",
          createdAt: "2026-11-23T10:00:00.000Z",
          updatedAt: "2026-11-23T10:00:00.000Z",
        };
        outages.unshift(created);
        return fulfillJson(route, created, 201);
      }
      if (pathname.startsWith("/afcfta/outage/") && pathname.endsWith("/resolve") && req.method() === "PATCH") {
        outages[0].status = "RESOLVED";
        return fulfillJson(route, outages[0]);
      }

      return fulfillJson(route, {});
    });

    await page.goto("/afcfta/compliance");
    await expect(page.getByText("AFC-2026-0001", { exact: true })).toBeVisible({ timeout: 10000 });
    await page.getByRole("button", { name: /^Verify$/i }).click();
    await expect(page.locator("span", { hasText: /^VERIFIED$/ }).first()).toBeVisible({ timeout: 10000 });

    await page.getByRole("link", { name: /Grid Resilience/i }).click();
    await expect(page).toHaveURL(/\/afcfta\/outage/);
    await page.getByPlaceholder("Beitbridge North Clearing Yard").fill("Beitbridge Gate South");
    await page.getByRole("button", { name: /Log & Broadcast Power Outage/i }).click();
    await expect(page.getByText("PWR-2026-0001", { exact: true })).toBeVisible({ timeout: 10000 });

    await page.getByRole("button", { name: /Grid Restored/i }).click();
    await expect(page.locator("span", { hasText: /^RESOLVED$/ }).first()).toBeVisible({ timeout: 10000 });
  });
});
