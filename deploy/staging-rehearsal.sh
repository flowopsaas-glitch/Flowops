#!/usr/bin/env bash
#
# FlowOps — staging rehearsal driver (runbook §1.1–1.10).
#
# WHAT THIS IS
#
# `docs/PRODUCTION-READINESS-GO-LIVE-RUNBOOK-2026-11-19.md` §1 is a table of ten
# manual steps that must pass on a real staging host before a cutover. Every
# command in it already existed and is already tested individually. What did not
# exist was anything that ran them in order, stopped at the first failure, and
# printed a verdict — so "we did the rehearsal" was a claim about memory, and a
# step could be silently skipped and still be reported as done.
#
# This drives the sequence. Each step is one existing, tested script or compose
# command; the driver adds ordering, fail-fast, timing, and a summary where
# SKIPPED is never printed as PASS.
#
# TWO CORRECTIONS TO THE RUNBOOK, MADE HERE DELIBERATELY
#
# 1. §1.1 needs a running Postgres, and nothing in §1 started one. On a fresh
#    host `rls-provision.sh` had nothing to connect to and the rehearsal would
#    have died at the first step for a reason that looks like a config error.
#    Step 1.0 brings up `postgres` and `redis` only, then waits for health.
#
# 2. §1.4 was `post-deploy-check.sh --require-rls`, which begins by exec'ing
#    into the *frontend container* and verifying the SPA bundle. On a fresh host
#    no frontend container exists until §1.5 deploys, so the first-ever
#    rehearsal could not run the table as written. The posture assertion itself
#    is real — it reads pg_roles, is_superuser, rolbypassrls and app.rls_strict
#    from inside the api container — but it belongs AFTER the deploy. The
#    posture gate at §1.4 is therefore `rls-provision.sh --check`, which makes
#    the same assertions from pg_roles directly, and `post-deploy-check.sh
#    --require-rls` runs as the second half of step 1.5.
#
# 3. §1.6 was "the full-stack E2E suite CI runs, pointed at staging". It cannot
#    be: `frontend/e2e-live/*.spec.ts` signs in as `admin@live-e2e.test` against
#    rows created by `backend/scripts/seed-fullstack-e2e.mjs`. On a live host that
#    suite either fails for lack of the seed or — if someone ran the seed — writes
#    test waybills into real data under a known-password admin. Step 1.6 is now an
#    unauthenticated browser smoke of the deployed bundle (`deploy/live-smoke`),
#    run in a container so the host needs no Node toolchain. The seeded suite
#    stays in CI, where its stack is disposable.
#
# WHAT THIS DOES NOT PROVE (stated here so the summary cannot imply otherwise)
#
#   - It does not prove the host is hardened. That is `deploy/harden-vps.sh`.
#   - It does not prove TLS, DNS or the Cloudflare tunnel are correct. Step 1.5
#     will fail if the stack cannot come up, but a valid certificate is checked
#     by `curl -fsS "$E2E_BASE_URL/healthz"` — step 1.6 does that as a precondition.
#   - Step 1.6 proves the public pages render in a real browser and the public
#     API answers. It does NOT prove tenant workflows on this host: that is the
#     seeded suite's job in CI, against a disposable stack.
#   - Webhook backlog drain and cron-lock starvation are reported as MANUAL in
#     the summary rather than asserted, because a wrong assertion is worse than
#     an honest gap.
#
# USAGE
#
#   ./deploy/staging-rehearsal.sh --dry-run          # print the plan, change nothing
#   ./deploy/staging-rehearsal.sh --yes              # run 1.0–1.8
#   ./deploy/staging-rehearsal.sh --yes --soak-minutes 90
#   ./deploy/staging-rehearsal.sh --yes --soak-seconds 30   # smoke-length soak
#   ./deploy/staging-rehearsal.sh --yes --from 1.7 --to 1.8   # re-run only backup+restore
#   ./deploy/staging-rehearsal.sh --yes --observability --prom-url http://localhost:9090
#   ./deploy/staging-rehearsal.sh --yes --require-all # any SKIP fails the rehearsal
#
# Run it ON the staging host, in the repository checkout, with a real `.env`.
# Exit: 0 all executed steps passed; 1 a step failed; 2 a step was skipped while
# --require-all was set (the go-live gate); 3 preflight failed before anything ran.
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT" || exit 3

# THE OBSERVABILITY OVERLAY IS PART OF PRODUCTION, NOT AN ACCESSORY.
#
# This used to list only docker-compose.yml and the vps overlay, so every compose
# command in this driver — `up`, `exec`, `logs` — ran against a model WITHOUT
# docker-compose.otel.yml. docker-compose.yml defaults OTEL_EXPORTER_OTLP_ENDPOINT
# to empty and the otel overlay is the only thing that sets it to
# http://otel-collector:4318, so:
#
#   §1.0  `up -d postgres redis` on the narrower model reports the collector,
#         Prometheus and Jaeger as ORPHANS. Compose does not stop orphans on a
#         partial `up`, so in this case they survived — but the model under test
#         was not the model that runs, and a `--remove-orphans` elsewhere in the
#         pipeline would have deleted the whole observability stack;
#   §1.10 reaches the real, running container and finds
#         OTEL_EXPORTER_OTLP_ENDPOINT=[] and no traces, then correctly reports
#         "it needs OTEL_EXPORTER_OTLP_ENDPOINT, which only comes from
#         docker-compose.otel.yml" — blaming the deploy for a gap this script
#         created in its own view of it.
#
# ./deploy/vps-deploy.sh was fixed to include the overlay for exactly this reason
# (see its COMPOSE_FILES comment). The rehearsal driver, post-deploy-check.sh and
# rls-provision.sh were not, which is the same bug holding a different pen.
COMPOSE="${FLOWOPS_COMPOSE_CMD:-docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml}"
STAMP="$(date +%Y%m%d-%H%M%S)"
LOG="${REHEARSAL_LOG:-$SCRIPT_DIR/rehearsal-$STAMP.log}"
REPORT="${REHEARSAL_REPORT:-}"
FROM_STEP=""
TO_STEP=""
SOAK_MINUTES=0
SOAK_SECONDS=0
DO_OBSERVABILITY=false
PROM_URL="${PROM_URL:-}"
JAEGER_URL="${JAEGER_URL:-}"
ASSUME_YES=false
DRY_RUN=false
REQUIRE_ALL=false
E2E_URL="${E2E_BASE_URL:-}"

# ── output ───────────────────────────────────────────────────────────────────
if [ -t 1 ]; then
  C_HDR=$'\033[1;36m'; C_OK=$'\033[1;32m'; C_WARN=$'\033[1;33m'; C_ERR=$'\033[1;31m'; C_OFF=$'\033[0m'
else
  C_HDR=""; C_OK=""; C_WARN=""; C_ERR=""; C_OFF=""
fi

hdr()  { printf '\n%s━━ %s%s\n' "$C_HDR" "$*" "$C_OFF"; }
info() { printf '   %s\n' "$*"; }
LAST_OK=""
ok()   { LAST_OK="$*"; printf '   %s✓ %s%s\n' "$C_OK" "$*" "$C_OFF"; }
warn() { printf '   %s! %s%s\n' "$C_WARN" "$*" "$C_OFF"; }
bad()  { printf '   %s✗ %s%s\n' "$C_ERR" "$*" "$C_OFF" >&2; }

# Every command's output goes to the log as well as the terminal. PIPESTATUS is
# captured before anything else touches it.
run() {
  printf '\n$ %s\n' "$*" >>"$LOG"
  "$@" 2>&1 | tee -a "$LOG"
  return "${PIPESTATUS[0]}"
}

# The x-request-id the api (or the proxy) returned for one request, or empty.
# One function so §1.10 reads the same header the same way in both places it
# asks — a second hand-rolled awk is how the two drift apart.
request_id_of() {
  curl -si --max-time 10 "$1" 2>/dev/null \
    | tr -d '\r' | awk 'tolower($1)=="x-request-id:"{print $2}' | tail -1
}

# The API's own words about its tracing decision, or empty.
#
# Three defects this replaces, all visible in one host run:
#   * `grep -o 'Tracing off.*'` matched to END OF LINE inside a JSON log record,
#     so the citation printed as `Tracing off (…)…is not set)"}` — a quote with
#     the record's closing punctuation stuck to it;
#   * `grep -m1` stops reading, `$COMPOSE logs` exits 141 (SIGPIPE), and under
#     `set -uo pipefail` the `||` branch fired even though the grep had matched —
#     the drill cited a line it had just found and labelled it "no Tracing line
#     found in the api log";
#   * it quoted as if it were the whole line.
# Now: the last matching LINE (not a substring), `msg` unwrapped from the JSON
# envelope when it is one, control characters stripped because this text goes
# straight to a terminal, and an empty answer stays empty so the caller can
# decide what absence means.
# Does the running api process have an OTLP endpoint at all?
#
# The single most likely cause of an empty Jaeger is not a broken pipeline: it
# is that the container was created by a compose invocation WITHOUT the
# observability overlay, so OTEL_EXPORTER_OTLP_ENDPOINT is empty and the SDK
# never starts. §1.10 can ask the process this question directly instead of
# only quoting a log line it may no longer have.
api_otel_endpoint() {
  $COMPOSE exec -T api printenv OTEL_EXPORTER_OTLP_ENDPOINT 2>/dev/null | tr -d '\r\n'
}

# How long ago the newest flowops-api trace started, in words.
newest_report_trace_age() {
  local started
  started="$(curl -fsS --max-time 10 \
               "$JAEGER_URL/api/traces?service=flowops-api&limit=5" 2>/dev/null \
             | grep -o '"startTime":[0-9]*' | cut -d: -f2 | sort -n | tail -1)"
  if [ -z "$started" ]; then
    printf 'no trace at all was readable'
  else
    printf '%ss' "$(( $(date +%s) - started / 1000000 ))"
  fi
}

