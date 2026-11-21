# Observability

What the platform exposes, how to scrape it, and what to do when a rule fires.
Read with `docs/PRODUCTION-READINESS-GO-LIVE-RUNBOOK-2026-11-19.md` §1.

**Status:** metrics, structured logs, alert rules and HTTP tracing are
implemented and tested. Tracing is off until an OTLP endpoint is configured —
see §6 for what that gives you and what it deliberately excludes.

---

## 1. The three signals

| Signal | Where it lives | What it is for |
|---|---|---|
| **Metrics** | `GET /metrics` (internal) | Rates, latencies, queue depth. Cheap, always on, aggregated. |
| **Logs** | stdout, JSON | One line per event, with an `x-request-id` tying a request together. |
| **Traces** | OTel collector → Jaeger | Where the time went inside one request, and the spine that joins a log line to it. One SERVER span per request. |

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

**On the VPS, add the production overlay:** `-f deploy/docker-compose.vps.yml -f
docker-compose.otel.yml`. Leaving it out merges the observability stack onto the
BASE file, which publishes frontend `8080` and driver-portal `8081` on `0.0.0.0`
and drops the overlay's memory limits — you would trade a monitoring stack for a
re-published production one. The overlay binds Prometheus, Jaeger and the
collector to `127.0.0.1`; reach them from the host, or over an SSH tunnel.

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

## 6. Traces

The API emits one SERVER span per HTTP request over OTLP/HTTP. The collector
forwards them to Jaeger, which is the only place to answer "the invoice list is
slow for this tenant — where is the time going?" with a picture instead of a
guess.

### Turning it on

Tracing is **off without configuration**, deliberately: with no endpoint no
tracer provider is registered, no connection is opened and nothing is exported,
so a developer without a collector, a CI run and a self-hosted install all work
unchanged, and a collector being down can never stop the API booting.

```bash
# the whole stack, API included, pointed at the collector
docker compose -f docker-compose.yml -f docker-compose.otel.yml up -d

# on the VPS, keep the production overlay (ports, memory limits, production env)
docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml up -d
```

**`./deploy/vps-deploy.sh` now includes the observability overlay itself.** It
did not before 2026-11-21, and that produced a silent failure worth recording:
the deploy built and started the stack without this file, so `up` recreated the
`api` container with `OTEL_EXPORTER_OTLP_ENDPOINT` empty (the base file defaults
it to empty), the collector/prometheus/jaeger containers showed up as "orphans",
tracing switched itself off, and the deploy still printed a clean port posture —
because its port check had been pointed at the narrower file set. §1.10 then
failed 40 minutes later with an empty Jaeger.

The lesson generalises: **a gate that inspects a model nobody runs is not a
gate.** `deploy/vps-deploy.sh` now derives one `COMPOSE_FILES` array, uses it for
`build`, `up`, and the port check, and the port check takes an explicit
`ALLOWED_LOOPBACK_SERVICES=prometheus,jaeger,otel-collector` so the documented
loopback bindings are the only exception it grants. `scripts/lint-observability-config.py`
fails CI if that wiring is ever narrowed again.

The overlay sets `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318`,
`OTEL_SERVICE_NAME=flowops-api` and `OTEL_TRACES_SAMPLER_ARG=1` on the `api`
service. In production, set the endpoint yourself and sample:

| Variable | Default | Meaning |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(empty)* | Empty = tracing off. Set to the collector's OTLP/HTTP base or its `/v1/traces` URL. |
| `OTEL_SERVICE_NAME` | `flowops-api` | The name Jaeger indexes by. |
| `OTEL_TRACES_SAMPLER_ARG` | `1` outside production, `0.1` in production | Fraction of requests traced. Unparseable or out of range falls back — a typo never silently disables tracing. |
| `OTEL_SDK_DISABLED` | `false` | Standard kill switch, honoured even when an endpoint is set. |

Sampling is head-based and parent-respecting: an inbound `traceparent` decides,
so a caller that already sampled the request gets a complete trace rather than a
second, unrelated decision. The interceptor extracts that header
(`propagation.extract`) and starts the SERVER span under it, so a multi-hop
request is one trace rather than one per service.

### What §1.10 asks when the trace is missing

In order, and never skipping to a verdict:

1. **Is the process even configured?** `printenv OTEL_EXPORTER_OTLP_ENDPOINT`
   *inside the container*. An empty value means no SDK, no spans, nothing to
   debug downstream — and it is the failure the deploy-script defect above
   produces.
2. **What did it decide at boot?** The API logs `Tracing ON → <url> …` or
   `Tracing off (<reason>)` once. If the log no longer holds it (the container
   started longer ago than the log window), the drill says so and tells you to
   restart and read the first line, rather than printing a stale one.
