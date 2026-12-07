# Production Readiness Evidence Matrix

Status: Phase 0 (read-only preflight) plus Phase 1 scope. Written from the checkout on branch `arena/21ba8359-flowops` at `7fa81e2`. Re-verify after every change. Older audit documents in `docs/` are not evidence for this matrix.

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
| P0-01 | Secrets | Absent from HEAD. Present in 5 commits across 13 branches: added in `beaab862` (2026-08-01, "feat: add automated deployment workflow"), removed in `460679ea` ("cleanup: remove leaked SSH key ... (#408)"). RSA public-key fingerprint `SHA256:U67CWB5MlHYWsJRdyYfnnvZWIRAQjFHYt0q39psCw0g` | OPEN | Treat as compromised. Confirm rotation. Check host `authorized_keys`. Decide history removal (needs force-push, needs explicit approval). Full secret scan with gitleaks | UNASSIGNED | Blocks | Key rotation is an operator action |
| P0-02 | Driver POD | `backend/src/epod/epod.service.ts:164-172` (assigned-driver check, non-ops callers); `backend/src/driver-portal/driver-portal.service.ts:592-630` (fail-closed context) | CLOSED-src | Driver A vs driver B negative test; foreign waybill test | UNASSIGNED | Test needed | Low |
| P0-03 | Driver chat ownership | `backend/src/driver-portal/driver-portal.service.ts:970-1000` (driver read scoped by token id and tenant); `:1121-1130` (follow-up scoped by driver and company) | CLOSED-src | Cross-tenant and cross-driver test; `markRead` fallback path (`:1056-1070`) by messageId is not reached from the driver route but is unscoped by driver | UNASSIGNED | Test needed | Low |
| P0-04 | Tenant vs platform ops | `owner.controller.ts:40-41` (OwnerAuthGuard); RBAC inventory: 1001 routes, 0 undecided; 29 `ANY_AUTHENTICATED` routes | PARTIAL | Per-route negative tests; object checks on the 29 self-service routes (see `TENANT_AUTHORIZATION_MATRIX.md`) | UNASSIGNED | Test needed | Low |
| P0-05 | "AdminController" | No class named `AdminController` exists in `backend/src` (grep: 0). Closest: `owner.controller.ts:495-496` (`@Controller('admin')` with OwnerAuthGuard) | NOT-REPRODUCED | Source of the reference is unknown; clarify with the requester | UNASSIGNED | Clarify | None |
| P0-06 | AI diagnostics / chaos | `backend/src/ai/ai-diagnostics.controller.ts:51-52` (tenant logs), `:99-113` (chaos: AI_ADMIN_ROLES, requestedCompanyId must match token, tenant-scoped write). `ai-security.policy.ts:66-68` (disabled in production unless `ALLOW_AI_CHAOS_SIMULATION=true`) | MITIGATED | Confirm host flag is unset. Test: chaos refused without flag; foreign company refused | UNASSIGNED | Host check | Low |
| P0-07 | Paystack binding | `backend/src/paystack/paystack.service.ts:282-303` (idempotent claim on reference), `:320-335` (invoice updated under `payment.companyId`). `verifyWebhookIp` (`:235-240`) fails open when `PAYSTACK_WEBHOOK_IPS` is unset | PARTIAL | Cross-tenant reference test; replay test; IP allowlist decision | UNASSIGNED | Test needed | Medium |
| P0-08 | WMS ownership | `backend/src/warehouse-management/warehouse-management.service.ts`: many `update({ where: { id } })` after scoped reads (for example lines 221, 468, 554, 598) | PARTIAL | DB-backed tests for bins, pick orders, cycle counts. The tenant-scope gate lists 12 "guarded by scoped read" and 54 "reviewed" operations, and "reviewed" is a manual exemption | UNASSIGNED | Test needed | Medium |
| P0-09 | ID-only mutations | `users.service.ts:136-144` (scoped pre-read), `shipments.service.ts:226-235` (scoped pre-read), `rate-cards.service.ts:36` (`updateMany` with companyId) | CLOSED-src | Writes still filter by id after the read. Prove the RLS backstop with a DB test | UNASSIGNED | Test needed | Low |

