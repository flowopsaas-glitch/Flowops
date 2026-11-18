import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const h = vi.hoisted(() => ({
  post: vi.fn(),
  showToast: vi.fn(),
  navigate: vi.fn(),
  printWaybillLabel: vi.fn(),
}));

vi.mock("../api/client", () => ({ api: { post: h.post } }));
vi.mock("../components/toast-context", () => ({ useToast: () => ({ showToast: h.showToast }) }));
vi.mock("../lib/labelPrint", () => ({ printWaybillLabel: h.printWaybillLabel }));
vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => h.navigate };
});

import Waybills from "./Waybills";

beforeEach(() => {
  delete (window as unknown as { __FLOWOPS_CURRENCY__?: string }).__FLOWOPS_CURRENCY__;
  h.post.mockReset();
  h.showToast.mockReset();
  h.navigate.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("Waybills live contract quote and validation", () => {
  it("automatically resolves contracted rate card pricing and submits quoted totalAmount", async () => {
    h.post.mockImplementation((url: string) => {
      if (url === "/rate-cards/calculate") {
        return Promise.resolve({
          data: {
            price: 325,
            rateCardId: "rc-vip",
            rateCardName: "ACME-CORRIDOR",
            currency: "ZAR",
            breakdown: { base: 150, perKg: 175 },
          },
        });
      }
      if (url === "/waybills") {
        return Promise.resolve({ data: { id: "wb-123", trackingNumber: "FO260099" } });
      }
      return Promise.resolve({ data: {} });
    });

    render(<MemoryRouter><Waybills /></MemoryRouter>);

    fireEvent.change(screen.getByLabelText(/Client Contract Code/i), {
      target: { value: "ACME-CORRIDOR" },
    });

    // Switch to Billing & AI tab and verify quoted breakdown appears
    fireEvent.click(screen.getByRole("button", { name: /Billing & AI/i }));
    expect(await screen.findByText(/Contract Tariff Applied:/i)).toBeTruthy();
    expect(screen.getByText(/ACME-CORRIDOR/)).toBeTruthy();
    expect(screen.getAllByText(/R325\.00/).length).toBeGreaterThanOrEqual(2);

    // Fill Parties and save — totalAmount must reflect the quoted 325, not hardcoded 15.5/kg
    fireEvent.click(screen.getByRole("button", { name: /^Parties$/i }));
    const nameInputs = screen.getAllByPlaceholderText("Full Name");
    fireEvent.change(nameInputs[0], { target: { value: "Thabo Sender" } });
    fireEvent.change(nameInputs[1], { target: { value: "Nomsa Receiver" } });

    fireEvent.click(screen.getByRole("button", { name: /Save Draft/i }));

    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith(
        "/waybills",
        expect.objectContaining({
          senderName: "Thabo Sender",
          recipientName: "Nomsa Receiver",
          totalAmount: 325,
        }),
      ),
    );
  });

  it("allows manual customCharge override over contract quote and blocks zero COD save", async () => {
    h.post.mockResolvedValue({
      data: {
        price: 200,
        rateCardId: "rc-1",
        rateCardName: "STD",
        currency: "ZAR",
        breakdown: { base: 100, perKg: 100 },
      },
    });

    render(<MemoryRouter><Waybills /></MemoryRouter>);

    // Select COD without entering positive COD amount -> Save blocks with toast
    fireEvent.click(screen.getByRole("button", { name: /Cash on Delivery/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save Draft/i }));

    expect(h.showToast).toHaveBeenCalledWith(
      "Enter a positive COD amount before saving a Cash on Delivery waybill.",
      "error",
    );
    expect(h.post).not.toHaveBeenCalledWith("/waybills", expect.anything());

    // Enter positive COD amount + fill parties + override price on Billing tab
    fireEvent.change(screen.getByLabelText(/COD Amount/i), { target: { value: "900" } });
    fireEvent.click(screen.getByRole("button", { name: /^Parties$/i }));
    const nameInputs = screen.getAllByPlaceholderText("Full Name");
    fireEvent.change(nameInputs[0], { target: { value: "Sender Co" } });
    fireEvent.change(nameInputs[1], { target: { value: "Receiver Co" } });

    fireEvent.click(screen.getByRole("button", { name: /Billing & AI/i }));
    await screen.findByText(/Contract Tariff Applied:/i);
    fireEvent.change(screen.getByLabelText(/Override Delivery Charge/i), { target: { value: "410.50" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Draft/i }));

    await waitFor(() =>
      expect(h.post).toHaveBeenCalledWith(
        "/waybills",
        expect.objectContaining({
          totalAmount: 410.5,
          codAmount: 900,
        }),
      ),
    );
  });
});
