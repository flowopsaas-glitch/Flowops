import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import TrackingPage from "./TrackingPage";

vi.mock("react-leaflet", () => ({
  MapContainer: ({ children }: { children?: React.ReactNode }) => <div data-testid="tracking-map">{children}</div>,
  Marker: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Polyline: () => null,
  Popup: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  TileLayer: () => null,
}));
vi.mock("leaflet/dist/leaflet.css", () => ({}));
vi.mock("leaflet", () => ({ default: { divIcon: () => ({}) } }));

const trackingRecord = {
  trackingNumber: "FO-12345",
  status: "IN_TRANSIT",
  statusLabel: "In transit",
  delivered: false,
  recipientName: "A. Customer",
  driver: { name: "Driver One", vehicleReg: "ABC 123 GP" },
  current: { lat: -26.2, lng: 28.04 },
  destination: { lat: 0, lng: 0 },
  remainingKm: 0,
  etaMinutes: 0,
  estimatedDelivery: null,
  deliveredAt: null,
  branding: { brandName: "Parcel Co", logoUrl: null, primaryColor: "#10b981" },
  updatedAt: "2026-10-17T10:00:00.000Z",
};

const okResponse = (record: unknown) => ({
  ok: true,
  json: async () => ({ data: record, statusCode: 200, message: "" }),
});

function renderTracking() {
  return render(
    <MemoryRouter initialEntries={["/track/FO-12345"]}>
      <Routes>
        <Route path="/track/:trackingNumber" element={<TrackingPage />} />
        <Route path="/" element={<div>Home</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("TrackingPage", () => {
  it("renders a validated snapshot, supports zero coordinates, and displays zero-minute ETA", async () => {
    fetchMock.mockResolvedValueOnce(okResponse(trackingRecord));
    renderTracking();

    expect(await screen.findByText("FO-12345")).toBeInTheDocument();
    expect(screen.getByText("Parcel Co")).toBeInTheDocument();
    expect(screen.getByText("Arriving now")).toBeInTheDocument();
    expect(screen.getByText(/0\.0 km away/)).toBeInTheDocument();
    expect(screen.getByTestId("tracking-map")).toBeInTheDocument();
    expect(screen.getByText(/Tracking checked/)).toBeInTheDocument();
  });

  it("discloses when the ETA is a straight-line fallback estimate", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ ...trackingRecord, etaMinutes: 42, etaSource: "haversine" }));
    renderTracking();

    expect(await screen.findByText("FO-12345")).toBeInTheDocument();
    expect(screen.getByText(/straight-line distance/)).toBeInTheDocument();
  });

  it("labels a road-route ETA as an estimate that can change", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ ...trackingRecord, etaMinutes: 42, etaSource: "osrm" }));
    renderTracking();

    expect(await screen.findByText("FO-12345")).toBeInTheDocument();
    expect(screen.getByText(/current road route/)).toBeInTheDocument();
  });

  it("keeps the last successful record visible and labels it stale when auto-refresh fails", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ ...trackingRecord, etaMinutes: null, remainingKm: null }));
    let refresh: (() => void) | undefined;
    // Capture ONLY the component's 60s auto-refresh timer; every other interval
    // must reach the real implementation. testing-library's `waitFor` polls
    // through `setInterval` (every 50ms), so stubbing all intervals silently
    // turns that polling off and leaves `waitFor` re-checking only when the DOM
    // changes. Registering the refresh timer changes no DOM, so whenever the
    // refresh effect ran after `waitFor`'s first check (React flushes passive
    // effects in a later task, which a loaded CI runner can delay), nothing
    // re-checked and the wait timed out with "expected undefined to be defined".
    const realSetInterval = globalThis.setInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      if (delay === 60000 && typeof handler === "function") {
        refresh = handler as () => void;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }
      return Reflect.apply(realSetInterval, globalThis, [handler, delay, ...args]);
    }) as typeof setInterval);

    renderTracking();
    expect(await screen.findByText("FO-12345")).toBeInTheDocument();
    // The refresh effect depends on `data`, so it may register after the commit
    // that rendered the record. This wait can absorb that delay only because the
    // polling timer is left alone above.
    await waitFor(() => expect(refresh).toBeDefined());

    fetchMock.mockRejectedValueOnce(new Error("Network Error"));
    await act(async () => {
      refresh?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Showing the last successfully loaded snapshot");
    });
    expect(screen.getByText("FO-12345")).toBeInTheDocument();
    expect(screen.getByText(/Last successful response/)).toBeInTheDocument();

    fetchMock.mockResolvedValueOnce(okResponse(trackingRecord));
    fireEvent.click(screen.getByRole("button", { name: "Retry tracking" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByText("FO-12345")).toBeInTheDocument();
  });

  it("never links to the rating page from the public tracking view, even when delivered", async () => {
    // The rating link is sent to the customer on delivery. A tracking number alone must not reveal it.
    fetchMock.mockResolvedValueOnce(okResponse({
      ...trackingRecord,
      status: "DELIVERED",
      statusLabel: "Delivered",
      delivered: true,
      deliveredAt: "2026-10-17T09:00:00.000Z",
    }));
    const { container } = renderTracking();

    expect(await screen.findByText(/Use the rating link we sent you/)).toBeInTheDocument();
    expect(container.querySelector('a[href*="/rate/"]')).toBeNull();
    expect(screen.queryByText(/Rate your delivery/)).toBeNull();
  });

  it("shows the date a return can be started until, and no link", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({
      ...trackingRecord,
      status: "DELIVERED",
      statusLabel: "Delivered",
      delivered: true,
      deliveredAt: "2026-10-17T09:00:00.000Z",
      returns: { availableUntil: "2026-11-16T21:59:59.999Z" },
    }));
    const { container } = renderTracking();

    expect(await screen.findByText(/You can start a return until/)).toBeInTheDocument();
    expect(screen.getByText(/Use the return link in the delivery email/)).toBeInTheDocument();
    // The return link is a capability. A tracking number alone must not reveal it.
    expect(container.querySelector('a[href*="/returns/"]')).toBeNull();
    expect(container.textContent).not.toMatch(/flw_|\/returns\//);
  });

  it("shows no return line when the window is closed, the tenant has no returns, or the parcel is not delivered", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({
      ...trackingRecord,
      status: "DELIVERED",
      statusLabel: "Delivered",
      delivered: true,
      deliveredAt: "2026-10-17T09:00:00.000Z",
      returns: { availableUntil: null },
    }));
    renderTracking();

    expect(await screen.findByText(/Use the rating link we sent you/)).toBeInTheDocument();
    expect(screen.queryByText(/You can start a return until/)).toBeNull();
  });

  it("does not render a map when neither location contains valid coordinates", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({
      ...trackingRecord,
      current: { lat: 91, lng: 28 },
      destination: { lat: -26.2, lng: Number.NaN },
      etaMinutes: null,
      remainingKm: null,
    }));
    renderTracking();

    expect(await screen.findByText("FO-12345")).toBeInTheDocument();
    expect(screen.queryByTestId("tracking-map")).not.toBeInTheDocument();
    expect(screen.getByText(/Map unavailable — this tracking record has no valid current or destination coordinates/)).toBeInTheDocument();
  });

  it("rejects malformed tracking responses rather than rendering fabricated details", async () => {
    fetchMock.mockResolvedValueOnce(okResponse({ trackingNumber: "FO-12345" }));
    renderTracking();

    expect(await screen.findByRole("alert")).toHaveTextContent("incomplete record");
    expect(screen.queryByText("FO-12345")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry tracking" })).toBeInTheDocument();
  });
});
