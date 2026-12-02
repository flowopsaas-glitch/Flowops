# P0 #13 — Taking the bearer token out of JavaScript's reach

**Status:** design. Not implemented yet.
**Finding:** `frontend/src/lib/session.ts:143` writes the access token to `localStorage`.
**Evidence it is live today:** the only `httpOnly` cookie in the backend is
`sso.service.ts:172`, and that is SSO *state binding*, not the session. Normal
login returns `access_token` in the response body (`auth.service.ts:153`), so the
token has to live somewhere JavaScript can read it.

---

## What is actually at stake

A token in `localStorage` is readable by:

- any script on the origin, including a compromised npm dependency;
- anything that reaches the page through an unescaped sink;
- a malicious browser extension, on every page of the app.

The blast radius is not "one request". It is the whole session, for four hours
at `JWT_EXPIRES_IN='4h'` (`auth.service.ts:528`), refreshable for up to thirty
days. There is no server-side way to notice the theft: the token is a bearer
credential and whoever holds it *is* the user.

That is the argument for `httpOnly`. It is not that cookies are magic — it is
that JavaScript stops being able to read the credential at all, so the theft
path is removed rather than narrowed.

---

## Two constraints that shape the design

**1. The frontend must know whether it is logged in.**

If the token is `httpOnly`, `localStorage` no longer tells the app who is signed
in. That knowledge has to come from the server. This is the single most common
way a cookie migration half-works: it logs you in, then the app renders a login
page over the top because nothing in storage says "you're authenticated".

The answer is `GET /auth/me` as the source of truth on boot, with the non-secret
user profile still cached for fast paint. The cached profile becomes a *hint*,
never the authority.

**2. Impersonation swaps tokens in JavaScript.**

`frontend/src/lib/impersonation.ts:49` calls `setAccessToken(tenantToken)` and
`:70` restores the owner's token on exit. With an `httpOnly` cookie, JS cannot
perform that swap — which is a good thing for the same reason it breaks the
current flow.

The server already has the endpoint, `POST /owner/impersonate/:tenantId`
(`owner.controller.ts:86`), which mints a scoped token with an
`impersonatedBy` claim and writes an audit row. Impersonation becomes a
*server-side state change*: the endpoint returns `Set-Cookie` for the tenant
identity and the owner's identity is retained server-side (or in a second,
equally `httpOnly`, owner cookie) for restoration. This is strictly more secure
than today — the tenant token never touches JS at all.

---

## The design

### Cookies

| Cookie | Contents | TTL | Flags |
|---|---|---|---|
| `flowops_at` | access JWT | 15 min | `HttpOnly; Secure; SameSite=Lax; Path=/` |
| `flowops_rt` | refresh token | 30 days | `HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth` |
| `flowops_owner_at` | owner access JWT | 15 min | as `flowops_at` |
| `flowops_csrf` | random, **not** httpOnly | session | `Secure; SameSite=Lax` |

Two deliberate choices:

- **`SameSite=Lax` on the access cookie, not `Strict`.** `Strict` would drop the
  cookie on any top-level navigation into the app from an email or a
  notification link, producing a "I clicked my link and it logged me out" bug
  that is very hard to attribute. `Lax` covers the CSRF case that matters
  (cross-site form POST) while surviving ordinary navigation.
- **`Path=/api/v1/auth` on the refresh cookie.** The refresh token is the
  long-lived credential and only `/auth/refresh` needs it. Scoping it to that
  path means it is not sent with the other ~99% of requests, which shrinks the
  surface where it can be logged by an intermediary or a misconfigured proxy.

### CSRF

`SameSite=Lax` already blocks cross-site POSTs from a plain form. It does not
cover every case (older browsers, same-site subdomain attacks), so the
double-submit pattern is kept as a second lock:

- Server sets `flowops_csrf` (readable by JS — that is the point).
- Client `client.ts` echoes it in `X-CSRF-Token` on state-changing requests.
- Server compares header to cookie, constant-time, and rejects with 403.

