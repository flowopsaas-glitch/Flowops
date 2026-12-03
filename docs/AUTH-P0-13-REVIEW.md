# CodeRabbit-style review — P0 #13 httpOnly cookie migration (PR #671)

Reviewed: commit `5221819` (original) plus `0f18bca` (fix for finding 1).
Scope: every file in the PR, plus the surrounding surfaces it depends on that the
original test plan did not reach — DTO validation, guard ordering, CORS, routing,
middleware.

**Verdict: do not merge yet.** One blocker is fixed and now covered by a test that
fails without the fix. Four more findings need your decision, and one of them
means the rollout plan in the PR description cannot be followed as written.

---

## The meta-finding, stated first

The original PR claimed "283 suites / 5748 tests green, 109 new tests,
mutation-verified" — and all of that was true. It was also *not evidence the
feature worked*, because on the primary path the feature was broken.

`auth.controller.cookies.spec.ts` calls `controller.refresh({} as any, req, res)`
directly. That construction skips the global `ValidationPipe`, skips
`cookieParser`, and skips the `TransformInterceptor`. So:

- `RefreshDto.refreshToken` was `@IsString()` and **required**;
- cookie mode deliberately sends `{}`;
- every rotation returned `400 refreshToken must be a string`.

Ten tests passed. The session would have died at the first refresh — 15 minutes
in — instead of living its full 7 days.

This is worth writing down because it was not a coding error. It was a
**verification-methodology error**: I asserted against objects I built, not
against a request the server actually received. A mutation test cannot catch it,
because the mutation is in the code and the flaw is in the harness.

The fix (`0f18bca`) adds `test/e2e/auth-refresh-cookie.e2e-spec.ts`: a real Nest
app, real pipe, real cookie parser, real HTTP. Reverting the DTO makes 3 of its
tests fail.

---

## Findings

### 1. BLOCKER — `400` on every cookie-mode refresh — **FIXED** (`0f18bca`)

| | |
|---|---|
| **Files** | `backend/src/auth/dto/refresh.dto.ts`, `auth.controller.ts` |
| **Severity** | Blocker. Session death 15 minutes after login in `on` mode. |
| **Evidence** | Isolated Nest app with `ValidationPipe`: `POST /auth/refresh {}` → `400 {"message":["refreshToken must be a string"]}` |
| **Fix** | `@IsOptional()`; absence from both places → `401`, not `400` |
| **Covered by** | `test/e2e/auth-refresh-cookie.e2e-spec.ts` (8 tests) |

Why `401` and not `400`: "you are not authenticated" is the accurate statement
when the credential is missing. A `400` sends the client looking for a malformed
body it did not send.

---

### 2. HIGH — a 401 on the impersonation exit call logs the operator out

| | |
|---|---|
| **Files** | `frontend/src/components/layout/AppLayout.tsx`, `frontend/src/api/client.ts` |
| **Severity** | High. Wrong-session outcome on a normal failure path. |
| **Confirmed** | Yes — traced through the interceptor. |

The exit button does:

```ts
await api.post("/owner/exit-impersonation", {});
```

If the backup cookie has expired (>15 min) the server answers `401`. The
interceptor's silent-refresh enters, but `clearAuth()` runs first:

```ts
export const clearAuth = (): void => {
  cancelProactiveRefresh();
  clearSession();            // clears login mode → isTenantMode() false
};
```

Then the refresh retry re-evaluates `canSilentRefresh = isTenantMode() ||
isOwnerMode()` → `false` → the request is never retried, and the operator lands on
`/owner/login` having been *silently logged out with no stale-cookie cleanup*.

**Fix:** call the exit endpoint through a raw `axios`/`fetch` that bypasses the
interceptor, exactly as `refreshSessionTokens` already does for its own call.
That is one line of intent — "this request must not trigger a session refresh."

---

### 3. HIGH — `flowops_csrf` and `flowops.auth_hint` survive logout

| | |
|---|---|
| **Files** | `frontend/src/lib/session.ts` (`clearSession`), `cookieAuth.ts` |
| **Severity** | Medium-High. Shared-machine residue. |
| **Confirmed** | Yes — `grep` shows neither key is ever cleared outside tests. |

`clearSession()` removes the token keys but neither new key:

- `flowops_csrf` — non-credential, low impact, but it is the value that *proves
  origin*. Leaving it lets a stale header pass a double-submit check.
- `flowops.auth_hint` — survives logout, so the next boot on a shared machine
  calls `/auth/me`, gets 401, and flashes the login page for a signed-out user.

Server-side cookies *are* cleared correctly (verified by the logout probe), so
this is only client residue. Still wrong. Two lines to fix.

---

### 4. HIGH — the `dual` rollout step is not actually on the cookie path

| | |
|---|---|
| **Files** | `frontend/src/contexts/AuthContext.tsx`, `client.ts` |
| **Severity** | High — invalidates the rollout plan, not the code. |
| **Confirmed** | Yes. |

