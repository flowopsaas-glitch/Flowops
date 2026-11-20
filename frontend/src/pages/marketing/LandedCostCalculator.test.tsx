import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import LandedCostCalculator from "./LandedCostCalculator";

/**
 * Same defect class as HsCodeLookup: this page trusted the API envelope
 * (`r.results`, `result.lines`) and had no test at all, so a malformed or
 * changed response could white-screen a public page.
 */

function mockJson(body: unknown, status = 200) {
  const fn = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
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

describe("LandedCostCalculator", () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it("renders when the API omits results entirely", async () => {
    mockJson({ disclaimer: "Indicative only." });
    renderPage();

    expect(
      await screen.findByRole("heading", { name: /landed cost calculator/i }),
    ).toBeInTheDocument();
  });

  it("renders when the API returns a shape it does not recognise", async () => {
    mockJson({ results: null, lines: null, totals: null });
    renderPage();

    expect(
      await screen.findByRole("heading", { name: /landed cost calculator/i }),
    ).toBeInTheDocument();
  });

  it("renders when the service is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
    );
    renderPage("/tools/landed-cost?hs=8517.13");

    expect(
      await screen.findByRole("heading", { name: /landed cost calculator/i }),
    ).toBeInTheDocument();
  });
});
