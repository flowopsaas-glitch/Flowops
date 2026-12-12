import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import ReturnLinkControl from "./ReturnLinkControl";
import { REVOKE_REQUEST_CONFIG, REVOKE_ROLES, describeReturnLinkResult } from "../lib/returnLink";

const h = vi.hoisted(() => ({ post: vi.fn(), showToast: vi.fn() }));
vi.mock("../api/client", () => ({ api: { post: h.post } }));
vi.mock("./toast-context", () => ({ useToast: () => ({ showToast: h.showToast }) }));

const LINK = "https://app.flowop.work/returns/flw_TESTTESTTESTTESTTESTTESTTESTTESTTESTTEST";

function renderControl(over: Partial<React.ComponentProps<typeof ReturnLinkControl>> = {}) {
  return render(
    <ReturnLinkControl
      waybillId="wb-1"
      trackingNumber="FO-1"
      delivered
      canRevoke
      {...over}
    />,
  );
}

beforeEach(() => {
  h.post.mockReset();
  h.showToast.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ReturnLinkControl", () => {
  it("shows no controls for a parcel that is not delivered", () => {
    renderControl({ delivered: false });

    expect(screen.queryByRole("button", { name: "Return link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  });

  it("hides Revoke from roles the server would refuse, but keeps Return link", () => {
    renderControl({ canRevoke: false });

    expect(screen.getByRole("button", { name: "Return link" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  });

  it("reissues through the dispatch route and reports the recipient was sent to", async () => {
    h.post.mockResolvedValueOnce({ url: LINK, sent: true });
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "Return link" }));

    await waitFor(() => expect(h.showToast).toHaveBeenCalledWith("Return link sent to the recipient.", "success"));
    expect(h.post).toHaveBeenCalledWith("/dispatch/return-link/wb-1", {});
  });

  it("asks before revoking, and sends nothing when the user says no", () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));

    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("FO-1"));
    expect(h.post).not.toHaveBeenCalled();
  });

  it("revokes through the revoke route, and says the old link is dead even when no replacement went out", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    h.post.mockResolvedValueOnce({ sent: false, reason: "no-recipient-email", revoked: true });
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));

    await waitFor(() =>
      expect(h.showToast).toHaveBeenCalledWith(
        "Old link revoked. The recipient has no email address on file, so nothing was sent.",
        "error",
      ),
    );
    expect(h.post).toHaveBeenCalledWith("/dispatch/return-link/wb-1/revoke", {}, REVOKE_REQUEST_CONFIG);
  });

  it("offers a copy button only after the server has returned the link to staff", async () => {
    h.post.mockResolvedValueOnce({ url: LINK, sent: false, reason: "send-failed" });
    renderControl();

    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Return link" }));

    expect(await screen.findByRole("button", { name: "Copy link" })).toBeInTheDocument();
  });

  it("shows the link as selectable text when the clipboard refuses, so staff can copy it by hand", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    h.post.mockResolvedValueOnce({ url: LINK, sent: false, reason: "send-failed" });
    renderControl();
    fireEvent.click(screen.getByRole("button", { name: "Return link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy link" }));

    expect(await screen.findByText(LINK)).toBeInTheDocument();
    expect(h.showToast).toHaveBeenLastCalledWith(expect.stringMatching(/copy it by hand/), "error");
  });

  it("renders when delivered flips from false to true, without a hook-order error", () => {
    // Hooks sit above the early return for an undelivered parcel, so the count does not change when it flips.
    const { rerender } = renderControl({ delivered: false });
    expect(screen.queryByRole("button", { name: "Return link" })).toBeNull();
    expect(() =>
      rerender(
        <ReturnLinkControl waybillId="wb-1" trackingNumber="FO-1" delivered canRevoke />,
      ),
    ).not.toThrow();
    expect(screen.getByRole("button", { name: "Return link" })).toBeInTheDocument();
  });

  it("shows the selectable link when there is no clipboard at all", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    h.post.mockResolvedValueOnce({ url: LINK, sent: false, reason: "send-failed" });
    renderControl();
    fireEvent.click(screen.getByRole("button", { name: "Return link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy link" }));

    expect(await screen.findByText(LINK)).toBeInTheDocument();
  });

  it("shows no fallback text after a successful copy", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    h.post.mockResolvedValueOnce({ url: LINK, sent: false, reason: "send-failed" });
    renderControl();
    fireEvent.click(screen.getByRole("button", { name: "Return link" }));
    fireEvent.click(await screen.findByRole("button", { name: "Copy link" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(LINK));
    expect(screen.queryByText(LINK)).toBeNull();
  });

  it("drops the copyable link when a revoke fails, because the old link may already be dead", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    h.post.mockResolvedValueOnce({ url: LINK, sent: true });
    h.post.mockRejectedValueOnce(new Error("Connection lost."));
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "Return link" }));
    expect(await screen.findByRole("button", { name: "Copy link" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(h.showToast).toHaveBeenCalledWith("Connection lost.", "error"));
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
  });

  it("shows the server's message when the request is refused, such as a concurrent revoke", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    h.post.mockRejectedValueOnce(new Error("This return link was changed a moment ago. Try again."));
    renderControl();

    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));

    await waitFor(() =>
      expect(h.showToast).toHaveBeenCalledWith("This return link was changed a moment ago. Try again.", "error"),
    );
  });
});

describe("describeReturnLinkResult", () => {
  it("names the reason for every refusal the server can return", () => {
    const reasons = ["not-delivered", "no-delivery-time", "outside-window", "returns-not-enabled", "no-recipient-email", "send-failed"];
    for (const reason of reasons) {
      const text = describeReturnLinkResult("reissue", { sent: false, reason });
      expect(text).not.toBe("The return link was not sent.");
    }
  });

  it("falls back to a plain line for an unknown reason rather than claiming success", () => {
    expect(describeReturnLinkResult("reissue", { sent: false, reason: "new-reason" })).toBe("The return link was not sent.");
  });
});

describe("REVOKE_ROLES", () => {
  it("matches the server's revoke list exactly: DISPATCH may reissue but not revoke", () => {
    expect([...REVOKE_ROLES].sort()).toEqual(["ADMIN", "COMPANY_ADMIN", "MANAGER"]);
    expect(REVOKE_ROLES).not.toContain("DISPATCH");
  });
});
