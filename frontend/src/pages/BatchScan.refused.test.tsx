import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import BatchScan from "./BatchScan";

// A parcel the server refuses (no driver holds it) must say so with its reason.
// It must not read as "Already in status", and the rest of the batch still shows.

vi.mock("../components/BarcodeQrScanner", () => ({ default: () => null }));
vi.mock("../api/client", () => ({
  api: {
    post: vi.fn(async () => ({
      results: [
        {
          trackingNumber: "FO-REFUSED",
          result: "refused",
          id: "wb-1",
          reason: "Assign a driver to this waybill before it goes back out for delivery.",
        },
        { trackingNumber: "FO-OK", result: "updated", id: "wb-2" },
      ],
      updated: 1,
      notFound: 0,
      unchanged: 0,
      refused: 1,
    })),
    get: vi.fn(async () => null),
  },
}));

describe("Batch Scan — refused and changed parcels are not reported as already in status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("shows the refusal with its reason, and still shows the other parcel as updated", async () => {
    render(<BatchScan />);

    fireEvent.change(screen.getByLabelText(/Manual Entry/i), { target: { value: "FO-REFUSED\nFO-OK" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Queue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Process All" }));

    expect(await screen.findByText(/Not sent: Assign a driver to this waybill/)).toBeInTheDocument();
    expect(screen.getByText("Status updated")).toBeInTheDocument();
    expect(screen.queryByText("Already in status")).not.toBeInTheDocument();
    // The refused parcel is shown in the results, and also stays in the queue for a retry.
    await waitFor(() => expect(screen.getAllByText("FO-REFUSED").length).toBeGreaterThanOrEqual(1));
  });

  it("keeps a refused parcel queued, so it can be scanned again once the cause is fixed", async () => {
    render(<BatchScan />);

    fireEvent.change(screen.getByLabelText(/Manual Entry/i), { target: { value: "FO-REFUSED\nFO-OK" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Queue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Process All" }));

    expect(await screen.findByText(/Not sent: Assign a driver to this waybill/)).toBeInTheDocument();
    // FO-OK was done and leaves the queue. FO-REFUSED stays queued for a retry.
    expect(screen.getByText("1 waybill queued")).toBeInTheDocument();
  });

  it("keeps a parcel scanned while the batch is in flight, and removes only the parcels that were sent and done", async () => {
    const { api } = await import("../api/client");
    let resolvePost: (value: unknown) => void = () => {};
    (api.post as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise((resolve) => { resolvePost = resolve; }),
    );
    render(<BatchScan />);

    fireEvent.change(screen.getByLabelText(/Manual Entry/i), { target: { value: "FO-OK" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Queue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Process All" }));

    // The operator scans another parcel while the request is still pending.
    fireEvent.change(screen.getByLabelText(/Manual Entry/i), { target: { value: "FO-NEW" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Queue" }));

    resolvePost({
      results: [{ trackingNumber: "FO-OK", result: "updated", id: "wb-2" }],
      updated: 1, notFound: 0, unchanged: 0, refused: 0,
    });

    await waitFor(() => expect(screen.getByText("1 waybill queued")).toBeInTheDocument());
    // FO-OK is in the results, and no longer in the queue. FO-NEW is still queued.
    expect(screen.getByText("FO-NEW")).toBeInTheDocument();
  });

  it("does not put back a refused parcel the operator removed while the batch was in flight", async () => {
    const { api } = await import("../api/client");
    let resolvePost: (value: unknown) => void = () => {};
    (api.post as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise((resolve) => { resolvePost = resolve; }),
    );
    render(<BatchScan />);

    fireEvent.change(screen.getByLabelText(/Manual Entry/i), { target: { value: "FO-REFUSED\nFO-OK" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Queue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Process All" }));

    // The operator removes the parcel the server is about to refuse, while the request is pending.
    const chip = screen.getAllByText("FO-REFUSED").find((el) => el.closest("span")?.querySelector("button"));
    fireEvent.click(chip!.closest("span")!.querySelector("button")!);
    // FO-OK is still queued until the response arrives; FO-REFUSED is gone.
    expect(screen.getByText("1 waybill queued")).toBeInTheDocument();

    resolvePost({
      results: [
        { trackingNumber: "FO-REFUSED", result: "refused", id: "wb-1", reason: "Assign a driver to this waybill before it goes back out for delivery." },
        { trackingNumber: "FO-OK", result: "updated", id: "wb-2" },
      ],
      updated: 1, notFound: 0, unchanged: 0, refused: 1,
    });

    expect(await screen.findByText(/Not sent: Assign a driver to this waybill/)).toBeInTheDocument();
    // Removed means removed: the queue stays empty rather than re-adding FO-REFUSED. The queue
    // panel only renders when something is queued, so no "queued" text may appear.
    expect(screen.queryByText(/queued/)).not.toBeInTheDocument();
  });

  it("keeps a parcel removed and scanned again while the batch is in flight, when the response reports the earlier scan", async () => {
    const { api } = await import("../api/client");
    let resolvePost: (value: unknown) => void = () => {};
    (api.post as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () => new Promise((resolve) => { resolvePost = resolve; }),
    );
    render(<BatchScan />);

    fireEvent.change(screen.getByLabelText(/Manual Entry/i), { target: { value: "FO-OK" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Queue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Process All" }));

    // The operator removes the sent parcel, then scans the same tracking number again.
    const chip = screen.getAllByText("FO-OK").find((el) => el.closest("span")?.querySelector("button"));
    fireEvent.click(chip!.closest("span")!.querySelector("button")!);
    fireEvent.change(screen.getByLabelText(/Manual Entry/i), { target: { value: "FO-OK" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to Queue" }));
    expect(screen.getByText("1 waybill queued")).toBeInTheDocument();

    resolvePost({
      results: [{ trackingNumber: "FO-OK", result: "updated", id: "wb-2" }],
      updated: 1, notFound: 0, unchanged: 0, refused: 0,
    });

    // The new scan is still queued: the response was for the earlier scan only.
    await waitFor(() => expect(screen.getByText("1 waybill queued")).toBeInTheDocument());
    const queuedChips = screen.getAllByText("FO-OK").filter((el) => el.closest("span")?.querySelector("button"));
    expect(queuedChips).toHaveLength(1);
  });
});
