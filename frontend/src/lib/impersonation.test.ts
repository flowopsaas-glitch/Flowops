import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Impersonation after the cookie migration.
 *
 * The old implementation parked the OWNER'S access token in localStorage for the
 * duration of an impersonation. An owner token can act on every tenant on the
 * platform, so leaving it JS-readable while the whole point of the migration is
 * to move privileged credentials out of JavaScript's reach would have been a net
 * regression — a worse secret exposed than the one being fixed.
 *
 * The first assertion in this file is therefore not "does impersonation work" but
 * "is the owner token anywhere in storage".
 */

vi.mock("../api/client", () => ({
  scheduleProactiveRefresh: vi.fn(),
}));

import {
  clearImpersonationState,
  exitImpersonation,
  impersonatedTenantName,
  isImpersonating,
  isServerBackedImpersonation,
  startImpersonation,
} from "./impersonation";
import { clearSession, getAccessToken, getLoginMode, setAccessToken, setLoginMode } from "./session";

const BACKUP_KEY = "flowops.impersonation";

/** Every value in localStorage, concatenated, for leak assertions. */
function allStorage(): string {
  const out: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key) out.push(`${key}=${localStorage.getItem(key)}`);
  }
  return out.join("&");
}

beforeEach(() => {
  localStorage.clear();
  clearSession();
  vi.restoreAllMocks();
});

describe("startImpersonation in cookie mode (no token returned)", () => {
  it("records the tenant name and marks the session server-backed", () => {
    startImpersonation(null, "Acme Logistics");
    expect(isImpersonating()).toBe(true);
    expect(impersonatedTenantName()).toBe("Acme Logistics");
    expect(isServerBackedImpersonation()).toBe(true);
  });

  it("stores NO owner token anywhere", () => {
    setAccessToken("owner-token-sensitive");
    setLoginMode("owner");

    startImpersonation(null, "Acme");

    // The whole assertion.
    expect(allStorage()).not.toContain("owner-token-sensitive");
    const raw = localStorage.getItem(BACKUP_KEY) ?? "";
    expect(raw).not.toContain("ownerToken");
  });

  it("drops any in-memory access token, so no request is attributed to the owner", () => {
    setAccessToken("owner-token");
    setLoginMode("owner");
    startImpersonation(null, "Acme");
    expect(getAccessToken()).toBeNull();
    expect(getLoginMode()).toBe("tenant");
  });
});

describe("startImpersonation in legacy mode (cookies off)", () => {
  it("still swaps the token, unchanged", () => {
    // Deployments with AUTH_COOKIE_MODE=off must behave exactly as before.
    startImpersonation("tenant-token", "Acme");
    expect(getAccessToken()).toBe("tenant-token");
    expect(getLoginMode()).toBe("tenant");
    expect(isServerBackedImpersonation()).toBe(false);
  });
});

describe("exitImpersonation", () => {
  it("asks the caller to restore server-side in cookie mode", () => {
    startImpersonation(null, "Acme");
    const result = exitImpersonation();
    expect(result.requiresServerRestore).toBe(true);
    // Banner state is gone either way: telling an operator they are still inside
    // a tenant they have left is the failure worth avoiding here.
    expect(isImpersonating()).toBe(false);
    expect(impersonatedTenantName()).toBeNull();
  });

  it("restores the owner token in legacy mode", () => {
    localStorage.setItem(
      BACKUP_KEY,
      JSON.stringify({
        ownerToken: "legacy-owner-token",
        tenantName: "Acme",
        startedAt: new Date().toISOString(),
      }),
    );
    const result = exitImpersonation();
    expect(result.requiresServerRestore).toBe(false);
    expect(getAccessToken()).toBe("legacy-owner-token");
    expect(getLoginMode()).toBe("owner");
  });

  it("reads the legacy backup BEFORE clearing it", () => {
    // A real bug in the first draft: the backup was removed, then read back, so
    // an operator mid-impersonation on an upgraded browser exited into a session
    // with no credential at all.
    localStorage.setItem(
      BACKUP_KEY,
      JSON.stringify({ ownerToken: "tok", tenantName: "Acme", startedAt: "x" }),
    );
    exitImpersonation();
    expect(getAccessToken()).toBe("tok");
  });

  it("is safe to call when nothing is impersonating", () => {
    expect(() => exitImpersonation()).not.toThrow();
    expect(exitImpersonation().requiresServerRestore).toBe(false);
  });
});

describe("state hygiene", () => {
  it("ignores a corrupt backup rather than throwing", () => {
    localStorage.setItem(BACKUP_KEY, "{not json");
    expect(isImpersonating()).toBe(false);
    expect(() => startImpersonation(null, "Acme")).not.toThrow();
    expect(impersonatedTenantName()).toBe("Acme");
  });

  it("ignores a backup with no tenant name — it would render a blank banner", () => {
    localStorage.setItem(BACKUP_KEY, JSON.stringify({ ownerToken: "t" }));
    expect(isImpersonating()).toBe(false);
  });

  it("clears on demand", () => {
    startImpersonation(null, "Acme");
    clearImpersonationState();
    expect(isImpersonating()).toBe(false);
  });

  it("survives storage throwing on read", () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(isImpersonating()).toBe(false);
    spy.mockRestore();
  });
});