3. **How old is the newest trace Jaeger holds?** Jaeger's own `startTime`, which
   is how a trace from an earlier run is distinguished from this one. The count
   of traces is filtered on those timestamps, not on the `start=` query
   parameter — the parameter is a request, not a guarantee.

### What a span carries

| Attribute | Example | Why |
|---|---|---|
| name | `GET /api/v1/waybills/:id` | The **registered route**, not the URL. The URL would make one span name per waybill — the same cardinality trap the metrics layer documents. |
| `http.request.method` | `GET` | |
| `http.route` | `/api/v1/waybills/:id` | Identical to the metrics `route` label, so a slow metric series and a slow trace are the same name. |
| `http.response.status_code` | `200` | |
| `flowops.request_id` | `a6f1…` | The id echoed in `x-request-id`. A support ticket gives you a trace. |
| `client.address`, `server.address` | | |

### What a span never carries

**No query string, bodies, headers or exception messages.** A public tracking
link puts its token in `?token=…`; exception messages on this API embed ids,
amounts and user input. A trace lives in a store with different access controls
and longer retention than the log pipeline, so it carries `error.type` (the
exception class) and a status, and the trace id is the key to the redacted log
line for the detail. This is a deliberate trade, not an oversight.

Database spans are **not** instrumented: Prisma would need its `tracing`
preview feature and `@prisma/instrumentation`, which changes the schema and the
generated client. Request-level spans came first because they answer the
question ops actually asks; query-level spans are a separate, justified change.

### Log ↔ trace correlation

`buildLoggerParams()` installs a pino `mixin` that adds `trace_id` and `span_id`
to **every** line written while a request is in flight. From a slow trace, jump
to the logs; from a log line, jump to the trace:

```bash
# a trace id from a log line, against Jaeger
curl -s 'http://localhost:16686/api/traces/<trace_id>' | head -c 400
```

Nothing is added when tracing is off or a span was sampled out — the all-zero
ids would make every unsampled request look identical in a search.

### Why the collector config changed

The collector pipeline used the `jaeger` exporter, which the collector
distribution **removed** (deprecated in v0.85, then dropped). With
`otel/opentelemetry-collector:latest` the container started, found a pipeline
naming a component it does not contain, and exited — so every span was dropped
with nothing in the application to show it. The pipeline now uses the `otlp`
exporter against Jaeger's OTLP receiver (`COLLECTOR_OTLP_ENABLED=true`), and
`backend/scripts/otel-config.test.mjs` fails the build if a pipeline names an
undefined or removed component again.

The `attributes` processor that stamped a hard-coded `service.version: "3.5.0"`
on every span is gone. It overwrote the version the API actually sends, so the
one field used to tie a regression to a deploy was reliably wrong. The emitter
owns service identity now.

### Verifying the chain

```bash
# 1. The API says what it did at boot
docker compose logs api | grep -i tracing        # "Tracing ON → http://otel-collector:4318/v1/traces …"

# 2. A request produces a trace
curl -s -o /dev/null -w '%{http_code}\n' https://api.<domain>/api/v1/health   # health is NOT traced
curl -s -o /dev/null -w '%{http_code}\n' https://api.<domain>/api/v1/waybills

# 3. Jaeger has it, by service name
curl -s 'http://localhost:16686/api/services' | grep flowops-api
curl -s 'http://localhost:16686/api/traces?service=flowops-api&limit=1' | head -c 400

# 4. The log line for that request carries the same trace id
docker compose logs api | grep '"msg":"GET /api/v1/waybills'
```

Steps 1–4 are covered by `src/observability/tracing.integration.spec.ts` and
`src/observability/tracing-otlp.spec.ts`, which assert the span name, the
attributes, the absence of the query string and of exception text, the log
correlation, and the OTLP/JSON envelope a collector parses.

---

## 7. Verifying the whole chain

**Inbound traces are continued, not restarted.** Until 2026-11-21 the API's
tracing interceptor opened a SERVER span without extracting the caller's
`traceparent`, so every hop began a new root trace: the frontend's span and the
API's span for one click were two unrelated traces, and `tracing.ts`'s comment
about "honouring a decision made upstream" described a sampler that was never
handed a parent. `TracingInterceptor` now calls
`propagation.extract(...)` and starts the span under it — which is also what
lets the rehearsal choose a trace id and then find it in Jaeger.

The rehearsal runs all of this for you — and asks one question these snippets
did not: **is the endpoint running at all?**

```
cd /root/FlowOps && ./deploy/staging-rehearsal.sh --yes --from 1.10 --to 1.10 --observability --prom-url http://localhost:9090 --jaeger-url http://localhost:16686
```

