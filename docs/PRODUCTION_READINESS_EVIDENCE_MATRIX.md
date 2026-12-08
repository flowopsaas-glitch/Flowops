# Production Readiness Evidence Matrix

Status: Phase 0 (read-only preflight) plus Phase 1 scope. Written from the checkout on branch `arena/21ba8359-flowops`. File and line citations refer to `7fa81e2` unless a row says otherwise; this PR's changes are listed in the rows marked FIXED-local. Re-verify after every change. Older audit documents in `docs/` are not evidence for this matrix.

Executive decision: **NO-GO** against the readiness criteria in the mission. Reason: one P0 is open (a private SSH key in git history), and most P0 items are closed only at source level. The live site continues to run; this decision is about the production-readiness bar, not the site's current availability.

No production-readiness percentage is given, by design.

## Evidence classes

- **Source:** read from the code, or from a static gate that reads the code.
- **Local test:** a test run on a developer machine or the sandbox.
- **CI:** a GitHub Actions run on a named commit.
- **Staging:** no staging environment is evidenced in this repository.
- **Production:** observed on the production host by the operator (reported, not verified by this agent).
- **Missing:** not evidenced anywhere.

Source-level "closed" means the code path appears to enforce the control. It is not proof until a database-backed negative test exists.

## Row format

Each row has: ID, domain, evidence (file:line), status, severity, missing control, test needed, owner (unassigned unless named), release-gate impact, rollback impact.

Status values: `CLOSED-src`, `CLOSED-CI`, `PARTIAL`, `MITIGATED`, `OPEN`, `UNPROVEN`, `NOT-REPRODUCED`.

## P0 items

