import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import LandedCostCalculator from "./LandedCostCalculator";

/**
 * Regression cover for the public landed-cost calculator.
 *
 * Same API boundary as HsCodeLookup (`r.results`, `result.lines`), same
 * absence of tests: the page could be fed any envelope and nothing in the
 * 1,300-test suite would notice. HsCodeLookup white-screened on exactly that
 * (the `results.reduce` production crash); this page's equivalent inputs are
 * `lines` and the `?hs=` lookup, so both are exercised here through the real
 * render path rather than by asserting a heading that paints before any
 * response arrives.
 */

const ROW = {
  code: "8517.13",
  description: "Smartphones",
  indicativeRatePct: 0,
  category: "Electronics",
};

const DUTY = {
  currency: "ZAR",
  vatRatePct: 15,
  upliftmentPct: 10,
  lines: [
    {
      customsValue: 100000,
      dutyRatePct: 0,
      duty: 0,
      atv: 110000,
      vat: 16500,
      totalPayable: 16500,
    },
  ],
  totals: {
    customsValue: 100000,
    duty: 0,
    atv: 110000,
    vat: 16500,
    totalPayable: 16500,
  },
  disclaimer: "Estimate only. Confirm the code and rate with a clearing agent.",
};

type Route = { status?: number; body: unknown };

/** Route the two public calls by URL — the page makes both on one render. */
function stubApi(routes: { hs?: Route; duty?: Route }) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const route = url.includes("/import-duty") ? routes.duty : routes.hs;
    if (!route) throw new Error(`unexpected fetch: ${url}`);
    const status = route.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => route.body,
    } as Response;
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function renderPage(entry = "/tools/landed-cost") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <LandedCostCalculator />
    </MemoryRouter>,
  );
}

const clickCalculate = () =>
  fireEvent.click(screen.getByRole("button", { name: /calculate duty/i }));

describe("LandedCostCalculator", () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it("carries a code from ?hs= into a rendered estimate", async () => {
    stubApi({
      hs: { body: { results: [ROW], disclaimer: "Indicative only." } },
      duty: { body: DUTY },
    });
    renderPage("/tools/landed-cost?hs=8517.13");

    // Resolved from the reference set, not taken from the query string.
    expect(await screen.findByText(/8517\.13 — Smartphones/)).toBeInTheDocument();

    clickCalculate();

    // Only present once the duty response has been applied.
    expect(await screen.findByText(DUTY.disclaimer)).toBeInTheDocument();
    expect(screen.getByText("Total duty + VAT")).toBeInTheDocument();
  });

  it("says so when the API answers 2xx with no figures", async () => {
    stubApi({
      hs: { body: { results: [ROW], disclaimer: "" } },
      // A partial payload: disclaimer only, no lines, no totals.
      duty: { body: { disclaimer: "No breakdown available." } },
    });
    renderPage("/tools/landed-cost?hs=8517.13");

    await screen.findByText(/8517\.13 — Smartphones/);
    clickCalculate();

    // This used to assert the "enter a value" prompt — i.e. it pinned SILENCE
    // as correct. On the real site the envelope was never unwrapped, `lines`
    // was always empty, and the page showed that prompt forever after a click:
    // no figures, no error, nothing to act on. The assertion now demands the
    // page explain itself.
    expect(
      await screen.findByText(/returned no figures for those inputs/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Enter a value and press calculate/i)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("renders a breakdown when the API answers inside its envelope", async () => {
    // The shape the server actually sends (backend's global
    // TransformInterceptor). The page must reach "Total duty + VAT" from it —
    // that is the live failure this test exists for.
    stubApi({
      hs: {
        body: { statusCode: 200, message: "success", data: { results: [ROW], disclaimer: "" } },
      },
      duty: { status: 201, body: { statusCode: 201, message: "success", data: DUTY } },
    });
    renderPage("/tools/landed-cost?hs=8517.13");

    await screen.findByText(/8517\.13 — Smartphones/);
    clickCalculate();

    expect(await screen.findByText("Total duty + VAT")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("survives an HS envelope with no results while resolving ?hs=", async () => {
    stubApi({
      // The production failure shape: 200, no `results` key.
      hs: { body: { disclaimer: "Indicative only." } },
      duty: { body: DUTY },
    });
    renderPage("/tools/landed-cost?hs=8517.13");

    const fetchMock = vi.mocked(globalThis.fetch);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    // Nothing was picked from an envelope that carried nothing.
    expect(screen.queryByText(/Smartphones/)).not.toBeInTheDocument();

    clickCalculate();

    // The page is still a working calculator afterwards.
    expect(await screen.findByText(DUTY.disclaimer)).toBeInTheDocument();
  });

  it("shows an error, not a crash, when the service is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
    );
    renderPage("/tools/landed-cost?hs=8517.13");

    clickCalculate();

    expect(
      await screen.findByText(/Could not reach the calculator service/i),
    ).toBeInTheDocument();
  });
});
