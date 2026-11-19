# Observability

What the platform exposes, how to scrape it, and what to do when a rule fires.
Read with `docs/PRODUCTION-READINESS-GO-LIVE-RUNBOOK-2026-11-19.md` §1.

**Status:** metrics, structured logs and alert rules are implemented and tested.
Tracing (the Jaeger side of `docker-compose.otel.yml`) is wired but has no
producer yet — see §6.

---

## 1. The three signals

| Signal | Where it lives | What it is for |
|---|---|---|
| **Metrics** | `GET /metrics` (internal) | Rates, latencies, queue depth. Cheap, always on, aggregated. |
| **Logs** | stdout, JSON | One line per event, with an `x-request-id` tying a request together. |
| **Traces** | OTel collector → Jaeger | Not yet produced by the API. Planned. |

---

## 2. Metrics

### The endpoint

`GET /metrics` on the API container's **root** — outside the `/api/v1` prefix,
like `/health`, so it is reachable on the compose network and nowhere else.
nginx refuses it explicitly (`deploy/nginx-flowops-example.conf`).

It is `@Public()` because a scraper carries no user JWT. The security boundary
is the network. In exchange, **the payload carries no tenant identifiers** — no
`companyId`, no tenant label, ever. That is asserted by a test
(`metrics.service.spec.ts` → "carries no tenant label anywhere").

Response is Prometheus exposition text. It is written through `@Res()` so the
app-wide response envelope (`{data, statusCode, message}`) cannot turn it into
JSON — which would be a valid HTTP response and an unparseable scrape.

### Metric reference

| Metric | Type | Labels | Why it exists |
|---|---|---|---|
| `flowops_http_requests_total` | counter | `method`, `route`, `status` | Error rate and traffic volume. |
| `flowops_http_request_duration_seconds` | histogram | `method`, `route`, `status` | Latency percentiles per route. |
| `flowops_http_in_flight_requests` | gauge | — | Saturation: how many requests are inside the app right now. |
| `flowops_cron_runs_total` | counter | `job`, `outcome` | Every cron outcome, including the ones that never error. |
| `flowops_cron_duration_seconds` | histogram | `job` | Catch a sweep that is getting slower every night. |
| `flowops_cron_last_success_timestamp_seconds` | gauge | `job` | Unix time of the last success — catches "nothing has run since Tuesday". |
| `flowops_queue_depth` | gauge | `queue`, `state` | Rows waiting per queue/state. |
| `flowops_queue_oldest_age_seconds` | gauge | `queue` | Whether anything is *moving*. Depth alone cannot tell a busy queue from a wedged one. |
| `flowops_build_info` | gauge | `version`, `node_env`, `node_version` | Which build is running. |
| `flowops_process_*`, `flowops_nodejs_*` | various | — | Runtime pressure (heap, event loop lag, GC). |

`route` is the **registered route pattern** (`/api/v1/waybills/:id`), never the
concrete URL. A raw path would create one series per waybill — roughly 250k
series in a month, which takes Prometheus down harder than any outage.

### Two labels that matter

`outcome` on cron runs is one of:

| outcome | meaning |
|---|---|
| `success` | ran and returned |
| `error` | ran and threw (the caller still gets the exception) |
| `skipped_held` | another replica holds the distributed lock |
| `skipped_local` | the previous run in this process has not finished |
| `skipped_redis_unavailable` | Redis unreachable and `CRON_LOCK_STRICT=1` |

The `skipped_*` outcomes are the point. A cron that errors is loud. A cron that
stops being elected is silent, and looks identical to a cron with nothing to do.

### Aggregation rule for more than one replica

Queue gauges are **platform-wide**: every replica reports the same numbers.
Aggregate with `max by (queue, state)`. `sum` multiplies a real backlog by the
replica count. HTTP and cron metrics are per-instance and should be summed.

---

## 3. Logs

JSON on stdout, one object per line, via `pino` (`nestjs-pino`). Nest's own
`Logger` is re-pointed at pino, so every existing `new Logger(X).log(...)` in
the codebase — 1,000+ call sites — emits a structured line without having been
touched.

Every request gets an id:

- an inbound `x-request-id` is honoured (so a trace survives the proxy);
- otherwise one is generated;
- the id used is always echoed back in the `x-request-id` response header.

**A support ticket should carry that header value.** It retrieves every line for
that request — guard decision, Prisma error, outbox enqueue — in order.

### What is never logged

`authorization`, `cookie`, `x-api-key`, `x-flowops-signature`,
`x-paystack-signature`, `cf-access-jwt-assertion`, `set-cookie`, and the
credential-shaped body fields (`password`, `pin`, `refreshToken`, `secret`,
`apiKey`, `clientSecret`, `privateKey`), plus `*.password` / `*.secret` wildcards
for nested shapes. The list lives in `backend/src/observability/logging.ts` as
`REDACTED_PATHS` and is asserted by a test — adding a credential to a request
body without adding it there is the failure mode being guarded.

Query strings are **not** logged at all: public tracking links routinely carry
`?token=…`.

Health probes and scrapes are excluded from access logs. They fire every few
seconds and would otherwise dominate the log budget.