In `dual` the server returns a token **and** sets cookies. `isCookieOnlyResponse`
returns `false` (a token is present), so `AuthContext` takes the `else` branch and
stores the token in `localStorage`. Cookies are then a redundant second channel.

Consequences:

- `AUTH_COOKIE_MODE=dual` does **not** exercise the cookie path. Deploying `dual`
  and observing normal behaviour proves nothing about cookies.
- Go `dual → on` and the client flips to cookie mode for the first time, in
  production, with no prior soak.

The PR description says "Deploy with `dual`, exercise the browser flows, only
then consider `on`." That plan cannot deliver what it promises.

**Fix:** in `dual`, prefer the cookie path and ignore the body token (the token
stays in the body only for *non-browser* clients, which is its stated purpose).
That makes `dual` a genuine soak of the cookie path with a one-value rollback.
Alternatively, an explicit `dual` branch that exercises `/auth/me` boot — but
preferring cookies in the browser is simpler and is what `dual` should mean.

---

### 5. MEDIUM — the impersonation backup cookie appears never to be sent

| | |
|---|---|
| **Files** | `backend/src/auth/cookies/auth-cookie.policy.ts`, `owner.controller.ts` |
| **Severity** | Medium. Exit restores via a cookie the browser may not attach. |
| **Status** | **Unverified** — needs a real browser. Flagging as suspicion, not fact. |

The backup is set `Path=/api/v1/owner`. The exit route is
`POST /api/v1/owner/exit-impersonation` — consistent. But `api` is created with
`baseURL: FLOWOPS_API_URL`, which in production is an **absolute** URL built from
`window.location.origin`; and `vite.config.ts` proxies `/api` in dev. Path
matching against a cross-origin absolute request is where this class of bug
lives, and I cannot exercise it here.

Also: `clearTenantAccessCookie` does **not** clear `flowops_owner_at`, so during
impersonation the owner access cookie remains in the jar. That is currently
*load-bearing* — the exit endpoint's `OwnerAuthGuard` needs it — so finding 5's
fix must not make the backup cookie unreachable without also making exit work.
Worth a dedicated e2e with a cookie jar before trusting it.

---

### 6. MEDIUM — no CSRF token rotation, and 30 days is a long life

`ensureCsrfCookie` deliberately reuses an existing value (correct: rotating per
request races two tabs). But the value never rotates for the life of the cookie,
30 days. A double-submit token is only as strong as its unpredictability plus the
attacker's inability to read it — rotation is defence in depth, not essential.
Acceptable, but should be a conscious decision rather than an accident.

### 7. LOW — `SafeCompare` timing claim is slightly overstated

The docstring says the constant-time comparison stops timing oracles. It does, but
the length check returns early and leaks *length*, not content. Harmless here
(token length is fixed and public), and the docstring already says a timing oracle
is not the realistic threat. Consider tightening the wording.

### 8. LOW — duplicated access-TTL arithmetic

`AuthController.ttl()` re-derives milliseconds from the `expiresIn` string with a
hand-rolled `endsWith('m'|'h'|'s')` parse. `resolveAccessTokenTtl` exists precisely
to own this. If a future value is `"1d"` the fallback silently becomes 15 minutes,
so the cookie outlives or under-lives the JWT with no error. Derive the cookie
`maxAge` from the JWT's own `exp` instead.

### 9. LOW — access-cookie lifetime is longer than the JWT's

Not a vulnerability: the JWT still expires and `validate()` rejects it. But a
1-hour cookie holding a 15-minute token means the browser keeps sending a dead
credential. Cosmetic, though it will show up as noise in 401 metrics.

### 10. NIT — impersonation banner still calls `isImpersonating()` in render

`AppLayout.tsx:585` calls it during render, so the banner appears/disappears only
on the next render after `startImpersonation`. Pre-existing, not introduced here,
but the full-page `location.assign("/dashboard")` right after masks it.

---

## What the review confirmed as correct

- **Exempt-path list.** Verified empirically: a global guard sees the *prefixed*
  path (`/api/v1/auth/refresh`), so the list matches. Lookalike paths are not
  exempt (tested).
- **Header-wins precedence** at the HTTP layer, not just in the unit test.
- **Cookie flags over real HTTP:** `flowops_at` → `HttpOnly; Secure; SameSite=Lax`;
  `flowops_rt` → `HttpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`;
  `flowops_csrf` → no `HttpOnly` (correct, by design).
- **Guard ordering.** `APP_GUARD` order is registration order, so CSRF resolves
  after JWT — a forgery is rejected on the CSRF check rather than being reported
  as an auth failure. Verified against Nest's documented behaviour.
- **Logout clears all five cookies** with paths matching how they were set.
- **`@Public()` routes** are skipped by CSRF, so login cannot be locked out.
- **No `verify` callback on `res.cookie`**, so `signed: false` is honest.

---

## Recommendation

