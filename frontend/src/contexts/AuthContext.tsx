import {
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { AuthContext } from "./auth-context";
import api, {
  clearClientSession,
  getToken,
  isTenantMode,
  setLoginMode,
  setRefreshToken,
  setToken,
  scheduleProactiveRefresh,
} from "../api/client";
import { getRefreshToken, getStoredUser, setStoredUser } from "../lib/session";
import { isFatalAuthFailure } from "../lib/tokenLifecycle";

/** Login modes the backend distinguishes between. */
export type LoginMode = "tenant" | "owner";

/**
 * Subset of company fields embedded on the `/auth/me` response. The backend
 * returns this nested under `user.company` so pages can render banners and
 * billing summaries without a separate fetch.
 *
 * Kept loose intentionally — billing fields are still maturing on the
 * backend side. Mark unknown fields as optional rather than `any`.
 */
export type UserCompanySummary = {
  id?: number | string;
  name?: string | null;
  /** ISO 4217 code, e.g. "ZAR". */
  currency?: string | null;
  /** Display plan label (e.g. "Starter", "Pro"). */
  plan?: string | null;
  /** "active" | "trialing" | "past_due" | "canceled" — backend-defined. */
  status?: string | null;
  trialEndsAt?: string | null;
  trialStartedAt?: string | null;
  /** Days left in trial (null = not on trial / paid plan). */
  trialDaysLeft?: number | null;
  trialExpired?: boolean;
  isOnTrial?: boolean;
  baseTierPrice?: number | null;
  perUserPrice?: number | null;
  defaultVatRate?: number | null;
  autoInvoiceEnabled?: boolean | null;
};

/**
 * Shape of `/auth/me`. Conservative on documented fields; tolerant of
 * undocumented ones via `unknown` rather than `any`.
 */
export type User = {
  id: number | string;
  email: string;
  role?: string;
  /** Tenant id (for tenant users) or null for platform owners. */
  companyId?: number | string | null;
  /** Embedded company summary (see `UserCompanySummary`). */
  company?: UserCompanySummary | null;
  /** Display name if the backend supplies one. */
  name?: string | null;
  /** Platform-level super-admin flag (read by RBAC consumers). */
  isSuperAdmin?: boolean;
  /** "Ultimate owner" flag — the original platform-creator account. */
  isUltimateOwner?: boolean;
  /** Optional per-user nav-permission overrides set by a tenant admin. When
   *  present, these take precedence over the role defaults. Accepts either the
   *  `permissions` or `navPermissions` key the backend may use. */
  permissions?: Record<string, boolean> | string[] | null;
  navPermissions?: Record<string, boolean> | string[] | null;
};

export type LoginArgs = {
  email: string;
  password: string;
  /** Defaults to `"tenant"` when omitted. */
  mode?: LoginMode;
};

export type AuthContextValue = {
  /** True while we're checking the bootstrap token against `/auth/me`. */
  booting: boolean;
  /** Authenticated user, or `null` when not signed in. */
  user: User | null;
  /** Convenience: `Boolean(user)`. */
  isAuthenticated: boolean;
  /** Posts to `/auth/login` (or `/auth/owner-login`) and stores the session. */
  login: (args: LoginArgs) => Promise<void>;
  /** Clears the session locally and notifies the backend. */
  logout: () => void;
  /** Re-fetches `/auth/me`. Call after profile updates. */
  refreshMe: () => Promise<void>;
};


type LoginResponse = {
  access_token?: string;
  accessToken?: string;
  token?: string;
  refresh_token?: string;
  refreshToken?: string;
  user?: User;
} & Partial<User>;

export function AuthProvider({ children }: { children: ReactNode }) {
  // Booting only means "tenant session hydration is in flight". With no
  // token, or in owner/driver mode, there is nothing to hydrate, so the
  // initial value is already false and refreshMe needs no synchronous
  // setState on those paths.
  const [booting, setBooting] = useState(() => Boolean(getToken()) && isTenantMode());
  // Seed from the cached profile, not null.
  //
  // WHY: `isAuthenticated` is `!!user` (below), and ProtectedRoute redirects when
  // it is false. Seeding null meant that ANY failed /auth/me — including a
  // network blip on a train — left user null and bounced a perfectly valid
  // session to /login. The previous fix in this file stopped CLEARING the
  // session on transient errors but left this hole: the token survived, and the
  // user was redirected anyway.
  //
  // The cached profile is not authority. `/auth/me` overwrites it moments later
  // and a fatal 401 clears it. It only prevents a wrong redirect during the
  // window where the server has not answered.
  const [user, setUser] = useState<User | null>(() =>
    Boolean(getToken()) && isTenantMode() ? getStoredUser<User>() : null,
  );

  const refreshMe = useCallback(() => {
    if (!getToken()) {
      return Promise.resolve();
    }
    // Only tenant users have a `/auth/me`. Owner and driver sessions are
    // validated by their own guards/endpoints — calling the tenant `/auth/me`
    // with their token 401s, and the catch below would wipe a perfectly valid
    // session (bouncing owners back to /login). Skip tenant hydration unless
    // we're actually in tenant mode.
    if (!isTenantMode()) {
      return Promise.resolve();
    }
    return api.get<User>("/auth/me")
      .then((res) => {
        setUser(res.data);
        // Keep the cached profile fresh; it is what the NEXT boot hydrates from.
        setStoredUser(res.data);
      })
      .catch((err) => {
        // Only a rejected credential ends the session. The old handler cleared
        // on ANY failure, so a flaky connection at boot logged the user out and
        // made them sign in again. The api client already retries transient
        // failures; anything that reaches here and is not a 401/403 should
        // leave the stored session intact and let a later request decide.
        if (isFatalAuthFailure(err)) {
          clearClientSession();
          setUser(null);
        }
        // Anything else: keep the hydrated user. The session is still valid
        // until the server says otherwise, and the next request will decide.
      })
      .finally(() => {
        setBooting(false);
      });
  }, []);

  useEffect(() => {
    // A reload restores the token from storage but arms no timer, so the first
    // expiry would fall back to the reactive path. Re-arm on hydration.
    scheduleProactiveRefresh();
    void refreshMe();
  }, [refreshMe]);

  const login = useCallback(async (args: LoginArgs) => {
    const mode: LoginMode = args.mode ?? "tenant";
    const endpoint = mode === "owner" ? "/auth/owner-login" : "/auth/login";
    const { data } = await api.post<LoginResponse>(endpoint, {
      email: args.email,
      password: args.password,
      mode,
    });

    const token = data.access_token ?? data.accessToken ?? data.token;
    if (!token) {
      throw new Error("Login response did not contain an access token");
    }
    setToken(token);
    setRefreshToken(data.refresh_token ?? data.refreshToken ?? null);
    setLoginMode(mode);
    // Arm proactive refresh now that a token exists. Without this the app
    // relies entirely on the 401 path, which at a 15-minute lifetime means a
    // doomed request every quarter hour instead of a quiet refresh.
    scheduleProactiveRefresh(token);

    // The backend sometimes returns `{ user }`, sometimes the user fields are
    // flattened on the response root. Accept both.
    const nextUser: User | null = data.user
      ? data.user
      : data.email
        ? {
            id: data.id ?? "",
            email: data.email,
            role: data.role,
            companyId: data.companyId ?? null,
            name: data.name ?? null,
          }
        : null;
    setUser(nextUser);
  }, []);

  const logout = useCallback(() => {
    const token = getToken();
    const refreshToken = getRefreshToken();
    // Snapshot credentials before wiping client session synchronously so
    // navigation to /login never races with a lingering in-memory token.
    clearClientSession();
    setUser(null);
    void api
      .post(
        "/auth/logout",
        refreshToken ? { refreshToken } : {},
        token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
      )
      .catch(() => undefined);
  }, []);

  const value: AuthContextValue = {
    booting,
    user,
    isAuthenticated: !!user,
    login,
    logout,
    refreshMe,
  };

  return (
    <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
  );
}
