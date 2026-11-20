import { describe, it, expect, vi, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import CustomerPortal from "./CustomerPortal";

/**
 * The customer portal, fed the response the server actually sends.
 *
 * This page is public and belongs to the tenant's own customers: they open a
 * link, and it is the only FlowOps screen most of them ever see. It calls three
 * endpoints with plain `fetch` and read the payload off the wrapper, so in
 * production it rendered no company name, the default blue instead of the
 * tenant's colour, "No shipments found" for a shipment that exists, and no
 * invoices at all.
 *
 * The routes below return the envelope exactly as
 * `TransformInterceptor` builds it — `{ data: <payload>, statusCode, message }`.
 */

const BRANDING = {
  companyId: 42,
  name: "Kalahari Freight",
  logo: null,
  color: "#e11d48",
  phone: "+27 11 555 0100",
  email: "ops@kalahari.example",
  whatsapp: null,
};

const WAYBILL = {
  trackingNumber: "FO-2026-0001",
  status: "IN_TRANSIT",
  senderName: "Thabo Mokoena",
  recipientName: "Nomsa Dlamini",
  collectedAt: "2026-11-19T08:00:00.000Z",
  deliveredAt: null,
  weight: 12.5,
};

const INVOICE = {
  invoiceNumber: "INV-2026-0042",
  status: "SENT",
  total: 4321.5,
  dueDate: "2026-12-01T00:00:00.000Z",
  paidDate: null,
};

function envelope(data: unknown, statusCode = 200) {
  return { data, statusCode, message: "success" };
}

function stubFetch(routes: Record<string, unknown>) {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) throw new Error(`unexpected fetch: ${url}`);
    return {
      ok: true,
      status: 200,
      json: async () => routes[key],
    } as Response;
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function renderPortal(initialTabUrl = "/portal/42") {
  return render(
    <MemoryRouter initialEntries={[initialTabUrl]}>
      <Routes>
        <Route path="/portal/:companyId" element={<CustomerPortal />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("CustomerPortal (against the real API envelope)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows the tenant's brand name and contact details from `data`", async () => {
    stubFetch({ "/branding": envelope(BRANDING) });

    renderPortal();

    expect(await screen.findByText("Kalahari Freight")).toBeInTheDocument();
    expect(screen.getByText(/55 555 0100|555 0100/)).toBeInTheDocument();
  });

  it("renders shipments returned inside the envelope", async () => {
    stubFetch({
      "/branding": envelope(BRANDING),
      "/track": envelope({ waybills: [WAYBILL] }),
    });

    renderPortal();

    // The tabs only exist once branding has loaded (before that the page is a
    // spinner), so wait for the brand name before reaching for them.
    await screen.findByText("Kalahari Freight");

    // Drive it the way a customer does: type a tracking number, then search.
    // (The form deliberately ignores an empty submit.)
    fireEvent.change(screen.getByPlaceholderText(/tracking number/i), {
      target: { value: "FO-2026-0001" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^search$/i }));

    await waitFor(() =>
      expect(screen.getByText("FO-2026-0001")).toBeInTheDocument(),
    );
    // Not the empty state — the shipment exists.
    expect(screen.queryByText(/No shipments found/i)).not.toBeInTheDocument();
    expect(screen.getByText("Thabo Mokoena")).toBeInTheDocument();
  });

  it("renders invoices returned inside the envelope", async () => {
    stubFetch({
      "/branding": envelope(BRANDING),
      "/invoices": envelope({ invoices: [INVOICE] }),
    });

    renderPortal();

    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    fireEvent.change(screen.getByPlaceholderText(/email address/i), {
      target: { value: "ops@kalahari.example" },
    });
    // This tab's button is labelled "Search Invoices", not "Search" — matched
    // exactly, because a loose `/search/i` also hits the "Track Shipments" tab
    // button's neighbour and strict mode is a check, not an obstacle.
    fireEvent.click(screen.getByRole("button", { name: "Search Invoices" }));

    await waitFor(() =>
      expect(screen.getByText("INV-2026-0042")).toBeInTheDocument(),
    );
  });

  it("says the portal is unavailable when the envelope carries no payload", async () => {
    // Before the fix this rendered a header with every field undefined; a null
    // payload must not become an eternal spinner either.
    stubFetch({ "/branding": envelope(null) });

    renderPortal();

    expect(await screen.findByText(/Portal Unavailable/i)).toBeInTheDocument();
    expect(screen.getByText(/Unable to load portal/i)).toBeInTheDocument();
  });

  it("still works if the API stops wrapping", async () => {
    // Bare bodies are the older shape; tolerance is not optional.
    stubFetch({ "/branding": BRANDING });

    renderPortal();

    expect(await screen.findByText("Kalahari Freight")).toBeInTheDocument();
  });
});
