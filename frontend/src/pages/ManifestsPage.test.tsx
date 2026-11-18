import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";

const h = vi.hoisted(() => ({
  get: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
  printHtmlDocument: vi.fn(),
}));

vi.mock("../api/client", () => ({ api: { get: h.get, patch: h.patch, post: h.post } }));
vi.mock("../lib/railHandshakeExport", () => ({ printHtmlDocument: h.printHtmlDocument }));

import ManifestsPage from "./ManifestsPage";

const MANIFEST_ROW = {
  id: "man-1",
  code: "MAN-00001",
  dispatched: false,
  createdAt: "2026-11-18T10:00:00Z",
  driver: { name: "Sipho Khumalo" },
  branch: { name: "Johannesburg Hub" },
  _count: { waybills: 3 },
};

beforeEach(() => {
  h.get.mockImplementation((url: string) => {
    if (url === "/manifests") return Promise.resolve({ data: [MANIFEST_ROW] });
    if (url === "/drivers") return Promise.resolve({ data: [] });
    if (url === "/branches") return Promise.resolve({ data: [] });
    return Promise.resolve({ data: {} });
  });
  h.printHtmlDocument.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ManifestsPage print & detail error honesty", () => {
  it("reports fetch failure explicitly when printing and never claims empty load sheet", async () => {
    h.get.mockImplementation((url: string) => {
      if (url === "/manifests") return Promise.resolve({ data: [MANIFEST_ROW] });
      if (url === "/manifests/man-1") return Promise.reject(new Error("Gateway Timeout"));
      return Promise.resolve({ data: [] });
    });

    render(<MemoryRouter><ManifestsPage /></MemoryRouter>);
    await screen.findByText("MAN-00001");

    fireEvent.click(screen.getByRole("button", { name: "Print manifest MAN-00001" }));

    await waitFor(() => expect(h.printHtmlDocument).toHaveBeenCalledTimes(1));
    const printedHtml = h.printHtmlDocument.mock.calls[0][0] as string;
    expect(printedHtml).toContain("(failed to load waybill list");
    expect(printedHtml).not.toContain("(no waybills on manifest)");
    expect(await screen.findByRole("alert")).toBeTruthy();
  });

  it("prints empty message only when manifest fetch genuinely returns zero waybills", async () => {
    const EMPTY_MANIFEST = { ...MANIFEST_ROW, id: "man-2", code: "MAN-00002", _count: { waybills: 0 } };
    h.get.mockImplementation((url: string) => {
      if (url === "/manifests") return Promise.resolve({ data: [EMPTY_MANIFEST] });
      if (url === "/manifests/man-2") return Promise.resolve({ data: { waybills: [] } });
      return Promise.resolve({ data: [] });
    });

    render(<MemoryRouter><ManifestsPage /></MemoryRouter>);
    await screen.findByText("MAN-00002");

    fireEvent.click(screen.getByRole("button", { name: "Print manifest MAN-00002" }));

    await waitFor(() => expect(h.printHtmlDocument).toHaveBeenCalledTimes(1));
    const printedHtml = h.printHtmlDocument.mock.calls[0][0] as string;
    expect(printedHtml).toContain("(no waybills on manifest)");
    expect(printedHtml).not.toContain("failed to load");
  });
});
