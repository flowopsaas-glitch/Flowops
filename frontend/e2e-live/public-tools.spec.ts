import { expect, test } from "@playwright/test";

/**
 * The public freight tools, in a real browser, against the real API.
 *
 * WHY THIS EXISTS
 *
 * `app.flowop.work/tools/landed-cost` and `/tools/hs-codes` were both dead in
 * production on 2026-11-20 and every automated check was green:
 *
 *   - the API wraps every response as `{ data: <payload>, statusCode, message }`
 *     (backend/src/common/interceptors/transform.interceptor.ts, installed
 *     globally in main.ts),
 *   - `frontend/src/api/publicToolsApi.ts` uses plain `fetch` (public endpoints
 *     must never attach a bearer token) and read the payload off the wrapper,
 *   - so `lines` and `results` were always `undefined`: the calculator showed
 *     nothing after "Calculate", and the lookup said "Nothing matched" for its
 *     own catalogue.
 *
 * Three things hid it: the client's unit tests fed themselves bare bodies, the
 * page tests mocked the client, and the deploy check only asserted a 2xx. Each
 * half was tested against an imagined version of the other.
 *
 * This spec crosses the boundary for real — browser → HTTP → Nest controller →
 * global interceptor — and asserts what a prospect sees. It needs no account
 * and no seed, so it is safe to run here and in CI.
 */
test.describe("public freight tools (unauthenticated)", () => {
  test("the HS-code lookup lists the catalogue it loads on mount", async ({ page }) => {
    await page.goto("/tools/hs-codes");

    await expect(page.getByRole("heading", { name: /HS code lookup/i })).toBeVisible();

    // The reference set is static and non-empty, so "Nothing matched" here is
    // a defect wearing an empty state's clothes — not an empty catalogue.
    await expect(page.getByText(/Nothing matched/i)).toHaveCount(0);
    await expect(page.locator('a[href^="/tools/landed-cost?hs="]').first()).toBeVisible({
      timeout: 15_000,
    });

    await expect(page.getByText(/Something went wrong/i)).toHaveCount(0);
  });

  test("the landed-cost calculator computes real figures", async ({ page }) => {
    await page.goto("/tools/landed-cost");

    await expect(
      page.getByRole("heading", { name: /landed cost calculator/i }),
    ).toBeVisible();

    // Both defaults are already in the form: R100 000 customs value, 0% duty.
    const dutyCall = page.waitForResponse((r) =>
      r.url().includes("/public/tools/import-duty"),
    );
    await page.getByRole("button", { name: /calculate duty/i }).click();

    const res = await dutyCall;
    // 201: it is a POST. The 2xx family, not one member of it.
    expect(res.status(), "public import-duty API status").toBeLessThan(300);

    // The breakdown, not an apology and not silence. If the page reports a
    // problem, fail with its own words so the cause is in the log.
    const alert = page.getByRole("alert");
    await expect(async () => {
      expect(
        (await page.getByText(/Total duty \+ VAT/i).count()) +
          (await alert.count()),
        "the calculator said nothing at all after submitting",
      ).toBeGreaterThan(0);
    }).toPass({ timeout: 20_000 });

    if (await alert.count()) {
      throw new Error(
        `the calculator rendered an error instead of figures: "${(await alert
          .first()
          .innerText()).trim()}"`,
      );
    }

    // R100 000 at 0% duty: ATV = R110 000 (10% upliftment), VAT = R16 500.
    // Tolerant of the en-ZA separators (space or comma, any of them).
    await expect(page.getByText(/R\s*16[\s,.]*500/).first()).toBeVisible();
    // EXACT, not `/Added Tax Value/i`: that phrase is also in the page's own
    // intro copy ("using the same Added Tax Value basis SARS applies"), so the
    // loose matcher resolves to two elements and strict mode fails — the same
    // mistake as `/sign in/i` matching two buttons. Caught by the Full-Stack
    // Live E2E job on the first run of this spec.
    await expect(page.getByText("Added Tax Value (ATV)")).toBeVisible();
    await expect(page.getByText(/Something went wrong/i)).toHaveCount(0);
  });
});