# How many flowops-api traces started at or after $2 (epoch seconds), read from
# Jaeger's OWN `startTime` field.
#
# The query string's `start=` parameter looks like it does this, and the host
# run showed why we cannot rely on that alone: the drill reported "2 traces from
# this run" for a request made seconds earlier. Counting the timestamps we got
# back is the difference between asking a question and accepting an answer.
count_traces_since() {
  local since="$1" body
  body="$(curl -fsS --max-time 10 \
            "$JAEGER_URL/api/traces?service=flowops-api&limit=20&start=$(( since * 1000000 ))" 2>/dev/null)"
  printf '%s' "$body" | grep -o '"startTime":[0-9]*' \
    | cut -d: -f2 \
    | awk -v since="$(( since * 1000000 ))" '$1 >= since' \
    | wc -l | tr -d ' '
}

# The newest flowops-api trace Jaeger is holding: `traceID` and `startTime`, so
# the operator can see WHAT it was and WHEN.
#
# The host run before this displayed the fingerprint of an older drill:
# `Tracing off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)"}` — a line this build
# can no longer print, because the JSON unwrapping and the SIGPIPE fix are both
# newer than that container. A stale line presented as current evidence is worse
# than no line: it sends the operator to the wrong layer with confidence. Now
# the id and start time are shown, and the age is stated when the log window has
# rotated the boot line away.
newest_report_trace() {
  local body tid started
  body="$(curl -fsS --max-time 10 \
            "$JAEGER_URL/api/traces?service=flowops-api&limit=5&start=$(( rid_ts * 1000000 ))" 2>/dev/null)"
  tid="$(printf '%s' "$body" | grep -o '"traceID":"[0-9a-f]*"' | head -1 | cut -d'"' -f4)"
  started="$(printf '%s' "$body" | grep -o '"startTime":[0-9]*' | head -1 | cut -d: -f2)"
  if [ -z "$tid" ]; then
    printf 'none readable from the Jaeger query API'
  elif [ -n "$started" ]; then
    # µs since epoch, from Jaeger's own record — not from our clock.
    printf '%s (started %s, %ss before this check)' "$tid" \
      "$(date -u -d "@$((started / 1000000))" '+%H:%M:%SZ' 2>/dev/null || echo unknown)" \
      "$(( ($(date +%s) - started / 1000000) ))"
  else
    printf '%s' "$tid"
  fi
}

# Everything worth knowing when nothing reached Jaeger: the process's endpoint,
# the boot decision, and the deploy command that empties the endpoint.
#
# Shared by both branches so the two cannot drift — the first version of this
# printed the endpoint in one branch and the deploy cause in the other, and the
# host run landed in the branch that had neither.
cite_export_failure() {
  bad "    OTEL_EXPORTER_OTLP_ENDPOINT=[$(api_otel_endpoint)]"
  bad "  and what it decided at boot:"
  cite_tracing_boot
  bad "  it needs OTEL_EXPORTER_OTLP_ENDPOINT, which only comes from docker-compose.otel.yml"
  bad "  (a deploy run without that file recreates api with the endpoint EMPTY, which is"
  bad "  why ./deploy/vps-deploy.sh now includes the overlay in every compose command)"
}

# Print the boot decision, or say plainly that the log has none and say what to
# do about it. A boot line is written once; a container older than the log
# window has rotated it away, and `--since 30m` then truthfully finds nothing.
cite_tracing_boot() {
  local boot
  boot="$(tracing_boot_line)"
  if [ -n "$boot" ]; then
    info "  ${boot}"
  else
    info "  no 'Tracing ON/off' line in the api log for the last 30 minutes."
    info "  The API writes it once, at boot: a container started earlier has rotated"
    info "  it out. Restart it and read the first line, or ask the process directly:"
    info "    $COMPOSE exec -T api printenv OTEL_EXPORTER_OTLP_ENDPOINT"
  fi
}

tracing_boot_line() {
  local raw line
  raw="$($COMPOSE logs api --since 30m 2>/dev/null | grep -F 'Tracing ' | tail -1 || true)"
  [ -n "$raw" ] || return 0
  # The record is JSON; take msg (or the bare text if it was not JSON), then
  # remove the envelope's punctuation and anything a terminal could execute.
  line="$(printf '%s' "$raw" \
    | sed -n 's/.*"msg":"\([^"]*\)".*/\1/p;t;s/.*\(Tracing .*\)/\1/p' \
    | tr -d '\000-\037\177' \
    | sed 's/[",}[:space:]]*$//')"
  printf '%s\n' "$line"
}

# The api's log line for one request id, or empty after LOG_WAIT seconds.
wait_for_log_line() {
  local want="$1" deadline line=""
  deadline=$(( $(date +%s) + LOG_WAIT ))
  while :; do
    line="$($COMPOSE logs api --since 5m 2>/dev/null | grep -- "$want" | tail -1)"
    [ -n "$line" ] && { printf '%s\n' "$line"; return 0; }
    [ "$(date +%s)" -ge "$deadline" ] && return 0
    sleep 1
  done
}

# What compose thinks of one observability service, for the failure paths only.
# On the host this step was written for, the operator saw "Prometheus does not
# report the API as up" while `ss -ltn` showed 9090 was not listening at all —
# the container had never started. A verdict about scraping, when the process is
# not running, sends them to the wrong file. The container's own state is the
# next thing anyone needs.
# Random hex, for a W3C traceparent. `/dev/urandom` rather than $RANDOM: a trace
# id has to be 32 hex characters and must not repeat across runs.
random_hex() {
  { od -An -N"$(($1 / 2))" -tx1 /dev/urandom 2>/dev/null | tr -d ' \n'; } \
    | cut -c1-"$1"
}

# A correlation id chosen by the client. The API honours an inbound
# x-request-id (backend/src/observability/logging.ts genReqId), which is what
# makes a support conversation possible at all: the tenant quotes the id, the
# operator finds the lines. Minting our own also removes the ambiguity in "is
# the id in the header the id in the log?" — it is the id we sent.
new_request_id() {
  printf 'reh-%s\n' "$(cat /proc/sys/kernel/random/uuid 2>/dev/null \
    || printf '%s-%s' "$(date +%s)" "$RANDOM")"
}

# "absent from api logs" has three causes and three different fixes. Counting
# the lines separates them; nothing else on the host does.
api_log_evidence() {
  local window lines access reqids url_hits sample
  window="$($COMPOSE logs api --since 5m 2>/dev/null)"
  lines="$(printf '%s' "$window" | grep -c '' 2>/dev/null || true)"
  # The request line's shape is {"req":{"id":"…","method":"GET","url":…}} — the
  # serializers in buildLoggerParams, not a top-level reqId. Counting only
  # "reqId" once reported "the pino request logger is not in the request path"
  # on a stack whose access lines were right there in the same window.
  access="$(printf '%s\n' "$window" | grep -c '"req":{"id"' 2>/dev/null || true)"
  reqids="$(printf '%s\n' "$window" | grep -o '"req":{"id":"[^"]*"' 2>/dev/null | tail -3 | tr '\n' ' ' || true)"
  url_hits="$(printf '%s\n' "$window" | grep -c 'public/tools/rates' 2>/dev/null || true)"
  sample="$(printf '%s\n' "$window" | grep '"req":{"id"' 2>/dev/null | tail -1 | cut -c1-200 || true)"

  info "  LOG_LEVEL in the api container: $($COMPOSE exec -T api printenv LOG_LEVEL 2>/dev/null || echo unknown)"
  info "  api log lines in the last 5 minutes: ${lines:-0}  (request lines: ${access:-0})"
  [ -n "$sample" ] && info "  last request line: ${sample}"
  if [ "${lines:-0}" -eq 0 ]; then
    info "  verdict: the api wrote NOTHING to stdout — logging is not installed, or"
    info "           'docker compose logs api' is not reading the container serving requests"
  elif [ "${access:-0}" -eq 0 ]; then
    info "  verdict: the api is logging (${lines} lines) but none is a request line —"
    info "           the pino request logger is not in the path"
  elif [ "${url_hits:-0}" -eq 0 ]; then
    info "  verdict: no request line for /api/v1/public/tools/rates in this window —"
    info "           the request never reached THIS container (proxy cache, a second"
    info "           container answering 'api', or a different upstream)"
  else
    info "  verdict: the api served this path but logged other ids (${reqids% }) — the"
    info "           id the client sees is not the id this process logged"
  fi
}

#
# `ps --all` project-wide, not `ps <service>`: $COMPOSE names the base and the
# VPS overlay only, so the observability services are not in the config it loads
# and `ps prometheus` would answer "no such service" — a wrong answer to a real
# question. The project is the same either way, and --all also shows a container
# that exited instead of vanishing it.
obs_state() {
  local svc row
  for svc in "$@"; do
    row="$($COMPOSE ps --all 2>/dev/null | grep -i -- "$svc" | head -1)"
    info "  ${svc}: ${row:-no container in this compose project}"
  done
}

# A step can decline to run. Returning SKIP (3) records the reason verbatim; it
# is never coerced into a pass and it is printed in the summary.
SKIP_REASON=""
skip() { SKIP_REASON="$*"; return 3; }

# ── flags ────────────────────────────────────────────────────────────────────
while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM_STEP="${2:?--from needs a step id, e.g. 1.7}"; shift 2 ;;
    --to) TO_STEP="${2:?--to needs a step id, e.g. 1.8}"; shift 2 ;;
    --soak-minutes) SOAK_MINUTES="${2:?--soak-minutes needs a number}"; shift 2 ;;
    --soak-seconds) SOAK_SECONDS="${2:?--soak-seconds needs a number}"; shift 2 ;;
    --observability) DO_OBSERVABILITY=true; shift ;;
    --prom-url) PROM_URL="${2:?--prom-url needs a URL}"; shift 2 ;;
    --jaeger-url) JAEGER_URL="${2:?--jaeger-url needs a URL}"; shift 2 ;;
    --e2e-url) E2E_URL="${2:?--e2e-url needs a URL}"; shift 2 ;;
    --yes|-y) ASSUME_YES=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    --require-all) REQUIRE_ALL=true; shift ;;
    --log) LOG="${2:?--log needs a path}"; shift 2 ;;
    --report) REPORT="${2:?--report needs a path}"; shift 2 ;;
    -h|--help) sed -n '2,60p' "$0"; exit 0 ;;
    *) printf 'unknown flag: %s (try --help)\n' "$1" >&2; exit 3 ;;
  esac
