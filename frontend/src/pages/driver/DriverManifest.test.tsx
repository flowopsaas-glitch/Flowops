import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const h = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  showToast: vi.fn(),
  navigate: vi.fn(),
  sigEmpty: false,
}));

vi.mock("../../api/client", () => ({ api: { get: h.get, post: h.post } }));
vi.mock("../../components/toast-context", () => ({ useToast: () => ({ showToast: h.showToast }) }));
vi.mock("../../components/BarcodeScanner", () => ({ default: () => null }));
vi.mock("../../components/LanguageSwitcher", () => ({ default: () => null }));
vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => h.navigate };
});
vi.mock("react-signature-canvas", async () => {
  const React = await import("react");
  return {
    default: React.forwardRef((_props: unknown, ref: React.Ref<unknown>) => {
      React.useImperativeHandle(ref, () => ({
        isEmpty: () => h.sigEmpty,
        clear: () => { h.sigEmpty = true; },
        getCanvas: () => ({
          width: 0,
          height: 0,
          getContext: () => null,
          toDataURL: () => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        }),
      }));
      return React.createElement("canvas", { "data-testid": "sig-canvas" });
    }),
  };
});

import DriverManifest from "./DriverManifest";
import { getPodQueue } from "../../lib/offlinePod";

function renderManifest(id = "wb-1") {
  return render(
    <MemoryRouter initialEntries={[`/driver/manifest/${id}`]}>
      <Routes>
        <Route path="/driver/manifest/:id" element={<DriverManifest />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  h.sigEmpty = false;
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  h.get.mockResolvedValue({
    data: {
      id: "wb-1",
      trackingNumber: "FO260001",
      quantity: 1,
      recipientName: "Zanele Dlamini",
      recipientAddress: "100 Main Rd, Johannesburg",
      codAmount: 0,
      shipments: [{ id: "shp-live", status: "IN_TRANSIT", driverId: "drv-1" }],
      currentShipmentId: "shp-live",
    },
  });
  h.post.mockReset();
  h.showToast.mockReset();
  h.navigate.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("DriverManifest POD submission", () => {
  it("surfaces 422 validation rejections inline instead of queueing to offlinePod", async () => {
    h.post.mockRejectedValueOnce({
      response: { status: 422, data: { message: "Waybill status does not allow delivery yet." } },
    });

    renderManifest("wb-1");
    await screen.findByText("FO260001");

    // Confirm parcel audit -> open signature overlay
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));

    // Use quick-fill recipient and submit
    fireEvent.click(screen.getByRole("button", { name: /Use Zanele Dlamini/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    await waitFor(() =>
      expect(h.showToast).toHaveBeenCalledWith("Waybill status does not allow delivery yet.", "error"),
    );
    expect(screen.getByRole("alert").textContent).toContain("Waybill status does not allow delivery yet.");
    expect(getPodQueue()).toHaveLength(0);
    expect(h.navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId("sig-canvas")).toBeTruthy();
  });

  it("requires recipient name before calling API or queueing offline", async () => {
    renderManifest("wb-1");
    await screen.findByText("FO260001");

    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    expect(h.showToast).toHaveBeenCalledWith("Enter who received the parcel.", "error");
    expect(screen.getByRole("alert").textContent).toContain("Enter who received the parcel.");
    expect(h.post).not.toHaveBeenCalled();
    expect(getPodQueue()).toHaveLength(0);
  });

  it("queues POD offline when transport drops (no HTTP status) and navigates to portal", async () => {
    h.post.mockRejectedValueOnce(new Error("Network Error"));

    renderManifest("wb-1");
    await screen.findByText("FO260001");

    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    await waitFor(() => expect(getPodQueue()).toHaveLength(1));
    expect(getPodQueue()[0]).toMatchObject({
      waybillId: "wb-1",
      waybillNumber: "FO260001",
      recipient: "Zanele Dlamini",
    });
    expect(h.navigate).toHaveBeenCalledWith("/driver/portal");
  });

  it("a proof the device cannot save is kept on screen, not reported as saved, and the retry sends the same capture", async () => {
    h.post.mockRejectedValueOnce(new Error("Network Error")).mockRejectedValueOnce(new Error("Network Error"));
    const realSetItem = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (key === "flowops_pod_queue") throw new DOMException("quota", "QuotaExceededError");
      realSetItem(key, value);
    });

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    try {
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("could not be saved"));
      expect(h.navigate).not.toHaveBeenCalled();
      expect(getPodQueue()).toHaveLength(0);
    } finally {
      setItem.mockRestore();
    }

    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));
    await waitFor(() => expect(getPodQueue()).toHaveLength(1));
    expect(h.post).toHaveBeenCalledTimes(2);
    const first = h.post.mock.calls[0][1] as FormData;
    const second = h.post.mock.calls[1][1] as FormData;
    expect(second.get("capturedAt")).toBe(first.get("capturedAt"));
    expect(second.get("signatureBase64")).toBe(first.get("signatureBase64"));
    expect(h.navigate).toHaveBeenCalledWith("/driver/portal");
  });

  it("offline, a proof the device cannot save stays on screen and is not reported as saved", async () => {
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    const realSetItem = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation((key: string, value: string) => {
      if (key === "flowops_pod_queue") throw new DOMException("quota", "QuotaExceededError");
      realSetItem(key, value);
    });

    try {
      renderManifest("wb-1");
      await screen.findByText("FO260001");
      fireEvent.click(screen.getByText(/Item ID:/i));
      fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
      fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
      fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("could not be saved"));
      expect(h.navigate).not.toHaveBeenCalled();
      expect(h.post).not.toHaveBeenCalled();
      expect(getPodQueue()).toHaveLength(0);
    } finally {
      setItem.mockRestore();
    }
  });

  it("sends the trip the proof was captured on, with the capture time", async () => {
    h.post.mockRejectedValueOnce({ response: { status: 409, data: { message: "moved" } } });

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
    const fd = h.post.mock.calls[0][1] as FormData;
    expect(fd.get("shipmentId")).toBe("shp-live");
    expect(typeof fd.get("capturedAt")).toBe("string");
  });

  it("a custody conflict (409) is shown, and the proof is kept on the device marked as refused, not sent", async () => {
    h.post.mockRejectedValueOnce({ response: { status: 409, data: { message: "This parcel moved to a new trip." } } });

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("This parcel moved to a new trip."));
    // Kept on this device as refused evidence, once. It is not sent again and it is not reported as saved.
    const kept = getPodQueue();
    expect(kept).toHaveLength(1);
    expect(kept[0].refusal).toMatchObject({ status: 409, error: "This parcel moved to a new trip." });
    expect(screen.getByRole("alert").textContent).toContain("was not sent");
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it("a transient failure queues the proof with the trip and the time it was taken", async () => {
    h.post.mockRejectedValueOnce(new Error("Network Error"));

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    await waitFor(() => expect(getPodQueue()).toHaveLength(1));
    expect(getPodQueue()[0]).toMatchObject({ shipmentId: "shp-live" });
    expect(typeof getPodQueue()[0].capturedAt).toBe("string");
  });

  it("the proof names the trip the server says holds the parcel, not the first live row in the list", async () => {
    // Two live-looking rows. The list order is not the holder rule; the server's answer is.
    h.get.mockResolvedValueOnce({
      data: {
        id: "wb-1", trackingNumber: "FO260001", recipientName: "Zanele Dlamini",
        shipments: [
          { id: "shp-stale", status: "PENDING", driverId: "drv-1" },
          { id: "shp-current", status: "IN_TRANSIT", driverId: "drv-1" },
        ],
        currentShipmentId: "shp-current",
      },
    });

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
    const fd = h.post.mock.calls[0][1] as FormData;
    expect(fd.get("shipmentId")).toBe("shp-current");
  });

  it("a parcel with no live trip sends nothing, and says to reload", async () => {
    h.get.mockResolvedValueOnce({
      data: { id: "wb-1", trackingNumber: "FO260001", recipientName: "Zanele Dlamini", shipments: [{ id: "shp-old", status: "DELIVERED" }], currentShipmentId: null },
    });

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("no live trip"));
    expect(h.post).not.toHaveBeenCalled();
    expect(getPodQueue()).toHaveLength(0);
  });

  it("a retry after a refusal sends the same signature, time and trip", async () => {
    h.post
      .mockRejectedValueOnce({ response: { status: 422, data: { message: "Not yet." } } })
      .mockResolvedValueOnce({ data: { ok: true } });

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(2));

    const first = h.post.mock.calls[0][1] as FormData;
    const second = h.post.mock.calls[1][1] as FormData;
    expect(second.get("capturedAt")).toBe(first.get("capturedAt"));
    expect(second.get("signatureBase64")).toBe(first.get("signatureBase64"));
    expect(second.get("shipmentId")).toBe("shp-live");
  });

  it("the real ApiError shape (status on the error) also ends the capture on a custody conflict", async () => {
    // client.ts rejects with ApiError, which carries `status` directly, not `response.status`.
    h.post.mockRejectedValueOnce(Object.assign(new Error("This parcel moved to a new trip."), { status: 409 }));

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
    // The conflict must be shown and the submit finished before the driver tries again: while the
    // submit is in flight the button reads "Syncing", so an earlier click would find nothing to press.
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This parcel moved to a new trip."));
    await waitFor(() => expect(screen.getByRole("button", { name: /Confirm & Complete/i })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Sign"));
    expect(h.post).toHaveBeenCalledTimes(1);
  });

  it("after a custody conflict the driver must sign again before a new capture is sent", async () => {
    h.post.mockRejectedValueOnce({ response: { status: 409, data: { message: "This parcel moved to a new trip." } } });

    renderManifest("wb-1");
    await screen.findByText("FO260001");
    fireEvent.click(screen.getByText(/Item ID:/i));
    fireEvent.click(screen.getByRole("button", { name: /Sign for Handover/i }));
    fireEvent.change(screen.getByLabelText("Received by"), { target: { value: "Zanele Dlamini" } });
    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));
    await waitFor(() => expect(h.post).toHaveBeenCalledTimes(1));
    // The conflict must be shown and the submit finished before the driver tries again: while the
    // submit is in flight the button reads "Syncing", so an earlier click would find nothing to press.
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This parcel moved to a new trip."));
    await waitFor(() => expect(screen.getByRole("button", { name: /Confirm & Complete/i })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: /Confirm & Complete/i }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Sign"));
    expect(h.post).toHaveBeenCalledTimes(1);
  });
});
