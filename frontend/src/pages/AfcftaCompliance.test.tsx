import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import AfcftaCompliance from "./AfcftaCompliance";
import { __resetForTest } from "../services/afcftaResilienceQueue";

const mockShowToast = vi.fn();
const mockGetOverview = vi.fn();
const mockCreateCompliance = vi.fn();
const mockVerifyCompliance = vi.fn();
const mockSocketOn = vi.fn();
const mockSocketOff = vi.fn();

vi.mock("../contexts/auth-context", () => ({
  useAuth: () => ({
    user: { id: "u-1", email: "mgr@flowops.africa", role: "MANAGER", companyId: "comp-1" },
  }),
}));

vi.mock("../components/toast-context", () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));

vi.mock("../hooks/useSocket", () => ({
  useSocket: () => ({
    isConnected: true,
    socket: { on: mockSocketOn, off: mockSocketOff },
  }),
}));

vi.mock("../api/afcfta", () => ({
  getAfcftaOverview: (...args: unknown[]) => mockGetOverview(...args),
  createAfcftaCompliance: (...args: unknown[]) => mockCreateCompliance(...args),
  verifyAfcftaCompliance: (...args: unknown[]) => mockVerifyCompliance(...args),
}));

const sampleOverview = {
  kpis: {
    totalRecords: 1,
    verifiedCount: 0,
    pendingCount: 1,
    rejectedCount: 0,
    preferentialCorridorsCount: 1,
    estimatedDutySavingsTotal: 0,
    quotaUsed: 1,
    quotaLimit: 250,
    quotaRemaining: 249,
    activeOutagesCount: 1,
    criticalOutagesCount: 1,
  },
  resilience: {
    mode: "OFFLINE_CONTINUITY" as const,
    offlineFallbackRecommended: true,
    criticalOutages: 1,
  },
  records: [
    {
      id: "rec-1",
      companyId: "comp-1",
      recordNumber: "AFC-2026-0001",
      documentKind: "CERTIFICATE_OF_ORIGIN" as const,
      originRegime: "AFCFTA_PREFERENTIAL" as const,
      status: "PENDING" as const,
      originCountry: "ZA",
      destinationCountry: "KE",
      corridorCode: "NS-BEITBRIDGE-NAIROBI",
      hsCode: "870421",
      certificateRef: null,
      documentUrl: "https://cdn.flowops.africa/afc/coo-001.pdf",
      ruleOfOriginMet: true,
      valueAddedPct: 58,
      estimatedDutySaving: 42000,
      currency: "ZAR",
      createdAt: "2026-11-23T08:00:00.000Z",
      updatedAt: "2026-11-23T08:00:00.000Z",
    },
  ],
  outages: [],
};

describe("AfcftaCompliance page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    __resetForTest();
    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
    mockGetOverview.mockResolvedValue(sampleOverview);
  });

  it("renders KPIs, pending compliance proof, and signatory verify action", async () => {
    mockVerifyCompliance.mockResolvedValueOnce({ ...sampleOverview.records[0], status: "VERIFIED" });

    render(
      <MemoryRouter>
        <AfcftaCompliance />
      </MemoryRouter>,
    );

    expect(await screen.findByText("AFC-2026-0001")).toBeInTheDocument();
    expect(screen.getByText(/Grid Resilience: OFFLINE_CONTINUITY/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Verify$/i }));
    await waitFor(() => {
      expect(mockVerifyCompliance).toHaveBeenCalledWith("rec-1", {
        decision: "VERIFY",
        rejectionReason: undefined,
      });
    });
  });

  it("stages compliance submission offline during outage and flushes when connectivity returns", async () => {
    mockCreateCompliance.mockResolvedValueOnce({ id: "rec-2" });

    render(
      <MemoryRouter>
        <AfcftaCompliance />
      </MemoryRouter>,
    );
    await screen.findByText("AFC-2026-0001");

    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false });
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });

    const urlInput = screen.getByPlaceholderText("https://cdn.flowops.africa/afcfta/coo-001.pdf");
    fireEvent.change(urlInput, { target: { value: "https://cdn.flowops.africa/afcfta/offline-1.pdf" } });
    fireEvent.click(screen.getByRole("button", { name: /Stage Offline Compliance Draft/i }));

    expect(await screen.findByText(/1 offline AfCFTA submission\(s\) waiting/i)).toBeInTheDocument();
    expect(mockCreateCompliance).not.toHaveBeenCalled();

    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });

    await waitFor(() => {
      expect(mockCreateCompliance).toHaveBeenCalledWith(
        expect.objectContaining({
          documentUrl: "https://cdn.flowops.africa/afcfta/offline-1.pdf",
          originCountry: "ZA",
          destinationCountry: "KE",
        }),
      );
    });
  });
});
