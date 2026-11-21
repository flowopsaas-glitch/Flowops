# Production Go-Live Runbook — 2026-11-19

**Status: code-complete against this checklist; the only outstanding work is
execution against a live staging host.**

This document is the single ordered list of what stands between `main` and a
production cutover. It replaces the scattered release-audit verdicts in
`RELEASE-READINESS-AUDIT.md`, `END-TO-END-RELEASE-READINESS-MATRIX-2026-09-27.md`
and `DEEP-RELEASE-AUDIT-2026-09-27.md`, all of which predate the Phase-2 RLS
role split (#599), the live full-stack E2E suite (#601) and the AfCFTA/outbox
work (#605–#607). Treat those older documents as history, not status.

Everything here is either **automated** (a script in the repo already does it,
and CI proves the script works) or **manual** (needs a human, a host, or a
counterparty). Nothing is "write a feature".

---

## 0. What "production ready" means here

A cutover is green when all four hold *on the target host*:

1. **Tenant isolation is enforced, not assumed.** `DATABASE_URL` is
   `flowops_app` (`app.rls_strict = on`), `PLATFORM_DATABASE_URL` is
   `flowops_platform`, and `RBAC_STRICT=true`. A deploy that boots healthy while
   running as a superuser is a failed deploy, however green it looks.
2. **A restore has been rehearsed.** Backups that have never been restored are
   not backups.
3. **The deployed stack is exercised through a browser, and the authenticated
   suite is understood to run elsewhere.** §1.6 drives a real Chromium against
   the public surface of the live host — pages must render, the error boundary
   must not take over, and the public tools API must answer. The seeded
   full-stack suite (`admin@live-e2e.test` over rows created by
   `seed-fullstack-e2e.mjs`) runs in CI, on a disposable stack, because pointed
   at a live host it either fails for lack of the seed or writes test waybills
   into real data. The rehearsal does not claim to prove tenant workflows on the
   host; it proves the host serves a working application.
4. **Every external dependency is either live and keyed, or visibly disabled.**
   No feature that silently no-ops.

---

## 1. Pre-cutover: staging rehearsal (manual, ~1 day)

Run on a staging host that mirrors production (same Postgres major version,
same reverse proxy). Every command below exists in the repo today, and the
sequence is driven by **`./deploy/staging-rehearsal.sh`** — it runs these steps
in order, stops at the first failure, and prints a summary where a skipped step
is never reported as passed. Use `--dry-run` to see the plan without changing
anything, and `--require-all` on the real gate so that a skipped step fails the
rehearsal instead of quietly reducing it.

> **A fresh host is the normal starting state, not a broken one.**
> `.env.production.example` ships *without* `DATABASE_URL`, with
> `PLATFORM_DATABASE_URL` and `MIGRATION_DATABASE_URL` blank and
> `RLS_ENFORCE=false`, because §1.1 is what creates them. The driver accepts
> that state and refuses only genuine contradictions: a URL pointing at an
> unrelated role, the example database password, or a placeholder
> `INTEGRATIONS_ENC_KEY`.
>
> Three corrections were made to the table after the driver was written, all
> because the original text could not execute on the host it names: §1.0 did not
> exist (nothing started Postgres, so §1.1 had nothing to connect to), §1.4 ran
> `post-deploy-check.sh`, which execs into the **frontend** container that §1.5
> has not created yet (the posture assertion is real and is retained — it simply
> belongs after the deploy), and §1.6 asked for the seeded full-stack suite,
> which cannot run against a live host without writing test fixtures into real
> data. §1.6 is now an unauthenticated browser smoke run in a container.

| # | Step | Command | Pass condition |
|---|------|---------|----------------|
| 1.0 | Bring up Postgres + Redis only | `docker compose up -d postgres redis` | Both healthy before any schema work. | 
| 1.1 | Provision Phase-2 RLS roles + URLs | `./deploy/rls-provision.sh --init-env` | Exits 0; `.env` now carries `flowops_app`, `flowops_platform`, `MIGRATION_DATABASE_URL`, `RLS_ENFORCE=true`. Idempotent on re-run. **Covered by `deploy/rls-deploy.test.sh` §5–§6.** |
| 1.2 | Apply schema as the DDL role | `docker compose exec api npx prisma migrate deploy` (with `MIGRATION_DATABASE_URL`) | 48 migrations applied, no drift. |
| 1.3 | Grants after migrate | `./deploy/rls-provision.sh --grant-only` | Exits 0. |
| 1.4 | Posture check | `./deploy/rls-provision.sh --check` | Rejects superuser/BYPASSRLS, requires `app.rls_strict = on`. Reads `pg_roles` directly, so it does not need the stack §1.5 creates. |
| 1.5 | Full deploy + live verification | `./deploy/vps-deploy.sh --enforce-rls --yes` then `./deploy/post-deploy-check.sh --require-rls` | Deploy exits 0; no host ports published; the served bundle matches this checkout **and** the live api container reports the strict role split. |
| 1.6 | Live browser smoke | `./deploy/staging-rehearsal.sh` step 1.6 — `deploy/live-smoke` in the `mcr.microsoft.com/playwright:v<lockfile>-noble` container, pointed at `APP_URL` | Chromium loads `/`, `/tools/hs-codes`, `/tools/landed-cost` and `/login`; each page's own heading paints, the error boundary does not take over, no uncaught exception reaches the window, and the public tools API answers 200. Signs nobody in, writes nothing. |
| 1.7 | Backup | `./deploy/backup-to-r2.sh` — the rehearsal proves the destination first with `./deploy/backup-to-r2.sh --check` (writes `_flowops-probe.txt` at the bucket root, reads it back, deletes it; no dump) | Exit 0; object present in R2; size sane. A failed `--check` stops the rehearsal in preflight with the cause (missing bucket, wrong token, unreadable bucket) instead of after a full dump. |
| 1.8 | **Restore rehearsal** | `./deploy/restore-verify.sh` | Restored DB passes row-count + policy checks. **This is the gate most often skipped — do not skip it.** |
| 1.9 | Soak | drive the stack for 1–2 h (E2E loop or scripted load) | No memory growth trend, no cron-lock starvation, no webhook retry backlog growth. |
| 1.10 | Observability live | `docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml up -d`, then the six checks in `docs/OBSERVABILITY.md` §7 | `/metrics` answers un-prefixed, Prometheus is reachable **and** reports `up{job="flowops-backend"} 1`, alert rules loaded, the `x-request-id` of a **product** request matches a log line (health probes are deliberately silent — `SILENT_PATHS`), Jaeger returns the **trace of the request this run just made** (the drill takes the `trace_id` from that request's log line and polls for it — export is asynchronous, so the answer is "not yet" before it is "no"), and 9090/16686/4318 are bound to `127.0.0.1` only. A dead endpoint is reported as dead, not as a scrape failure. **A green deploy you cannot see is a deploy you cannot operate.** |

> **Why 1.10 names three compose files, not two.** `docker-compose.otel.yml` on its own
> merges onto the BASE file, and the base file publishes frontend `8080` and
> driver-portal `8081` on `0.0.0.0`. Omitting `deploy/docker-compose.vps.yml` re-creates
> both containers with those ports open — the tunnel-only posture §1.5 proves, undone —
> drops every `deploy.resources.limits` (a 2 GB box), and drops the overlay's production
> env. Bring the observability stack up with all three, or not at all. Prometheus (9090),
> Jaeger (16686) and the collector bound to `127.0.0.1` in that overlay; the rehearsal
> reaches them from the host, and the public interface stays closed.

> **Why 1.8 is non-negotiable:** the backup script and its test prove the
> *upload* works. Only a restore proves the *data* is recoverable. A restore
> that has never run is a hypothesis.

---

## 2. Cutover day (manual, ~1 h)

1. Freeze merges to `main`.
2. Confirm `main` CI is green at the exact commit being deployed (14/14).
3. Take a pre-cutover backup and **record its key**.
4. Deploy with `./deploy/vps-deploy.sh --enforce-rls --yes`.
5. Run `./deploy/post-deploy-check.sh --require-rls` → must pass.
6. Confirm in the live container:
   - `printenv DATABASE_URL | grep -o 'flowops_app'`
   - `printenv PLATFORM_DATABASE_URL | grep -o 'flowops_platform'`
   - `printenv INTEGRATIONS_ENC_KEY | wc -c` → `45`
7. Log in as a seeded tenant; create one waybill, one driver chat message, one
   AfCFTA compliance record. Each must persist and appear in its list view.
8. Watch logs for 30 min: no RLS denials, no `P2002` conflicts on
   `AFC-`/`PWR-` numbers, no outbox backlog. Confirm Prometheus shows the API
   being scraped (`up{job="flowops-backend"} == 1`) and that no alert is firing
   — see `docs/OBSERVABILITY.md` §5 for what each rule means.

**Rollback:** redeploy the previous image tag and the pre-cutover backup. The
schema is forward-only; if a migration must be undone, the restore in step 3 is
the path.

---

## 3. External dependencies — needs a counterparty, not code

| Dependency | Blocks | State |
|---|---|---|
| AfCFTA tariff / validation API credentials | Live tariff lookup and validation in the compliance module | **Not procured.** Module works on tenant-entered reference data; it does not claim a live AfCFTA feed. |
| SARS customs transmission credentials | Lodging a SAD from FlowOps | **Not procured.** The transmit path is deliberately fail-closed: it stages an OUTBOUND message and refuses to claim an ACK it did not receive. **FlowOps is a software vendor and is not a customs authority** — statutory duty stays with the tenant. |
| Object storage for evidence / POD images | Document retention at volume | **Ops decision** pending on privacy/retention/cost. |
| WhatsApp / Shopify / Xero / Sage credentials | Per-tenant integrations | Tenant-supplied; `INTEGRATIONS_ENC_KEY` must be real or saving a secret fails closed. |

---

## 4. Explicitly NOT required for go-live

Recorded so these do not creep into the critical path:

- **Native mobile store builds.** The PWA ships first; the Capacitor wrapper is
  present but store signing is post-launch.
- **Owner Commercial UI wiring.** Seven API client functions exist with no
  routes; nothing in the shipped product calls them.
- **Backlog CLAW features** (#403 import management, #415 telematics, #416 ePOD
  advanced, #411 public APIs, #412 e-commerce connectors). These are roadmap,
  not readiness.
- **Kafka / telemetry lake / data lake.** Deliberately not built.

---

## 5. Current position

| Area | State |
|---|---|
| Backend unit + integration | Green — 5,019 tests, real PG16 + RLS in CI |
| Frontend | Green — build, typecheck, unit, E2E |
| Deploy scripts | Green — proven by `deploy/*.test.sh` in CI (16 assertions in the RLS deploy suite) |
| Tenant isolation | Complete — 0 bare tenant-scoped operations; role split enforced |
| Migration safety | 48 migrations, forward-only, verified by `Schema SQL` artifact job |
| Observability | Metrics (`/metrics`), structured JSON logs with `x-request-id`, 15 alert rules — see `docs/OBSERVABILITY.md` |
| **Remaining** | **§1 executed on a real staging host; §3 credentials.** No open code blockers. |

---

## 6. Post-launch, first two weeks

1. Daily: confirm backup object exists and the retry/cron queues are draining.
2. Day 3: a second restore rehearsal, timed — record the RTO you actually get.
3. Day 7: review `webhook_deliveries` for `EXHAUSTED` rows; those are partners
   whose endpoint is broken, and the tenant should be told.
4. Day 14: first maintenance window — apply any deferred dependency bumps.
