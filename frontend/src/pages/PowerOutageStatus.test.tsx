import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import PowerOutageStatus from "./PowerOutageStatus";
import { __resetForTest } from "../services/afcftaResilienceQueue";

const mockShowToast = vi.fn();
const mockGetOverview = vi.fn();
const mockLogOutage = vi.fn();
const mockResolveOutage = vi.fn();
const socketHandlers = new Map<string, (payload: unknown) => void>();

vi.mock("../contexts/auth-context", () => ({
  useAuth: () => ({
    user: { id: "u-1", email: "dispatch@flowops.africa", role: "DISPATCH", companyId: "comp-1" },
  }),
}));

vi.mock("../components/toast-context", () => ({
  useToast: () => ({ showToast: mockShowToast }),
}));

vi.mock("../hooks/useSocket", () => ({
  useSocket: () => ({
    isConnected: true,
    socket: {
      on: (event: string, fn: (payload: unknown) => void) => socketHandlers.set(event, fn),
      off: (event: string) => socketHandlers.delete(event),
    },
  }),
}));

vi.mock("../api/afcfta", () => ({
  getAfcftaOverview: (...args: unknown[]) => mockGetOverview(...args),
  logPowerOutage: (...args: unknown[]) => mockLogOutage(...args),
  resolvePowerOutage: (...args: unknown[]) => mockResolveOutage(...args),
}));

const sampleOverview = {
  kpis: {
    totalRecords: 0,
    verifiedCount: 0,
    pendingCount: 0,
    rejectedCount: 0,
    preferentialCorridorsCount: 0,
    estimatedDutySavingsTotal: 0,
    quotaUsed: 0,
    quotaLimit: 250,
    quotaRemaining: 250,
    activeOutagesCount: 1,
    criticalOutagesCount: 1,
  },
  resilience: {
    mode: "OFFLINE_CONTINUITY" as const,
    offlineFallbackRecommended: true,
    criticalOutages: 1,
  },
  records: [],
  outages: [
    {
      id: "out-1",
      companyId: "comp-1",
      eventCode: "PWR-2026-0001",
      siteName: "Beitbridge Clearing Gate",
      borderPostCode: "ZA-ZW-BEITBRIDGE",
      regionCountry: "ZA",
      utilityStage: "Stage 6 Eskom",
      severity: "CRITICAL" as const,
      status: "ACTIVE" as const,
      backupPowerMode: "GENERATOR",
      offlineQueueFallback: true,
      affectedSystemsJson: ["WEIGHBRIDGE", "GATE_SCANNER"],
      startTime: "2026-11-23T08:00:00.000Z",
      createdAt: "2026-11-23T08:00:00.000Z",
      updatedAt: "2026-11-23T08:00:00.000Z",
    },
  ],
};

describe("PowerOutageStatus page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    socketHandlers.clear();
    window.localStorage.clear();
    __resetForTest();
    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
    mockGetOverview.mockResolvedValue(sampleOverview);
  });

  it("displays active posture, listens for live Socket.IO broadcasts, and resolves outages", async () => {
    mockResolveOutage.mockResolvedValueOnce({ ...sampleOverview.outages[0], status: "RESOLVED" });

    render(
      <MemoryRouter>
        <PowerOutageStatus />
      </MemoryRouter>,
    );

    expect(await screen.findByText("PWR-2026-0001")).toBeInTheDocument();
    expect(screen.getByText(/Current Resilience Posture: OFFLINE_CONTINUITY/)).toBeInTheDocument();

    // Same class of race as TrackingPage.test.tsx: the Socket.IO subscription
    // is registered in an effect, so the handler map is not guaranteed to be
    // populated the instant the first record is on screen.
    await waitFor(() => expect(socketHandlers.get("afcfta-power-outage")).toBeDefined());
    const handler = socketHandlers.get("afcfta-power-outage");
    await act(async () => {
      handler?.({
        type: "LOGGED",
        event: {
          eventCode: "PWR-2026-0002",
          siteName: "City Deep Rail Hub",
          severity: "CRITICAL",
          status: "ACTIVE",
        },
      });
    });

    expect(
      await screen.findByText(/Live Broadcast: LOGGED · PWR-2026-0002 at City Deep Rail Hub/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Grid Restored/i }));
    await waitFor(() => {
      expect(mockResolveOutage).toHaveBeenCalledWith(
        "out-1",
        expect.objectContaining({ status: "RESOLVED", backupPowerMode: "GRID_RESTORED" }),
      );
    });
  });

  it("logs a new power disruption directly via API", async () => {
    mockLogOutage.mockResolvedValueOnce({ eventCode: "PWR-2026-0003" });

    render(
      <MemoryRouter>
        <PowerOutageStatus />
      </MemoryRouter>,
    );
    await screen.findByText("PWR-2026-0001");

    const siteInput = screen.getByPlaceholderText("Beitbridge North Clearing Yard");
    fireEvent.change(siteInput, { target: { value: "Kasumbalesa South Yard" } });
    fireEvent.click(screen.getByRole("button", { name: /Log & Broadcast Power Outage/i }));

    await waitFor(() => {
      expect(mockLogOutage).toHaveBeenCalledWith(
        expect.objectContaining({ siteName: "Kasumbalesa South Yard", severity: "MODERATE" }),
      );
    });
  });
});
