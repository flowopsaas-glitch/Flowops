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
import {
  clearAccessToken,
  clearRefreshToken,
  getRefreshToken,
  getStoredUser,
  setStoredUser,
} from "../lib/session";
import { isFatalAuthFailure } from "../lib/tokenLifecycle";
import {
  cookieSessionHint,
  markCookieSession,
  markCsrfToken,
  shouldPreferCookieSession,
} from "../lib/cookieAuth";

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
  /**
   * Present from the server whenever cookies are enabled. In `on` mode this is
   * the ONLY token-shaped value in the response — it is not a credential, it is
   * the value the client must echo in `X-CSRF-Token`.
   */
  csrf_token?: string;
} & Partial<User>;

/**
 * Should this boot ask the server who we are?
 *
 * Three reasons, in order of reliability:
 *  - a token in memory/storage (the `off`/`dual` path — unchanged behaviour);
 *  - the cookie hint, i.e. a previous session set cookies this tab cannot read;
 *  - a cached profile, in case the hint write was blocked by private mode.
 *
 * Never treat these as authorisation. They decide only whether to ASK. The
 * server's answer is the session.
 *
 * Defined at module scope, not inside the component, because `booting`'s initial
 * value depends on it: computing it inline would either duplicate the condition
 * or force a `setState` during the first render.
 */
function shouldHydrate(): boolean {
  return (Boolean(getToken()) || cookieSessionHint() || Boolean(getStoredUser())) && isTenantMode();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // Booting only means "tenant session hydration is in flight". When there is
  // nothing to hydrate — no token, no cookie hint, owner/driver mode — the
  // initial value is already false and `refreshMe` needs no synchronous
  // `setState`. That matters: a setState inside the mount effect is a cascading
  // render, and the linter is right to flag it.
  const [booting, setBooting] = useState(shouldHydrate);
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
    (Boolean(getToken()) || cookieSessionHint()) && isTenantMode() ? getStoredUser<User>() : null,
  );

  const refreshMe = useCallback(() => {
    // In cookie mode there is no token to check, and requiring one here was the
    // bug that would have made the migration invisible-but-broken: the cookie is
    // HttpOnly, `getToken()` returns null, and the app would never call /auth/me
    // — so it would render the login page over a perfectly valid session.
    if (!shouldHydrate()) {
      // `booting`'s initial value already accounted for this case, so there is
      // nothing to set here.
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
    // Cookies win whenever the server issued them — which is `dual` AND `on`.
    // In `dual` the body still carries a token for API clients; storing it here
    // would take the browser down the bearer path and leave the cookie path
    // unexercised, which made `dual` a soak of nothing. See cookieAuth.ts.
    const useCookies = shouldPreferCookieSession(data);
    if (!token && !useCookies) {
      // Neither a token nor the cookie marker. Something is genuinely wrong with
      // the response, and silently proceeding would show an authenticated UI
      // backed by nothing.
      throw new Error("Login response did not contain an access token");
    }
    if (useCookies) {
      // The credentials are in HttpOnly cookies the browser now holds. There is
      // deliberately nothing to store — storing the body token would be the exact
      // hole this feature closes.
      clearAccessToken();
      clearRefreshToken();
      markCookieSession();
      markCsrfToken(data.csrf_token);
    } else {
      setToken(token as string);
      setRefreshToken(data.refresh_token ?? data.refreshToken ?? null);
    }
    setLoginMode(mode);
    // Arm proactive refresh now that a token exists. Without this the app
    // relies entirely on the 401 path, which at a 15-minute lifetime means a
    // doomed request every quarter hour instead of a quiet refresh.
    // Only schedulable when the client can read an expiry. In cookie mode it
    // cannot, and the 401 replay path is the correct (and cheap) mechanism.
    if (!useCookies) scheduleProactiveRefresh(token as string);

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
    // The request must go out even with no token in storage: in cookie mode the
    // credentials are HttpOnly cookies, and this POST is what tells the server to
    // revoke the refresh token and clear them. Skipping it would leave a live
    // refresh token in the browser after a "logout".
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
