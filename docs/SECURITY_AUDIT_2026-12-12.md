# Security audit: rail, port, road, website (2026-12-12)

Status: source-level audit of branch `arena/21ba8359-flowops`. Nothing here is verified on a live host. Each finding below says whether it is fixed, open, or waiting on a decision or an operator step. This document does not change the P0 status in `PRODUCTION_READINESS_EVIDENCE_MATRIX.md`; that matrix stays the source of truth.

## Scope and method

- **Rail:** `backend/src/rail/` (15 controllers, roles in `rail-roles.ts`, device telemetry, truck appointments and share links).
- **Port:** `backend/src/port-intel/`, plus the terminal and border paths.
- **Road:** dispatch, driver portal, live tracking, tracking, and the customer and booking portals.
- **Website:** `frontend/nginx.conf`, `backend/src/main.ts` (helmet, CORS), and every route marked `@Public()`.
- **Route inventory:** `node backend/scripts/rbac-inventory.mjs --format json`. 1,006 routes in 112 controllers: 90 public, 29 authenticated with no role gate, 0 with no access decision.
- **Dependencies:** `npm audit --omit=dev` on both packages, against the public npm registry.
- **Not covered:** runtime or penetration testing, the production edge (TLS, DNS, WAF, the `/metrics` exposure), the mobile apps, and third-party dashboards (Paystack, WhatsApp, Shopify). These need an operator or an outside test.

## Findings

| # | Area | Severity | Finding | Status |
|---|---|---|---|---|
| 1 | Auth, driver PIN | High | The lockout reset the failure counter to 0 when it applied the lock. After a 15-minute lock, another 5 guesses were allowed, which is about 480 a day per driver. A four-digit PIN falls within weeks. | **Fixed** locally in `8dceac2d` (not pushed; placement pending) |
| 2 | Auth, driver PIN | High | The attempt count was read from a `findMany` snapshot and then written back. Parallel requests all saw the same count, so a burst could guess well past the limit. | **Fixed**: one atomic increment, read back. Tests cover 8 parallel guesses; the stale-read mutation fails. |
| 3 | Auth, driver PIN | Medium | Enumeration. "PIN not set", "attempts left" and the lock message each revealed that a phone number belongs to a driver. Unknown numbers skipped the bcrypt compare, so the reply was faster. | **Fixed**: one message for every failure, and one bcrypt compare on every path (dummy hash at cost 12, matching the real PINs). |
| 4 | Auth, driver PIN | Medium | `driver-portal/login` had no per-route limit. The other three driver login routes have 10 per minute. | **Fixed** (10 per minute). |
| 5 | Website, dependencies | High | `react-router` 7.18.4 in the frontend shipped to users, with a published advisory. | **Fixed in the lockfile**: 7.18.7 (patch bump). Local checks: frontend 111 files and 1,527 tests pass, app tsc 0 errors, production audit clean. CI green (`e66ddc5b`). |
| 6 | Backend, dependencies | High | Advisories on `ws` (8.21.3), `socket.io-adapter` (2.5.8), `follow-redirects` (1.16.1), and transitive `engine.io`. These sit on the real-time channel. | **Fixed in the lockfile** by patch and minor bumps (`ws` 8.23.2). `npm audit --omit=dev` now reports 15 issues, all in findings 7 and 8. CI green (`e66ddc5b`). |
| 7 | Backend, dependencies | High | `bcrypt` 5.1.1 pulls `@mapbox/node-pre-gyp`, which pulls `tar` <=8.0.1. The fix is a major bump of `bcrypt`. `tar` runs at install time, not in the request path. | **Open**: needs a decision on bcrypt 6 and a CI run. |
| 8 | Backend, dependencies | Moderate | OpenTelemetry exporter and SDK packages <=0.218 / <=2.7.1. | **Open**: needs a planned upgrade of the exporter line. |
| 9 | Website, CORS | Medium | `frontend/nginx.conf` `/api/` echoed any request `Origin` with `Access-Control-Allow-Credentials: true`. Exploitable only where a page on a sibling origin can reach that block with the user's cookie. The documented production path is different: the API host (`deploy/nginx-flowops-example.conf`) has no reflection, and the backend answers from the `CORS_ORIGINS` allowlist. Severity was first rated High; corrected after reading the deploy docs. | **Fixed in source** (uncommitted): the reflected `Allow-Origin` and `Allow-Credentials` lines are removed. Same-origin needs no CORS; cross-origin calls go to the API host. Side effect: `/api` responses inherit the server-level security headers again. `cors-allowed-headers.spec.ts` 3/3. nginx not run here (no binary). |
| 10 | Website, CSP | Medium | The CSP has `script-src 'unsafe-inline'` and `style-src 'unsafe-inline'`, which weakens protection against injected scripts. | **Open**: removing it needs nonces or a build change. Scoped as a separate task. |
| 11 | Rail, truck appointments | Medium | Share tokens are stored **in plain text** (`terminalTruckAppointment.shareToken`). Device tokens are hashed. A database read exposes every live haulier link. Tokens are 192 bits, so guessing is not a practical risk. | **Open**: hash at rest, with a migration that hashes existing values. Schema change, so this needs your go-ahead. |
| 12 | Rail, truck appointments | Low | `GET/POST /rail/truck-appointments/public/:token` and `…/ack` have no per-route limit (the global 600/min applies). The ack route writes data. | **Open**: add a per-route limit (suggest 20/min). |
| 13 | Rail, telemetry | Low | `POST /rail/telemetry/ingest` (device token) has no per-route limit. Tokens are hashed and 192 bits, and each batch is capped at 500 points, so this is a cost and noise issue, not an access issue. | **Open**: add a per-route limit. |
| 14 | Public tracking | Disclosure | Public tracking exposes the current and destination coordinates of a waybill to anyone who knows or guesses the tracking number. The return lookup exposes item description and weight for delivered waybills. This is recorded in the P0-04 matrix row. | **Open, product decision**: reduce the fields or require a second factor. |
| 15 | Driver login | Info | `driverLogin` loads every active driver across all tenants on each attempt, then matches the phone. This costs time at scale and can match the same phone in two tenants. The PIN check still needs that tenant's PIN, so it is not an access bypass. | **Open**: scope the lookup. |