This is cheap, stateless, and independent of the session.

### Why 15 minutes, not 4 hours

The access token is the thing that gets stolen. Shrinking its life to 15 minutes
does not prevent theft, but it caps the useful window and forces the attacker to
also steal the refresh token — which is `Path`-scoped and `SameSite=Strict`.

`client.ts` already has a shared-refresh queue with 401 retry
(`client.ts:94-104`), so a shorter token is invisible to the user. **This part
can ship on its own**, before any cookie work, and is the fastest way to cut
exposure today.

### What the frontend stops doing

- `setAccessToken` / `getAccessToken` remain as the API surface for the transition,
  but the token becomes memory-only (`memoryToken` already exists at
  `session.ts:71`) and never reaches storage.
- `client.ts` sends `withCredentials`, and drops the `Authorization` header on
  browser requests.
- The six direct `getAccessToken()` call sites (`ownerSession.ts`,
  `impersonation.ts`, `AIOpsCopilot.tsx`, `TenantUsersRolesPage.tsx`) each need a
  cookie-safe path. `AIOpsCopilot` and `TenantUsersRolesPage` appear to read the
  token only to build an `Authorization` header inline — those simply delete the
  header.

### Rollout behind a flag

`AUTH_COOKIE_MODE=off|dual|on`, default `off`.

- **off** — today's behaviour exactly. Nothing changes.
- **dual** — server sets cookies *and* still returns tokens in the body; the
  frontend prefers cookies, falls back to the body. Both work, so a rollback is
  a config change, not a deploy.
- **on** — body tokens omitted.

`dual` is the safety valve, and it is the reason this is shippable at all given
I cannot exercise the real browser flows here.

---

## Test plan

I have a working local harness now (Jest + the repo's own Prisma stub, with a
local-only `bcryptjs` mapping because this sandbox has no C++ toolchain). Baseline
before touching anything: **270 suites, 5454 tests, all passing.**

New coverage:

1. **Cookie flags** — assert `httpOnly`, `secure`, `sameSite`, `path`, `maxAge`
   per cookie. A regression that drops `httpOnly` is exactly the bug this exists
   to prevent, and it is invisible to every functional test.
2. **Extractor precedence** — cookie wins over header; header still works when no
   cookie is present (`dual` mode); neither → 401.
3. **The token is not in the body** when mode is `on`.
4. **The token is not in storage** — a frontend test asserting `localStorage`
   has no token after login. This is the regression test for the actual finding.
5. **CSRF** — missing header on a POST → 403; mismatched header → 403; correct → pass.
6. **Refresh rotation still works** with the cookie round-trip, including the
   existing reuse-detection path (`auth.service.ts:418`).
7. **Impersonation** — start switches identity server-side; exit restores owner.
8. **Logout clears all four cookies.**

---

## What I am not doing, and why

- **Not deleting the bearer extractor.** E2E (`logistics-full-stack.e2e-spec.ts`),
  the driver portal bundle and the mobile/API consumers all use headers. Removing
  it breaks them. Cookies are added alongside; the header path stays.
- **Not promising zero risk on the first deploy.** This changes authentication on
  five login surfaces. It goes out in `dual`, and `on` is a later decision made
  with evidence from real traffic.
- **Not touching the login pages' UX.** Same screens, same behaviour to the user.

---

## Order of work

1. Shorten `JWT_EXPIRES_IN` default 4h → 15m; verify the refresh queue holds.
   *Small, independent, shippable immediately.*
2. Backend: cookie issuance, extractor that prefers cookie, CSRF middleware,
   flag. Tests first.
3. Frontend: `withCredentials`, drop auth header, `/auth/me` as boot authority.
4. Impersonation through the server endpoint.
5. `dual` → `on` after the browser flows are exercised by a human.

Steps 1 and 2 are the ones that matter. Step 5 is a decision, not code.
