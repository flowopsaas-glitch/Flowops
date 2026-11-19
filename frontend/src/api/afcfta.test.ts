import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  createAfcftaCompliance,
  getAfcftaOverview,
  listAfcftaCompliance,
  listPowerOutages,
  logPowerOutage,
  resolvePowerOutage,
  verifyAfcftaCompliance,
} from "./afcfta";

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPatch = vi.fn();

vi.mock("./client", () => ({
  get: (...args: unknown[]) => mockGet(...args),
  post: (...args: unknown[]) => mockPost(...args),
  patch: (...args: unknown[]) => mockPatch(...args),
}));

describe("afcfta API client unwrapping", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("unwraps TransformInterceptor envelopes across overview, compliance, and outage calls", async () => {
    const overviewPayload = {
      kpis: { totalRecords: 1 },
      resilience: { mode: "NORMAL" },
      records: [{ id: "rec-1", recordNumber: "AFC-2026-0001" }],
      outages: [],
    };
    mockGet.mockResolvedValueOnce({ data: overviewPayload, statusCode: 200, message: "success" });
    await expect(getAfcftaOverview()).resolves.toEqual(overviewPayload);

    mockGet.mockResolvedValueOnce({ data: [{ id: "rec-1" }], statusCode: 200, message: "success" });
    await expect(listAfcftaCompliance("PENDING")).resolves.toEqual([{ id: "rec-1" }]);

    mockPost.mockResolvedValueOnce({ data: { id: "rec-2" }, statusCode: 201, message: "success" });
    await expect(
      createAfcftaCompliance({
        originCountry: "ZA",
        destinationCountry: "KE",
        documentUrl: "https://cdn.flowops.africa/c.pdf",
      }),
    ).resolves.toEqual({ id: "rec-2" });

    mockPatch.mockResolvedValueOnce({ data: { id: "rec-2", status: "VERIFIED" }, statusCode: 200, message: "success" });
    await expect(
      verifyAfcftaCompliance("rec-2", { decision: "VERIFY" }),
    ).resolves.toEqual({ id: "rec-2", status: "VERIFIED" });

    mockGet.mockResolvedValueOnce([{ id: "out-0" }]);
    await expect(listPowerOutages(true)).resolves.toEqual([{ id: "out-0" }]);

    mockPost.mockResolvedValueOnce({ data: { id: "out-1" }, statusCode: 201, message: "success" });
    await expect(logPowerOutage({ siteName: "Beitbridge" })).resolves.toEqual({ id: "out-1" });

    mockPatch.mockResolvedValueOnce({ data: { id: "out-1", status: "RESOLVED" }, statusCode: 200, message: "success" });
    await expect(resolvePowerOutage("out-1", { status: "RESOLVED" })).resolves.toEqual({
      id: "out-1",
      status: "RESOLVED",
    });
  });
});
