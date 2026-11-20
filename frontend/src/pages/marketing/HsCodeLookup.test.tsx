import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import HsCodeLookup from "./HsCodeLookup";

/**
 * The public HS lookup crashed in production with
 * "Cannot read properties of undefined (reading 'reduce')".
 *
 * The page rendered `results.reduce(...)` and the API replied without a
 * `results` key, so an unauthenticated marketing page white-screened for a
 * prospect who had no way to tell a bug from an empty catalogue.
 *
 * These tests exist because nothing covered this page at all — CI was green
 * while the page was broken for anyone who visited it.
 *
 * Every case here waits for something that only exists *after* the response
 * has been applied. The heading renders on the first paint, before the fetch
 * settles, so asserting on it proves nothing about the crash and is exactly
 * the kind of race that failed on CI while passing on a laptop.
 */

const ROW = {
  code: "8517.13",
  description: "Smartphones",
  indicativeRatePct: 0,
  category: "Electronics",
};

function mockFetchOnce(body: unknown, status = 200) {
  const fn = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function renderPage() {
  return render(
    <MemoryRouter>
      <HsCodeLookup />
    </MemoryRouter>,
  );
}

describe("HsCodeLookup", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders results from the documented envelope", async () => {
    mockFetchOnce({ results: [ROW], disclaimer: "Indicative only." });
    renderPage();

    expect(await screen.findByText("8517.13")).toBeInTheDocument();
    expect(await screen.findByText("Indicative only.")).toBeInTheDocument();
  });

  it("survives a response with no results key instead of white-screening", async () => {
    // The exact production failure: 200, JSON, but no `results`.
    mockFetchOnce({ disclaimer: "Indicative only." });
    renderPage();

    // The disclaimer is only set once the response has been applied, so
    // finding it means the page got all the way through the response that
    // used to throw.
    expect(await screen.findByText("Indicative only.")).toBeInTheDocument();
    // The page must still be a page.
    expect(
      screen.getByRole("heading", { name: /HS code lookup/i }),
    ).toBeInTheDocument();
    // And an empty catalogue must say so rather than showing nothing.
    expect(await screen.findByText(/Nothing matched/)).toBeInTheDocument();
  });

  it("survives a response where results is not an array", async () => {
    mockFetchOnce({ results: { unexpected: "shape" }, disclaimer: "" });
    renderPage();

    expect(await screen.findByText(/Nothing matched/)).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: /HS code lookup/i }),
    ).toBeInTheDocument();
  });

  it("drops unusable rows instead of throwing on them", async () => {
    // `{"results":[null]}` is not an array problem — it is an element problem,
    // and `null.category` throws in the same place `undefined.reduce` did.
    mockFetchOnce({ results: [null, ROW], disclaimer: "Indicative only." });
    renderPage();

    expect(await screen.findByText("8517.13")).toBeInTheDocument();
    expect(await screen.findByText("Indicative only.")).toBeInTheDocument();
  });

  it("accepts a bare array from an older API", async () => {
    mockFetchOnce([ROW]);
    renderPage();

    expect(await screen.findByText("8517.13")).toBeInTheDocument();
  });

  it("shows an error, not a crash, when the service is unreachable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("Failed to fetch")),
    );
    renderPage();

    expect(
      await screen.findByText(/Could not reach the lookup service/i),
    ).toBeInTheDocument();
  });

  it("shows an error, not a crash, on a non-2xx response", async () => {
    mockFetchOnce({ message: "boom" }, 500);
    renderPage();

    expect(
      await screen.findByText(/Could not reach the lookup service/i),
    ).toBeInTheDocument();
  });
});