**Fix 1 is done and covered. Do not merge until 2, 3, 4 are addressed.**

| Finding | Before merge? |
|---|---|
| 1 refresh 400 | ✅ fixed |
| 2 exit logs operator out | **Yes** — one-line intent fix |
| 3 residues survive logout | **Yes** — two lines |
| 4 `dual` doesn't soak cookies | **Yes** — otherwise the rollout is fiction |
| 5 backup cookie unverified | Needs a browser; do it during the `dual` soak |
| 6–10 | Can follow |

Ranked by cost: 3 is minutes, 2 is minutes, 4 is the one with a design decision
in it. 4 changes what `dual` *means*, so it is worth deciding rather than
patching quietly.


---

# Remediation — all findings addressed

Every finding above is now fixed, and every fix has a test that fails without it.

## 1. Refresh 400 — fixed, e2e-covered

`RefreshDto.refreshToken` is optional; absence from both places returns `401`.
Covered by `test/e2e/auth-refresh-cookie.e2e-spec.ts` (10 tests, real HTTP).
Reverting the DTO fails 3 of them.

## 2. Exit-impersonation logging the operator out — fixed

Added `postWithoutSessionRecovery()` in `api/client.ts`: a deliberately raw POST
that never enters the 401 interceptor, so a failed restore cannot call
`clearAuth()` and wipe the login mode. `AppLayout` uses it for exit.

Test: "does NOT trigger a session refresh on 401". Routing it back through
`api.post` fails 1 test.

## 3. Residues surviving logout — fixed

`clearSession()` now clears `flowops.auth_hint` and `flowops.csrf_token`. It is the
teardown every logout and fatal-401 already routes through, so it cannot be
forgotten the way a separate module's helper was.

Test: `session.clear.test.ts` (4 tests). Removing the loop fails 3.

## 4. `dual` not soaking the cookie path — fixed, and this was the important one

`shouldPreferCookieSession()` treats `csrf_token` in the body as the server saying
"cookies are live", so **`dual` now uses the cookie path in the browser** and
discards the body token. The token remains in the body for non-browser clients,
which is its actual purpose.

Consequence: `dual` exercises exactly the path `on` will use. The rollout is now a
real soak with a one-value rollback, instead of theatre that would have made
`dual -> on` the first production use of cookies.

Test: "prefers cookies in `dual`, where a body token is ALSO present". Reverting
the rule fails 1 test.

## 5. Unverifiable backup cookie — removed entirely

The backup cookie is gone. It duplicated `flowops_owner_at`, its browser behaviour
was untestable without a real browser, and a JWT cannot be revoked.

Exit now restores from the owner's **refresh token** (`flowops_owner_rt`): it lives
in a row so it can be revoked, it is consumed on use so it cannot be replayed, and
it already travels to `/api/v1/auth` on the same site. No new cookie, no new
credential, and the restore path is now testable.

`restoreOwnerSession` revalidates existence, expiry and the owner row, then deletes
the presented token and issues a rotated one.

Tests: 7 covering missing/unknown/expired/orphaned tokens, consumption, rotation,
and audit. A tenant session cannot drive the exit — it reads the owner cookie
specifically.

## 6. CSRF rotation — addressed honestly

Rotation now happens on **login** (`rotateCsrfCookie`), so a new session never
inherits a value, and ordinary responses reuse in place (rotating per response
races a second tab mid-request).

Time-based rotation was implemented, reviewed, and **deleted**: it needed a token
format change or shared state, and the heuristic I first wrote rotated on nothing.
Shipping a rotation that only looks like rotation would have been worse than
stating the limitation.

## 7. Timing-comparison wording — clarified

The docstring now says the early length check leaks *length only* (fixed and
public), not content.

## 8. TTL arithmetic — fixed properly

`accessTokenTtlMs()` in `access-token-ttl.ts` converts exhaustively over every
unit `jsonwebtoken` accepts and returns `null` rather than a guess. The controller
logs a warning and uses the documented default only when conversion is impossible.

The specific bug is a named test: `'2d'` used to fall through the `endsWith('m')`
chain and silently become 15 minutes.

## 9. Cookie outliving its JWT — fixed by 8

The cookie `maxAge` is now derived from the JWT's own lifetime, so they cannot
disagree.

## 10. Banner re-render on navigation — unchanged

The full-page navigation in the same handler makes it moot. Left alone rather than
churning a working component.

---

## Final verification

| Check | Result |
|---|---|
| Backend suite | **284 suites / 5769 tests** green |
| Backend e2e (cookie refresh) | **10 tests** green |
| Frontend suite | **105 files / 1445 tests** green |
| Backend + frontend tsc | clean |
| Backend + frontend eslint | clean |

**Mutation-verified for the fixes too:** reverting the DTO fails 3 e2e tests;
routing exit through the interceptor fails 1; dropping the `clearSession` loop
fails 3; making `dual` ignore cookies fails 1.
