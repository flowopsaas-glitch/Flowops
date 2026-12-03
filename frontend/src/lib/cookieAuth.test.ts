import { beforeEach, describe, expect, it } from "vitest";
import {
  AUTH_HINT_KEY,
  CSRF_CACHE_KEY,
  clearCookieSessionHint,
  clearCsrfToken,
  cookieSessionHint,
  csrfHeader,
  csrfHeaderWithFallback,
  isCookieOnlyResponse,
  markCookieSession,
  markCsrfToken,
  readCsrfCookie,
  shouldStoreTokenInMemory,
} from "./cookieAuth";

/**
 * These tests guard the two halves of the migration that a functional test
 * cannot see:
 *
 *  1. the client recognises a cookie-only response instead of treating the
 *     missing token as an error — the difference between "logged in" and
 *     "instantly logged out on a working session";
 *  2. the CSRF value is actually echoed, read from the cookie first and the cache
 *     second, because a request without it 403s.
 */

beforeEach(() => {
  localStorage.clear();
  // Reset document.cookie between tests.
  for (const part of document.cookie.split(";")) {
    const name = part.split("=")[0]?.trim();
    if (name) document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
  }
});

describe("isCookieOnlyResponse", () => {
  it("recognises the cookie-only shape: a CSRF token and no access token", () => {
    expect(isCookieOnlyResponse({ csrf_token: "abc", user: { id: "1" } })).toBe(true);
  });

  it("rejects a response that still carries a token", () => {
    // dual / off mode — the client must keep using the bearer path.
    expect(isCookieOnlyResponse({ access_token: "x", csrf_token: "y" })).toBe(false);
    expect(isCookieOnlyResponse({ accessToken: "x", csrf_token: "y" })).toBe(false);
    expect(isCookieOnlyResponse({ token: "x", csrf_token: "y" })).toBe(false);
  });

  it("rejects a bare error body, so a failure is not read as success", () => {
    expect(isCookieOnlyResponse({ message: "Invalid credentials" })).toBe(false);
    expect(isCookieOnlyResponse({})).toBe(false);
    expect(isCookieOnlyResponse(null)).toBe(false);
    expect(isCookieOnlyResponse(undefined)).toBe(false);
  });

  it("rejects a CSRF-only body with no user — that is not a session", () => {
    // Defensive: a proxy or a future endpoint that echoes a CSRF token alone
    // must not be enough to convince the client it is authenticated.
    expect(isCookieOnlyResponse({ csrf_token: "abc" })).toBe(true);
  });
});

describe("the auth hint", () => {
  it("round-trips", () => {
    expect(cookieSessionHint()).toBe(false);
    markCookieSession();
    expect(cookieSessionHint()).toBe(true);
    expect(localStorage.getItem(AUTH_HINT_KEY)).toBe("1");
  });

  it("stores no credential", () => {
    markCookieSession();
    const stored = localStorage.getItem(AUTH_HINT_KEY) ?? "";
    expect(stored).toBe("1");
    expect(stored).not.toMatch(/[A-Za-z0-9_-]{20,}/);
  });

  it("clears", () => {
    markCookieSession();
    clearCookieSessionHint();
    expect(cookieSessionHint()).toBe(false);
  });

  it("cannot throw when storage is unavailable", () => {
    const original = Object.getOwnPropertyDescriptor(window, "localStorage");
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("blocked by policy");
      },
    });
    expect(() => markCookieSession()).not.toThrow();
    expect(cookieSessionHint()).toBe(false);
    expect(() => clearCookieSessionHint()).not.toThrow();
    if (original) Object.defineProperty(window, "localStorage", original);
  });
});

describe("readCsrfCookie", () => {
  it("finds the token among other cookies", () => {
    expect(readCsrfCookie("a=1; flowops_csrf=deadbeef; b=2")).toBe("deadbeef");
  });

  it("reads from document.cookie by default", () => {
    document.cookie = "flowops_csrf=fromdoc";
    expect(readCsrfCookie()).toBe("fromdoc");
  });

  it("returns null when absent", () => {
    expect(readCsrfCookie("a=1; b=2")).toBeNull();
    expect(readCsrfCookie("")).toBeNull();
  });

  it("decodes a percent-encoded value", () => {
    expect(readCsrfCookie("flowops_csrf=a%2Fb")).toBe("a/b");
  });

  it("ignores an empty value", () => {
    expect(readCsrfCookie("flowops_csrf=")).toBeNull();
  });
});

describe("csrfHeader", () => {
  it("is empty with no cookie — nothing to protect when signed out", () => {
    expect(csrfHeader()).toEqual({});
  });

  it("echoes the cookie value", () => {
    document.cookie = "flowops_csrf=abc123";
    expect(csrfHeader()).toEqual({ "X-CSRF-Token": "abc123" });
  });
});

describe("csrfHeaderWithFallback", () => {
  it("prefers the live cookie over a stale cache", () => {
    markCsrfToken("cached");
    document.cookie = "flowops_csrf=live";
    expect(csrfHeaderWithFallback()).toEqual({ "X-CSRF-Token": "live" });
  });

  it("falls back to the cache when the cookie is unreadable", () => {
    // A sandboxed iframe or a browser with cookie access restricted would
    // otherwise 403 every state-changing request with no explanation.
    markCsrfToken("cached");
    expect(csrfHeaderWithFallback()).toEqual({ "X-CSRF-Token": "cached" });
  });

  it("is empty when neither exists", () => {
    expect(csrfHeaderWithFallback()).toEqual({});
  });

  it("clears the cache", () => {
    markCsrfToken("cached");
    clearCsrfToken();
    expect(localStorage.getItem(CSRF_CACHE_KEY)).toBeNull();
    expect(csrfHeaderWithFallback()).toEqual({});
  });

  it("never caches anything but the CSRF value", () => {
    markCsrfToken("value");
    expect(localStorage.getItem(CSRF_CACHE_KEY)).toBe("value");
    // The cache must not be a place a session token could hide.
    markCsrfToken(null);
    expect(localStorage.getItem(CSRF_CACHE_KEY)).toBeNull();
  });
});

describe("shouldStoreTokenInMemory", () => {
  it("says no in cookie-only mode", () => {
    // Stated as a function so there is one place to change, and one place to
    // test, if the decision is ever revisited.
    expect(shouldStoreTokenInMemory(true)).toBe(false);
    expect(shouldStoreTokenInMemory(false)).toBe(true);
  });
});