| ID | Domain | Evidence | Status | Missing control / test | Owner | Release gate | Rollback |
|---|---|---|---|---|---|---|---|
| P0-01 | Secrets | Absent from HEAD. Key files `ssh-key-2026-07-01.key` and `.key.pub` were added in `beaab862` (2026-08-01, "feat: add automated deployment workflow") and removed in `71bf6f98` (#406, 2026-09-18, on this branch's line) and in `460679ea` ("cleanup: remove leaked SSH key ... (#408)", on a diverged line). Both `beaab862` and `71bf6f98` are ancestors of the branch head, so the key material is in this branch's history. Checked through the GitHub API (the shallow clone does not contain these commits). RSA public-key fingerprint `SHA256:U67CWB5MlHYWsJRdyYfnnvZWIRAQjFHYt0q39psCw0g` matches the `.pub` blob. The earlier count of "5 commits across 13 branches" is NOT verified and is withdrawn. | OPEN | Treat as compromised. Confirm rotation. Check host `authorized_keys`. Decide history removal (needs force-push, needs explicit approval). Full secret scan with gitleaks | UNASSIGNED | Blocks | Key rotation is an operator action |
| P0-02 | Driver POD and waybill ownership | POD capture: `backend/src/epod/epod.service.ts` `capture()` (non-ops callers must be the shipment's latest assigned driver; identity from token). `backend/src/driver-portal/driver-portal.controller.ts` `uploadPod` (driverId and companyId from token; body values ignored). Cost logging: `driver-portal.service.ts` `logDriverCost()` was tenant-only; now the waybill must be held by this driver (latest shipment) or on a manifest they drive. Collection confirm: `confirmCollection()` scoped by driverId and companyId. Linehaul delivery: `confirmLinehaulDelivery()` scoped by driverId and companyId, claim also scoped by companyId. Tests: `backend/src/epod/epod.service.spec.ts` (wrong driver, foreign tenant, no driver identity, ops on behalf); `backend/src/driver-portal/driver-waybill-ownership.spec.ts` (29 tests: cost ownership incl. reassigned trip and earlier-shipment holder; collect A vs B, unassigned, foreign tenant, replay; deliver A vs B, unassigned, foreign tenant, already delivered, replay; POD body spoofing). Mutations (each red, then restored): remove the cost ownership check 5 fail; use any shipment instead of latest 1 fail; drop manifest leg 1 fail; drop driverId from collect lookup 5 fail; drop companyId from collect lookup 1 fail; drop driverId from deliver lookup 4 fail; drop companyId from deliver lookup 1 fail; drop companyId from deliver claim 1 fail; drop dispatched guard 2 fail; trust body driverId 1 fail. | OPEN-tests (driver routes fixed in src; shipments root cause fixed, not yet CI-verified) | Shipments root cause, fixed on this branch: `Shipment.waybillId` was not unique and the generic shipments API could attach a second live shipment to a waybill. The reassignment path `assignDriver` (`waybills.service.ts`) took a bare `findFirst` with no `orderBy`, so it could update an older shipment than the one `logDriverCost` checked, leaving the previous driver eligible to charge costs and refusing the new one. It now reuses the newest LIVE shipment under the waybill lock. Now: at most one live shipment per waybill (create, move or revive into live returns 409); assignment writers reuse the live shipment and never revive DELIVERED or FAILED rows; cost check, POD capture, linehaul and auto-dispatch use one current-shipment rule (`backend/src/shipments/shipment-custody.ts`, `docs/SHIPMENT_CUSTODY.md`). POD capture re-checks custody under the waybill lock. A failed-delivery reattempt creates a NEW shipment linked to the failed one (`reattemptOfId`, reason required, driver checked for tenant, fleet and compliance) in the same transaction as the waybill reopen. Office PATCH and batch scan to `OUT_FOR_DELIVERY` require a LIVE shipment with a driver (`assertReattemptCustody`, 409 otherwise). Migration `20261209090000_shipment_reattempt_link` is additive, not yet rehearsed against a real database. Tests: `shipments-custody.spec.ts` (18), `waybills-assign-driver.spec.ts` (new cases: newest live reused, history never revived, lock before read), `epod.service.spec.ts` (REGRESSION: reassignment between read and write refuses the capture). Mutations (each red, then restored): create guard removed 2 fail; update guard removed 2 fail; GPS path takes lock 1 fail; EPOD re-check removed 1 fail. Residual: no database partial unique index yet (needs a read-only preflight for existing duplicates); a delivered linehaul manifest still counts for its driver in the manifest leg; driver-portal collect is not compliance-gated (decision needed); not run against a real database. | Owner: unassigned | Gate: CI unit suite | Low |
| P0-03 | Driver chat ownership | `backend/src/driver-portal/driver-portal.service.ts:970-1000` (driver read scoped by token id and tenant); `:1121-1130` (follow-up scoped by driver and company) | CLOSED-src | Cross-tenant and cross-driver test; `markRead` fallback path (`:1056-1070`) by messageId is not reached from the driver route but is unscoped by driver | UNASSIGNED | Test needed | Low |
| P0-04 | Tenant vs platform ops | `owner.controller.ts:40-41` (OwnerAuthGuard); RBAC inventory: 1001 routes, 0 undecided; 29 `ANY_AUTHENTICATED` routes | PARTIAL | Per-route negative tests; object checks on the 29 self-service routes (see `TENANT_AUTHORIZATION_MATRIX.md`) | UNASSIGNED | Test needed | Low |
| P0-05 | "AdminController" | No class named `AdminController` exists in `backend/src` (grep: 0). Closest: `owner.controller.ts:495-496` (`@Controller('admin')` with OwnerAuthGuard) | NOT-REPRODUCED | Source of the reference is unknown; clarify with the requester | UNASSIGNED | Clarify | None |
| P0-06 | AI diagnostics / chaos | `backend/src/ai/ai-diagnostics.controller.ts:51-52` (tenant logs), `:99-113` (chaos: AI_ADMIN_ROLES, requestedCompanyId must match token, tenant-scoped write). `ai-security.policy.ts:66-68` (disabled in production unless `ALLOW_AI_CHAOS_SIMULATION=true`) | MITIGATED | Confirm host flag is unset. Test: chaos refused without flag; foreign company refused | UNASSIGNED | Host check | Low |
| P0-07 | Paystack binding and webhook | `backend/src/paystack/paystack.service.ts:282-303` (idempotent claim on reference), `:320-335` (invoice updated under `payment.companyId`). `verifyWebhookIp` (`:235-240`) fails open when `PAYSTACK_WEBHOOK_IPS` is unset. Raw body: `main.ts` did not enable `rawBody`, so the HMAC was checked over a re-serialised body. Fixed locally in `a65a189`: `rawBody: true`, and Paystack, WhatsApp, Shopify and WooCommerce refuse (401) when raw bytes are missing. Local tests 10/10 for the raw-body specs (`paystack-webhook.raw-body`, `common/raw-body`). | PARTIAL (raw-body FIXED-local, not deployed) | Staging test with real provider signatures before deploy (the fail-closed change can reject webhooks if raw bytes are not delivered); cross-tenant reference test; replay test; IP allowlist decision | UNASSIGNED | Staging test needed | Medium |
| P0-08 | WMS ownership | `backend/src/warehouse-management/warehouse-management.service.ts`: many `update({ where: { id } })` after scoped reads (for example lines 221, 468, 554, 598). Database: `warehouse_zones`, `bin_locations` and `pick_order_lines` had no companyId and no RLS. On a scratch database, tenant A read tenant B's bins and pick lines as `flowops_app`. Fixed locally by migration `20261207093000_wms_child_tenant_rls` (parent-chain policies, FORCE RLS). Scratch: 144/144 for the cross-tenant suite; a permissive-policy mutation fails 5 of 5 bin denial tests; policy restored, identical. The checker's classification entries for the three tables are pruned (D14 clean). | FIXED-local (scratch-verified; not deployed; not checked on production) | Deploy to staging, then a read-only production check that the three tables show `relrowsecurity` and `relforcerowsecurity` true. HTTP-level WMS test. The checker's D15 does not exercise a two-hop chain. The tenant-scope gate still lists 54 "reviewed" operations | UNASSIGNED | Test needed | Medium |
| P0-09 | ID-only mutations | `users.service.ts:136-144` (scoped pre-read), `shipments.service.ts:226-235` (scoped pre-read), `rate-cards.service.ts:36` (`updateMany` with companyId) | CLOSED-src | Writes still filter by id after the read. Prove the RLS backstop with a DB test | UNASSIGNED | Test needed | Low |

## P1 items

| ID | Domain | Evidence | Status | Missing control / test | Owner | Release gate | Rollback |
|---|---|---|---|---|---|---|---|
| P1-01 | AI DevOps: write, commit, push | `backend/src/ai/ai-security.policy.ts:57-58` (on by default outside production). `ai-devops.service.ts:91-102, 179-185`. `ai.watchdog.ts:70-71` calls it automatically | OPEN (non-production) | Default-off in every environment. Staging must not run self-repair | UNASSIGNED | Blocks | Low |
| P1-02 | Autonomous email to waybill | `backend/src/ai/ai-autonomy.service.ts`: `@Cron('0 */4 * * *')` runs `performIntelligenceSweep`, which calls `promoteToWaybill`. No approval step. Tenant comes from the hub item | OPEN | Human approval queue with audit; prompt-injection tests on email bodies | UNASSIGNED | Blocks | Medium |
| P1-03 | AI operational actions | `backend/src/ai/ai-events.controller.ts:60-69`. `repairInvoicing` is a stub (`ai-events.service.ts`) returning `manual_review_required`. `verifyCompliance` write path not yet read | UNPROVEN | Read `verifyCompliance`; confirm no writes | UNASSIGNED | Review | Low |
| P1-04 | WhatsApp webhook | `backend/src/whatsapp/whatsapp.service.ts:493-507` (fails closed when no app secret) | CLOSED-src | Forged-signature and replay test | UNASSIGNED | Test needed | Low |
| P1-05 | Webhook raw body (new) | At `7fa81e2`, `backend/src/main.ts:40-42`: `NestFactory.create` had no `rawBody: true`. `paystack.controller.ts:203` and `whatsapp.controller.ts:136` fall back to re-serialised JSON. `ecommerce.controller.ts:41,59` fall back to an empty buffer, so Shopify and WooCommerce webhooks always fail | FIXED-local (`a65a189`; not deployed) | Staging check with real provider signatures; signed-payload tests for each provider, including the byte-exact case (the Paystack and raw-body specs cover this at the HTTP layer) | UNASSIGNED | Blocks | Low |
| P1-06 | Outbound webhook SSRF | `backend/src/common/security/outbound-url.util.ts:290, 375, 520`. `backend/src/webhooks/webhooks.service.ts:376-388` re-validates at delivery time | CLOSED-src | `webhooks.ssrf.spec.ts` must run in CI (it is in the tree) | UNASSIGNED | — | — |
| P1-07 | SSO | `backend/src/sso/sso.service.ts:447-510` (PKCE, state, nonce), `:538-545` (requires `email_verified`, domain check). Specs: `sso.service.spec.ts`, `dto/sso.dto.spec.ts` | CLOSED-src | Coverage of the callback path not yet verified | UNASSIGNED | Test needed | Low |
| P1-08 | Bearer tokens in localStorage | `frontend/src/lib/session.ts:142, 181` (access and refresh tokens). `driver-portal/src/services/auth.ts:71-72, 91-92`. Cookie auth also exists (`frontend/src/lib/cookieAuth.ts`), so this is dual-mode | OPEN | Cookie-only web auth; secure native storage for the driver app | UNASSIGNED | Blocks | Medium (session behaviour) |
| P1-09 | Native mobile wrapper | `driver-mobile/` is Capacitor 6 | UNPROVEN | Not reviewed | UNASSIGNED | Review | — |
| P1-10 | CORS and WebSocket | `backend/src/main.ts:217-233`: explicit allowlist (closed). `backend/src/gateway/events.gateway.ts:9-19`: accepts connections with no Origin; allows all origins outside production | PARTIAL | Strict origin in production; decide on no-Origin connections | UNASSIGNED | Fix | Low |
| P1-11 | Health endpoint | `backend/src/common/health/public-health.controller.ts:53-59` (503 only when critical; degraded returns 200 by design) | CLOSED-src | Test for DB-down 503 | UNASSIGNED | Test needed | — |
| P1-12 | Uploads | Nine `FileInterceptor`/`FilesInterceptor` sites. Validation in `companies.service.ts:88`, `waybills.service.ts:634, 690, 867, 1115`, `rail-timetable.service.ts:92-103`. Malware scanning only in `email-hub/attachment-scanner.service.ts` | PARTIAL | Uniform guard on every upload route; malware scanning on all uploads | UNASSIGNED | Fix | Low |
| P1-13 | Migration governance | `migrations:verify` exit 0 (52 migrations). `backend/Dockerfile` CMD is `node dist/main` (no migrate at runtime). `vps-deploy.sh` runs `migrate deploy`. The privilege revoke remains gated and unapplied | CLOSED-src | Rehearsal evidence for the revoke; keep it gated | UNASSIGNED | — | — |
| P1-14 | Mutable images | `docker-compose.yml:45, 76, 102` default to `${IMAGE_TAG:-latest}`. The host builds `flowops/*:latest` | OPEN | Digest pinning; signed images | UNASSIGNED | Blocks | Medium |
| P1-15 | Deploy gating | `.github/workflows/deploy.yml` is a stub that always exits 1. `deploy/vps-deploy.sh:412` runs `git pull --ff-only` with no CI status check | OPEN | CI-gated deploy with recorded commit | UNASSIGNED | Blocks | Low |
| P1-16 | Build location | Production images are built on the production host (about 390 s in the 2026-12-07 deploy log) | OPEN | Build in CI; deploy by digest | UNASSIGNED | Blocks | Low |
| P1-17 | Backups | `deploy/backup-to-r2.sh` (off-site), `deploy/restore-verify.sh`. Backup container runs on the same host (`docker-compose.yml`). No restore drill evidenced | PARTIAL | Restore drill on a disposable clone; RPO and RTO | UNASSIGNED | Blocks | — |
| P1-18 | Rollback | No rehearsed rollback evidenced | OPEN | Rehearsal on a disposable clone | UNASSIGNED | Blocks | — |
| P1-19 | Backend build | CI run `47851622685` on `7fa81e2`: all 13 jobs success (including Backend, Schema SQL, Full-Stack Live E2E) | CLOSED-CI | Local build not re-run here (no installed dependencies) | — | — | — |
| P1-20 | Dependencies | `npm audit --omit=dev` against lockfiles, run 2026-12-07. Backend: 21 advisories, 7 high. Frontend: 7 advisories, 6 high and 1 moderate. Driver portal: 3 high. CI Trivy: HIGH is `exit-code: '0'` (non-blocking); CRITICAL blocks. No `.trivyignore` | OPEN | Upgrade or documented disposition per advisory; make HIGH blocking | UNASSIGNED | Blocks | Low |
| P1-21 | MFA | 0 TOTP or MFA references in `backend/src` | OPEN | MFA for owner and admin roles | UNASSIGNED | Blocks | Low |
| P1-22 | AI approval queue | 0 approval-queue references in `backend/src/ai` | OPEN | Queue, audit trail, kill switch | UNASSIGNED | Blocks | Low |

## Other findings

| ID | Domain | Evidence | Status | Severity | Missing control |
|---|---|---|---|---|---|
| N-01 | Waybill status writes | 39 `waybill.update` or `updateMany` call sites. `guardTransition` seen in `epod`, `cod`, `logistics-ops` only | UNPROVEN | P1 | Confirm every write uses `backend/src/waybills/waybill-status.machine.ts` |
| N-02 | Driver location spoofing | `backend/src/gateway/events.gateway.ts:146-157` trusts `data.driverId` in the payload | OPEN | P2 | Bind to the authenticated socket identity |
| N-03 | Metrics exposure | `backend/src/observability/metrics.controller.ts:39-41` is `@Public()`. Protection depends on the proxy returning 404 for `/metrics` | UNPROVEN | P2 | Verify proxy config |
| N-04 | Defence in depth, ID-only writes | About 40 write sites filter by id after a scoped read (`users`, `shipments`, `warehouse-management`, `invoices`, `companies`) | PARTIAL | P2 | Add companyId to write predicates, then prove with RLS tests |
| N-05 | No MFA on owner console | See P1-21 | OPEN | P1 | — |

## Source vs runtime

- **Source:** every row above, except P1-19.
- **Static gates run this session, all exit 0:** `tenant-scope:check` (2046 id-only operations, all explained), `tenant-context:check` (1846 tenant operations, 91.4% contextualised, 0 bare), `migrations:verify` (52 migrations), `rbac-inventory --check` (1001 routes, 0 undecided).
- **CI:** run `47851622685` on `7fa81e2`, 13 of 13 jobs success.
- **Production (reported by the operator, not verified here):** deployed at `fe708ba`; API health OK; RLS roles verified; post-deploy check passed; revoke skipped as intended.
- **Runtime tests run by this agent (sandbox scratch PostgreSQL only, not production, not staging):** cross-tenant role-layer suite 144/144 with mutation checks, re-run on 2026-12-08 against a rebuilt scratch PostgreSQL 16 cluster, including the cluster guard and the cleanup change; the same suite refuses to run on a cluster that also holds a non-disposable database (verified: refused, and the flowops_app password hash unchanged). The full integration folder was not re-run locally because the Prisma engine cannot be downloaded in this sandbox; its last result is CI on 62593b2 (238/238, 12 suites). cross-tenant checker DB layer (D01 to D15 pass; D16 fails because the revoke is not applied to that scratch database). No HTTP-level or staging runtime test.

## Missing evidence

1. Database-backed authorization negative tests, per route, for all 1001 routes (Phase 1 requirement).
2. Signed-payload tests for Paystack, Shopify, WooCommerce and WhatsApp.
3. Restore drill and rollback drill on a disposable clone.
4. Full-history secret scan with gitleaks. Only a pattern scan has been run.
5. SAST, DAST, SBOM, image signing and provenance. None are in CI.
6. Host checks: `ALLOW_AI_SELF_REPAIR`, `ALLOW_AI_CHAOS_SIMULATION`, `PAYSTACK_WEBHOOK_IPS`, the `authorized_keys` state, and the proxy's `/metrics` block.
7. Mobile wrapper review; MFA design; monitoring and alert evidence; incident runbook.
8. Named owners for every row (all are UNASSIGNED).

## Remediation sequence (in progress)

1. Contain the SSH key (operator rotates; authorized_keys check; history decision).
2. Prove closed-at-source P0s with DB-backed negative tests. Done locally for WMS (P0-08, with fix) and for the 12 tables in the integration `PROTECTED` list. For each of those 12, the suite checks FORCE RLS and a tenant policy, a no-context read, and tenant A's own insert, and runs read, update, delete, move and insert denials against tenant B's rows (scratch: 238/238 across the integration folder). Open for driver POD and chat, Paystack, ID-only writes at the HTTP layer.
3. Enable raw-body webhook verification: done locally (`a65a189`); open for staging with real provider signatures and signed-payload tests for each provider.
4. Turn off autonomy: AI self-repair off in every environment; approval queue before email-to-waybill promotion.
5. Dependencies: upgrade or document each high advisory; make Trivy HIGH blocking.
6. Deploy governance: CI-gated deploy, build in CI, pin image digests, signed images.
7. Token storage: cookie-only web auth; secure storage in the driver app.
8. MFA for owner and admin.
9. Restore and rollback drills on a disposable clone, never on production.
10. Remaining deliverables: threat model, logistics invariants, runbooks, release change management, security acceptance report, AI safety policy.