done

case "$SOAK_MINUTES" in ''|*[!0-9]*) printf -- '--soak-minutes must be a whole number\n' >&2; exit 3 ;; esac
case "$SOAK_SECONDS" in ''|*[!0-9]*) printf -- '--soak-seconds must be a whole number\n' >&2; exit 3 ;; esac
SOAK_INTERVAL="${REHEARSAL_SOAK_INTERVAL:-30}"
# Export is asynchronous: a trace for a request made a second ago is not in
# Jaeger yet. Polling is the honest check, not an immediate verdict.
TRACE_WAIT="${REHEARSAL_TRACE_WAIT:-30}"
case "$TRACE_WAIT" in ''|*[!0-9]*) TRACE_WAIT=30 ;; esac
# Docker's log driver writes the access line asynchronously; on a container
# that has just started it can trail the response by a moment. Grepping once
# and declaring the id missing is how a healthy stack fails.
LOG_WAIT="${REHEARSAL_LOG_WAIT:-5}"
case "$LOG_WAIT" in ''|*[!0-9]*) LOG_WAIT=5 ;; esac
case "$SOAK_INTERVAL" in ''|*[!0-9]*|0) SOAK_INTERVAL=30 ;; esac

: >"$LOG"
printf 'FlowOps staging rehearsal — %s\nhost: %s\nrepo: %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$(hostname 2>/dev/null || echo unknown)" "$REPO_ROOT" >>"$LOG"

# ── results ──────────────────────────────────────────────────────────────────
R_IDS=(); R_TITLES=(); R_STATUS=(); R_SECS=(); R_NOTES=()

record() { R_IDS+=("$1"); R_TITLES+=("$2"); R_STATUS+=("$3"); R_SECS+=("$4"); R_NOTES+=("${5:-}"); }

# ── env helpers (mirror vps-deploy.sh, which is the source of truth) ─────────
env_val() {
  [ -f .env ] || return 0
  grep -F "$1=" .env 2>/dev/null | grep -E "^$1=" | tail -1 | cut -d= -f2- \
    | tr -d '\r\n' | sed "s/^['\"]//; s/['\"]$//" || true
}

extract_url_user() { printf '%s' "$1" | sed -E 's#^[a-zA-Z0-9+.-]+://([^:@/]+).*#\1#'; }

# MiB used by a container, or empty when it cannot be read. `docker stats` is
# used directly: `docker compose stats` is not present in every compose version
# a host might have, and a soak that silently measures nothing is worse than one
# that says it could not measure.
mem_mib() {
  local name="$1" raw
  [ -n "$name" ] || return 0
  raw="$(docker stats --no-stream --format '{{.MemUsage}}' "$name" 2>/dev/null)" || return 0
  printf '%s' "$raw" | sed -E 's#^([0-9.]+)([KMG]?i?B).*#\1 \2#' \
    | awk '{m=$1; if ($2 ~ /^K/) m/=1024; else if ($2 ~ /^G/) m*=1024; printf "%d", m}'
}

# Step ids are dotted ("1.10"), so they cannot be compared as numbers — awk would
# read 1.10 as 1.1 and quietly reorder the sequence. Compare component-wise.
step_ge() { # $1 >= $2
  local a1=${1%%.*} a2=${1#*.} b1=${2%%.*} b2=${2#*.}
  [ "${a2:-0}" -gt "${b2:-0}" ] && [ "$a1" -ge "$b1" ] && return 0
  [ "$a1" -gt "$b1" ] && return 0
  [ "$a1" -eq "$b1" ] && [ "${a2:-0}" -ge "${b2:-0}" ] && return 0
  return 1
}
step_le() { # $1 <= $2
  local a1=${1%%.*} a2=${1#*.} b1=${2%%.*} b2=${2#*.}
  [ "$a1" -lt "$b1" ] && return 0
  [ "$a1" -eq "$b1" ] && [ "${a2:-0}" -le "${b2:-0}" ] && return 0
  return 1
}

# ── preflight ────────────────────────────────────────────────────────────────
# Collects every problem before failing, because a host missing four things
# should say so once rather than four times across an hour.
preflight() {
  hdr "Preflight"
  local problems=()

  command -v docker >/dev/null 2>&1 || problems+=("docker is not installed or not on PATH")
  if command -v docker >/dev/null 2>&1; then
    docker compose version >/dev/null 2>&1 || problems+=("docker compose v2 is not available ('docker compose version' failed)")
  fi

  if [ ! -f .env ]; then
    problems+=(".env is missing at the repo root (copy .env.production.example and fill it in)")
  else
    local db plat rbac rls enc mig pg_user pg_pass
    db="$(env_val DATABASE_URL)"; plat="$(env_val PLATFORM_DATABASE_URL)"
    rbac="$(env_val RBAC_STRICT)"; rls="$(env_val RLS_ENFORCE)"
    enc="$(env_val INTEGRATIONS_ENC_KEY)"; mig="$(env_val MIGRATION_DATABASE_URL)"
    pg_user="$(env_val POSTGRES_USER)"; pg_pass="$(env_val POSTGRES_PASSWORD)"

    # A FRESH host is the normal starting point, not an error: .env.production.example
    # ships without DATABASE_URL, with PLATFORM_DATABASE_URL/MIGRATION_DATABASE_URL
    # blank and RLS_ENFORCE=false, because §1.1 is what fills them in. An earlier
    # version of this preflight demanded the finished state and therefore refused
    # to run on the only host it was written for. What is required up front is the
    # material §1.1 needs to build those URLs: the superuser credentials.
    local have_superuser=false
    [ -n "$pg_user" ] && [ -n "$pg_pass" ] && have_superuser=true

    if [ -n "$db" ]; then
      case "$db" in
        *"://flowops_app:"*) : ;;
        *"://${pg_user}:"*)   info "DATABASE_URL still points at the schema owner — §1.1 promotes it to MIGRATION_DATABASE_URL and issues a flowops_app URL" ;;
        *) problems+=("DATABASE_URL connects as '$(extract_url_user "$db")' — expected flowops_app, or the POSTGRES_USER the rehearsal may promote") ;;
      esac
    else
      $have_superuser || problems+=("DATABASE_URL is unset and POSTGRES_USER/POSTGRES_PASSWORD are not both set, so §1.1 has nothing to build the app URL from")
    fi

    if [ -n "$plat" ]; then
      case "$plat" in
        *"://flowops_platform:"*) : ;;
        *) problems+=("PLATFORM_DATABASE_URL connects as '$(extract_url_user "$plat")' — expected flowops_platform") ;;
      esac
    else
      $have_superuser || problems+=("PLATFORM_DATABASE_URL is blank and POSTGRES_USER/POSTGRES_PASSWORD are not both set, so §1.1 cannot create it")
    fi

    # migrations must run as the owner; either it is wired, or §1.1 can derive it
    if [ -z "$mig" ]; then
      $have_superuser || problems+=("MIGRATION_DATABASE_URL is unset and POSTGRES_USER/POSTGRES_PASSWORD are not both set, so §1.2 has no schema-owner connection")
    fi

    [ "$rbac" = "true" ] || problems+=("RBAC_STRICT must be true, got '${rbac:-<unset>}'")
    # Not an error: §1.1 sets RLS_ENFORCE=true itself. It is reported so the
    # operator knows the driver is about to change .env.
    [ "$rls" = "true" ] || info "RLS_ENFORCE is '${rls:-<unset>}' — §1.1 sets it to true"

    if [ -z "$enc" ]; then
      problems+=("INTEGRATIONS_ENC_KEY is unset — tenant integration secrets cannot be encrypted")
    elif printf '%s' "$enc" | grep -q 'CHANGE_ME'; then
      problems+=("INTEGRATIONS_ENC_KEY is still the example placeholder — generate one: openssl rand -base64 32")
    else
      local enc_len
      enc_len="$(printf '%s' "$enc" | wc -c | tr -d ' ')"
      # 32 random bytes in base64 is 44 chars; the runbook's cutover check expects 45.
      [ "$enc_len" -ge 44 ] || problems+=("INTEGRATIONS_ENC_KEY looks too short (${enc_len} chars; expected 44+)")
    fi

    # A deploy with the example database password is a security hole, and the
    # rehearsal is the last place it can be caught cheaply.
    case "$pg_pass" in
      ""|*CHANGE_ME*) problems+=("POSTGRES_PASSWORD is unset or still the example placeholder") ;;
    esac

    # Steps 1.7/1.8 need an off-box destination. Report it now, not in 45 minutes.
    # The env names are the ones this repo actually uses: .env.production.example
    # ships CLOUDFLARE_R2_ACCESS_KEY_ID / _SECRET_ACCESS_KEY / CLOUDFLARE_ACCOUNT_ID,
    # and backup-to-r2.sh reads R2_BACKUP_BUCKET or CLOUDFLARE_R2_BUCKET_NAME.
    # An earlier version of this check looked for CLOUDFLARE_R2_BUCKET, which
    # exists nowhere — a correctly configured host failed preflight.
    local r2a r2s r2acct r2b dest_declared=false
    r2a="$(env_val CLOUDFLARE_R2_ACCESS_KEY_ID)"
    r2s="$(env_val CLOUDFLARE_R2_SECRET_ACCESS_KEY)"
    r2acct="$(env_val CLOUDFLARE_ACCOUNT_ID)"
    r2b="$(env_val R2_BACKUP_BUCKET)"
    [ -n "$r2b" ] || r2b="$(env_val CLOUDFLARE_R2_BUCKET_NAME)"
    [ -n "$r2b" ] || r2b="$(env_val CLOUDFLARE_R2_BUCKET)"

    if [ -n "$r2a" ] && [ -n "$r2s" ]; then
      dest_declared=true
      if [ -z "$r2acct" ]; then
        problems+=("CLOUDFLARE_ACCOUNT_ID is blank — the aws transport cannot address R2 without it (backup-to-r2.sh step 1.7)")
      fi
      # Colocating backups with the assets is a FAILURE, not a note.
      #
      # It was an `info` until now, so a host configured exactly the way
      # .env.production.example documented shipped with its database dumps in the
      # same bucket as its POD signatures, reachable with the same token. One
      # leaked upload credential then deletes the customer documents and the
      # backups of their index. An off-box backup sharing a blast radius with the
      # thing it protects is not an off-box backup — and a warning printed above
      # a passing verdict is a warning nobody acts on.
      #
      # `backup-to-r2.sh` now refuses this too, but the failure belongs in
      # preflight: it costs 45 minutes to discover at step 1.7.
      local app_bucket
      app_bucket="$(env_val CLOUDFLARE_R2_BUCKET_NAME)"
      if [ -n "$app_bucket" ] && [ "$r2b" = "$app_bucket" ]; then
        problems+=(
          "backups would be written into '${r2b}', the same bucket as the application's file " +
          "storage, so one compromised upload token reaches the POD signatures AND the backups " +
          "of their index. Set R2_BACKUP_BUCKET to a separate bucket."
        )
      fi
    elif command -v rclone >/dev/null 2>&1 && rclone listremotes 2>/dev/null | grep -q .; then
      dest_declared=true
      info "no R2 credentials in .env; using the rclone remote already configured on this host"
    else
      problems+=("no off-box backup destination: set CLOUDFLARE_R2_ACCESS_KEY_ID + _SECRET_ACCESS_KEY + CLOUDFLARE_ACCOUNT_ID, set R2_TRANSPORT=rclone with a configured remote, or configure rclone (steps 1.7–1.8)")
    fi

    # A declared destination is not a working one, and this preflight used to
    # treat the two as the same thing. On 2026-11-20 every variable was set, the
    # preflight passed, the run deployed for six minutes, took a full dump, and
    # then §1.7 died with:
    #
    #   Failed to copy: failed to prepare upload: operation error S3:
    #   CreateBucket, ... StatusCode: 403 ... AccessDenied
    #
    # The bucket was not there for these credentials. `backup-to-r2.sh --check`
    # performs the one proof that matters — write a probe object, read it back
    # byte for byte, delete it —
    # and needs no database, so it costs seconds here instead of an hour later.
    # It is skipped when the selected range does not include §1.7, so a targeted
    # re-run of, say, the soak is not blocked by an unrelated destination.
    if [ "$dest_declared" = true ] && in_range "1.7"; then
      local probe_out="" probe_rc=0 cause="" ln
      if [ ! -x "$SCRIPT_DIR/backup-to-r2.sh" ]; then
        problems+=("$SCRIPT_DIR/backup-to-r2.sh is missing or not executable — §1.7 cannot run at all")
        probe_rc=skip
      else
        probe_out="$(timeout 45 "$SCRIPT_DIR/backup-to-r2.sh" --check 2>&1)" || probe_rc=$?
      fi
      case "$probe_rc" in
        skip) : ;;
        0)
          info "off-box destination verified: a write probe to the backup bucket succeeded"
          ;;
        124)
          problems+=("the off-box destination check did not finish within 45s (backup-to-r2.sh --check) — R2 may be unreachable from this host")
          ;;
        126|127)
          # Nothing ran, so nothing was proven about the destination. Saying
          # "destination unusable" here would blame Cloudflare for a local
          # problem — the exact mistake this preflight exists to stop making.
          problems+=("backup-to-r2.sh --check could not be executed (exit ${probe_rc}): $(printf '%s\n' "$probe_out" | grep -v '^[[:space:]]*$' | head -1)")
          ;;
        *)
          # Quote the tool's own verdict rather than inventing one: it knows
          # whether the bucket is missing, unwritable, or unreachable.
          while IFS= read -r ln; do
            case "$ln" in
              *"CAUSE:"*|*"FIX:"*|*"ERROR:"*)
                cause="${cause}${cause:+ | }$(printf '%s' "$ln" | sed 's/^ *//')" ;;
            esac
          done <<<"$probe_out"
          [ -n "$cause" ] || cause="$(printf '%s\n' "$probe_out" | grep -v '^[[:space:]]*$' | tail -3 | tr '\n' ' ')"
          problems+=("off-box backup destination is not usable, so §1.7 would fail after a full dump: ${cause}")
          ;;
      esac
    fi
  fi

  if [ "${#problems[@]}" -gt 0 ]; then
    for p in "${problems[@]}"; do bad "$p"; done
    printf '\n%sPreflight failed — nothing was executed.%s\n' "$C_ERR" "$C_OFF" >&2
    return 1
  fi

  ok "docker + compose v2 present"
  ok ".env: RBAC_STRICT=true, a usable INTEGRATIONS_ENC_KEY, a real POSTGRES_PASSWORD"
  case "$(env_val DATABASE_URL)" in
    *"://flowops_app:"*) ok "Phase-2 URLs already present — §1.1 will verify rather than create them" ;;
    *)                   ok "fresh .env — §1.1 will provision flowops_app / flowops_platform" ;;
  esac
  return 0
}

