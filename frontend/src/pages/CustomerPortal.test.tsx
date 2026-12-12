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

type ApiCall = { url: string; method: string; headers: Record<string, string>; body: unknown };
type ApiReply = { status: number; body: unknown };

/** Stubs fetch by `METHOD /path-fragment`. A handler can see the call and decide. */
function stubInvoiceApi(handlers: Record<string, ApiReply | ((call: ApiCall) => ApiReply | Promise<ApiReply>)>) {
  const calls: ApiCall[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const call: ApiCall = {
      url,
      method,
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const key = Object.keys(handlers).find((k) => {
      const [m, fragment] = k.split(" ");
      return m === method && url.includes(fragment);
    });
    if (!key) throw new Error(`unexpected fetch: ${method} ${url}`);
    const handler = handlers[key];
    const reply = typeof handler === "function" ? await handler(call) : handler;
    return { ok: reply.status < 400, status: reply.status, json: async () => reply.body } as Response;
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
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

  it("issues a one-time code to the address on file and lists invoices after it is entered", async () => {
    const api = stubInvoiceApi({
      "GET /branding": { status: 200, body: envelope(BRANDING) },
      "POST /invoice-access/request-code": {
        status: 200,
        body: envelope({ success: true, message: "If this email address has invoices with us, a verification code has been sent to the address on file. The code expires in 10 minutes." }),
      },
      "POST /invoice-access/verify": (call) =>
        (call.body as { code?: string }).code === "123456"
          ? { status: 200, body: envelope({ verified: true, sessionToken: "tok-session-abcdefghijklmnopqrstuvwxyz", expiresInSeconds: 900 }) }
          : { status: 400, body: { statusCode: 400, message: "Incorrect code. 4 attempts remaining." } },
      "GET /invoices": { status: 200, body: envelope({ invoices: [INVOICE], count: 1 }) },
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    fireEvent.change(screen.getByPlaceholderText(/email address/i), {
      target: { value: "ops@kalahari.example" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send verification code/i }));

    expect(await screen.findByText(/sent to the address on file/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/verification code/i), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: /view my invoices/i }));

    await waitFor(() => expect(screen.getByText("INV-2026-0042")).toBeInTheDocument());

    const request = api.calls.find((c) => c.url.includes("/request-code"))!;
    expect(request.body).toEqual({ email: "ops@kalahari.example" });
    const list = api.calls.find((c) => c.url.includes("/invoices"))!;
    expect(list.headers["x-invoice-session"]).toBe("tok-session-abcdefghijklmnopqrstuvwxyz");
  });

  it("never sends the email in a URL and never lists invoices without a verified session", async () => {
    const api = stubInvoiceApi({
      "GET /branding": { status: 200, body: envelope(BRANDING) },
      "POST /invoice-access/request-code": { status: 200, body: envelope({ success: true, message: "sent" }) },
      "GET /invoices": { status: 401, body: { statusCode: 401, message: "Verify your email address to view invoices." } },
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    // The old free-text name search is gone.
    expect(screen.queryByPlaceholderText(/client \/ company name/i)).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/email address/i), {
      target: { value: "ops@kalahari.example" },
    });
    fireEvent.click(screen.getByRole("button", { name: /send verification code/i }));
    await screen.findByLabelText(/verification code/i);

    expect(api.calls.filter((c) => c.url.includes("/invoices"))).toHaveLength(0);
    for (const call of api.calls) {
      expect(call.url).not.toContain("@");
      expect(call.url).not.toContain("email=");
    }
  });

  it("shows a wrong-code message and stays on the code step", async () => {
    stubInvoiceApi({
      "GET /branding": { status: 200, body: envelope(BRANDING) },
      "POST /invoice-access/request-code": { status: 200, body: envelope({ success: true, message: "sent" }) },
      "POST /invoice-access/verify": { status: 400, body: { statusCode: 400, message: "Incorrect code. 4 attempts remaining." } },
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    fireEvent.change(screen.getByPlaceholderText(/email address/i), { target: { value: "ops@kalahari.example" } });
    fireEvent.click(screen.getByRole("button", { name: /send verification code/i }));
    await screen.findByLabelText(/verification code/i);
    fireEvent.change(screen.getByLabelText(/verification code/i), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: /view my invoices/i }));

    expect(await screen.findByText(/Incorrect code\. 4 attempts remaining/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/verification code/i)).toBeInTheDocument();
  });

  it("returns to the email step with a clear message when the session has expired", async () => {
    let listCalls = 0;
    stubInvoiceApi({
      "GET /branding": { status: 200, body: envelope(BRANDING) },
      "POST /invoice-access/request-code": { status: 200, body: envelope({ success: true, message: "sent" }) },
      "POST /invoice-access/verify": { status: 200, body: envelope({ verified: true, sessionToken: "tok-session-abcdefghijklmnopqrstuvwxyz", expiresInSeconds: 900 }) },
      "GET /invoices": () => {
        listCalls += 1;
        return listCalls === 1
          ? { status: 200, body: envelope({ invoices: [INVOICE], count: 1 }) }
          : { status: 401, body: { statusCode: 401, message: "Your session has expired. Please verify again." } };
      },
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    fireEvent.change(screen.getByPlaceholderText(/email address/i), { target: { value: "ops@kalahari.example" } });
    fireEvent.click(screen.getByRole("button", { name: /send verification code/i }));
    await screen.findByLabelText(/verification code/i);
    fireEvent.change(screen.getByLabelText(/verification code/i), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: /view my invoices/i }));
    await screen.findByText("INV-2026-0042");

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));

    expect(await screen.findByText(/Your session has expired/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /send verification code/i })).toBeInTheDocument();
    expect(screen.queryByText("INV-2026-0042")).not.toBeInTheDocument();
  });

  it("explains a refused phone search instead of saying no shipments exist", async () => {
    // A partial phone number is refused by the API with guidance in `message`.
    stubFetch({
      "/branding": envelope(BRANDING),
      "/track": envelope({ waybills: [], count: 0, message: "Provide a tracking number, a full phone number, or the exact client email." }),
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.change(screen.getByPlaceholderText(/phone number/i), { target: { value: "0825" } });
    fireEvent.click(screen.getByRole("button", { name: /^search$/i }));

    expect(await screen.findByText(/a full phone number/i)).toBeInTheDocument();
    expect(screen.queryByText(/No shipments found/i)).not.toBeInTheDocument();
  });

  it("keeps the verified session when the invoice list is temporarily unavailable", async () => {
    let listCalls = 0;
    const api = stubInvoiceApi({
      "GET /branding": { status: 200, body: envelope(BRANDING) },
      "POST /invoice-access/request-code": { status: 200, body: envelope({ success: true, message: "sent" }) },
      "POST /invoice-access/verify": { status: 200, body: envelope({ verified: true, sessionToken: "tok-session-abcdefghijklmnopqrstuvwxyz", expiresInSeconds: 900 }) },
      "GET /invoices": () => {
        listCalls += 1;
        return listCalls === 1
          ? { status: 503, body: { statusCode: 503, message: "Service unavailable" } }
          : { status: 200, body: envelope({ invoices: [INVOICE], count: 1 }) };
      },
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    fireEvent.change(screen.getByPlaceholderText(/email address/i), { target: { value: "ops@kalahari.example" } });
    fireEvent.click(screen.getByRole("button", { name: /send verification code/i }));
    await screen.findByLabelText(/verification code/i);
    fireEvent.change(screen.getByLabelText(/verification code/i), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: /view my invoices/i }));

    // The code was accepted, so the customer is not sent back to the start. They can retry.
    expect(await screen.findByText(/Invoices are unavailable right now/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/verification code/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));
    expect(await screen.findByText("INV-2026-0042")).toBeInTheDocument();

    const lists = api.calls.filter((c) => c.url.includes("/invoices"));
    expect(lists).toHaveLength(2);
    expect(lists.every((c) => c.headers["x-invoice-session"] === "tok-session-abcdefghijklmnopqrstuvwxyz")).toBe(true);
  });

  it("ignores a refresh that finishes after the customer signed out", async () => {
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let refreshFinished = false;
    let listCalls = 0;
    stubInvoiceApi({
      "GET /branding": { status: 200, body: envelope(BRANDING) },
      "POST /invoice-access/request-code": { status: 200, body: envelope({ success: true, message: "sent" }) },
      "POST /invoice-access/verify": { status: 200, body: envelope({ verified: true, sessionToken: "tok-session-abcdefghijklmnopqrstuvwxyz", expiresInSeconds: 900 }) },
      "GET /invoices": async () => {
        listCalls += 1;
        if (listCalls === 1) return { status: 200, body: envelope({ invoices: [INVOICE], count: 1 }) };
        await refreshGate;
        refreshFinished = true;
        // The session the customer just ended is no longer valid, so this answer is a 401.
        return { status: 401, body: { statusCode: 401, message: "Your session has expired. Please verify again." } };
      },
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    fireEvent.change(screen.getByPlaceholderText(/email address/i), { target: { value: "ops@kalahari.example" } });
    fireEvent.click(screen.getByRole("button", { name: /send verification code/i }));
    await screen.findByLabelText(/verification code/i);
    fireEvent.change(screen.getByLabelText(/verification code/i), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: /view my invoices/i }));
    await screen.findByText("INV-2026-0042");

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));
    fireEvent.click(screen.getByRole("button", { name: /finish and sign out/i }));
    expect(await screen.findByPlaceholderText(/email address/i)).toBeInTheDocument();

    releaseRefresh();
    await waitFor(() => expect(refreshFinished).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // No message from the abandoned session appears on the sign-in screen.
    expect(screen.queryByText(/session has expired/i)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/email address/i)).toBeInTheDocument();
  });

  it("locks the email field while a code request is pending", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    stubInvoiceApi({
      "GET /branding": { status: 200, body: envelope(BRANDING) },
      "POST /invoice-access/request-code": async () => {
        await gate;
        return { status: 200, body: envelope({ success: true, message: "sent" }) };
      },
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    fireEvent.change(screen.getByPlaceholderText(/email address/i), { target: { value: "ops@kalahari.example" } });
    fireEvent.click(screen.getByRole("button", { name: /send verification code/i }));

    await waitFor(() => expect(screen.getByPlaceholderText(/email address/i)).toBeDisabled());
    release();
    await screen.findByLabelText(/verification code/i);
  });

  it("does not let the customer switch email while a code is being checked", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    stubInvoiceApi({
      "GET /branding": { status: 200, body: envelope(BRANDING) },
      "POST /invoice-access/request-code": { status: 200, body: envelope({ success: true, message: "sent" }) },
      "POST /invoice-access/verify": async () => {
        await gate;
        return { status: 200, body: envelope({ verified: true, sessionToken: "tok-session-abcdefghijklmnopqrstuvwxyz", expiresInSeconds: 900 }) };
      },
      "GET /invoices": { status: 200, body: envelope({ invoices: [INVOICE], count: 1 }) },
    });

    renderPortal();
    await screen.findByText("Kalahari Freight");
    fireEvent.click(screen.getByRole("button", { name: /My Invoices/i }));
    fireEvent.change(screen.getByPlaceholderText(/email address/i), { target: { value: "ops@kalahari.example" } });
    fireEvent.click(screen.getByRole("button", { name: /send verification code/i }));
    await screen.findByLabelText(/verification code/i);
    fireEvent.change(screen.getByLabelText(/verification code/i), { target: { value: "123456" } });
    fireEvent.click(screen.getByRole("button", { name: /view my invoices/i }));

    await waitFor(() => expect(screen.getByRole("button", { name: /use a different email/i })).toBeDisabled());
    release();
    expect(await screen.findByText("INV-2026-0042")).toBeInTheDocument();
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
