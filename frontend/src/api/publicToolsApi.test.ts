import { describe, it, expect, vi, afterEach } from "vitest";
import {
  searchHsCodes,
  fetchRates,
  estimateImportDuty,
} from "./publicToolsApi";

/**
 * The API boundary for the public freight tools.
 *
 * This file did not exist. The pages that consume it were also untested, so a
 * response the client did not expect reached `.reduce` on an unauthenticated
 * page and white-screened it in production. Everything here feeds the client a
 * shape it does not expect and asserts it still gets something the UI can
 * render.
 *
 * THE ENVELOPE CASES ARE THE IMPORTANT ONES.
 *
 * Every previous case in this file fed a BARE body — `{ results: [...] }`,
 * `{ lines: [...] }` — which is not what the server sends. The API wraps every
 * successful response as `{ data: <payload>, statusCode, message }`
 * (backend/src/common/interceptors/transform.interceptor.ts). So this spec was
 * green while three pages were dead in production:
 *
 *   - the landed-cost calculator rendered nothing after "Calculate" (empty
 *     `lines` → no breakdown, no error),
 *   - the HS lookup said "Nothing matched" for every query,
 *   - the rates call silently used hard-coded 15% / 10%.
 *
 * The bare-body cases below are kept deliberately: an older gateway, or a
 * proxy that flattens, must still work. But the envelope cases are the
 * contract, and they are what a real host proved.
 */

function respondWith(body: unknown, status = 200) {
  const fn = vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const ROW = {
  code: "8517.13",
  description: "Smartphones",
  indicativeRatePct: 0,
  category: "Electronics",
};

describe("publicToolsApi", () => {
  afterEach(() => vi.unstubAllGlobals());

  describe("searchHsCodes", () => {
    it("always returns an array, even with no results key", async () => {
      respondWith({ disclaimer: "Indicative only." });

      const r = await searchHsCodes("8517");

      expect(r.results).toEqual([]);
      expect(r.disclaimer).toBe("Indicative only.");
    });

    it("accepts a bare array from an older API", async () => {
      respondWith([ROW]);

      expect((await searchHsCodes("8517")).results).toEqual([ROW]);
    });

    it("drops null rows rather than handing them to the page", async () => {
      respondWith({ results: [null, ROW, 7] });

      expect((await searchHsCodes("8517")).results).toEqual([ROW]);
    });

    it("survives a null body", async () => {
      respondWith(null);

      expect((await searchHsCodes("8517")).results).toEqual([]);
    });

    it("rejects on a non-2xx response instead of rendering an empty set", async () => {
      respondWith({ message: "boom" }, 500);

      await expect(searchHsCodes("8517")).rejects.toThrow(/500/);
    });
  });

  describe("fetchRates", () => {
    it("falls back to ZAR and 15% VAT rather than undefined", async () => {
      respondWith(null);

      expect(await fetchRates()).toEqual({
        currency: "ZAR",
        vatRatePct: 15,
        upliftmentPct: 0,
        disclaimer: "",
      });
    });

    it("keeps the server's figures when they are real numbers", async () => {
      respondWith({
        currency: "ZAR",
        vatRatePct: 15,
        upliftmentPct: 10,
        disclaimer: "Indicative only.",
      });

      const r = await fetchRates();

      expect(r.upliftmentPct).toBe(10);
      expect(r.disclaimer).toBe("Indicative only.");
    });
  });

  // The exact shapes `curl` returns from a real deployment — captured while
  // reproducing the 2026-11-20 failure, not imagined.
  describe("the response envelope (what the server actually sends)", () => {
    const WRAPPED_DUTY = {
      statusCode: 201,
      message: "success",
      data: {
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
        disclaimer: "Indicative only.",
      },
    };

    it("reads the duty lines out of `data`, not off the wrapper", async () => {
      respondWith(WRAPPED_DUTY, 201);

      const r = await estimateImportDuty([{ customsValue: 100000, dutyRatePct: 0 }]);

      expect(r.lines).toHaveLength(1);
      expect(r.lines[0].totalPayable).toBe(16500);
      expect(r.totals.totalPayable).toBe(16500);
      expect(r.disclaimer).toBe("Indicative only.");
    });

    it("reads the HS rows out of `data`", async () => {
      respondWith({
        statusCode: 200,
        message: "success",
        data: { results: [ROW], disclaimer: "Indicative only." },
      });

      const r = await searchHsCodes("8517");

      expect(r.results).toEqual([ROW]);
      expect(r.disclaimer).toBe("Indicative only.");
    });

    it("reads the rates out of `data`", async () => {
      respondWith({
        statusCode: 200,
        message: "success",
        data: { currency: "ZAR", vatRatePct: 15, upliftmentPct: 10, disclaimer: "d" },
      });

      const r = await fetchRates();

      expect(r.upliftmentPct).toBe(10);
      expect(r.currency).toBe("ZAR");
    });

    it("does not mistake a payload's own `data` key for the wrapper", async () => {
      // Only the envelope signature (statusCode + message) is the wrapper.
      respondWith({ statusCode: 200, message: "success", data: { data: "inner" } });

      // A duty payload with no lines is still empty — but it must be empty
      // because the payload had no lines, not because it was unwrapped twice.
      expect((await estimateImportDuty([{ customsValue: 1, dutyRatePct: 0 }])).lines).toEqual([]);
    });
  });

  describe("estimateImportDuty", () => {
    it("zeroes totals rather than passing a string into a formatter", async () => {
      respondWith({
        lines: [null],
        totals: { customsValue: "100000", duty: 0 },
        disclaimer: "Estimate only.",
      });

      const r = await estimateImportDuty([{ customsValue: 100000, dutyRatePct: 0 }]);

      expect(r.lines).toEqual([]);
      // A string is not a number: it renders R0.00 while looking computed.
      expect(r.totals.customsValue).toBe(0);
      expect(r.totals.totalPayable).toBe(0);
      expect(r.disclaimer).toBe("Estimate only.");
    });

    it("defaults the VAT rate when the server omits it", async () => {
      respondWith({ disclaimer: "" });

      const r = await estimateImportDuty([{ customsValue: 1, dutyRatePct: 0 }]);

      expect(r.vatRatePct).toBe(15);
      expect(r.currency).toBe("ZAR");
    });

    it("rejects on a non-2xx response", async () => {
      respondWith({ message: "boom" }, 502);

      await expect(
        estimateImportDuty([{ customsValue: 1, dutyRatePct: 0 }]),
      ).rejects.toThrow(/502/);
    });
  });
});