# ── 1.0 infra up ─────────────────────────────────────────────────────────────
step_infra_up() {
  run $COMPOSE up -d postgres redis || { bad "could not start postgres/redis"; return 1; }
  # §1.2 runs prisma from the api image. On a fresh host that image does not
  # exist yet, and `compose run` would build it there — turning a multi-minute
  # build into what the log calls "prisma migrate deploy failed". Build here,
  # where the failure is named correctly. Cached on every later run.
  info "ensuring the api image exists (first run builds it; later runs hit the cache)"
  $COMPOSE build api >>"$LOG" 2>&1 || { bad "docker compose build api failed — see $LOG"; return 1; }
  local i
  for i in $(seq 1 30); do
    if $COMPOSE exec -T postgres sh -c 'pg_isready -U "${POSTGRES_USER:-flowops}" >/dev/null 2>&1' >>"$LOG" 2>&1; then
      ok "postgres is accepting connections"
      return 0
    fi
    sleep 2
  done
  bad "postgres did not become ready in 60s (last: see log)"
  return 1
}

# ── 1.1 RLS roles + URLs ─────────────────────────────────────────────────────
step_rls_init() {
  run "$SCRIPT_DIR/rls-provision.sh" --init-env || { bad "rls-provision.sh --init-env failed"; return 1; }
  case "$(env_val DATABASE_URL)" in
    *"://flowops_app:"*) ;;
    *) bad ".env DATABASE_URL did not become flowops_app after --init-env"; return 1 ;;
  esac
  ok "flowops_app / flowops_platform present in .env"
}

# ── 1.2 migrate as the schema owner ──────────────────────────────────────────
step_migrate() {
  local migrate_url; migrate_url="$(env_val MIGRATION_DATABASE_URL)"
  if [ -z "$migrate_url" ]; then
    local u p db
    u="$(env_val POSTGRES_USER)"; p="$(env_val POSTGRES_PASSWORD)"; db="$(env_val POSTGRES_DB)"
    if [ -n "$u" ] && [ -n "$p" ]; then
      db="${db:-flowops}"
      migrate_url="postgresql://${u}:${p}@postgres:5432/${db}?schema=public"
      info "MIGRATION_DATABASE_URL is blank; using POSTGRES_USER to migrate as the schema owner"
    else
      bad "no schema-owner connection: MIGRATION_DATABASE_URL is blank and POSTGRES_USER/POSTGRES_PASSWORD are not both set"
      return 1
    fi
  fi
  run $COMPOSE run --rm --no-deps -T -e MIGRATE_URL="$migrate_url" api sh -c '
    DATABASE_URL="$MIGRATE_URL" ./node_modules/.bin/prisma migrate deploy
  ' || { bad "prisma migrate deploy failed"; return 1; }

  # Applied-count assertion: "applied" is the claim, so count the evidence.
  local expected actual
  expected="$(find "$REPO_ROOT/backend/prisma/migrations" -mindepth 1 -maxdepth 1 -type d -name '[0-9]*' | wc -l | tr -d ' ')"
  actual="$($COMPOSE exec -T postgres sh -c \
    'psql -U "${POSTGRES_USER:-flowops}" -d "${POSTGRES_DB:-flowops}" -tAc "SELECT count(*) FROM \"_prisma_migrations\" WHERE finished_at IS NOT NULL"' \
    2>>"$LOG" | tr -d '\r\n ')" || actual=""
  if [ -z "$actual" ]; then
    warn "could not read _prisma_migrations count; migrate exited 0"
    return 0
  fi
  if [ "$actual" != "$expected" ]; then
    bad "$actual migrations applied, $expected on disk — schema drift"
    return 1
  fi
  ok "$actual/$expected migrations applied, no drift"
}

# ── 1.3 grants ───────────────────────────────────────────────────────────────
step_grants() {
  run "$SCRIPT_DIR/rls-provision.sh" --grant-only || { bad "rls-provision.sh --grant-only failed"; return 1; }
  ok "grants re-applied for the app and platform roles"
}

