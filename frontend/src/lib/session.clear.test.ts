import { beforeEach, describe, expect, it } from "vitest";
import { clearSession, getAccessToken, getLoginMode, setAccessToken, setLoginMode } from "./session";
import { AUTH_HINT_KEY, CSRF_CACHE_KEY, cookieSessionHint, csrfHeaderWithFallback, markCookieSession, markCsrfToken } from "./cookieAuth";

/**
 * `clearSession()` is the one teardown every logout, fatal-401 and impersonation
 * exit already routes through. Before this, the two keys the cookie migration
 * added were cleared by their own modules — which nothing called — so both
 * survived a logout.
 *
 * The assertions here are about *residue*, which is the kind of bug that never
 * shows up in a feature test: everything works, and the next person to use the
 * machine inherits state.
 */

beforeEach(() => {
  localStorage.clear();
});

describe("clearSession removes every key the cookie migration added", () => {
  it("clears the auth hint", () => {
    markCookieSession();
    expect(cookieSessionHint()).toBe(true);

    clearSession();

    // Left behind, the next boot asks /auth/me, gets 401, and flashes the login
    // page at a signed-out user on a shared machine.
    expect(cookieSessionHint()).toBe(false);
    expect(localStorage.getItem(AUTH_HINT_KEY)).toBeNull();
  });

  it("clears the CSRF fallback cache", () => {
    markCsrfToken("csrf-value");
    expect(csrfHeaderWithFallback()).toEqual({ "X-CSRF-Token": "csrf-value" });

    clearSession();

    // Not a credential, but it is the value that proves origin. A stale one lets
    // a header satisfy a double-submit check that should have failed.
    expect(localStorage.getItem(CSRF_CACHE_KEY)).toBeNull();
    expect(csrfHeaderWithFallback()).toEqual({});
  });

  it("still clears the session keys it always did", () => {
    setAccessToken("tok");
    setLoginMode("tenant");

    clearSession();

    expect(getAccessToken()).toBeNull();
    // Falls back to the documented default, not to whatever was set before.
    expect(getLoginMode()).toBe("tenant");
  });

  it("leaves no key at all matching the migration's namespace", () => {
    markCookieSession();
    markCsrfToken("x");
    setAccessToken("tok");

    clearSession();

    const remaining: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key) remaining.push(key);
    }
    expect(remaining.filter((k) => k.startsWith("flowops.") || k.startsWith("flowops_"))).toEqual([]);
  });
});
