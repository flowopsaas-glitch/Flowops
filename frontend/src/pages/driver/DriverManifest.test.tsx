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
        clear: () => undefined,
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
});
