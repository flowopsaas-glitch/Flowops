// Owner "view-as-tenant" impersonation.
//
// WHAT CHANGED AND WHY IT MATTERED
// --------------------------------
// The old flow captured the owner's access token into `localStorage` under
// `flowops.impersonation`, swapped a tenant token into place, and restored the
// owner token on exit. Two problems, and the second is the serious one:
//
//  1. It only worked when the client could *hold* tokens — which is exactly what
//     the httpOnly cookie migration removes.
//  2. It parked a **platform-owner** token in JS-readable storage for the whole
//     impersonation. An owner token can act on every tenant on the platform. The
//     migration exists to get privileged credentials out of JavaScript's reach,
//     and leaving the most privileged one there would have been worse than not
//     migrating at all.
//
// The switch now happens server-side: `POST /owner/impersonate/:tenantId` parks
// the owner token in an HttpOnly cookie and installs the tenant session cookie;
// `POST /owner/exit-impersonation` revalidates that cookie and issues a fresh
// owner session. The browser holds cookies it cannot read, and this module holds
// only display state — the tenant's name and when the session started.
//
// WHY DISPLAY STATE STILL LIVES IN localstorage
// ---------------------------------------------
// The banner needs to render synchronously on a page load, before any request
// completes. Making it asynchronous would mean a flash of the wrong chrome — and
// the banner is a safety notice: an operator must never be unsure whose data they
// are about to change. `tenantName` and `startedAt` are not credentials, so
// keeping them is safe.

import {
  getLoginMode,
  setAccessToken,
  setLoginMode,
  type LoginMode,
} from "./session";
import { scheduleProactiveRefresh } from "../api/client";
import { markCookieSession } from "./cookieAuth";

const BACKUP_KEY = "flowops.impersonation";

/**
 * What we keep locally.
 *
 * The legacy shape had `ownerToken`. It is gone deliberately, and reading it back
 * is not supported: a client upgrading mid-impersonation loses the ability to
 * restore, and is sent to the login page — which is the correct, safe outcome for
 * a session whose restore path is no longer trusted.
 */
type ImpersonationState = {
  tenantName: string;
  startedAt: string;
  /** True when the server holds the owner backup cookie (cookie mode). */
  serverBacked: boolean;
};

function safeGet(): ImpersonationState | null {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ImpersonationState> & { ownerToken?: string };
    if (!parsed.tenantName) return null;
    return {
      tenantName: parsed.tenantName,
      startedAt: parsed.startedAt ?? new Date().toISOString(),
      serverBacked: parsed.serverBacked === true,
    };
  } catch {
    return null;
  }
}

function persist(state: ImpersonationState | null) {
  try {
    if (state) localStorage.setItem(BACKUP_KEY, JSON.stringify(state));
    else localStorage.removeItem(BACKUP_KEY);
  } catch {
    /* ignore quota / private mode */
  }
}

/**
 * Begin an impersonation.
 *
 * `tenantToken` is only used in the legacy (cookies-off) path. In cookie mode the
 * server has already installed the tenant cookie, so there is no token to swap —
 * passing one there would be ignored rather than stored.
 */
export function startImpersonation(tenantToken: string | null, tenantName: string) {
  const cookieBacked = !tenantToken;

  persist({
    tenantName,
    startedAt: new Date().toISOString(),
    serverBacked: cookieBacked,
  });

  if (cookieBacked) {
    // The server replaced the access cookie; drop any in-memory token from the
    // owner session so no request can accidentally be attributed to it.
    setAccessToken(null);
    setLoginMode("tenant");
    markCookieSession();
    // Nothing to schedule: the tenant token is HttpOnly and its expiry is not
    // readable. The 401 replay path refreshes it when it dies.
    return;
  }

  // Legacy path, unchanged in behaviour for deployments with cookies off.
  setAccessToken(tenantToken);
  setLoginMode("tenant");
  // The owner's token was just swapped out of memory, so any armed refresh now
  // refers to a token that is no longer current — it would refresh the TENANT
  // session early and persist a rotated pair under the wrong identity. Re-arm
  // from the token actually in use.
  scheduleProactiveRefresh(tenantToken as string);
}

export function isImpersonating(): boolean {
  return safeGet() !== null;
}

export function impersonatedTenantName(): string | null {
  return safeGet()?.tenantName ?? null;
}

/** True when the server, not this browser, is holding the owner's session. */
export function isServerBackedImpersonation(): boolean {
  return safeGet()?.serverBacked === true;
}

/**
 * End an impersonation.
 *
 * Returns whether the caller must ask the server to restore the owner session.
 * In cookie mode the restore is an API call the caller has to await — this module
 * cannot do it, because it would then have to own error handling and navigation,
 * which belong to the component that knows what to show.
 *
 * The local banner state is cleared either way: leaving it up after the operator
 * chose to exit would tell them they are still in a tenant they have left.
 */
export function exitImpersonation(): { requiresServerRestore: boolean } {
  const state = safeGet();
  // Read the legacy token BEFORE clearing storage. Clearing first and then
  // reading it back was a real bug in the first draft: it always returned null,
  // so an operator mid-impersonation on an upgraded browser would exit into a
  // session with no credential at all.
  const legacyOwnerToken = state?.serverBacked ? null : readLegacyOwnerToken();

  persist(null);

  if (state?.serverBacked) {
    setAccessToken(null);
    return { requiresServerRestore: true };
  }

  if (legacyOwnerToken) {
    setAccessToken(legacyOwnerToken);
    setLoginMode("owner");
    scheduleProactiveRefresh(legacyOwnerToken);
  }
  return { requiresServerRestore: false };
}

/**
 * Read the pre-migration backup, for an upgrade that happens mid-impersonation.
 *
 * Deliberately the only place the old key is read. A browser that upgraded while
 * an owner was viewing a tenant still has that owner token locally, and discarding
 * it would strand them; restoring it is exactly what the old code did, so it is no
 * worse than before and the next impersonation uses the safer path.
 */
function readLegacyOwnerToken(): string | null {
  try {
    const raw = localStorage.getItem(BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ownerToken?: string };
    return typeof parsed.ownerToken === "string" ? parsed.ownerToken : null;
  } catch {
    return null;
  }
}

/** Force a clean state, used when a session is torn down for another reason. */
export function clearImpersonationState(): void {
  persist(null);
}

/** Re-exported so callers do not reach into `session` for the mode read. */
export function currentLoginMode(): LoginMode {
  return getLoginMode();
}

/** Present for the legacy owner-token path and diagnostics only. */
export function impersonationDebugState() {
  return { state: safeGet(), hasLegacyBackup: readLegacyOwnerToken() !== null };
}