# ── 1.4 posture (the real gate; see header §2) ───────────────────────────────
step_posture() {
  run "$SCRIPT_DIR/rls-provision.sh" --check || { bad "live DB posture rejected (superuser / bypassrls / rls_strict)"; return 1; }
  ok "neither role is superuser or BYPASSRLS; app.rls_strict is on"
}

# ── 1.5 deploy + bundle/posture verification ─────────────────────────────────
step_deploy() {
  local args=(--enforce-rls)
  $ASSUME_YES && args+=(--yes)
  run "$SCRIPT_DIR/vps-deploy.sh" "${args[@]}" || { bad "vps-deploy.sh failed"; return 1; }
  # post-deploy-check needs the stack this step just started — that is why the
  # runbook's §1.4 ordering could not work, and why it runs here.
  run "$SCRIPT_DIR/post-deploy-check.sh" --require-rls || { bad "post-deploy-check --require-rls failed (bundle or DB posture)"; return 1; }
  ok "deployed; served bundle matches this checkout; RLS posture enforced"
}

# ── 1.6 live browser smoke ───────────────────────────────────────────────────
SMOKE_DIR="$SCRIPT_DIR/live-smoke"

# The Playwright version is not guessed and not hardcoded: it is the version the
# repository locked in frontend/package-lock.json. The browser image must carry
# the same one, or Playwright refuses to run with "Executable doesn't exist" —
# a message that reads like a broken host instead of a version mismatch.
# Prints the version, or prints why it could not and returns 1 — never an empty
# string with a zero status, which the caller would then have to guess about.
pw_version() {
  local lock="$REPO_ROOT/frontend/package-lock.json" ver
  if [ ! -f "$lock" ]; then
    bad "missing frontend/package-lock.json — cannot read the @playwright/test version the smoke suite is written against"
    return 1
  fi
  # Flatten the JSON first: the lockfile npm writes is pretty-printed, but a
  # regenerated or minified one is a single line, and a parser that only works on
  # one of those fails on the other with a misleading message. No `head` in the
  # pipeline — it would SIGPIPE the upstream under `set -o pipefail`.
  ver="$(tr -d '\n' <"$lock" \
    | grep -oE '"node_modules/@playwright/test": *\{[^}]*' \
    | sed -n '1p' \
    | grep -oE '"version": *"[^"]*"' \
    | sed -E 's/.*"([^"]*)"$/\1/')"
  if [ -z "$ver" ]; then
    bad "could not read the @playwright/test version from frontend/package-lock.json"
    return 1
  fi
  printf '%s' "$ver"
}

step_e2e() {
  local url="${E2E_URL%/}"
  [ -n "$url" ] || url="$(env_val APP_URL)"; url="${url%/}"
  if [ -z "$url" ]; then
    skip "no E2E target: pass --e2e-url or set APP_URL in .env"; return 3
  fi
  case "$url" in
    http://localhost*|http://127.0.0.1*)
      skip "APP_URL is loopback ($url) — a rehearsal must exercise the deployed stack, not the host's dev server"; return 3 ;;
  esac
  if ! command -v curl >/dev/null 2>&1; then
    skip "curl not installed; cannot precondition the target"; return 3
  fi
  # TLS/DNS/tunnel precondition, stated separately so a failure is unambiguous.
  if ! curl -fsS --max-time 15 "$url/healthz" >/dev/null 2>&1; then
    bad "$url/healthz did not answer — tunnel, DNS or TLS is wrong; E2E would test the wrong thing"
    return 1
  fi
  ok "$url/healthz answers (tunnel + TLS + frontend)"

  # A browser needs a toolchain somewhere. It used to be the host's
  # frontend/node_modules, which nothing installs on a deploy host — so a real
  # rehearsal deployed five steps and then failed here with "run npm ci". The
  # suite now runs inside a throwaway container: the host needs Docker, which it
  # already requires for every other step, and no Node toolchain at all.
  if ! command -v docker >/dev/null 2>&1; then
    bad "docker is not installed — the browser smoke runs in a container so the host needs no Node toolchain"
    return 1
  fi
  if [ ! -f "$SMOKE_DIR/live-smoke.spec.ts" ]; then
    bad "missing deploy/live-smoke/live-smoke.spec.ts — the smoke suite is not in this checkout"
    return 1
  fi
  local pw
  pw="$(pw_version)" || return 1
  [ -n "$pw" ] || { bad "could not read the @playwright/test version from frontend/package-lock.json"; return 1; }
  # A version string from a file becomes part of an image tag and a shell word
  # inside the container command. Nothing outside semver characters belongs there.
  case "$pw" in
    *[!0-9A-Za-z.-]*) bad "unexpected @playwright/test version '${pw}' in frontend/package-lock.json — refusing to use it in an image tag"; return 1 ;;
  esac

  info "browser smoke: Playwright $pw, chromium, signs nobody in and writes nothing"
  info "first run pulls the mcr.microsoft.com/playwright image (~2GB); --rm discards the container, the image stays cached"

  run docker run --rm --shm-size=1g \
    -v "$SMOKE_DIR":/src:ro \
    -e E2E_BASE_URL="$url" \
    "mcr.microsoft.com/playwright:v${pw}-noble" \
    bash -lc 'cp -r /src /tmp/smoke && cd /tmp/smoke && npm init -y >/dev/null 2>&1 && npm i --no-audit --no-fund --no-save "@playwright/test@'$pw'" >/dev/null 2>&1 && npx playwright test --reporter=list' \
    || { bad "browser smoke failed against $url — the failing assertions are above"
         # Only mention disk when the image really is not there. The first real
         # run failed on a test assertion (POST returns 201) and was told to
         # check disk, which sent the operator looking in the wrong place.
         docker image inspect "mcr.microsoft.com/playwright:v${pw}-noble" >/dev/null 2>&1 \
           || info "the browser image is not present locally — check disk: docker system df"
         return 1; }
  ok "live browser smoke passed against $url (pages render, no error boundary, public API answers)"
}

# ── 1.7 off-box backup ───────────────────────────────────────────────────────
step_backup() {
  # The old message here was "no off-box backup exists" — a consequence, not a
  # cause, and it pointed nowhere. The script now prints its own verdict; this
  # line repeats where to look rather than guessing what happened.
  run "$SCRIPT_DIR/backup-to-r2.sh" || {
    bad "backup-to-r2.sh failed — no off-box backup exists (cause in the output above)"
    bad "diagnose with: $SCRIPT_DIR/backup-to-r2.sh --check"
    return 1
  }
  ok "fresh dump verified and uploaded off-box"
}

# ── 1.8 restore rehearsal ────────────────────────────────────────────────────
step_restore() {
  run "$SCRIPT_DIR/restore-verify.sh" --latest-local || { bad "restore rehearsal failed — the backup is a hypothesis"; return 1; }
  ok "dump restored into a throwaway database and row counts checked"
}

# ── 1.9 soak ─────────────────────────────────────────────────────────────────
step_soak() {
  local run_secs=$(( SOAK_MINUTES * 60 + SOAK_SECONDS ))
  if [ "$run_secs" -le 0 ]; then
    skip "no --soak-minutes/--soak-seconds given; memory trend, cron-lock starvation and webhook backlog are unproven"; return 3
  fi
  local health_url="${E2E_URL%/}"
  [ -n "$health_url" ] || health_url="$(env_val APP_URL)"
  health_url="${health_url%/}"
  if [ -z "$health_url" ]; then
    skip "no --e2e-url/APP_URL: memory can be sampled but health cannot be proven, so the soak would report half a result"; return 3
  fi
  local container="${API_CONTAINER:-flowops-api-1}"
  local end=$(( $(date +%s) + run_secs ))
  local samples=0 first_mem="" last_mem="" fails=0 m
  # A count on its own is not a diagnosis. The first few failures carry the
  # status code and curl's own words, so "3 health checks failed" is not the
  # only thing an operator gets at 2am.
  local fail_detail=() code="" out="" err=""
  while [ "$(date +%s)" -lt "$end" ]; do
    # 2xx is healthy; 503 is the documented "down" answer; 000 is transport.
    # A bare `curl -f` collapses all three into one exit status, which is why the
    # first version of this loop could not tell a dead API from a DNS blip.
    # Body discarded, status appended as a final line, stderr merged: one
    # capture, no temp file, no EXIT trap left behind by a function.
    out="$(curl -sS --max-time 10 -o /dev/null -w '\n%{http_code}' \
             "$health_url/api/v1/health" 2>&1 || true)"
    case "$out" in
      *$'\n'*) code="${out##*$'\n'}"; err="${out%$'\n'*}" ;;
      *)        code="$out"; err="" ;;
    esac
    case "$code" in
      2??) ;;
      *)
        fails=$((fails + 1))
        if [ "${#fail_detail[@]}" -lt 3 ]; then
          fail_detail+=("$(date -u '+%H:%M:%SZ') HTTP ${code:-000} ${err:-no transport error reported}")
        fi
        ;;
    esac
    m="$(mem_mib "$container")"
    [ -n "$m" ] || m="$(mem_mib api)"
    if [ -n "$m" ]; then
      [ -n "$first_mem" ] || first_mem="$m"
      last_mem="$m"; samples=$((samples + 1))
    fi
    printf '  soak %s  health_failures=%s  api_mem_mib=%s\n' "$(date -u '+%H:%M:%SZ')" "$fails" "${m:-n/a}" >>"$LOG"
    sleep "$SOAK_INTERVAL"
  done

  if [ "$fails" -gt 0 ]; then
    bad "$fails health check(s) failed during the soak — the stack did not hold"
    local d
    for d in "${fail_detail[@]}"; do info "  $d"; done
    return 1
  fi
  if [ "$samples" -ge 3 ] && [ -n "$first_mem" ] && [ -n "$last_mem" ]; then
    local growth=$(( last_mem - first_mem )) base=$first_mem pct=0
    [ "$base" -gt 0 ] || base=1
    pct=$(( growth * 100 / base ))
    if [ "$growth" -gt 50 ] && [ "$pct" -gt 25 ]; then
      bad "api memory grew ${growth}MiB (${first_mem}→${last_mem}) over ${run_secs}s — investigate before cutover"
      return 1
    fi
    ok "no health failures; memory ${first_mem}→${last_mem}MiB over ${samples} samples"
  else
    warn "not enough memory samples (${samples}) — health proven, memory NOT measured (a leak would not show up here)"
    # `warn` does not set the summary note, so a PASS row would otherwise claim
    # the step passed without saying that memory — the leak question §1.9 exists
    # to answer — was never measured.
    LAST_OK="health proven; memory NOT measured (${samples} samples from ${container})"
  fi
  # Named, not silently omitted: these two belong to the operator during the soak.
  info "MANUAL during soak: watch webhook_deliveries for EXHAUSTED growth and cron locks for starvation"
}

