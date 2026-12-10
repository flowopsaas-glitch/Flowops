import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import DeliveryAction from "./DeliveryAction";

// A driver can reach this screen (it is behind the same permission as the driver home),
// and the server refuses a driver's delivery without the time the proof was captured.
// This screen must send that time with the signature.

const { post, get } = vi.hoisted(() => ({
  post: vi.fn(async (_url: string, _body: FormData) => ({ data: { ok: true } })),
  get: vi.fn(async (_url: string) => ({ data: { status: "IN_TRANSIT", shipments: [{ id: "shp-live", status: "IN_TRANSIT" }] } })),
}));
vi.mock("../../api/client", () => ({ api: { post, get } }));
vi.mock("../../components/toast-context", () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock("../../components/Delivery/SignaturePad", () => ({
  default: ({ onSave }: { onSave: (sig: string) => void }) => (
    <button type="button" onClick={() => onSave("data:image/png;base64,AAAA")}>Sign</button>
  ),
}));

describe("DeliveryAction sends the time the proof was captured", () => {
  beforeEach(() => { post.mockClear(); get.mockClear(); });

  it("adds capturedAt to the delivery form, at the time of signing", async () => {
    const before = Date.now();
    render(<DeliveryAction waybillId="wb-9" waybillNumber="FO-9" onSuccess={() => {}} />);
    // The trip is read when the screen opens, and named in the delivery.
    await waitFor(() => expect(get).toHaveBeenCalledWith("/waybills/wb-9"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Thabo" } });
    // The signature is taken only once the trip is known.
    fireEvent.click(await screen.findByRole("button", { name: "Sign" }));

    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    const fd = post.mock.calls[0][1] as FormData;
    const capturedAt = fd.get("capturedAt");
    expect(typeof capturedAt).toBe("string");
    const t = new Date(String(capturedAt)).getTime();
    expect(t).toBeGreaterThanOrEqual(before - 1000);
    expect(t).toBeLessThanOrEqual(Date.now() + 1000);
    expect(fd.get("shipmentId")).toBe("shp-live");
  });

  it("does not offer the signature while the trip is unknown, and offers it again after a retry", async () => {
    get.mockRejectedValueOnce(new Error("network down"));
    render(<DeliveryAction waybillId="wb-9" waybillNumber="FO-9" onSuccess={() => {}} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("We couldn't load this trip");
    expect(screen.queryByRole("button", { name: "Sign" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Thabo" } });
    fireEvent.click(await screen.findByRole("button", { name: "Sign" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect((post.mock.calls[0][1] as FormData).get("shipmentId")).toBe("shp-live");
  });

  it("never sends a delivery without the trip when the lookup failed", async () => {
    get.mockRejectedValueOnce(new Error("network down"));
    render(<DeliveryAction waybillId="wb-9" waybillNumber="FO-9" onSuccess={() => {}} />);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign" })).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it("does not offer the signature for a parcel with no live trip, and sends no trip", async () => {
    get.mockResolvedValueOnce({ data: { status: "OUT_FOR_DELIVERY", shipments: [{ id: "shp-old", status: "FAILED" }] } });
    render(<DeliveryAction waybillId="wb-9" waybillNumber="FO-9" onSuccess={() => {}} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("has no live trip");
    expect(screen.queryByRole("button", { name: "Sign" })).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it("does not offer the signature for a parcel that is not with a driver, and says which transition comes first", async () => {
    get.mockResolvedValueOnce({ data: { status: "COLLECTED", shipments: [] } });
    render(<DeliveryAction waybillId="wb-9" waybillNumber="FO-9" onSuccess={() => {}} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("Move it to OUT_FOR_DELIVERY first");
    expect(screen.queryByRole("button", { name: "Sign" })).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it("does not offer the signature for a delivered parcel, because its proof cannot be replaced", async () => {
    get.mockResolvedValueOnce({ data: { status: "DELIVERED", shipments: [] } });
    render(<DeliveryAction waybillId="wb-9" waybillNumber="FO-9" onSuccess={() => {}} />);

    expect(await screen.findByRole("alert")).toHaveTextContent("cannot be replaced");
    expect(screen.queryByRole("button", { name: "Sign" })).not.toBeInTheDocument();
  });
});