## Checked and sound

- **Webhooks:** Shopify and WooCommerce verify HMAC over the raw body. WhatsApp verifies `x-hub-signature-256` over the raw body and fails closed. Paystack is covered by P0-07.
- **OAuth and SSO:** accounting-integration callbacks check a signed `state`. SSO binds the flow to the browser (`browserBindingHash`).
- **Public API:** API keys are hashed and looked up by hash; no key is stored.
- **Device telemetry:** device tokens are hashed; a device must be `ACTIVE`; each batch is capped at 500 points.
- **Driver portal:** every `@Public()` driver handler applies `DriverAuthGuard`, except `login`, which is the entry point. Login is throttled.
- **Rail roles:** VIEWER reads; DISPATCH writes; only ADMIN, COMPANY_ADMIN and MANAGER sign off (read from `rail-roles.ts`; the route inventory agrees).
- **Cookies:** the access cookie is `SameSite=Lax` and the refresh cookie `SameSite=Strict`, with a CSRF token.
- **Headers:** set at the edge in `frontend/nginx.conf` and by helmet in the API (`main.ts`). Production edge headers are not verified on a live host (operator check).
- **Rate limits:** a global limit of 600 per minute per IP (`ThrottlerProxyGuard`). Auth, OTP, and the returns portal (30 per minute on token lookup, 10 per minute on the enumerable lookup) have tighter limits.

## P0 status after this pass

| ID | Before this pass | After this pass | What is still needed |
|---|---|---|---|
| P0-01 | OPEN | OPEN | Your key rotation and `authorized_keys` check. History removal needs approval (not authorised). |
| P0-02 | OPEN-tests | OPEN-tests | Re-verify on CI at a later head. |
| P0-03 | CLOSED-src | CLOSED-src | A DB-backed cross-tenant negative test. Not done in this pass. |
| P0-04 | PARTIAL | PARTIAL | Per-route negative tests. The staff-vs-public open-return rule landed in `73763b6e`. Finding 14 is a product decision. |
| P0-05 | NOT-REPRODUCED | NOT-REPRODUCED | No change. |
| P0-06 | FIXED-local | FIXED-local | Confirm the production host flag is unset (operator). |
| P0-07 | PARTIAL | PARTIAL | Staging test with real Paystack signatures (operator). |
| P0-08 | FIXED-local | FIXED-local | Staging deploy and the read-only production check (operator). |
| P0-09 | CLOSED-src | CLOSED-src | DB-backed RLS test. Not done in this pass. |

No P0 is closed by this pass. Findings 1 to 6 are fixed in source (5 and 6 are lockfile changes not yet verified in CI). Finding 11 and 14 need a decision first. Finding 9 is fixed in source and needs an operator check.

## Decisions needed

1. **CORS (finding 9):** same-origin only, implemented as above. Operator check: production calls the API host (`api.flowops.example`) through the backend allowlist, and `CORS_ORIGINS` there lists the app origin.
2. **Share-token hashing (finding 11):** go-ahead for a schema change and a migration.
3. **bcrypt 6 and the OpenTelemetry upgrade (findings 7 and 8):** go-ahead for the major bumps, verified in CI.
4. **Public tracking fields (finding 14):** keep coordinates public, or reduce them.
