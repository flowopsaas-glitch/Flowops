import { expect, test, type Page, type Response } from "@playwright/test";

/**
 * Unauthenticated browser smoke against the deployed stack.
 *
 * WHY THIS EXISTS
 *
 * `app.flowop.work/tools/hs-codes` served "Something went wrong — Cannot read
 * properties of undefined (reading 'reduce')" in production. Every check that
 * ran before it passed: the deploy verified the bundle hash, the route list and
 * /healthz, and 1,300 unit tests were green. None of them executed JavaScript
 * in a browser against the deployed bundle, so none of them could see a page
 * that throws while rendering.
 *
 * WHAT IT ASSERTS
 *
 *   - the page's own heading paints (the bundle mounts and routes),
 *   - the error boundary did NOT take over (that is the white-screen signal),
 *   - no uncaught exception reached the window,
 *   - the public tools API answered 200 to the browser,
 *   - the tools page shows rows or its own honest empty state.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *
 *   - It signs nobody in and writes nothing. `e2e-live/*.spec.ts` logs in as
 *     `admin@live-e2e.test` against data seeded by
 *     `backend/scripts/seed-fullstack-e2e.mjs`; pointed at a live host that
 *     suite either fails (no seed) or, if the seed were run, writes test
 *     waybills into real data under a known-password admin. It belongs to CI,
 *     not to a production rehearsal.
 *   - It does not replace the seeded suite: it proves the public surface renders
 *     and the API is reachable, not that tenant workflows work.
 */

// The app's own error boundary copy (frontend/src/components/ErrorBoundary.tsx).
// A page that renders this instead of its content is the production failure.
const BOUNDARY = /Something went wrong/i;

/** Navigate, and collect uncaught exceptions raised while the page settles. */
async function visit(page: Page, path: string): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`${path}: ${e.message}`));
  const res = await page.goto(path, { waitUntil: "domcontentloaded" });
  expect(res, `${path} produced no response`).not.toBeNull();
  expect(res!.status(), `${path} HTTP status`).toBeLessThan(400);
  return errors;
}

test("the marketing site renders", async ({ page }) => {
  const errors = await visit(page, "/");

  await expect(page.locator("header")).toBeVisible();
  await expect(page.getByText(BOUNDARY)).toHaveCount(0);

  expect(errors, "uncaught exceptions on /").toEqual([]);
});

test("the HS code lookup renders instead of white-screening", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`/tools/hs-codes: ${e.message}`));

  // The exact request the page makes; a non-200 here is reported as itself
  // rather than as a mystery render failure.
  const apiCall: Promise<Response> = page.waitForResponse((r) =>
    r.url().includes("/public/tools/hs-codes"),
  );

  await page.goto("/tools/hs-codes", { waitUntil: "domcontentloaded" });

  await expect(
    page.getByRole("heading", { name: /HS code lookup/i }),
  ).toBeVisible();

  const api = await apiCall;
  // The 2xx family, not a single code. NestJS answers 201 for a POST, so a
  // `toBe(200)` on the calculator's endpoint failed against a perfectly healthy
  // host — an assertion about our routing habits, not about the product.
  expect(api.ok(), `public HS-codes API status ${api.status()}`).toBe(true);

  // Rows. NOT "rows or the empty state": the reference set is static and
  // non-empty (backend/src/public-tools/hs-codes.data.ts), so "Nothing matched"
  // on the catalogue the page loads on mount is a defect wearing an honest
  // empty state's clothes.
  //
  // That is exactly how this page failed in production. The API wraps its
  // payload as { data: { results: [...] } }, the client read `body.results`,
  // and the page rendered "Nothing matched" for every query — while this
  // assertion passed, because an empty state was accepted as success.
  const rows = page.locator('a[href^="/tools/landed-cost?hs="]');
  await expect(async () => {
    const empty = await page.getByText(/Nothing matched/i).count();
    expect(
      await rows.count(),
      empty
        ? "the lookup says \"Nothing matched\" for the catalogue it loads on mount — " +
          "the API answered, but the client did not find the rows in it"
        : "the lookup rendered no rows",
    ).toBeGreaterThan(0);
  }).toPass({ timeout: 15_000 });

  await expect(page.getByText(BOUNDARY)).toHaveCount(0);
  expect(errors, "uncaught exceptions on /tools/hs-codes").toEqual([]);
});

test("the landed-cost calculator computes in the browser", async ({ page }) => {
  const errors = await visit(page, "/tools/landed-cost");

  await expect(
    page.getByRole("heading", { name: /landed cost calculator/i }),
  ).toBeVisible();

  const apiCall = page.waitForResponse((r) =>
    r.url().includes("/public/tools/import-duty"),
  );
  await page.getByRole("button", { name: /calculate duty/i }).click();

  const api = await apiCall;
  expect(api.ok(), `public import-duty API status ${api.status()}`).toBe(true);

  // The breakdown — not "the breakdown or an apology".
  //
  // This check used to accept the calculator's own error text as a pass, so it
  // reported success against a page that had never computed anything: the API
  // wraps its payload as { data: { lines: [...] } }, the client read
  // `body.lines`, `lines` was empty, and the page showed the "enter a value"
  // prompt forever. A free calculator that cannot calculate is the defect; the
  // smoke must say so.
  const breakdown = page.getByText(/Total duty \+ VAT/i);
  const alert = page.getByRole("alert");

  // Wait until the page has said *something*, so a genuine hang and an honest
  // error are reported differently instead of both arriving as a timeout.
  await expect(async () => {
    expect(
      (await breakdown.count()) + (await alert.count()),
      "the calculator said nothing at all after submitting",
    ).toBeGreaterThan(0);
  }).toPass({ timeout: 20_000 });

  if (await alert.count()) {
    const said = (await alert.first().innerText()).trim().replace(/\s+/g, " ");
    throw new Error(`the calculator rendered an error instead of figures: "${said}"`);
  }

  await expect(breakdown.first()).toBeVisible();

  await expect(page.getByText(BOUNDARY)).toHaveCount(0);
  expect(errors, "uncaught exceptions on /tools/landed-cost").toEqual([]);
});

test("the sign-in form renders", async ({ page }) => {
  const errors = await visit(page, "/login");

  await expect(page.locator("#email")).toBeVisible();
  await expect(page.locator("#password")).toBeVisible();
  // Two buttons on this page contain "Sign in" — the submit and "Sign in with
  // SSO". A loose matcher is a strict-mode violation, not a check. `exact` is
  // the same locator frontend/e2e/auth.spec.ts uses, and that suite runs green.
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page.getByText(BOUNDARY)).toHaveCount(0);

  expect(errors, "uncaught exceptions on /login").toEqual([]);
});