# ── 1.10 observability ───────────────────────────────────────────────────────
step_observability() {
  if ! $DO_OBSERVABILITY; then
    skip "not requested (--observability); metrics/alerts/traces unproven"; return 3
  fi
  local failed=0

  # 0. THE COLLECTOR IS ALIVE, ASKED FROM THE HOST.
  #
  # docker-compose.otel.yml deliberately defines NO healthcheck for
  # otel-collector: the image has no shell, no curl and no wget, so any `test:`
  # reports "unhealthy" forever while the collector is perfectly alive. The
  # comment there says the 13133 health endpoint "is checked by
  # deploy/staging-rehearsal.sh §1.10, which asks the host, not the container".
  #
  # It was not. §1.10's only mention of the collector was `obs_state`, which
  # prints a `docker compose ps` row — and that row says "Up 48 minutes" whether
  # the process inside is serving or wedged. On the production host the summary
  # line was simply "Up 48 minutes" with no health status at all, which reads
  # like a pass and is not one.
  #
  # If the collector is wedged, traces silently stop and the only symptom is
  # the Jaeger check below reporting "no trace in Jaeger" — blamed on the API's
  # exporter. Ask the collector directly, first, so a dead collector is named as
  # a dead collector instead of as an API tracing fault.
  # The distinction that matters is NOT open-vs-closed, it is "refused" vs
  # "connected and silent" — and curl's exit code gives exactly that, where a
  # /dev/tcp probe only says whether something accepted the socket. An earlier
  # draft used /dev/tcp and could not tell a wedged collector from an absent
  # one when nothing was listening, which is the common case in a sandbox and
  # would have been a check that reported the same thing for two different
  # faults and therefore told the operator nothing.
  #
  #   7  (COULDNT_CONNECT) refused — nothing is listening
  #   *  anything else non-zero — something accepted, then failed to answer
  local curl_rc=0
  curl -fsS --max-time 5 "http://localhost:13133/" >/dev/null 2>&1 || curl_rc=$?
  if [ "$curl_rc" -eq 0 ]; then
    ok "otel-collector health endpoint answers on 127.0.0.1:13133 (asked from the host)"
  elif [ "$curl_rc" -eq 7 ]; then
    bad "otel-collector is not listening on 127.0.0.1:13133 (connection refused)"
    bad "  the container can still show 'Up' — it has no healthcheck by design, so"
    bad "  'Up' here means the process exists, not that the collector is serving."
    bad "  Traces will silently stop and the Jaeger check below will blame the API."
    obs_state otel-collector
    failed=1
  else
    # Connected, then no usable answer: a wedge, not an absence.
    bad "otel-collector listens on 13133 but its health endpoint did not answer (curl exit ${curl_rc})"
    bad "  open port + no response is a wedged collector, not a missing one"
    bad "  restart it before blaming the API's trace exporter"
    obs_state otel-collector
    failed=1
  fi

  # 1. /metrics answers, un-prefixed, from inside the api container.
  if $COMPOSE exec -T api sh -c 'wget -qO- http://localhost:3000/metrics' 2>>"$LOG" | head -1 | grep -qE '^[#a-zA-Z]'; then
    ok "/metrics answers from inside the api container"
  else
    bad "/metrics did not answer"; failed=1
  fi

  # 2. Prometheus agrees it is up — but only once it is established that
  #    Prometheus is answering at all.
  #
  # This step used to ask "does Prometheus report the API as up?" of an endpoint
  # that was not running, and answered itself: "Prometheus does not report the
  # API as up". On the first real host run, `ss -ltn` showed only 16686 — no
  # 9090, no 4318 — so the container had never started, and both Prometheus
  # checks described a scrape problem that did not exist. Ask reachability
  # first; a dead process is not a metrics finding.
  local prom_err=""
  if [ -n "$PROM_URL" ]; then
    if prom_err="$(curl -fsS --max-time 10 "$PROM_URL/-/healthy" 2>&1)"; then
      # `up == 1` IS A STATE, NOT A SCRAPE.
      #
      # The host run that motivated this printed:
      #
      #   ✓ Prometheus reports up{job="flowops-backend"} 1
      #   ✗ no trace in Jaeger ...
      #
      # — a tick for a target whose newest sample was 19 hours old. Prometheus
      # keeps the last value of `up` and reports it forever, so `up == 1` proves
      # the API was scrapeable AT SOME POINT, not that it is being scraped now.
      # A check that says "up" while nothing has been collected for most of a day
      # is worse than no check: it is the reassuring half of the same failure.
      #
      # So ask for the SAMPLE AGE too, and require it to be recent in the same
      # response. The comparison happens server-side (`time() - timestamp(up)`),
      # so it is Prometheus's own clock against its own sample — no skew between
      # the host and the container can make a stale scrape look fresh.
      # The bound is a judgement about scrape_interval + scrape_timeout, not a
      # law, so it is overridable — but only with something that is actually a
      # number of seconds. A typo like `PROM_UP_MAX_AGE_SECONDS=5m` would
      # otherwise be coerced by awk to 5 and reported as "limit 5ms": a limit
      # nobody meant, expressed in a unit that does not exist.
      local prom_up_age_threshold=${PROM_UP_MAX_AGE_SECONDS:-300}
      if ! [[ "$prom_up_age_threshold" =~ ^[0-9]+$ ]] || [ "$prom_up_age_threshold" -le 0 ]; then
        warn "PROM_UP_MAX_AGE_SECONDS='${prom_up_age_threshold}' is not a positive whole number of seconds — using 300"
        prom_up_age_threshold=300
      fi
      local prom_up_q='up%7Bjob%3D%22flowops-backend%22%7D'
      if curl -fsS --max-time 10 "$PROM_URL/api/v1/query?query=${prom_up_q}" 2>>"$LOG" \
          | grep -q '"value":\[[^]]*,"1"'; then
        # Now the age of that sample, in seconds.
        local sample_age
        # The capture is deliberately permissive ("[^"]*" rather than "[0-9.]*"):
        # a "numeric-only" class SILENTLY DROPS a non-numeric answer such as
        # "NaN", so the value came back empty and the step reported "no sample
        # timestamp" — true, but it hid the fact that Prometheus HAD answered
        # with something unusable. Capture what is there, then judge it.
        #
        # `|| true` matters under `set -u`/`pipefail`-style strictness: if curl
        # fails or the expression errors, the pipeline exits non-zero and this
        # assignment would abort the step instead of reaching the explicit
        # "scrape age unproven" branch below. An unanswerable question must be
        # reported, not thrown.
        sample_age="$(curl -fsS --max-time 10 \
          "$PROM_URL/api/v1/query?query=time()%20-%20timestamp(up%7Bjob%3D%22flowops-backend%22%7D)" 2>>"$LOG" \
          | grep -o '"value":\[[^]]*,"[^"]*"' | tail -1 | sed 's/.*,"//; s/"$//' || true)"
        # A sample value that is not a plain number is not a measurement:
        # Prometheus can answer NaN / +Inf for computed expressions, and awk
        # coerces non-numerics to 0, which would PASS the staleness test on a
        # target whose age is unknown. Refuse the value, do not interpret it.
        if [ -n "$sample_age" ] && ! printf '%s' "$sample_age" | grep -qE '^[0-9]+(\.[0-9]+)?$'; then
          bad "Prometheus returned a non-numeric sample age ('${sample_age}') — scrape age unproven"
          bad "  an age that cannot be read as seconds is not a fresh scrape"
          obs_state prometheus
          failed=1
          sample_age=""
        fi
        if [ -z "$sample_age" ]; then
          bad "Prometheus reports the API as up but returned no sample timestamp — scrape age unproven"
          obs_state prometheus
          failed=1
        elif awk -v age="$sample_age" -v max="$prom_up_age_threshold" 'BEGIN{exit !(age > max)}'; then
          bad "Prometheus reports up=1 but the newest sample is ${sample_age%.*}s old (limit ${prom_up_age_threshold}s)"
          bad "  the target is stale, not healthy: scrape_interval or the scrape itself stopped."
          bad "  A last-known 'up' shows the last successful scrape, whenever that was."
          bad "  Targets: ${PROM_URL}/targets"
          obs_state prometheus
          failed=1
        else
          # The bound is printed on the PASS too. "sampled 69556s ago" as a tick
          # is alarming on its own; without the threshold beside it an operator
          # cannot tell a comfortable margin from a check about to start failing.
          ok "Prometheus reports up{job=\"flowops-backend\"} 1, sampled ${sample_age%.*}s ago (within ${prom_up_age_threshold}s)"
        fi
      else
        bad "Prometheus is answering but does not report the API as up"
        bad "  the target exists and is failing, or was never added. Targets: ${PROM_URL}/targets"
        obs_state prometheus
        failed=1
      fi
      if curl -fsS --max-time 10 "$PROM_URL/api/v1/rules" 2>>"$LOG" | grep -q '"name":"FlowOps'; then
        ok "alert rules are loaded"
      else
        bad "Prometheus is answering but has no FlowOps alert rules loaded"
        bad "  flowops-alerts.yml is either not mounted or did not parse; ${PROM_URL}/rules"
        obs_state prometheus
        failed=1
      fi
    else
      bad "Prometheus is not answering at ${PROM_URL} — no scrape and no rule loading was proven"
      bad "  ${PROM_URL}/-/healthy said: ${prom_err%%$'\n'*}"
      bad "  nothing about metrics can be concluded from a process that is not up"
      obs_state prometheus
      failed=1
    fi
  else
    warn "no --prom-url given: scrape health and alert loading NOT proven"
  fi

  # 3. Correlation: the id returned to a client appears in the log.
  #
  # This used to fire at /api/v1/health, which is in
  # backend/src/observability/logging.ts SILENT_PATHS — pino-http writes NO
  # access line for it (probes fire constantly; logging them spends the log
  # budget). So the id came back in the response header and could never be
  # found in the log: on a perfectly healthy stack this step reported
  # "x-request-id … not found in api logs". The drill asked the one question the
  # pipeline is configured not to answer.
  #
  # It now makes a real product request — GET /api/v1/public/tools/rates, which
  # is public, unauthenticated, read-only and NOT silenced — and proves both
  # halves of the property: the id of a logged request is findable, and the id
  # of a health probe is not. The second half is what keeps probes out of the
  # log budget, and it is the difference between this check and a tautology.
  local base="${E2E_URL:-$(env_val APP_URL)}"; base="${base%/}"
  local rid silent_rid status sent trace_id="" span_id="" rid_line="" rid_ts=0 logged_trace=""
  # The trace id is CHOSEN HERE, not read back, and sent as a W3C traceparent
  # with the sampled bit set. The API's sampler is
  # ParentBasedSampler(root: TraceIdRatioBased), so a sampled parent is always
  # recorded — which matters because the production ratio is 0.1, and a gate
  # that depends on a coin flip is not a gate. It also removes any dependence
  # on the shape of the log line.
  rid="$(new_request_id)"
  trace_id="$(random_hex 32)"
  span_id="$(random_hex 16)"
  rid_ts="$(date +%s)"
  sent="$(curl -si --max-time 10 \
            -H "x-request-id: ${rid}" \
            -H "traceparent: 00-${trace_id}-${span_id}-01" \
            "$base/api/v1/public/tools/rates" 2>/dev/null \
          | tr -d '\r' | awk 'tolower($1)=="x-request-id:"{print $2}' | tail -1)"
  if [ -z "$sent" ]; then
    # Only now, and only to tell "the route is missing" from "the header is
    # missing" — a status probe on every run would be a second request nobody
    # needs when the first one worked.
    status="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$base/api/v1/public/tools/rates" 2>/dev/null || true)"
    bad "no x-request-id returned for GET /api/v1/public/tools/rates (HTTP ${status:-no response})"
    bad "  either the route is not reachable through the proxy, or something is stripping the header"
    failed=1
  else
    if [ "$sent" != "$rid" ]; then
      # Not fatal: the id that comes back is still the one a support ticket
      # would quote, so the search continues with it — but a proxy that
      # replaces ids breaks the reason the API honours them in the first place.
      warn "the api replaced the id we sent (${rid} -> ${sent}); searching for the returned one"
      rid="$sent"
    fi
  fi
  if [ -z "$sent" ]; then
    : # already reported above; nothing to correlate
  elif rid_line="$(wait_for_log_line "$rid")"; [ -n "$rid_line" ]; then
    ok "x-request-id $rid returned to the client is findable in api logs"
    # The same line carries the trace id when the OTel SDK is active
    # (buildLoggerParams' mixin → traceContextFields). Taking it from here is
    # what lets §1.10 ask about THIS request instead of "has the service ever
    # been seen", which is a weaker question with a longer answer.
    logged_trace="$(printf '%s' "$rid_line" | grep -o '"trace_id":"[0-9a-f]*"' | head -1 | cut -d'"' -f4)"
    if [ -n "$logged_trace" ] && [ "$logged_trace" != "$trace_id" ]; then
      # The API did not continue our traceparent. Follow ITS id: the trace that
      # exists is the one worth asking Jaeger about.
      warn "the log line carries trace ${logged_trace}, not the ${trace_id} we sent — the API minted its own"
      trace_id="$logged_trace"
    elif [ -z "$logged_trace" ]; then
      # Normal: pino-http writes the access line in the context that existed
      # before the interceptor opened the span. The trace id we chose is still
      # the one to ask about.
      :
    fi
    silent_rid="$(request_id_of "$base/api/v1/health")"
    if [ -z "$silent_rid" ]; then
      warn "the health probe returned no x-request-id; probe silence was not checked"
    elif $COMPOSE logs api --since 5m 2>/dev/null | grep -q "$silent_rid"; then
      bad "a health probe (${silent_rid}) was written to the access log — SILENT_PATHS in"
      bad "  backend/src/observability/logging.ts excludes /api/v1/health; probes every few seconds"
      bad "  are how a log budget gets consumed by infrastructure"
      failed=1
    else
      ok "health probes stay out of the access log (SILENT_PATHS honoured)"
    fi
  else
    # Do not assert one cause: several produce this exact symptom.
    bad "x-request-id ${rid} was returned to the client but is absent from api logs"
    bad "  the id a client quotes back cannot be searched for. Causes, in order of likelihood:"
    bad "  LOG_LEVEL above 'info' (access lines are logged at info), the api container restarted"
    bad "  since the request, the logger is not installed through pino-http, or 'docker compose"
    bad "  logs api' is not reading the container that served the request"
    api_log_evidence
    failed=1
  fi

  # 4. Traces, only when a Jaeger URL is given.
  #
  # This used to ask /api/services whether flowops-api had EVER been seen. Two
  # problems, and the host found both:
  #
  #   * It answered a different question from the one the runbook promises. A
  #     service listed at some point in the retention window says nothing about
  #     the request this run just made.
  #   * It asked immediately. Export is asynchronous by design — the SDK batches
  #     every 5s, the collector batches again — so a trace for a request made one
  #     second ago is not in Jaeger yet. A healthy stack failed this check.
  #
  # Now: take the trace id out of the log line for OUR request and ask Jaeger for
  # that trace, polling for up to --trace-wait seconds because the answer is
  # "not yet" before it is "no".
  local jae_err="" spans=0 deadline recent=0
  if [ -n "$JAEGER_URL" ]; then
    if ! jae_err="$(curl -fsS --max-time 10 "$JAEGER_URL/api/services" 2>&1)"; then
      bad "Jaeger is not answering at ${JAEGER_URL} — trace export was not proven either way"
      bad "  ${JAEGER_URL}/api/services said: ${jae_err%%$'\n'*}"
      obs_state jaeger otel-collector
      failed=1
    elif [ -n "$trace_id" ]; then
      deadline=$(( $(date +%s) + TRACE_WAIT ))
      while :; do
        spans="$(curl -fsS --max-time 10 "$JAEGER_URL/api/traces/${trace_id}" 2>/dev/null \
                  | grep -o '"spanID"' | wc -l | tr -d ' ')"
        [ "${spans:-0}" -gt 0 ] && break
        [ "$(date +%s)" -ge "$deadline" ] && break
        sleep 2
      done
      if [ "${spans:-0}" -gt 0 ]; then
        ok "the trace of this run's own request is in Jaeger (trace ${trace_id}, ${spans} spans)"
      else
        # The id we chose is not there. Before concluding that export is broken,
        # ask the weaker question: did ANY flowops-api trace start after this
        # run's request? If yes, the API ignored our traceparent and minted its
        # own — a propagation problem, not a pipeline problem, and worth saying
        # so rather than failing with the wrong cause.
        recent="$(count_traces_since "$rid_ts")"
        if [ "${recent:-0}" -gt 0 ]; then
          warn "Jaeger has ${recent} flowops-api trace(s) from this run, but not the trace id we sent"
          warn "  newest of them: $(newest_report_trace)"
          warn "  the API did not continue our W3C traceparent — a propagation gap, not a broken pipeline"
        else
          bad "no trace in Jaeger for this run after ${TRACE_WAIT}s (trace ${trace_id})"
          bad "  newest flowops-api trace started $(newest_report_trace_age) before this check"
          bad "  the request was made with a sampled traceparent. Either the API is not exporting (its"
          bad "  traces pipeline goes to jaeger:4317, via the collector at otel-collector:4318) or it is"
          bad "  not tracing at all. What the running process says:"
          cite_export_failure
          obs_state api otel-collector jaeger
          failed=1
        fi
      fi
    else
      # No trace id on the line — which is normal: pino-http registers its
      # response listener before the interceptor opens the span, so the access
      # line is written in the context that existed before the span. Fall back
      # to time-bounding instead of guessing: any flowops-api trace that STARTED
      # after this run made its request is a trace of this run's traffic.
      deadline=$(( $(date +%s) + TRACE_WAIT ))
      recent=0
      while :; do
        recent="$(count_traces_since "$rid_ts")"
        [ "${recent:-0}" -gt 0 ] && break
        [ "$(date +%s)" -ge "$deadline" ] && break
        sleep 2
      done
      if [ "${recent:-0}" -gt 0 ]; then
        ok "Jaeger has ${recent} flowops-api trace(s) started after this run's request"
      else
        bad "no flowops-api trace in Jaeger that started after this run (waited ${TRACE_WAIT}s)"
        bad "  the API logs its tracing decision once at boot. First, is it even configured?"
        cite_export_failure
        obs_state api otel-collector
        failed=1
      fi
    fi
  else
    warn "no --jaeger-url given: trace export NOT proven"
  fi

  # 5. The overlay publishes three endpoints with no authentication at all.
  #    Binding them to 127.0.0.1 is the only thing between them and the
  #    internet, and until now that was a line in the runbook rather than a
  #    check — the kind of property that is verified once, by hand, and then
  #    quietly reverted by an edit nobody re-verified.
  if command -v ss >/dev/null 2>&1; then
    local port bind exposed="" unbound=""
    for port in 9090 16686 4318; do
      bind="$(ss -ltnH 2>/dev/null | awk -v p=":${port}" \
                'substr($4, length($4)-length(p)+1)==p {print $4; exit}')"
      case "$bind" in
        "")          unbound="${unbound} ${port}" ;;
        127.0.0.1:*) ;;
        \[::1\]:*)   ;;
        *)           exposed="${exposed} ${bind}" ;;
      esac
    done
    if [ -n "$exposed" ]; then
      bad "an observability endpoint is exposed beyond loopback:${exposed}"
      bad "  9090 (Prometheus), 16686 (Jaeger) and 4318 (OTLP) have no authentication."
      bad "  Use docker-compose.otel.yml; it binds all three to 127.0.0.1."
      failed=1
    elif [ -n "$unbound" ]; then
      # "Nothing is exposed" and "nothing is bound" are not the same claim, and
      # only the first one is true here.
      ok "no observability endpoint is exposed beyond loopback"
      info "  not published on this host:${unbound}  (container not up?)"
    else
      ok "Prometheus, Jaeger and OTLP are bound to loopback only"
    fi
  else
    warn "ss not available: the loopback-only binding of 9090/16686/4318 was NOT checked"
  fi

  return "$failed"
}