On 2026-11-20 the host run reported "Prometheus does not report the API as up"
and "no FlowOps alert rules loaded" while `ss -ltn` showed that 9090 was not
listening: the container had never started, and three "findings" were one dead
process. §1.10 now checks reachability first, prints `docker compose ps` for the
service in question, and refuses to draw scrape conclusions from an endpoint
that is not answering.

The reasons those two containers could not start were both in this repository,
and both were found by reading the stack's own logs:

| Symptom | Cause | Where it was fixed |
|---|---|---|
| Prometheus `Exited (2)` | `flowops-alerts.yml` rule `FlowOpsWebhookRetriesExhausted` used `( … )[1h]` — a range selector on a parenthesised expression, which the PromQL parser rejects. A rule file that does not parse stops Prometheus, so **no** alert in the file was ever loaded. | `flowops-alerts.yml`, checked by `scripts/lint-observability-config.py` |
| Collector `Exited (1)` | `failed to start the prometheus exporter: listen tcp 0.0.0.0:8888: address already in use` — the collector's own telemetry server owns 8888 by default. The exporter now uses **8889**, and `prometheus-config.yaml` scrapes that port. | `otel-collector-config.yaml`, `prometheus-config.yaml`, `docker-compose.otel.yml` |

Both are now checked in CI, without docker and without network, by
`python3 scripts/lint-observability-config.py` (run `--self-test` to see the
checker fail on the exact expressions that broke).

```bash
# 1. The endpoint answers, un-prefixed, with no JSON envelope
docker compose exec api wget -qO- http://localhost:3000/metrics | head -5

# 2. It is NOT reachable under the API prefix
curl -s -o /dev/null -w '%{http_code}\n' https://api.<domain>/api/v1/metrics   # 404

# 3. Prometheus agrees it is up
curl -s 'http://localhost:9090/api/v1/query?query=up{job="flowops-backend"}' | head -c 400

# 4. The rules loaded
curl -s http://localhost:9090/api/v1/rules | grep -o '"name":"FlowOps[^"]*"'

# 5. Correlation: send an id, then find it.
#    Ask a PRODUCT request — /api/v1/health and /metrics are in SILENT_PATHS
#    (backend/src/observability/logging.ts), so a probe's id is in the header and
#    never in the log; grepping for it comes back empty on a healthy stack.
#    Sending your own id is what the API is built for (genReqId honours an
#    inbound x-request-id), and it removes the "is the header id the log id?"
#    question entirely: this is the id, find it.
ID="reh-$(cat /proc/sys/kernel/random/uuid)"
curl -si -H "x-request-id: $ID" https://api.<domain>/api/v1/public/tools/rates | head -1
docker compose logs api --since 5m | grep "$ID"

# 5b. And the silence is itself a property: the health probe gets an id back,
#     and that id does NOT appear in the log.
curl -si https://api.<domain>/api/v1/health | grep -i x-request-id

# 6. Traces — ask for the trace of THIS request, not for the service.
#
#    The API logs `trace_id` on every request line (buildLoggerParams' mixin),
#    so the id of the request you just made is in the log. Querying Jaeger for
#    that id is the check; /api/services only says a service was seen at some
#    point in the retention window, which is not the same claim.
#
#    Export is asynchronous (SDK batch 5s, then the collector's own batch), so
#    poll for a few seconds instead of judging the first one:
#    Choose the trace id and send it, rather than reading one back. The API's
#    sampler is ParentBased(TraceIdRatioBased), so a traceparent with the
#    sampled bit set is ALWAYS recorded — with a single request and a 0.1
#    production ratio, reading an id back would be a coin flip.
TRACE=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
SPAN=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
curl -si -H "traceparent: 00-$TRACE-$SPAN-01" https://api.<domain>/api/v1/public/tools/rates | head -1
for i in $(seq 1 15); do curl -fsS "http://localhost:16686/api/traces/$TRACE" | grep -q spanID && break; sleep 2; done
curl -s "http://localhost:16686/api/traces/$TRACE" | head -c 200
#
#    §1.10 does this, waiting up to 30s (REHEARSAL_TRACE_WAIT). It reports the
#    three cases separately, because they have three different fixes:
#
#      the trace id we sent is in Jaeger  -> proven, one request deep
#      something else from this run       -> the API ignored the traceparent and
#        minted its own: a propagation gap, reported as a warning (the pipeline
#        works; the ids do not join up).
#      nothing                            -> spans are created but not arriving
#        (collector pipeline, jaeger:4317), or tracing is off — and the API says
#        which at boot: "Tracing ON → …" / "Tracing off (…)", which §1.10 quotes
#        verbatim rather than guessing

# 7. Nothing here has authentication. All three must be loopback-only.
ss -ltn | grep -E ':(9090|16686|4318)\b'      # 127.0.0.1, never 0.0.0.0
```
