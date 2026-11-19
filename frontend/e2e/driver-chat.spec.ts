import { expect, test, type Page, type Route } from "@playwright/test";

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

async function setupDriverChatMocks(page: Page) {
  const messages: Array<Record<string, unknown>> = [
    {
      id: "msg-1",
      senderType: "driver",
      message: "Arrived at Beitbridge north queue",
      deliveredAt: null,
      readAt: null,
      followUpStatus: null,
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    },
  ];
  const postedKeys: Array<{ clientMessageId?: string; journeyStageLabel?: string; message: string }> = [];

  await page.addInitScript(() => {
    localStorage.setItem("flowops.access_token", "driver-chat-e2e-token");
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
      return fulfillJson(route, { id: "u-1", email: "ops@flowops.local", name: "Ops Lead", role: "ADMIN", companyId: "c-1" });
    }
    if (pathname === "/companies/my-company") {
      return fulfillJson(route, { id: "c-1", name: "FlowOps QA", brandName: "FlowOps QA", country: "ZA", currency: "ZAR" });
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
    if (pathname === "/driver-portal/dispatch/conversations") {
      return fulfillJson(route, [
        {
          id: "drv-1",
          name: "Thabo Mokoena",
          vehicleReg: "GP 44 FT",
          status: "ON_ROUTE",
          unreadCount: 1,
          lastMessage: "Initial standby note",
          lastMessageAt: new Date(Date.now() - 120_000).toISOString(),
        },
      ]);
    }
    if (pathname === "/driver-portal/dispatch/messages/drv-1" && req.method() === "GET") {
      return fulfillJson(route, messages);
    }
    if (pathname === "/driver-portal/dispatch/delivered/drv-1" && req.method() === "POST") {
      return fulfillJson(route, { ok: true, marked: 1 });
    }
    if (pathname === "/driver-portal/dispatch/read/drv-1" && req.method() === "POST") {
      return fulfillJson(route, { ok: true, marked: 1 });
    }
    if (pathname === "/driver-portal/dispatch/messages/drv-1" && req.method() === "POST") {
      const body = req.postDataJSON() as { message: string; clientMessageId?: string; journeyStageLabel?: string };
      postedKeys.push(body);
      const created = {
        id: `msg-${messages.length + 1}`,
        senderType: "dispatch",
        message: body.message,
        clientMessageId: body.clientMessageId ?? null,
        journeyStageLabel: body.journeyStageLabel ?? null,
        deliveredAt: null,
        readAt: null,
        followUpStatus: null,
        createdAt: new Date().toISOString(),
      };
      messages.push(created);
      return fulfillJson(route, created, 201);
    }
    if (pathname === "/driver-portal/dispatch/messages/drv-1/msg-1/follow-up" && req.method() === "POST") {
      const body = req.postDataJSON() as { action: "REQUEST" | "RESOLVE" };
      messages[0].followUpStatus = body.action === "REQUEST" ? "REQUESTED" : "RESOLVED";
      return fulfillJson(route, messages[0]);
    }
    return fulfillJson(route, []);
  });

  return { postedKeys };
}

test.describe("DriverChatPage — offline queue, reconnect flush, and follow-up", () => {
  test("queues offline message with journey stage, flushes FIFO on reconnect, and persists follow-up", async ({
    page,
    context,
  }, testInfo) => {
    const { postedKeys } = await setupDriverChatMocks(page);

    await page.goto("/driver-chat");
    await page.getByText("Thabo Mokoena").click();
    await expect(page.getByText("Arrived at Beitbridge north queue")).toBeVisible();

    await context.setOffline(true);
    await expect(page.getByText(/Offline\. Your message is queued/i)).toBeVisible();

    await page.getByLabel("Journey stage").fill("border-crossing-3");
    await page.getByLabel("Message Thabo Mokoena").fill("Proceed to customs lane 2");
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(page.getByText("Proceed to customs lane 2")).toBeVisible();
    await expect(page.getByText("PENDING SYNC")).toBeVisible();
    await expect(page.getByText("Stage: border-crossing-3")).toBeVisible();

    if (testInfo.project.name === "mobile") {
      await page.getByRole("button", { name: "Drivers" }).click();
      await expect(page.getByText("1 queued")).toBeVisible();
      await page.getByText("Thabo Mokoena").click();
      await expect(page.getByText("Proceed to customs lane 2")).toBeVisible();
    } else {
      await expect(page.getByText("1 queued")).toBeVisible();
    }

    const storedOutbox = await page.evaluate(() => localStorage.getItem("flowops-chat-outbox"));
    expect(storedOutbox).toContain("Proceed to customs lane 2");

    await context.setOffline(false);

    await expect.poll(() => postedKeys.length).toBe(1);
    expect(postedKeys[0]).toMatchObject({
      message: "Proceed to customs lane 2",
      journeyStageLabel: "border-crossing-3",
    });
    expect(postedKeys[0].clientMessageId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    await expect(page.getByText("PENDING SYNC")).toHaveCount(0);

    await page.getByRole("button", { name: "Request follow-up" }).first().click();
    await expect(page.getByText("Follow-up requested")).toBeVisible();
  });
});