# ── the sequence ─────────────────────────────────────────────────────────────
# id | title | function. Order matters and is the point of this file.
STEPS=(
  "1.0|Infra up (postgres + redis)|step_infra_up"
  "1.1|Provision Phase-2 RLS roles + URLs|step_rls_init"
  "1.2|Apply schema as the DDL role|step_migrate"
  "1.3|Grants after migrate|step_grants"
  "1.4|Posture check (no superuser, rls_strict on)|step_posture"
  "1.5|Full deploy + served-bundle/RBAC/RLS verification|step_deploy"
  "1.6|Live browser smoke against the deployed stack|step_e2e"
  "1.7|Off-box backup|step_backup"
  "1.8|Restore rehearsal|step_restore"
  "1.9|Soak|step_soak"
  "1.10|Observability live|step_observability"
)

in_range() {
  local id="$1"
  if [ -n "$FROM_STEP" ]; then
    step_ge "$id" "$FROM_STEP" || return 1
  fi
  if [ -n "$TO_STEP" ]; then
    step_le "$id" "$TO_STEP" || return 1
  fi
  return 0
}

planned=()
for row in "${STEPS[@]}"; do
  IFS='|' read -r id title fn <<<"$row"
  in_range "$id" || continue
  planned+=("$row")
done

if [ "${#planned[@]}" -eq 0 ]; then
  printf 'no steps matched --from %s --to %s\n' "$FROM_STEP" "$TO_STEP" >&2
  exit 3