### Configuration

| Variable | Default | Effect |
|---|---|---|
| `LOG_LEVEL` | `info` | pino level (`debug`, `info`, `warn`, `error`). |
| `LOG_PRETTY` | on outside production | `false` forces JSON everywhere; `true` forces pretty output (ANSI, unparseable — do not use in production). |
| `APP_VERSION` / `GIT_SHA` | `unknown` | Surfaced on `flowops_build_info`. |

---

## 4. Scraping

`docker compose -f docker-compose.yml -f docker-compose.otel.yml up -d` brings up
the collector, Jaeger and Prometheus. `prometheus-config.yaml` scrapes
`api:3000/metrics` every 15s and loads `flowops-alerts.yml`.

Before this change the config scraped `localhost:3000/metrics` from inside the
Prometheus container (its own loopback, nothing listening) against an endpoint
that did not exist. `up{job="flowops-backend"}` was therefore permanently 0 —
the signal existed and was meaningless.

Host-side scrape (no compose overlay):

```yaml
scrape_configs:
  - job_name: flowops-backend
    metrics_path: /metrics
    static_configs:
      - targets: ['127.0.0.1:3000']
```

---

## 5. Alerts

Rules live in `flowops-alerts.yml`. Thresholds are deliberately loose — an alert
that fires during normal operation trains the on-call to ignore the channel.

| Alert | Severity | Means | First move |
|---|---|---|---|
| `FlowOpsApiNotScraped` | critical | `/metrics` unreachable 2m | Is the container up? `docker compose ps`; then `curl localhost:3000/metrics` inside it. Every other alert is blind while this fires. |
| `FlowOpsApiRestartLoop` | warning | >2 restarts / 15m | `docker compose logs api` tail: OOM kill, failed migration, crash on boot. |
| `FlowOpsHighErrorRate` | critical | >5% of requests 5xx for 5m | `topk(5, sum by (route, status) (rate(flowops_http_requests_total{status=~"5.."}[5m])))` |
| `FlowOpsSlowP95` | warning | p95 > 2s for 10m | Same query with the duration histogram, grouped by route. Morning-only slowness is usually a nightly job holding a lock. |
| `FlowOpsInterfaceErroring` | warning | one route >6 err/min | A steady error on one route is a bug, not a blip. |
| `FlowOpsOutboxBacklogGrowing` | warning | >500 pending 15m | Is the drainer cron running? Check `flowops_cron_runs_total{job=~".*outbox.*"}`. |
| `FlowOpsOutboxStalled` | critical | oldest pending > 10m | The drainer is not running or is erroring. Downstream state is drifting from the DB. |
| `FlowOpsWebhookRetriesExhausted` | warning | >10 exhausted/hour | A partner endpoint is down or rejecting our HMAC. **Tell the tenant** — they assume their integration is live. |
| `FlowOpsWebhookRetryStalled` | warning | retries overdue > 15m | The `webhooks:retries` cron has stopped. |
| `FlowOpsCronFailing` | warning | >3 errors/hour | The job logs its own reason. |
| `FlowOpsCronNeverRuns` | critical | no success in 30h | Either every run fails, or it is never elected (look for sustained `skipped_*`). |
| `FlowOpsCronAlwaysSkipping` | warning | >90% of attempts lose the lock | One replica: a stuck lock. Several: TTL below the job's real duration. |
| `FlowOpsEventLoopLag` | warning | p99 block > 500ms | Synchronous PDF/QR render, big `JSON.parse`, or bcrypt on a hot path. |
| `FlowOpsHeapPressure` | warning | heap > 92% for 15m | A growing in-memory map (API-shield IP tracking, presence) before an OOM kill. |
| `FlowOpsMemoryGrowing` | info | +2MB/min for 2h | Leak, not load — load plateaus. |

---

## 6. Known gap: traces

`docker-compose.otel.yml` runs a collector and Jaeger, and the collector accepts
OTLP on 4317/4318 — but **the API does not emit spans yet**, and neither does the
frontend. Traces are the next step, not a current capability: `nestjs-pino`
gives correlation within a process, and `x-request-id` gives it across the
proxy, but neither shows where time went inside a slow request.

Do not describe tracing as available. When it is added, the collector config
already exists and needs no change.

---

## 7. Verifying the whole chain

```bash
# 1. The endpoint answers, un-prefixed, with no JSON envelope
docker compose exec api wget -qO- http://localhost:3000/metrics | head -5

# 2. It is NOT reachable under the API prefix
curl -s -o /dev/null -w '%{http_code}\n' https://api.<domain>/api/v1/metrics   # 404

# 3. Prometheus agrees it is up
curl -s 'http://localhost:9090/api/v1/query?query=up{job="flowops-backend"}' | head -c 400

# 4. The rules loaded
curl -s http://localhost:9090/api/v1/rules | grep -o '"name":"FlowOps[^"]*"'

# 5. Correlation: the id in the response matches the id in the log
curl -si https://api.<domain>/api/v1/health | grep -i x-request-id
docker compose logs api --since 1m | grep '<that id>'
```
