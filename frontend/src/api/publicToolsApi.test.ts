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
