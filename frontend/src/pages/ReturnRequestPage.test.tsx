import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { ApiError } from "../api/client";
import ReturnRequestPage from "./ReturnRequestPage";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));

vi.mock("../api/client", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, default: api, api };
});

const TOKEN = "flw-ret-token-0001";

const deliveredContext = {
  trackingNumber: "FO-98765",
  item: { description: "Kettle", weight: 1.2 },
  deliveredAt: "2026-11-01T10:00:00.000Z",
  company: { name: "Parcel Co", logo: null, color: "#10b981", phone: "011 000 0000" },
  existingReturn: null,
  canReturn: true,
};

function renderPage(token: string = TOKEN) {
  return render(
    <MemoryRouter initialEntries={[`/returns/${token}`]}>
      <Routes>
        <Route path="/returns/:returnToken" element={<ReturnRequestPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function fillValid() {
  fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "DAMAGED" } });
  fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: "  082 000 0000 " } });
}

beforeEach(() => {
  api.get.mockReset();
  api.post.mockReset();
});

describe("ReturnRequestPage", () => {
  it("shows the parcel and the form, and reads only the return-token endpoint", async () => {
    api.get.mockResolvedValueOnce({ data: deliveredContext });
    renderPage();

    expect(await screen.findByText("FO-98765")).toBeInTheDocument();
    expect(screen.getByText("Kettle")).toBeInTheDocument();
    expect(screen.getByRole("form", { name: "Return request" })).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith(`/returns-portal/return/${TOKEN}`);
  });

  it("says the link is not valid when the token is refused, and shows no form", async () => {
    api.get.mockRejectedValueOnce(new ApiError("Order not found", 404));
    renderPage("flw-unknown");

    expect(await screen.findByText(/This return link is not valid/)).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Return request" })).toBeNull();
  });

  it("shows the server's reason when the parcel is not delivered yet", async () => {
    // The real refusal has no company and no item. Spreading deliveredContext hid a crash on this path.
    api.get.mockResolvedValueOnce({
      data: {
        error: true,
        message: "Returns can only be initiated for delivered orders.",
        status: "IN_TRANSIT",
        trackingNumber: "FO-98765",
      },
    });
    renderPage();

    expect(await screen.findByText("Returns can only be initiated for delivered orders.")).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Return request" })).toBeNull();
  });

  it("shows an entitlement refusal as the refusal, not as an invalid link", async () => {
    api.get.mockResolvedValueOnce({
      data: { error: true, message: "Returns are not available for this company." },
    });
    renderPage();

    expect(await screen.findByText("Returns are not available for this company.")).toBeInTheDocument();
    expect(screen.queryByText(/This return link is not valid/)).toBeNull();
    expect(screen.queryByRole("form", { name: "Return request" })).toBeNull();
  });

  it("offers a retry, not the invalid-link message, when the load fails for a reason other than a 404", async () => {
    api.get.mockRejectedValueOnce(new ApiError("Too many requests", 429));
    renderPage();

    expect(await screen.findByText(/We could not load your return just now/)).toBeInTheDocument();
    expect(screen.queryByText(/This return link is not valid/)).toBeNull();

    api.get.mockResolvedValueOnce({ data: deliveredContext });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("form", { name: "Return request" })).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("shows the existing return's status instead of a second form", async () => {
    api.get.mockResolvedValueOnce({
      data: {
        ...deliveredContext,
        canReturn: false,
        existingReturn: { status: "COLLECTION_SCHEDULED", createdAt: "2026-11-03T08:00:00.000Z" },
      },
    });
    renderPage();

    expect(await screen.findByText(/A return is already in progress/)).toBeInTheDocument();
    expect(screen.getByText(/Collection Scheduled/)).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Return request" })).toBeNull();
  });

  it("checks the reason and phone before sending anything", async () => {
    api.get.mockResolvedValueOnce({ data: deliveredContext });
    renderPage();
    await screen.findByRole("form", { name: "Return request" });

    fireEvent.click(screen.getByRole("button", { name: /Submit return request/ }));
    expect(await screen.findByText("Choose a reason for the return.")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "DAMAGED" } });
    fireEvent.change(screen.getByLabelText(/Phone/), { target: { value: "12345" } });
    fireEvent.click(screen.getByRole("button", { name: /Submit return request/ }));
    expect(await screen.findByText(/valid phone number/)).toBeInTheDocument();

    expect(api.post).not.toHaveBeenCalled();
  });

  it("sends the trimmed values, the token from the URL, and omits a blank email", async () => {
    api.get.mockResolvedValueOnce({ data: deliveredContext });
    api.post.mockResolvedValueOnce({
      success: true,
      returnId: "ret-123",
      message: "Your return request has been submitted.",
      nextSteps: "A driver will be dispatched to collect your return.",
    });
    renderPage();
    await screen.findByRole("form", { name: "Return request" });

    fillValid();
    fireEvent.change(screen.getByLabelText(/Details/), { target: { value: "  Lid cracked  " } });
    fireEvent.click(screen.getByRole("button", { name: /Submit return request/ }));

    expect(await screen.findByText("Return request received")).toBeInTheDocument();
    expect(screen.getByText(/Reference: ret-123/)).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledWith("/returns-portal/initiate", {
      returnToken: TOKEN,
      reason: "DAMAGED",
      customerPhone: "082 000 0000",
      description: "Lid cracked",
    });
  });

  it("offers no drop-off option, since the server does not record one", async () => {
    api.get.mockResolvedValueOnce({ data: deliveredContext });
    renderPage();
    await screen.findByRole("form", { name: "Return request" });

    expect(screen.queryByText(/drop it off/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /drop/i })).not.toBeInTheDocument();
  });

  it("shows a replayed submit as the return already in progress, with its reference", async () => {
    api.get.mockResolvedValueOnce({ data: deliveredContext });
    // The server answers a repeat submit for a parcel with an open return: an error flag, plus the existing id.
    api.post.mockResolvedValueOnce({
      error: true,
      message: "A return is already in progress for this order.",
      returnId: "ret-existing",
    });
    renderPage();
    await screen.findByRole("form", { name: "Return request" });

    fillValid();
    fireEvent.click(screen.getByRole("button", { name: /Submit return request/ }));

    expect(await screen.findByText("Return request received")).toBeInTheDocument();
    expect(screen.getByText("A return for this parcel is already in progress.")).toBeInTheDocument();
    expect(screen.getByText(/Reference: ret-existing/)).toBeInTheDocument();
    expect(screen.queryByText(/could not be submitted/)).not.toBeInTheDocument();
  });

  it("shows the server's rejection and keeps the form so the customer can correct it", async () => {
    api.get.mockResolvedValueOnce({ data: deliveredContext });
    api.post.mockRejectedValueOnce(new ApiError("A return is already in progress for this order.", 400));
    renderPage();
    await screen.findByRole("form", { name: "Return request" });

    fillValid();
    fireEvent.click(screen.getByRole("button", { name: /Submit return request/ }));

    expect(await screen.findByText("A return is already in progress for this order.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Submit return request/ })).not.toBeDisabled();
  });

  it("does not send a second request while the first is still in flight", async () => {
    api.get.mockResolvedValueOnce({ data: deliveredContext });
    let finish: (v: unknown) => void = () => {};
    api.post.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    renderPage();
    await screen.findByRole("form", { name: "Return request" });

    fillValid();
    const submit = screen.getByRole("button", { name: /Submit return request/ });
    fireEvent.click(submit);
    await waitFor(() => expect(screen.getByRole("button", { name: /Submitting/ })).toBeDisabled());
    fireEvent.submit(screen.getByRole("form", { name: "Return request" }));

    expect(api.post).toHaveBeenCalledTimes(1);
    finish({ success: true, returnId: "ret-1", message: "ok" });
    await screen.findByText("Return request received");
  });
});
