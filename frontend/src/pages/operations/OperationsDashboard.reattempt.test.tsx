import type { ComponentProps } from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ExceptionSlaPanel } from "./OperationsDashboard";
import { recordExceptionAction } from "./exceptionAction";

// The dashboard's Reattempt action must never post the one-click payload the
// server refuses. It asks for a driver and a reason first, then sends both.

vi.mock("../../api/client", () => ({
  api: {
    get: vi.fn(async (url: string) => {
      // The server answers with active drivers only, as id and name.
      if (url === "/drivers/assignable") {
        return [{ id: "drv-1", name: "Thabo M." }];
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

type AckFn = (id: string, action: string, reattempt?: { driverId: string; reason: string; expectedAttemptCount: number }) => Promise<boolean>;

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
        expectedAttemptCount: 1,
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

  it("lists the drivers from the narrow endpoint, so a warehouse user who can act on the exception is not refused", async () => {
    const { api } = await import("../../api/client");
    renderPanel(vi.fn(async () => true));
    chooseReattempt();
    await waitFor(() => expect(screen.getByRole("option", { name: /Thabo M\./ })).toBeInTheDocument());
    expect(api.get).toHaveBeenCalledWith("/drivers/assignable");
    expect(api.get).not.toHaveBeenCalledWith("/drivers");
  });
});

describe("Operations dashboard — the action selector does not stick on Review", () => {
  beforeEach(() => vi.clearAllMocks());

  it("after Escalate, the selector shows a neutral placeholder and Review can still be chosen", async () => {
    const onAcknowledge = vi.fn(async () => true);
    renderPanel(onAcknowledge);
    const select = screen.getByLabelText("Action for FO-7") as HTMLSelectElement;

    fireEvent.change(select, { target: { value: "ESCALATION_STARTED" } });
    await waitFor(() => expect(onAcknowledge).toHaveBeenCalledWith("wb-1", "ESCALATION_STARTED"));
    // Not "REVIEWED": that value would make a later choice of Review a no-op.
    expect(select.value).toBe("");

    fireEvent.change(select, { target: { value: "REVIEWED" } });
    await waitFor(() => expect(onAcknowledge).toHaveBeenCalledWith("wb-1", "REVIEWED"));
    expect(onAcknowledge).toHaveBeenCalledTimes(2);
  });
});

describe("Operations dashboard — a recorded action is never reported as refused", () => {
  it("a failed queue refresh after the POST succeeded still resolves true, and says the action was recorded", async () => {
    const post = vi.fn(async () => ({}));
    const get = vi.fn(async () => { throw new Error("network down"); });
    const setSla = vi.fn();
    const setError = vi.fn();

    const ok = await recordExceptionAction("wb-1", "REATTEMPT_CONFIRMED", { driverId: "drv-1", reason: "Gate code 4411 added", expectedAttemptCount: 1 }, { post, get, setSla, setError });

    expect(ok).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect(setSla).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith(expect.stringMatching(/Action recorded/));
  });

  it("a retry that succeeds clears the earlier refusal, so the corrected form does not keep showing it", async () => {
    const post = vi.fn()
      .mockRejectedValueOnce(new Error("Choose the driver who will take the parcel back out"))
      .mockResolvedValueOnce({});
    const get = vi.fn(async () => ({}));
    const messages: string[] = [];
    const setError = vi.fn((m: string) => { messages.push(m); });

    await recordExceptionAction("wb-1", "REATTEMPT_CONFIRMED", undefined, { post, get, setSla: vi.fn(), setError });
    const ok = await recordExceptionAction("wb-1", "REATTEMPT_CONFIRMED", { driverId: "drv-2", reason: "Gate code 4411 added", expectedAttemptCount: 1 }, { post, get, setSla: vi.fn(), setError });

    expect(ok).toBe(true);
    expect(messages).toEqual(["", "Choose the driver who will take the parcel back out", ""]);
  });

  it("a refused POST resolves false and does not refresh", async () => {
    const post = vi.fn(async () => { throw new Error("Choose the driver who will take the parcel back out"); });
    const get = vi.fn(async () => ({}));
    const setError = vi.fn();

    const ok = await recordExceptionAction("wb-1", "REATTEMPT_CONFIRMED", undefined, { post, get, setSla: vi.fn(), setError });

    expect(ok).toBe(false);
    expect(get).not.toHaveBeenCalled();
    expect(setError).toHaveBeenCalledWith("Choose the driver who will take the parcel back out");
  });
});

describe("Operations dashboard — closing a reattempt form closes only its own", () => {
  it("a success for one row does not close the form the operator opened on another row meanwhile", async () => {
    const slaTwo = {
      ...SLA,
      openCount: 2,
      watch: [
        ...SLA.watch,
        { ...SLA.watch[0], id: "wb-2", trackingNumber: "FO-8" },
      ],
    };
    let resolveFirst: (value: boolean) => void = () => {};
    const onAcknowledge = vi.fn(() => new Promise<boolean>((resolve) => { resolveFirst = resolve; }));
    render(<ExceptionSlaPanel sla={slaTwo} onView={() => {}} onAcknowledge={onAcknowledge} acknowledging={null} />);

    chooseReattempt();
    await waitFor(() => expect(screen.getByRole("option", { name: /Thabo M\./ })).toBeInTheDocument());
    fireEvent.change(screen.getByLabelText("Driver for the reattempt"), { target: { value: "drv-1" } });
    fireEvent.change(screen.getByLabelText("Reason for the reattempt"), { target: { value: "Gate code 4411 added" } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm reattempt" }));

    // While the first action is in flight, the operator opens the form for FO-8.
    fireEvent.change(screen.getByLabelText("Action for FO-8"), { target: { value: "REATTEMPT_CONFIRMED" } });
    expect(await screen.findByText(/Reattempt: choose the driver/i)).toBeInTheDocument();

    resolveFirst(true);
    await waitFor(() => expect(onAcknowledge).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByText(/Reattempt: choose the driver/i)).toBeInTheDocument();
  });
});

describe("Operations dashboard — the reattempt draft is for the failure the operator opened", () => {
  beforeEach(() => vi.clearAllMocks());

  type Sla = ComponentProps<typeof ExceptionSlaPanel>["sla"];
  const slaWith = (attemptCount: number, ageHours = 3): Sla => ({
    ...SLA,
    watch: [{ ...SLA.watch[0], attemptCount, ageHours }],
  });

  function fillDraft() {
    chooseReattempt();
    return waitFor(() => expect(screen.getByRole("option", { name: /Thabo M\./ })).toBeInTheDocument()).then(() => {
      fireEvent.change(screen.getByLabelText("Driver for the reattempt"), { target: { value: "drv-1" } });
      fireEvent.change(screen.getByLabelText("Reason for the reattempt"), { target: { value: "Gate code 4411 added" } });
    });
  }

  it("a later failure on the same parcel, recorded before Confirm, discards the draft and sends nothing", async () => {
    const onAcknowledge = vi.fn(async () => true);
    const { rerender } = render(
      <ExceptionSlaPanel sla={slaWith(1)} onView={() => {}} onAcknowledge={onAcknowledge} acknowledging={null} />,
    );
    await fillDraft();

    // The queue refreshes: the parcel failed again after the form was opened.
    rerender(<ExceptionSlaPanel sla={slaWith(2)} onView={() => {}} onAcknowledge={onAcknowledge} acknowledging={null} />);

    await waitFor(() => expect(screen.queryByText(/Reattempt: choose the driver/i)).not.toBeInTheDocument());
    expect(screen.getByRole("status")).toHaveTextContent(/draft was discarded/i);
    expect(onAcknowledge).not.toHaveBeenCalled();
  });

  it("a refresh that leaves the failure unchanged keeps the draft, and confirms the failure the operator opened", async () => {
    const onAcknowledge = vi.fn(async () => true);
    const { rerender } = render(
      <ExceptionSlaPanel sla={slaWith(1)} onView={() => {}} onAcknowledge={onAcknowledge} acknowledging={null} />,
    );
    await fillDraft();

    rerender(<ExceptionSlaPanel sla={slaWith(1, 4)} onView={() => {}} onAcknowledge={onAcknowledge} acknowledging={null} />);
    expect(screen.getByText(/Reattempt: choose the driver/i)).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Confirm reattempt" }));

    await waitFor(() =>
      expect(onAcknowledge).toHaveBeenCalledWith("wb-1", "REATTEMPT_CONFIRMED", {
        driverId: "drv-1",
        reason: "Gate code 4411 added",
        expectedAttemptCount: 1,
      }),
    );
  });
});
