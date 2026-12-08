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
    await waitFor(() => expect(screen.getByText("FO-REFUSED")).toBeInTheDocument());
  });
});