fi

if $DRY_RUN; then
  hdr "Plan (dry run — nothing will be executed)"
  for row in "${planned[@]}"; do
    IFS='|' read -r id title fn <<<"$row"
    printf '   %-5s %s\n' "$id" "$title"
  done
  printf '\n   soak: %s   observability: %s   require-all: %s\n' \
    "$([ "$SOAK_MINUTES" -gt 0 ] && echo "${SOAK_MINUTES}m" || echo 'skipped')" \
    "$($DO_OBSERVABILITY && echo 'yes' || echo 'skipped')" \
    "$($REQUIRE_ALL && echo 'yes' || echo 'no')"
  printf '   log would be written to %s\n' "$LOG"
  exit 0
fi

if ! preflight; then
  exit 3
fi

hdr "Staging rehearsal — ${#planned[@]} step(s), log: $LOG"

started_all=$SECONDS
FAILED_AT=""
for row in "${planned[@]}"; do
  IFS='|' read -r id title fn <<<"$row"
  printf '\n%s[%s]%s %s\n' "$C_HDR" "$id" "$C_OFF" "$title"
  step_start=$SECONDS
  SKIP_REASON=""; LAST_OK=""
  if "$fn"; then
    rc=0
  else
    rc=$?
  fi
  elapsed=$(( SECONDS - step_start ))

  case "$rc" in
    0) record "$id" "$title" "PASS" "$elapsed" "$LAST_OK"; printf '   %sPASS%s (%ss)\n' "$C_OK" "$C_OFF" "$elapsed" ;;
    3) record "$id" "$title" "SKIPPED" "$elapsed" "$SKIP_REASON"; printf '   %sSKIPPED%s (%ss) — %s\n' "$C_WARN" "$C_OFF" "$elapsed" "$SKIP_REASON" ;;
    *)
      record "$id" "$title" "FAIL" "$elapsed" "see log"
      printf '   %sFAIL%s (%ss)\n' "$C_ERR" "$C_OFF" "$elapsed"
      FAILED_AT="$id"
      break ;;
  esac
done

# Steps that never ran because the loop stopped are reported as NOT RUN rather
# than omitted: a summary that hides the unexecuted remainder is exactly the
# false confidence this script exists to remove.
for row in "${STEPS[@]}"; do
  IFS='|' read -r id title fn <<<"$row"
  [ -n "$FAILED_AT" ] || break
  [ "$id" = "$FAILED_AT" ] && continue
  step_ge "$id" "$FAILED_AT" || continue
  in_range "$id" || continue
  record "$id" "$title" "NOT RUN" "0" "stopped at $FAILED_AT"
done

total_secs=$(( SECONDS - started_all ))

# ── completeness ─────────────────────────────────────────────────────────────
# A step function that dies mid-body — a bad substitution, a `set -u` violation
# inside a command substitution — aborts the whole `for` loop without recording
# a row. Bash then carries on to this point, and the summary printed an empty
# table followed by "Rehearsal passed — 0 step(s) executed": zero failures is
# technically zero failures. That is the same lie this driver was written to
# stop telling. Count the rows against the plan.
if [ "${#R_IDS[@]}" -lt "${#planned[@]}" ]; then
  hdr "Rehearsal could not account for every planned step"
  for row in "${planned[@]}"; do
    IFS='|' read -r id title fn <<<"$row"
    seen=no
    for rid in ${R_IDS[@]+"${R_IDS[@]}"}; do
      [ "$rid" = "$id" ] && { seen=yes; break; }
    done
    [ "$seen" = yes ] || bad "no result recorded for [${id}] ${title} — the step died before returning a status"
  done
  bad "a step that produces no result is NOT a pass. Log: ${LOG}"
  exit 1
fi

hdr "Summary"
printf '   %-5s %-52s %-9s %s\n' "STEP" "WHAT" "RESULT" "TIME"
for i in "${!R_IDS[@]}"; do
  printf '   %-5s %-52s %-9s %ss\n' "${R_IDS[$i]}" "${R_TITLES[$i]}" "${R_STATUS[$i]}" "${R_SECS[$i]}"
done

passed=0; skipped=0; failed=0; notrun=0
for s in "${R_STATUS[@]}"; do
  case "$s" in PASS) passed=$((passed + 1)) ;; SKIPPED) skipped=$((skipped + 1)) ;; FAIL) failed=$((failed + 1)) ;; "NOT RUN") notrun=$((notrun + 1)) ;; esac
done

printf '\n   passed %d · skipped %d · failed %d · not run %d · %ss total\n' \
  "$passed" "$skipped" "$failed" "$notrun" "$total_secs"

if [ "$skipped" -gt 0 ]; then
  printf '\n   %sNot proven by this run:%s\n' "$C_WARN" "$C_OFF"
  for i in "${!R_IDS[@]}"; do
    [ "${R_STATUS[$i]}" = "SKIPPED" ] || continue
    printf '   - %s %s: %s\n' "${R_IDS[$i]}" "${R_TITLES[$i]}" "${R_NOTES[$i]}"
  done
fi

if [ -n "$REPORT" ]; then
  {
    printf '# Staging rehearsal — %s\n\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
    printf '| Step | What | Result | Time | Note |\n|---|---|---|---|---|\n'
    for i in "${!R_IDS[@]}"; do
      printf '| %s | %s | %s | %ss | %s |\n' "${R_IDS[$i]}" "${R_TITLES[$i]}" "${R_STATUS[$i]}" "${R_SECS[$i]}" "${R_NOTES[$i]}"
    done
    printf '\npassed %d · skipped %d · failed %d · not run %d\n' "$passed" "$skipped" "$failed" "$notrun"
  } >"$REPORT"
  printf '\n   report written to %s\n' "$REPORT"
fi

if [ "$failed" -gt 0 ] || [ "$notrun" -gt 0 ]; then
  printf '\n%sRehearsal FAILED%s — stopped at %s. Nothing after it was exercised.\n' "$C_ERR" "$C_OFF" "$FAILED_AT"
  exit 1
fi

if [ "$skipped" -gt 0 ] && $REQUIRE_ALL; then
  printf '\n%sRehearsal INCOMPLETE%s — %d step(s) skipped and --require-all was set. This is not a go-live pass.\n' \
    "$C_ERR" "$C_OFF" "$skipped"
  exit 2
fi

printf '\n%sRehearsal passed%s — %d step(s) executed.\n' "$C_OK" "$C_OFF" "$passed"
[ "$skipped" -gt 0 ] && printf '%sSkipped steps above are unproven, not passed.%s\n' "$C_WARN" "$C_OFF"
exit 0
