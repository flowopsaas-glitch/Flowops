import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within, fireEvent } from "@testing-library/react";
import Integrations from "./Integrations";

/**
 * The webhook pause/resume control on the Integrations page.
 *
 * THE PAGE HAD NO TESTS AT ALL before this — every webhook behaviour was only
 * ever exercised at the service layer, so a broken button (a wrong verb, a
 * swallowed error, an unreverted optimistic update) would have shipped green.
 *
 * What is worth pinning here, and why:
 *   1. Pause must PATCH `active: false` — not DELETE. Before the soft-delete
 *      change, delete-and-recreate was the only off-switch, and it discarded the
 *      delivery history and rotated the signing secret.
 *   2. A failed PATCH must revert the optimistic flip. Otherwise the UI reports
 *      "paused" while the backend is still delivering — the worst of both.
 *   3. A double-click must not race two flips for the same row.
 */

const mockGet = vi.fn();
const mockPost = vi.fn();
const mockPatch = vi.fn();
const mockDelete = vi.fn();

vi.mock("../../api/client", () => ({
  api: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
}));

const hook = (over: Record<string, unknown> = {}) => ({
  id: "ep-1",
  url: "https://example.com/hook",
  events: ["waybill.status_changed"],
  active: true,
  createdAt: new Date().toISOString(),
  ...over,
});

/** The page unwraps `{ data: … }`; `unwrapList` tolerates both shapes. */
const list = (rows: unknown[]) => ({ data: rows });

beforeEach(() => {
  mockGet.mockReset();
  mockPost.mockReset();
  mockPatch.mockReset();
  mockDelete.mockReset();
  mockGet.mockImplementation((url: string) => {
    if (url === "/integrations/webhooks") return Promise.resolve(list([hook()]));
    if (url === "/integrations/webhooks/deliveries") return Promise.resolve(list([]));
    return Promise.resolve(list([]));
  });
});

async function renderOnWebhooksTab() {
  render(<Integrations />);
  // The webhooks tab is not the default, and "Webhooks" also appears in the
  // page copy — so target the tab button by role and exact name rather than by
  // text, or the query matches several nodes.
  fireEvent.click(await screen.findByRole("button", { name: "Webhooks" }));
  await screen.findByText("https://example.com/hook");
}

describe("webhook pause / resume", () => {
  it("pauses with PATCH, never DELETE, so history and the secret survive", async () => {
    mockPatch.mockResolvedValue({ data: {} });
    await renderOnWebhooksTab();

    const pause = await screen.findByLabelText("Pause delivery");
    fireEvent.click(pause);

    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledWith("/integrations/webhooks/ep-1", { active: false });
    // DELETE is what used to destroy the delivery history.
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it("shows the paused state and offers resume after a successful pause", async () => {
    mockPatch.mockResolvedValue({ data: {} });
    await renderOnWebhooksTab();

    fireEvent.click(await screen.findByLabelText("Pause delivery"));

    // The label is the user-visible proof the flip stuck.
    expect(await screen.findByText(/Paused —/)).toBeTruthy();
    expect(await screen.findByLabelText("Resume delivery")).toBeTruthy();
  });

  it("reverts the optimistic flip when the server refuses", async () => {
    mockPatch.mockRejectedValue(new Error("Webhook endpoint not found"));
    await renderOnWebhooksTab();

    fireEvent.click(await screen.findByLabelText("Pause delivery"));

    // The message reaches the user...
    expect(await screen.findByText("Webhook endpoint not found")).toBeTruthy();
    // ...and the switch goes back, because the backend is still delivering.
    expect(await screen.findByLabelText("Pause delivery")).toBeTruthy();
    expect(screen.queryByText(/Paused —/)).toBeNull();
  });

  it("ignores a second click while the first request is still in flight", async () => {
    // Two racing PATCHes for one row both flip `active`, and the row settles
    // into whichever response arrived last — a coin flip the tenant cannot see.
    let resolveFirst: (v: unknown) => void = () => {};
    mockPatch.mockImplementation(
      () => new Promise((resolve) => { resolveFirst = resolve; }),
    );
    await renderOnWebhooksTab();

    const pause = await screen.findByLabelText("Pause delivery");
    fireEvent.click(pause);
    // Second click while pending: must be a no-op, and the control disabled.
    fireEvent.click(pause);
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));

    resolveFirst({ data: {} });
    await waitFor(() => expect(screen.getByLabelText("Resume delivery")).toBeTruthy());
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });
});

describe("webhook delete", () => {
  it("keeps the delivery log and refreshes it, because the history is kept", async () => {
    mockDelete.mockResolvedValue({ data: { deleted: true } });
    await renderOnWebhooksTab();
    mockGet.mockClear();

    fireEvent.click(await screen.findByLabelText("Remove endpoint"));

    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith("/integrations/webhooks/ep-1"));
    // Reloading the log is the visible promise that history survived.
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith("/integrations/webhooks/deliveries"),
    );
  });

  it("surfaces a failed delete instead of rejecting into nowhere", async () => {
    // Previously a floating promise: the row stayed, nothing was said, and the
    // click looked like it had worked.
    mockDelete.mockRejectedValue(new Error("Webhook endpoint not found"));
    await renderOnWebhooksTab();

    fireEvent.click(await screen.findByLabelText("Remove endpoint"));

    expect(await screen.findByText("Webhook endpoint not found")).toBeTruthy();
  });
});
