import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import DriverChatPage from "./DriverChatPage";
import api from "../api/client";
import { __resetForTest, queueMessage, markRejected } from "../services/chatOutbox";

vi.mock("../api/client", () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const mockedApi = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
};

describe("DriverChatPage — offline queue, delivery receipts, and follow-up", () => {
  beforeEach(() => {
    __resetForTest();
    vi.clearAllMocks();
    Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
    mockedApi.get.mockImplementation(async (url: string) => {
      if (url === "/driver-portal/dispatch/conversations") {
        return {
          data: [
            {
              id: "drv-1",
              name: "Thabo Mokoena",
              vehicleReg: "GP 44 FT",
              status: "ON_ROUTE",
              unreadCount: 1,
              lastMessage: "Previous message",
            },
          ],
        };
      }
      if (url === "/driver-portal/dispatch/messages/drv-1") {
        return {
          data: [
            {
              id: "m-drv",
              senderType: "driver",
              message: "At Beitbridge gate",
              deliveredAt: null,
              readAt: null,
              createdAt: "2026-11-22T08:00:00.000Z",
            },
          ],
        };
      }
      return { data: [] };
    });
    mockedApi.post.mockResolvedValue({ data: { ok: true } });
  });

  afterEach(() => {
    __resetForTest();
    Object.defineProperty(window.navigator, "onLine", { value: true, configurable: true });
  });

  it("queues offline messages with journey stage, shows PENDING SYNC, and sends delivery/read receipts when online", async () => {
    const user = userEvent.setup();
    render(<DriverChatPage />);

    const drvBtn = await screen.findByText("Thabo Mokoena");
    await user.click(drvBtn);

    await screen.findByText("At Beitbridge gate");
    expect(mockedApi.post).toHaveBeenCalledWith("/driver-portal/dispatch/delivered/drv-1", {
      messageIds: ["m-drv"],
    });
    expect(mockedApi.post).toHaveBeenCalledWith("/driver-portal/dispatch/read/drv-1", {});

    Object.defineProperty(window.navigator, "onLine", { value: false, configurable: true });
    window.dispatchEvent(new Event("offline"));

    await user.type(screen.getByLabelText("Journey stage"), "border-crossing-2");
    await user.type(screen.getByLabelText("Message Thabo Mokoena"), "Use lane B");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(await screen.findByText("Use lane B")).toBeInTheDocument();
    expect(screen.getByText("PENDING SYNC")).toBeInTheDocument();
    expect(screen.getByText("Stage: border-crossing-2")).toBeInTheDocument();
    expect(screen.getByText("1 queued")).toBeInTheDocument();
  });

  it("surfaces permanent outbox rejections as NOT CONFIRMED and preserves draft on transient online errors", async () => {
    const user = userEvent.setup();
    queueMessage("drv-1", "Blocked message", "k-rej");
    markRejected("k-rej", { status: 409, message: "Key reused for another text" });

    render(<DriverChatPage />);
    await user.click(await screen.findByText("Thabo Mokoena"));

    expect(await screen.findByText("Blocked message")).toBeInTheDocument();
    expect(screen.getByText(/NOT CONFIRMED — Key reused for another text/)).toBeInTheDocument();

    mockedApi.post.mockRejectedValueOnce(Object.assign(new Error("Gateway timeout"), { status: 504 }));
    await user.type(screen.getByLabelText("Message Thabo Mokoena"), "Check seals");
    await user.click(screen.getByRole("button", { name: "Send message" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/Delivery unconfirmed/);
    expect(screen.getByLabelText("Message Thabo Mokoena")).toHaveValue("Check seals");
  });

  it("persists server follow-up request and resolution toggles cleanly", async () => {
    const user = userEvent.setup();
    mockedApi.post.mockImplementation(async (url: string, body: { action?: string }) => {
      if (url.endsWith("/follow-up")) {
        return {
          data: {
            id: "m-drv",
            followUpStatus: body?.action === "REQUEST" ? "REQUESTED" : "RESOLVED",
          },
        };
      }
      return { data: { ok: true } };
    });

    render(<DriverChatPage />);
    await user.click(await screen.findByText("Thabo Mokoena"));
    await screen.findByText("At Beitbridge gate");

    await user.click(screen.getByRole("button", { name: "Request follow-up" }));
    await waitFor(() => {
      expect(screen.getByText("Follow-up requested")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Resolve follow-up" }));
    await waitFor(() => {
      expect(screen.getByText("Follow-up resolved")).toBeInTheDocument();
    });
  });
});
