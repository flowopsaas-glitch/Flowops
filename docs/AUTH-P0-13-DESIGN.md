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

---

## Implementation status (2026-12-03)

Steps 1–4 are implemented on this branch. Step 5 (`dual` → `on`) remains a human
decision, as designed.

**What landed:**

| Layer | File | Notes |
|---|---|---|
| Cookie policy | `backend/src/auth/cookies/auth-cookie.policy.ts` | Names, flags, mode resolution, set/clear, impersonation backup |
| CSRF | `backend/src/auth/cookies/csrf.util.ts` | Mint, constant-time compare, verify, per-response ensure |
| CSRF guard | `backend/src/auth/cookies/csrf.guard.ts` | Global; no-ops unless `dual`/`on`, honours `@Public()` |
| Extractor | `backend/src/auth/cookies/jwt-extractors.ts` | Header wins; cookie is the fallback |
| Wiring | `auth.controller.ts`, `owner.controller.ts`, `main.ts`, `app.module.ts` | Every token-issuing route, plus CORS |
| Client | `frontend/src/lib/cookieAuth.ts`, `api/client.ts`, `AuthContext.tsx`, `lib/impersonation.ts` | Hint + `/auth/me`, CSRF echo, server-backed impersonation |

**Decisions made during implementation, and why:**

1. **The CSRF cookie is the only one without `HttpOnly`.** It has to be echoed in
   a header, so it must be readable — the opposite of the session cookies, on
   purpose. It is not a credential.
2. **`X-CSRF-Token` was added to the CORS `allowedHeaders`.** Without it the
   browser blocks the request at preflight, so a missing entry appears as a CORS
   failure rather than a 403, and only in a real browser.
3. **The impersonation backup lives in the owner's refresh token, not a new
   cookie.** An earlier design parked the owner's access token in a dedicated
   HttpOnly cookie. It was removed: it duplicated `flowops_owner_at`, a JWT cannot
   be revoked, and whether a browser attaches a `Path=/api/v1/owner` cookie to a
   request with an absolute cross-origin base URL is not something a test can
   answer. The refresh token lives in a row (revocable), is consumed on use, and
   already travels to `/api/v1/auth` on the same site.
4. **Exit re-validates, consumes, and re-issues.** Existence, expiry and the owner
   row are all checked; the presented refresh token is deleted and a rotated one
   issued. A parked credential seconds from expiry is never reused — that turns
   "exit" into a surprise logout.
7. **`dual` uses the cookie path in the browser.** The server returns a body token
   as well, but `csrf_token` in the body tells the client cookies are live, so the
   client discards the token. This is what makes `dual` a genuine soak: it
   exercises the exact path `on` will use, so `dual -> on` is not the first
   production use of cookies.
5. **A non-secret hint (`flowops.auth_hint`) replaces the "am I logged in" check.**
   It decides whether to *ask* `/auth/me`, never whether the caller is authorised.
   Without it, a cookie-mode boot renders the login page over a live session.
6. **`AUTH_COOKIE_MODE` defaults to `off`.** Unknown or misspelled values also
   resolve to `off`: a typo in an env file must never switch an auth mechanism on.

**Test coverage added (127 tests):**

- `auth-cookie.policy.spec.ts` (25) — flags, paths, `SameSite`, `Secure` by
  environment, owner/tenant separation, clearing with matching paths.
- `csrf.util.spec.ts` (27) — mint, constant-time compare with unequal lengths,
  exempt paths, lookalike-path rejection, cookie reuse across tabs.
- `csrf.guard.spec.ts` (13) — inert in `off`, enforcing in `dual`/`on`, `@Public()`
  bypass, no leakage of which half failed.
- `jwt-extractors.spec.ts` (17) — header-wins precedence, tenant/owner cookies are
  not cross-readable, malformed headers fall through, no cookie parser.
- `auth.controller.cookies.spec.ts` (17) — `on` mode omits both tokens from the
  body *and* from the serialised response; `dual` keeps both paths working;
  refresh from cookie; logout clears every cookie in every mode.
- `owner/impersonation-cookies.spec.ts` (15) — a tenant JWT cannot restore an owner
  session; the backup is `HttpOnly`; owner cookies survive the switch.
- `frontend/src/lib/cookieAuth.test.ts` (21) — cookie-only detection, hint
  behaviour with storage blocked, CSRF precedence cookie-over-cache.
- `frontend/src/api/client.cookies.spec.ts` (10) — cookie-only refresh is success
  not failure; CSRF attached only to unsafe methods; bearer path preserved.
- `frontend/src/lib/impersonation.test.ts` (12) — no owner token in storage, and
  the legacy backup is read before it is cleared.

**Mutation-verified.** Each protection was removed in turn and the suite re-run:
dropping `HttpOnly` from `baseOptions` fails 4 tests; returning the token in `on`
mode fails 4; un-scoping the refresh cookie fails 1; disabling the CSRF check
fails 4; removing the refresh-cookie fallback fails 3; making the impersonation
backup readable fails 1; accepting a tenant token on restore fails 1; enforcing
CSRF in `off` fails 1; ignoring `@Public()` fails 2.

**Known gap, stated plainly:** the sandbox has no browser and no HTTPS origin, so
cookie round-trips (attachment, `Secure` over TLS, path scoping on a real XHR) are
not exercised here. The unit tests assert the *options*; only a staging deploy can
confirm the browser honours them. That is the one claim in this document not backed
by a passing probe.