## P1 items

| ID | Domain | Evidence | Status | Missing control / test | Owner | Release gate | Rollback |
|---|---|---|---|---|---|---|---|
| P1-01 | AI DevOps: write, commit, push | `backend/src/ai/ai-security.policy.ts:57-58` (on by default outside production). `ai-devops.service.ts:91-102, 179-185`. `ai.watchdog.ts:70-71` calls it automatically | OPEN (non-production) | Default-off in every environment. Staging must not run self-repair | UNASSIGNED | Blocks | Low |
| P1-02 | Autonomous email to waybill | `backend/src/ai/ai-autonomy.service.ts`: `@Cron('0 */4 * * *')` runs `performIntelligenceSweep`, which calls `promoteToWaybill`. No approval step. Tenant comes from the hub item | OPEN | Human approval queue with audit; prompt-injection tests on email bodies | UNASSIGNED | Blocks | Medium |
| P1-03 | AI operational actions | `backend/src/ai/ai-events.controller.ts:60-69`. `repairInvoicing` is a stub (`ai-events.service.ts`) returning `manual_review_required`. `verifyCompliance` write path not yet read | UNPROVEN | Read `verifyCompliance`; confirm no writes | UNASSIGNED | Review | Low |
| P1-04 | WhatsApp webhook | `backend/src/whatsapp/whatsapp.service.ts:493-507` (fails closed when no app secret) | CLOSED-src | Forged-signature and replay test | UNASSIGNED | Test needed | Low |
| P1-05 | Webhook raw body (new) | `backend/src/main.ts:40-42`: `NestFactory.create` has no `rawBody: true`. `paystack.controller.ts:203` and `whatsapp.controller.ts:136` fall back to re-serialised JSON. `ecommerce.controller.ts:41,59` fall back to an empty buffer, so Shopify and WooCommerce webhooks always fail | OPEN | Enable raw body; signed-payload tests for each provider, including the byte-exact case | UNASSIGNED | Blocks | Low |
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
| P1-20 | Dependencies | `npm audit --omit=dev` against lockfiles, run 2026-12-07. Backend: 5 high. Frontend: 6 high and 1 moderate. Driver portal: 3 high. CI Trivy: HIGH is `exit-code: '0'` (non-blocking); CRITICAL blocks. No `.trivyignore` | OPEN | Upgrade or documented disposition per advisory; make HIGH blocking | UNASSIGNED | Blocks | Low |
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
- **Runtime tests run by this agent:** none.

## Missing evidence

1. Database-backed authorization negative tests, per route, for all 1001 routes (Phase 1 requirement).
2. Signed-payload tests for Paystack, Shopify, WooCommerce and WhatsApp.
3. Restore drill and rollback drill on a disposable clone.
4. Full-history secret scan with gitleaks. Only a pattern scan has been run.
5. SAST, DAST, SBOM, image signing and provenance. None are in CI.
6. Host checks: `ALLOW_AI_SELF_REPAIR`, `ALLOW_AI_CHAOS_SIMULATION`, `PAYSTACK_WEBHOOK_IPS`, the `authorized_keys` state, and the proxy's `/metrics` block.
7. Mobile wrapper review; MFA design; monitoring and alert evidence; incident runbook.
8. Named owners for every row (all are UNASSIGNED).

## Remediation sequence (not started)

1. Contain the SSH key (operator rotates; authorized_keys check; history decision).
2. Prove closed-at-source P0s with DB-backed negative tests: driver POD and chat, WMS, Paystack, ID-only writes.
3. Enable raw-body webhook verification; add signed-payload tests for each provider.
4. Turn off autonomy: AI self-repair off in every environment; approval queue before email-to-waybill promotion.
5. Dependencies: upgrade or document each high advisory; make Trivy HIGH blocking.
6. Deploy governance: CI-gated deploy, build in CI, pin image digests, signed images.
7. Token storage: cookie-only web auth; secure storage in the driver app.
8. MFA for owner and admin.
9. Restore and rollback drills on a disposable clone, never on production.
10. Remaining deliverables: threat model, logistics invariants, runbooks, release change management, security acceptance report, AI safety policy.
