import { expect, test, type Page } from "@playwright/test";

async function installOpsSession(page: Page, overrides: { role?: string } = {}) {
  const role = overrides.role ?? "ADMIN";
  await page.addInitScript(
    ({ r }) => {
      localStorage.setItem("flowops.access_token", "e2e-logistics-token");
      localStorage.setItem("flowops.login_mode", "tenant");
      localStorage.setItem(
        "flowops.user",
        JSON.stringify({ id: "u-1", email: "ops@flowops.test", name: "Ops Lead", role: r, companyId: "co-1" }),
      );
    },
    { r: role },
  );
}

function corsHeaders(pageOrigin: string) {
  return {
    "access-control-allow-origin": pageOrigin || "http://localhost:5173",
    "access-control-allow-credentials": "true",
    "access-control-allow-methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, authorization",
  };
}

function okBody(data: unknown, statusCode = 200) {
  return JSON.stringify({ data, statusCode, message: "success" });
}

test.describe("Core logistics frontend workflows (E2E)", () => {
  test("Waybills auto-quotes contracted rate card, allows override, and blocks invalid COD", async ({ page }) => {
    await installOpsSession(page, { role: "DISPATCH" });

    let savedWaybillBody: Record<string, unknown> | null = null;
    await page.route("**/api/v1/**", async (route) => {
      const origin = route.request().headers().origin ?? "http://localhost:5173";
      const headers = corsHeaders(origin);
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      const pathname = new URL(route.request().url()).pathname.replace(/^\/api\/v1/, "");

      if (pathname === "/auth/me") {
        await route.fulfill({
          status: 200,
          headers,
          contentType: "application/json",
          body: okBody({ id: "u-1", email: "ops@flowops.test", name: "Ops Lead", role: "DISPATCH", companyId: "co-1" }),
        });
        return;
      }
      if (pathname === "/companies/my-company") {
        await route.fulfill({
          status: 200,
          headers,
          contentType: "application/json",
          body: okBody({ id: "co-1", name: "Alpha Freight", currency: "ZAR", country: "ZA" }),
        });
        return;
      }
      if (pathname === "/billing/entitlements") {
        await route.fulfill({
          status: 200,
          headers,
          contentType: "application/json",
          body: okBody({
            plan: "enterprise",
            effectivePlan: "enterprise",
            planName: "Enterprise",
            onTrial: false,
            trialEndsAt: null,
            trialDaysLeft: 0,
            features: { waybills: true, manifests: true, rateCards: true, codReconciliation: true },
            limits: { waybillsPerMonth: -1, drivers: -1, users: -1, branches: -1 },
            usage: {},
          }),
        });
        return;
      }
      if (pathname === "/rate-cards/calculate") {
        await route.fulfill({
          status: 200,
          headers,
          contentType: "application/json",
          body: okBody({
            price: 380,
            rateCardId: "rc-acme",
            rateCardName: "ACME-CORRIDOR",
            currency: "ZAR",
            breakdown: { base: 180, perKg: 200 },
          }),
        });
        return;
      }
      if (pathname === "/waybills" && route.request().method() === "POST") {
        savedWaybillBody = route.request().postDataJSON() as Record<string, unknown>;
        await route.fulfill({
          status: 201,
          headers,
          contentType: "application/json",
          body: okBody({ id: "wb-new-1", trackingNumber: "FO260888" }, 201),
        });
        return;
      }
      await route.fulfill({ status: 200, headers, contentType: "application/json", body: okBody([]) });
    });

    await page.goto("/waybills");
    await page.getByLabel(/Client Contract Code/i).fill("ACME-CORRIDOR");

    // Verify COD > 0 guard blocks premature save
    await page.getByRole("button", { name: /Cash on Delivery/i }).click();
    await page.getByRole("button", { name: /Save Draft/i }).click();
    await expect(page.getByText(/Enter a positive COD amount/i)).toBeVisible();
    expect(savedWaybillBody).toBeNull();

    await page.getByLabel(/COD Amount/i).fill("750");

    // Check Billing & AI tab shows contracted tariff calculation
    await page.getByRole("button", { name: /Billing & AI/i }).click();
    await expect(page.getByText(/Contract Tariff Applied:/i)).toBeVisible();
    await expect(page.getByText("ACME-CORRIDOR", { exact: true })).toBeVisible();

    // Fill Parties & save -> totalAmount should equal quoted 380
    await page.getByRole("button", { name: /^Parties$/i }).click();
    const nameInputs = page.getByPlaceholder("Full Name");
    await nameInputs.nth(0).fill("Thabo Sender");
    await nameInputs.nth(1).fill("Nomsa Receiver");
    await page.getByRole("button", { name: /Save Draft/i }).click();

    await expect.poll(() => savedWaybillBody).not.toBeNull();
    expect(savedWaybillBody).toMatchObject({
      senderName: "Thabo Sender",
      recipientName: "Nomsa Receiver",
      totalAmount: 380,
      codAmount: 750,
    });
  });

  test("Manifests page reports detail fetch failure honestly instead of pretending empty load sheet", async ({ page }) => {
    await installOpsSession(page);
    await page.route("**/api/v1/**", async (route) => {
      const origin = route.request().headers().origin ?? "http://localhost:5173";
      const headers = corsHeaders(origin);
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      const pathname = new URL(route.request().url()).pathname.replace(/^\/api\/v1/, "");

      if (pathname === "/auth/me") {
        await route.fulfill({ status: 200, headers, contentType: "application/json", body: okBody({ id: "u-1", email: "ops@flowops.test", name: "Ops Lead", role: "ADMIN", companyId: "co-1" }) });
        return;
      }
      if (pathname === "/companies/my-company") {
        await route.fulfill({ status: 200, headers, contentType: "application/json", body: okBody({ id: "co-1", name: "Alpha Freight", currency: "ZAR", country: "ZA" }) });
        return;
      }
      if (pathname === "/billing/entitlements") {
        await route.fulfill({
          status: 200,
          headers,
          contentType: "application/json",
          body: okBody({ plan: "enterprise", effectivePlan: "enterprise", planName: "Enterprise", onTrial: false, trialEndsAt: null, trialDaysLeft: 0, features: { manifests: true, waybills: true }, limits: { waybillsPerMonth: -1, drivers: -1, users: -1, branches: -1 }, usage: {} }),
        });
        return;
      }
      if (pathname === "/manifests") {
        await route.fulfill({
          status: 200,
          headers,
          contentType: "application/json",
          body: okBody([{
            id: "man-fail",
            code: "MAN-00404",
            dispatched: false,
            createdAt: "2026-11-18T08:00:00Z",
            driver: { name: "Sipho Khumalo" },
            branch: { name: "Cape Town Hub" },
            _count: { waybills: 4 },
          }]),
        });
        return;
      }
      if (pathname === "/manifests/man-fail") {
        await route.fulfill({
          status: 502,
          headers,
          contentType: "application/json",
          body: JSON.stringify({ statusCode: 502, message: "Upstream database timeout" }),
        });
        return;
      }
      await route.fulfill({ status: 200, headers, contentType: "application/json", body: okBody([]) });
    });

    await page.addInitScript(() => {
      const state = window as unknown as { __printedHtml?: string };
      state.__printedHtml = "";
      const captureFrame = (node: unknown) => {
        if (node instanceof HTMLIFrameElement && node.getAttribute("aria-hidden") === "true") {
          const html = node.getAttribute("srcdoc") || node.srcdoc || "";
          if (html) state.__printedHtml = html;
        }
      };
      const obs = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const node of m.addedNodes) captureFrame(node);
          if (m.type === "attributes") captureFrame(m.target);
        }
      });
      const start = () => {
        if (document.body) {
          obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["srcdoc"] });
        }
      };
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", start, { once: true });
      } else {
        start();
      }
    });

    await page.goto("/manifests");
    await expect(page.getByText("MAN-00404")).toBeVisible();
    await page.getByRole("button", { name: "Print manifest MAN-00404" }).click();

    await expect(page.getByRole("alert")).toBeVisible({ timeout: 15000 });
    await expect
      .poll(async () =>
        page.evaluate(() => {
          const winHtml = (window as unknown as { __printedHtml?: string }).__printedHtml ?? "";
          if (winHtml) return winHtml;
          const frame = document.querySelector('iframe[aria-hidden="true"]') as HTMLIFrameElement | null;
          return frame?.getAttribute("srcdoc") || frame?.srcdoc || "";
        }),
      )
      .toContain("failed to load waybill list");
    const html = await page.evaluate(() => (window as unknown as { __printedHtml?: string }).__printedHtml ?? "");
    expect(html).toContain("failed to load waybill list");
    expect(html).not.toContain("(no waybills on manifest)");
  });

  test("DriverManifest refuses offline fallback on 422 validation errors and queues only on 5xx/network failure", async ({ page }) => {
    await installOpsSession(page, { role: "DRIVER" });

    let podAttempt = 0;
    await page.route("**/api/v1/**", async (route) => {
      const origin = route.request().headers().origin ?? "http://localhost:5173";
      const headers = corsHeaders(origin);
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      const pathname = new URL(route.request().url()).pathname.replace(/^\/api\/v1/, "");

      if (pathname === "/auth/me") {
        await route.fulfill({ status: 200, headers, contentType: "application/json", body: okBody({ id: "u-drv", email: "drv@flowops.test", name: "Driver", role: "DRIVER", companyId: "co-1" }) });
        return;
      }
      if (pathname === "/companies/my-company") {
        await route.fulfill({ status: 200, headers, contentType: "application/json", body: okBody({ id: "co-1", name: "Alpha Freight", currency: "ZAR", country: "ZA" }) });
        return;
      }
      if (pathname === "/billing/entitlements") {
        await route.fulfill({
          status: 200,
          headers,
          contentType: "application/json",
          body: okBody({ plan: "enterprise", effectivePlan: "enterprise", planName: "Enterprise", onTrial: false, trialEndsAt: null, trialDaysLeft: 0, features: { waybills: true, pod: true }, limits: { waybillsPerMonth: -1, drivers: -1, users: -1, branches: -1 }, usage: {} }),
        });
        return;
      }
      if (pathname === "/waybills/wb-drv-1" && route.request().method() === "GET") {
        await route.fulfill({
          status: 200,
          headers,
          contentType: "application/json",
          body: okBody({
            id: "wb-drv-1",
            trackingNumber: "FO260999",
            quantity: 1,
            recipientName: "Zanele Dlamini",
            recipientAddress: "100 Main Rd, Johannesburg",
            codAmount: 0,
            // The trip the driver is delivering on. A proof must name it.
            shipments: [{ id: "shp-drv-1", status: "IN_TRANSIT", driverId: "drv-1" }],
            currentShipmentId: "shp-drv-1",
          }),
        });
        return;
      }
      if (pathname === "/waybills/wb-drv-1/deliver" && route.request().method() === "POST") {
        podAttempt += 1;
        if (podAttempt === 1) {
          await route.fulfill({
            status: 422,
            headers,
            contentType: "application/json",
            body: JSON.stringify({ statusCode: 422, message: "Waybill status does not allow delivery yet." }),
          });
          return;
        }
        await route.fulfill({
          status: 503,
          headers,
          contentType: "application/json",
          body: JSON.stringify({ statusCode: 503, message: "Service Unavailable" }),
        });
        return;
      }
      await route.fulfill({ status: 200, headers, contentType: "application/json", body: okBody([]) });
    });

    await page.goto("/driver/manifest/wb-drv-1");
    await expect(page.getByText("FO260999")).toBeVisible();

    await page.getByText(/Item ID:/i).click();
    await page.getByRole("button", { name: /Sign for Handover/i }).click();
    await page.getByRole("button", { name: /Use Zanele Dlamini/i }).click();

    // Draw signature stroke onto canvas
    const canvas = page.locator("canvas").first();
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await page.mouse.move(box.x + 20, box.y + 20);
      await page.mouse.down();
      await page.mouse.move(box.x + 120, box.y + 60, { steps: 6 });
      await page.mouse.up();
    }

    // First submit gets 422 -> must stay on page with persistent inline alert and ZERO offline queue entries
    await page.getByRole("button", { name: /Confirm & Complete/i }).click();
    await expect(page.getByRole("alert")).toContainText("Waybill status does not allow delivery yet.");
    await expect(page).toHaveURL(/\/driver\/manifest\/wb-drv-1/);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("flowops_pod_queue") || "[]"))).toHaveLength(0);

    // Second submit gets 503 -> transient outage, retries and queues offline, then navigates to /driver/portal
    await page.getByRole("button", { name: /Confirm & Complete/i }).click();
    await expect(page).toHaveURL(/\/driver\/portal/, { timeout: 15000 });
    const queued = await page.evaluate(() => JSON.parse(localStorage.getItem("flowops_pod_queue") || "[]"));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ waybillId: "wb-drv-1", recipient: "Zanele Dlamini", shipmentId: "shp-drv-1" });
  });
});
