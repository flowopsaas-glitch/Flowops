import type { ComponentProps } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ExceptionSlaPanel } from "./OperationsDashboard";

// The dashboard's Reattempt action must never post the one-click payload the
// server refuses. It asks for a driver and a reason first, then sends both.

vi.mock("../../api/client", () => ({
  api: {
    get: vi.fn(async (url: string) => {
      if (url === "/drivers") {
        return [
          { id: "drv-1", name: "Thabo M.", status: "AVAILABLE", isActive: true },
          { id: "drv-2", name: "Former driver", status: "OFFLINE", isActive: false },
        ];
      }
      return null;
    }),
    post: vi.fn(async () => ({})),
  },
}));

const SLA: ComponentProps<typeof ExceptionSlaPanel>["sla"] = {
  slaHours: 24,
  openCount: 1,
  breached: 0,
  withinSla: 1,
  breachRatePct: 0,
  oldestHours: 3,
  buckets: { lt4: 1, h4_12: 0, h12_24: 0, gt24: 0 },
  watch: [
    {
      id: "wb-1",
      trackingNumber: "FO-7",
      status: "FAILED_DELIVERY",
      attemptCount: 1,
      maxAttempts: 3,
      returnToSender: false,
      action: "REATTEMPT_DUE",
      ageHours: 3,
      breached: false,
    },
  ],
  byReason: {},
  note: "",
};

type AckFn = (id: string, action: string, reattempt?: { driverId: string; reason: string }) => Promise<boolean>;

function renderPanel(onAcknowledge: AckFn) {
  return render(
    <ExceptionSlaPanel
      sla={SLA}
      onView={() => {}}
      onAcknowledge={onAcknowledge}
      acknowledging={null}
    />,
  );
}

function chooseReattempt() {
  fireEvent.change(screen.getByLabelText("Action for FO-7"), { target: { value: "REATTEMPT_CONFIRMED" } });
}

describe("Operations dashboard — reattempt needs a driver and a reason", () => {
  beforeEach(() => vi.clearAllMocks());

  it("choosing Reattempt opens the form and does not post anything yet", async () => {
    const onAcknowledge = vi.fn(async () => true);
    renderPanel(onAcknowledge);

    chooseReattempt();

    expect(await screen.findByText(/Reattempt: choose the driver/i)).toBeInTheDocument();
    expect(onAcknowledge).not.toHaveBeenCalled();
  });

  it("keeps Confirm disabled until a driver is chosen and the reason is at least 10 characters", async () => {
    renderPanel(vi.fn(async () => true));
    chooseReattempt();
    const confirm = await screen.findByRole("button", { name: "Confirm reattempt" });
    expect(confirm).toBeDisabled();

    await waitFor(() => expect(screen.getByRole("option", { name: /Thabo M\./ })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Driver for the reattempt"), { target: { value: "drv-1" } });
    expect(confirm).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Reason for the reattempt"), { target: { value: "short" } });
    expect(confirm).toBeDisabled();
    expect(screen.getByText(/5 more characters needed/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Reason for the reattempt"), { target: { value: "Gate code 4411 added" } });
    expect(confirm).toBeEnabled();
  });

  it("sends the driver and the reason, then closes the form when the action succeeds", async () => {
    const onAcknowledge = vi.fn(async () => true);
    renderPanel(onAcknowledge);
    chooseReattempt();
    await waitFor(() => expect(screen.getByRole("option", { name: /Thabo M\./ })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Driver for the reattempt"), { target: { value: "drv-1" } });
    fireEvent.change(screen.getByLabelText("Reason for the reattempt"), { target: { value: "Gate code 4411 added" } });

    fireEvent.click(screen.getByRole("button", { name: "Confirm reattempt" }));

    await waitFor(() =>
      expect(onAcknowledge).toHaveBeenCalledWith("wb-1", "REATTEMPT_CONFIRMED", {
        driverId: "drv-1",
        reason: "Gate code 4411 added",
      }),
    );
    await waitFor(() => expect(screen.queryByText(/Reattempt: choose the driver/i)).not.toBeInTheDocument());
  });

  it("keeps the form open when the server refuses, so the operator can correct it", async () => {
    renderPanel(vi.fn(async () => false));
    chooseReattempt();
    await waitFor(() => expect(screen.getByRole("option", { name: /Thabo M\./ })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Driver for the reattempt"), { target: { value: "drv-1" } });
    fireEvent.change(screen.getByLabelText("Reason for the reattempt"), { target: { value: "Gate code 4411 added" } });

    fireEvent.click(screen.getByRole("button", { name: "Confirm reattempt" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm reattempt" })).toBeEnabled());
    expect(screen.getByText(/Reattempt: choose the driver/i)).toBeInTheDocument();
  });

  it("does not offer drivers the tenant has deactivated", async () => {
    renderPanel(vi.fn(async () => true));
    chooseReattempt();
    await waitFor(() => expect(screen.getByRole("option", { name: /Thabo M\./ })).toBeInTheDocument());
    expect(screen.queryByRole("option", { name: /Former driver/ })).not.toBeInTheDocument();
  });
});
