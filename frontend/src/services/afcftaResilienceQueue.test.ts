import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearSession } from "../lib/session";
import {
  __resetForTest,
  enqueueComplianceOffline,
  enqueueOutageOffline,
  getQueuedResilienceItems,
  markQueuedResilienceAttemptFailed,
  removeQueuedResilienceItem,
  subscribeResilienceQueue,
} from "./afcftaResilienceQueue";

describe("afcftaResilienceQueue", () => {
  beforeEach(() => {
    window.localStorage.clear();
    __resetForTest();
  });

  afterEach(() => {
    window.localStorage.clear();
    __resetForTest();
  });

  it("scopes offline compliance and outage drafts strictly by companyId", () => {
    const c1 = enqueueComplianceOffline("comp-za", {
      originCountry: "ZA",
      destinationCountry: "KE",
      documentUrl: "https://cdn.flowops.africa/co/1.pdf",
    });
    enqueueOutageOffline("comp-zm", {
      siteName: "Chirundu Border Gate",
      severity: "MODERATE",
    });

    expect(getQueuedResilienceItems("comp-za")).toHaveLength(1);
    expect(getQueuedResilienceItems("comp-zm")).toHaveLength(1);
    expect(getQueuedResilienceItems("comp-other")).toHaveLength(0);

    markQueuedResilienceAttemptFailed(c1.id, "503 Service Unavailable");
    expect(getQueuedResilienceItems("comp-za")[0].attempts).toBe(2);
    expect(getQueuedResilienceItems("comp-za")[0].lastError).toBe("503 Service Unavailable");

    removeQueuedResilienceItem(c1.id);
    expect(getQueuedResilienceItems("comp-za")).toHaveLength(0);
  });

  it("hydrates from cross-tab storage events and clears atomically on clearSession()", () => {
    const notifications: number[] = [];
    const unsub = subscribeResilienceQueue(() => {
      notifications.push(getQueuedResilienceItems("comp-za").length);
    });

    const remotePayload = [
      {
        id: "remote-1",
        companyId: "comp-za",
        kind: "OUTAGE",
        payload: { siteName: "City Deep", severity: "CRITICAL" },
        queuedAt: "2026-11-23T10:00:00.000Z",
        attempts: 1,
      },
    ];
    window.localStorage.setItem(
      "flowops.afcfta.resilienceQueue.v1",
      JSON.stringify(remotePayload),
    );
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "flowops.afcfta.resilienceQueue.v1",
        newValue: JSON.stringify(remotePayload),
      }),
    );

    expect(getQueuedResilienceItems("comp-za")).toHaveLength(1);
    expect(notifications).toContain(1);

    clearSession();
    expect(getQueuedResilienceItems("comp-za")).toHaveLength(0);
    unsub();
  });
});
