import { describe, it, expect, vi, afterEach, beforeAll } from "vitest";
import { getOwnerTenantCommercialList } from "./ownerCommercial";

/**
 * The owner commercial console's fetch boundary.
 *
 * `ownerFetch` returns `T`, and `getOwnerTenantCommercialList` declares
 * `Promise<OwnerCommercialSummary[]>`. It was returning the API's wrapper
 * `{ data, statusCode, message }`, so the declared array was really an object —
 * a lie `as T` hid from the compiler. Every panel that maps over the result
 * would have failed on the first row.
 *
 * The owner console is not in today's release gate, which is exactly why it is
 * worth pinning here: nobody is watching it in the browser.
 */

function respondWith(body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) })),
  );
}

const SUMMARY = {
  tenantId: "42",
  tenantName: "Kalahari Freight",
  commercialStatus: "AT_RISK",
  commercialStatusReason: "late payment",
  statusChangedAt: "2026-11-01T00:00:00.000Z",
  subscriptionOverride: { featureOverrides: null, priceOverrideZar: null },
  subscriptionOverrideSummary: null,
  counts: { notes: 1, quotes: 2, invoices: 3 },
  latestCommercialNote: null,
};

describe("getOwnerTenantCommercialList", () => {
  afterEach(() => vi.unstubAllGlobals());

  // `ownerFetch` requires an owner token in the canonical session slot
  // (frontend/src/lib/session.ts).
  beforeAll(() => {
    window.localStorage.setItem("flowops.access_token", "test-token");
    window.localStorage.setItem("flowops.loginMode", "owner");
    window.localStorage.setItem("flowops.login_mode", "owner");
  });

  it("returns the array, not the envelope that contains it", async () => {
    respondWith({ data: [SUMMARY], statusCode: 200, message: "success" });

    const rows = await getOwnerTenantCommercialList();

    expect(Array.isArray(rows)).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0].tenantName).toBe("Kalahari Freight");
    expect(rows[0].commercialStatus).toBe("AT_RISK");
  });

  it("tolerates a bare array from a server that stops wrapping", async () => {
    respondWith([SUMMARY]);

    const rows = await getOwnerTenantCommercialList();

    expect(rows).toHaveLength(1);
    expect(rows[0].tenantId).toBe("42");
  });
});
