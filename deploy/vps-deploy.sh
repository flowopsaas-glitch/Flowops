#!/usr/bin/env bash
#
# FlowOps — VPS deploy (pure Docker Compose).
#
# ONE stack, ONE database, ONE backend. This script is idempotent: run it for
# the first deploy and for every subsequent update. It never creates a second
# parallel backend/DB (the mistake that caused the "wrong/empty DB" confusion
# on the dev box).
#
# Architecture (single VPS):
#   cloudflared ──> frontend:80 (compose network) ──> frontend (nginx, SPA)
#                                         │  location /api/      ─┐
#                                         │  location /socket.io/ │ (same-origin proxy)
#                                         └────────────────────────┘──> api:3000  (NestJS)
#                                                                          │
#                                                              postgres:5432  redis:6379
#                                                              (internal-only, named volumes)
#
# Usage:
#   ./deploy/vps-deploy.sh               # build + deploy + migrate + pre-flight guard
#   ./deploy/vps-deploy.sh --enforce-rls # provision & enforce Phase-2 RLS role split
#   ./deploy/vps-deploy.sh --seed        # also run first-time demo seeds
#   ./deploy/vps-deploy.sh --yes         # don't prompt if tenants are over plan limits
#   (flags combine, e.g. --enforce-rls --seed --yes)
#
# Prereqs (one-time, see deploy/VPS-RUNBOOK.md):
#   - Docker + Docker Compose v2 installed
#   - A real .env at repo root (copy from .env.production.example and fill in)
#   - cloudflared tunnel routing app.flowop.work -> http://frontend:80
#     (Docker service name — no host port is published, so localhost:8080
#      does NOT work; the deploy script refuses to run if your tunnel config
#      still points at 127.0.0.1/localhost)
#
set -euo pipefail

# ── Resolve repo root (this script lives in <repo>/deploy) ───────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# ── One compose model, used by every later command ───────────────────────────
# The observability overlay is part of production, not an accessory:
#   - it is the ONLY place the API gets OTEL_EXPORTER_OTLP_ENDPOINT, so without
#     it the API logs "Tracing off" at boot and Jaeger stays empty;
#   - its three services bind 127.0.0.1 on purpose, which is why the port check
#     below has to see those bindings to say anything true about them.
#
# This script used to build and start the stack WITHOUT the overlay and then run
# the port check on that narrower model. The stack it validated was not the
# stack it deployed: `up` recreated `api` with OTEL_EXPORTER_OTLP_ENDPOINT
# unset (the base file defaults it to empty), the collector/prometheus/jaeger
# containers were reported as "orphans", tracing silently switched off, and the
# reheat-scheduled §1.10 failed with "no trace in Jaeger" on a deploy that had
# printed "✓ No container publishes a port on 0.0.0.0".
#
# A gate that inspects a model nobody runs is not a gate.
COMPOSE_FILES=(-f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml)
COMPOSE_BASE="${FLOWOPS_COMPOSE_CMD:-docker compose ${COMPOSE_FILES[*]}}"
COMPOSE="$COMPOSE_BASE"

# Services allowed to bind a host port, LOOPBACK ONLY. Anything else must
# publish nothing at all.
OBS_SERVICES="prometheus,jaeger,otel-collector"
log()  { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }
# `%b` not `%s`: ten `die` call sites write multi-line messages using \n, and
# with `%s` those rendered as a literal backslash-n on one unreadable line —
# including the INTEGRATIONS_ENC_KEY block whose whole purpose is explaining a
# silent failure. `%b` interprets those escapes. Messages with no escape are
# unaffected, so the 28 single-line call sites behave exactly as before.
die()  { printf '\033[1;31m✗ %b\033[0m\n' "$*" >&2; exit 1; }

SEED=false
ASSUME_YES=false
ENFORCE_RLS=false
for arg in "$@"; do
  case "$arg" in
    --seed) SEED=true ;;
    --yes|-y) ASSUME_YES=true ;;
    --enforce-rls) ENFORCE_RLS=true ;;
    *) die "Unknown flag: $arg (use --enforce-rls, --seed, and/or --yes)" ;;
  esac
done

env_val() {
  local key="$1" raw
  raw="$(grep -E "^${key}=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r\n' || true)"
  if [[ ${#raw} -ge 2 ]]; then
    if [[ "${raw:0:1}" == '"' && "${raw: -1}" == '"' ]] || [[ "${raw:0:1}" == "'" && "${raw: -1}" == "'" ]]; then
      raw="${raw:1:${#raw}-2}"
    fi
  fi
  printf '%s' "$raw"
}

extract_url_user() {
  local url="${1:-}" rest creds
  [[ -n "$url" ]] || return 0
  rest="${url#*://}"
  [[ "$rest" == *"@"* ]] || return 0
  creds="${rest%%@*}"
  printf '%s' "${creds%%:*}"
}

# ── 0. Pre-flight ────────────────────────────────────────────────────────────
command -v docker >/dev/null      || die "docker not installed"
docker compose version >/dev/null || die "docker compose v2 not installed"
[[ -f .env ]] || die "No .env at repo root. Copy .env.production.example -> .env and fill it in."

# ── 0b. Compose version gate ─────────────────────────────────────────────────
# docker-compose.vps.yml unbinds host ports with `ports: !reset []`. That tag
# needs Compose 2.24+ — on older releases Compose APPENDS the base file's port
# list instead of clearing it, which silently re-publishes 8080/8081 on
# 0.0.0.0 and defeats the tunnel-only design. Check before touching the stack.
COMPOSE_MIN_VERSION="2.24.4"
# Parse a version OUT of whatever the command prints — see the long note in
# scripts/check-compose-ports.sh. `version --short` is not implemented on every
# build, and taking the banner line verbatim made this gate accept every version
# ever released: "2.24.4" sorts before "Docker Compose version v5.5.1" because of
# the letters in "Docker". This check is what protects `ports: !reset`.
COMPOSE_VERSION="$(docker compose version --short 2>/dev/null || true)"
if ! printf '%s' "$COMPOSE_VERSION" | grep -qE '[0-9]+\.[0-9]+'; then
  COMPOSE_VERSION="$(docker compose version 2>/dev/null || true)"
fi
# `|| true` is load-bearing: under `set -euo pipefail`, a command substitution
# that fails kills the script, so a version string with no digits would exit 1
# and print nothing — the die below would never run.
COMPOSE_VERSION="$(printf '%s' "$COMPOSE_VERSION" | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1 || true)"
[[ -n "$COMPOSE_VERSION" ]] || die "Could not determine the Docker Compose version — 'docker compose version' printed nothing parseable"
if ! printf '%s\n%s\n' "$COMPOSE_MIN_VERSION" "$COMPOSE_VERSION" | sort -V -C; then
  die "Docker Compose >= ${COMPOSE_MIN_VERSION} required, found ${COMPOSE_VERSION}.
       deploy/docker-compose.vps.yml uses !reset to unbind host ports.
       Upgrade: sudo apt-get update && sudo apt-get install -y docker-compose-plugin"
fi
ok "Docker Compose ${COMPOSE_VERSION} (>= ${COMPOSE_MIN_VERSION})"

# ── 0c. Cloudflare tunnel must target Docker service names ───────────────────
# With host ports unbound there is nothing listening on 127.0.0.1:8080. If the
# live tunnel config still points at localhost/127.0.0.1, unbinding the ports
# takes the whole site offline — so refuse to deploy until it is fixed.
CF_CONFIG="${CLOUDFLARED_CONFIG:-/etc/cloudflared/config.yml}"
if [[ -f "$CF_CONFIG" ]]; then
  if grep -Eq 'service:[[:space:]]*https?://(127\.0\.0\.1|localhost)(:[0-9]+)?' "$CF_CONFIG"; then
    die "${CF_CONFIG} routes to 127.0.0.1/localhost, but this stack no longer publishes host ports.
       Point each ingress rule at the Docker service name instead, e.g.:
           - hostname: app.flowop.work
             service: http://frontend:80
           - hostname: driver.flowop.work
             service: http://driver-portal:80
       Then run:  docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml restart cloudflared"
  fi
  ok "Cloudflare tunnel targets Docker service names (${CF_CONFIG})"
else
  printf '\033[1;33m! %s not found — skipping tunnel target check.\033[0m\n' "$CF_CONFIG"
fi

# ── 0d. Refuse to start if a host systemd cloudflared is active ──────────────
# A host `cloudflared.service` connected to the same tunnel ID creates a second
# tunnel connector, which splits connections and causes intermittent 502s.
# Compose's cloudflared sidecar is the sole owner.
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files cloudflared.service >/dev/null 2>&1; then
  CF_HOST_STATE="$(systemctl is-active cloudflared 2>/dev/null || true)"
  if [[ "$CF_HOST_STATE" == "active" || "$CF_HOST_STATE" == "activating" ]]; then
    die "host cloudflared.service is ${CF_HOST_STATE}. The Compose sidecar must own the tunnel.\n       Stop it with:  systemctl stop cloudflared && systemctl disable cloudflared && systemctl mask cloudflared\n       Then re-run this deploy."
  fi
  ok "host cloudflared.service is inactive/disabled (Compose sidecar owns the tunnel)"
fi

# ── 0e. Merged config must publish no host ports ─────────────────────────────
# Renders the merged compose model and fails if any service still publishes a
# port on a non-loopback interface. Cheap, and it runs BEFORE the stack moves.
log "Verifying merged compose config publishes no host ports"
# Runs against the SAME file set the deploy uses, so the observability bindings
# are in scope — and refused if any of them is not loopback-only.
ALLOWED_LOOPBACK_SERVICES="$OBS_SERVICES" \
  ./scripts/check-compose-ports.sh "${COMPOSE_FILES[@]}"

# Critical env sanity — these are the exact traps that bit us in dev.
grep -q '^VITE_API_URL=/api/v1' .env \
  || die "VITE_API_URL must be /api/v1 in .env (NOT /api). The SPA 404s otherwise."
for k in POSTGRES_PASSWORD JWT_SECRET OWNER_SEED_EMAIL OWNER_SEED_PASSWORD CORS_ORIGINS; do
  grep -q "^${k}=" .env || die "Missing ${k} in .env"
done

# ── Secret VALUES, not just presence ────────────────────────────────────────
#
# The loop above proves each key EXISTS. It passes on
# JWT_SECRET=CHANGE_ME_RUN_COMMAND_ABOVE — the literal value published in this
# repo's templates. Deploying that produces an API that signs real access tokens
# with a string anyone can read on GitHub, and seeds the platform-owner account
# with a published password.
#
# The API refuses to start on those values (backend/src/main.ts), so without
# this check the failure mode is a crash-looping container on a green deploy.
# Catching it here fails BEFORE the stack moves, which is the whole point of a
# pre-flight, and the advice below works whether the line is absent, commented,
# or holding a placeholder — the same shape as the INTEGRATIONS_ENC_KEY block.
#
# `|| true` IS NOT DECORATION: under `set -euo pipefail` a grep that finds
# nothing exits 1 and takes the script down before `die` can print why. That
# exact bug made the INTEGRATIONS_ENC_KEY message unreachable code.
# NOTE ON JWT_REFRESH_SECRET: this loop VALIDATES its value but does not newly
# REQUIRE its presence. The presence loop above requires JWT_SECRET, not
# JWT_REFRESH_SECRET, and docker-compose.yml already makes the latter mandatory
# via ${JWT_REFRESH_SECRET:?...}. Making it required here would change the
# deploy contract as a side effect of a security fix — and it did: it failed 25
# assertions in rls-deploy.test.sh, whose .env fixture has no refresh secret
# because it never needed one. A value that is present is checked; a value that
# is absent is somebody else's rule.
for k in JWT_SECRET JWT_REFRESH_SECRET OWNER_SEED_PASSWORD; do
  if grep -q "^${k}=" .env 2>/dev/null; then KEY_PRESENT=1; else KEY_PRESENT=0; fi
  V="$(grep "^${k}=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r\n' | sed -e 's/^["'"'"']//' -e 's/["'"'"']$//' || true)"
  case "$(printf '%s' "$V" | tr '[:upper:]' '[:lower:]')" in
    *change_me*|*change-me*|*changeme*|*replace_me*|*replace-this*|*replace_this*|*your_secret*|*your-secret*|*placeholder*|*openssl*|*generate*|*run_command*|*crypto_random*|*todo*|*set_real*|*real_value*)
      die "${k} in .env is still a TEMPLATE PLACEHOLDER, not a secret.\n       Found: '${V}'.\n       That value is published in this public repository: anyone who reads it can\n       forge tokens or sign in as platform owner. The API refuses to start on it,\n       so deploying this would crash-loop the container.\n       Generate a real one (this works whether the line is absent, commented, or\n       holding a placeholder):\n         KEY=\$(openssl rand -hex 32)\n         grep -v '^${k}=' .env | grep -v '^#${k}=' > .env.tmp\n         printf '${k}=%s\\n' \"\$KEY\" >> .env.tmp\n         mv .env.tmp .env\n       Use a DIFFERENT generated value for JWT_SECRET and JWT_REFRESH_SECRET."
      ;;
  esac
  if [ "$KEY_PRESENT" = "1" ] && [ -z "$V" ]; then
    die "${k} in .env is present but EMPTY. Generate one with: openssl rand -hex 32"
  fi
done

# RBAC_STRICT must be TRUE, not merely present — this one is a security posture,
# not a preference. The base allowlist defaults it to false so a laptop can run
# loose, which means production is strict ONLY if .env says so. It was previously
# made strict by hand-editing deploy/docker-compose.vps.yml on the host: invisible
# to a clean checkout, lost on `git checkout`, and impossible to commit because
# backend/scripts/compose-env-allowlist.mjs fails the build for exactly that.
# Failing here — before the stack moves — is the whole point of a pre-flight.
# THE ADVICE IN THIS MESSAGE HAS TO WORK FROM EVERY STARTING STATE, INCLUDING
# THE ONE THAT JUST HAPPENED.
#
# It used to say: sed -i 's/^#*RBAC_STRICT=.*/RBAC_STRICT=true/' .env — which is
# correct for a commented-out line and a NO-OP when the key is absent entirely.
# On 2026-11-22 that is exactly what happened: an operator ran it on a .env with
# no RBAC_STRICT line, sed matched nothing, exited 0, and the next run failed
# identically with no clue why. An instruction that silently does nothing is
# worse than no instruction.
#
# The replacement below works whether the line is absent, commented, or set to
# false: drop every variant, then append exactly one. It is the same shape as
# the INTEGRATIONS_ENC_KEY advice above, deliberately.
#
# Second trap, also live: a CRLF line ending. `grep '^RBAC_STRICT=true$'` does
# not match "true\r", so a .env edited on Windows is rejected while the message
# reports `found: RBAC_STRICT=true` — visibly true, rejected anyway, with nothing
# explaining the difference. Detect it and say so instead.
# Three different starting states produce the same failure and each has a
# different fix, so the message must name which one it is:
#   absent        -> "not set at all"
#   commented out -> "only commented out"   (the sed advice used to cover this)
#   set to false  -> shows the value
RBAC_RAW="$(grep '^RBAC_STRICT' .env 2>/dev/null | tail -1 || true)"
if [ -z "$RBAC_RAW" ] && grep -qE '^[[:space:]]*#[[:space:]]*RBAC_STRICT' .env 2>/dev/null; then
  RBAC_RAW="only commented out ($(grep -E '^[[:space:]]*#[[:space:]]*RBAC_STRICT' .env | tail -1))"
fi
if [[ "$RBAC_RAW" == *$'\r'* ]]; then
  die "RBAC_STRICT is set to 'true' but the line ends with a CRLF (\\r), which this check rejects.\n       The value IS right; the line ending is not. Nothing in .env should have Windows\n       line endings — Compose and the api container are both confused by them.\n       Fix all line endings, then set the key:\n         sed -i 's/\\r\$//' .env\n         grep -v '^#*RBAC_STRICT=' .env > .env.tmp && printf 'RBAC_STRICT=true\\n' >> .env.tmp && mv .env.tmp .env"
fi
grep -q '^RBAC_STRICT=true$' .env \
  || die "RBAC_STRICT must be \"true\" in .env (found: ${RBAC_RAW:-not set at all}).\n       Non-strict production silently allows routes that carry no access decision.\n       Fix (works whether the line is absent, commented out, or set to false):\n         grep -v '^#*RBAC_STRICT=' .env > .env.tmp && printf 'RBAC_STRICT=true\\n' >> .env.tmp && mv .env.tmp .env\n       Do NOT hardcode it in deploy/docker-compose.vps.yml — CI rejects that."

# INTEGRATIONS_ENC_KEY must be a REAL 32-byte base64 key. PRESENCE IS NOT THE
# TEST — two traps here, and both leave the stack looking perfectly healthy:
#
#   1. the committed template ships the placeholder
#      CHANGE_ME_RUN_openssl_rand_base64_32, which is present but useless;
#   2. the api allowlists the key as ${INTEGRATIONS_ENC_KEY:-} in
#      docker-compose.yml, so an ABSENT key is interpolated as an EMPTY one.
#      The container boots, /health returns ok, the deploy goes green — and
#      integration-crypto.service.ts then fails CLOSED, so every
#      WhatsApp/Shopify/WooCommerce/Xero/Sage secret save refuses to store.
#      The sole symptom is a boot log line, or `printenv ... | wc -c` returning
#      1 (present but empty) instead of 45 (a real key). Both were missed for
#      days. A deploy that cannot store integration secrets is not green.
#
# This asserts the exact rule the crypto service enforces at runtime
# (Buffer.from(raw,'base64').length === 32), so the two cannot drift.
# Note this STRIPS a trailing \r rather than rejecting it, unlike RBAC_STRICT:
# Node's base64 decoder ignores it, so a CRLF-edited .env still yields a valid
# key, and blocking a working deploy over a line ending would be wrong.
# `|| true` IS NOT DECORATION HERE.
#
# `grep '^INTEGRATIONS_ENC_KEY=' .env` exits 1 when the key is absent — which is
# the exact case this block exists to explain. Under `set -euo pipefail` that
# failing command substitution took the script down before the `die` on the next
# line could run, so the deploy aborted with rc=1 and printed NOTHING. The whole
# carefully-written message below — what is wrong, why a green deploy is still
# broken, how to generate a key, how to verify it reached the process — was
# unreachable code. Found by running the block against an empty .env.
INTEGRATIONS_ENC_KEY="$(grep '^INTEGRATIONS_ENC_KEY=' .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r\n' || true)"; [ "$(printf '%s' "$INTEGRATIONS_ENC_KEY" | base64 -d 2>/dev/null | wc -c | tr -d ' ')" = "32" ] \
  || die "INTEGRATIONS_ENC_KEY in .env must be base64 decoding to exactly 32 bytes.\n       Found: '${INTEGRATIONS_ENC_KEY:-<absent>}'.\n       Without it the api boots healthy and silently refuses to store ANY\n       integration secret — a green deploy with a broken feature.\n       Generate and set one (replaces any existing or commented-out line):\n         KEY=$(openssl rand -base64 32)\n         grep -v '^INTEGRATIONS_ENC_KEY=' .env | grep -v '^#INTEGRATIONS_ENC_KEY=' > .env.tmp\n         printf 'INTEGRATIONS_ENC_KEY=%s\\n' \"$KEY\" >> .env.tmp\n         mv .env.tmp .env\n       Then re-run this script. Expect 45 from:\n         docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml \\\\n           exec -T api printenv INTEGRATIONS_ENC_KEY | wc -c"

# ── 0f. Phase-2 RLS role-split posture pre-flight ───────────────────────────
# Ensure half-configured role splits fail BEFORE touching containers:
#   - flowops_app (app.rls_strict=on) CANNOT boot without PLATFORM_DATABASE_URL
#   - PLATFORM_DATABASE_URL without flowops_app leaves tenant queries as superuser
#   - RLS_ENFORCE=true requires both Phase-2 URLs unless --enforce-rls provisions them
PG_USER="$(env_val POSTGRES_USER)"
PG_USER="${PG_USER:-flowops}"
PG_PASS="$(env_val POSTGRES_PASSWORD)"
PG_DB="$(env_val POSTGRES_DB)"
PG_DB="${PG_DB:-flowops}"
APP_DB_URL="$(env_val DATABASE_URL)"
PLAT_DB_URL="$(env_val PLATFORM_DATABASE_URL)"
MIGRATE_URL="$(env_val MIGRATION_DATABASE_URL)"
RLS_ENFORCE_RAW="${RLS_ENFORCE:-$(env_val RLS_ENFORCE)}"
APP_DB_USER="$(extract_url_user "$APP_DB_URL")"
PLAT_DB_USER="$(extract_url_user "$PLAT_DB_URL")"

if [[ -n "$APP_DB_URL" && "$APP_DB_USER" == "flowops_app" && -z "$PLAT_DB_URL" ]]; then
  die "DATABASE_URL connects as 'flowops_app' (app.rls_strict=on) but PLATFORM_DATABASE_URL is empty.\n       PlatformPrismaService will refuse startup because pre-tenant/platform queries fail closed.\n       Fix: set PLATFORM_DATABASE_URL=postgresql://flowops_platform:<pw>@postgres:5432/${PG_DB}?schema=public\n            or run ./deploy/rls-provision.sh --init-env"
fi

if [[ -n "$PLAT_DB_URL" ]] && ! $ENFORCE_RLS; then
  if [[ -z "$APP_DB_URL" || "$APP_DB_USER" != "flowops_app" ]]; then
    die "PLATFORM_DATABASE_URL is set, so DATABASE_URL must use non-superuser 'flowops_app' (found '${APP_DB_USER:-$PG_USER}').\n       Leaving DATABASE_URL on superuser '${PG_USER}' silently bypasses all 112+ RLS policies."
  fi
  if [[ "$PLAT_DB_USER" != "flowops_platform" || "$PLAT_DB_USER" == "$APP_DB_USER" ]]; then
    die "PLATFORM_DATABASE_URL must connect as 'flowops_platform' (found '${PLAT_DB_USER:-<unknown>}')."
  fi
fi

if [[ "$RLS_ENFORCE_RAW" == "true" ]] && ! $ENFORCE_RLS; then
  if [[ -z "$APP_DB_URL" || -z "$PLAT_DB_URL" || "$APP_DB_USER" != "flowops_app" || "$PLAT_DB_USER" != "flowops_platform" ]]; then
    die "RLS_ENFORCE=true is set, but Phase-2 role-split URLs (DATABASE_URL=flowops_app, PLATFORM_DATABASE_URL=flowops_platform) are incomplete.\n       Run ./deploy/vps-deploy.sh --enforce-rls to provision roles and wire .env automatically."
  fi
fi

PHASE2_RLS_ACTIVE=false
if $ENFORCE_RLS || [[ "$RLS_ENFORCE_RAW" == "true" ]] || [[ -n "$APP_DB_URL" && -n "$PLAT_DB_URL" ]]; then
  PHASE2_RLS_ACTIVE=true
  ok "Phase-2 RLS role-split posture pre-flight passed"
else
  warn "Phase-1 DB mode: API connects as superuser '${PG_USER}' (RLS bypassed). Run ./deploy/vps-deploy.sh --enforce-rls to enforce strict tenant isolation."
fi

# ── 0g. The credentials in .env must be the ones Postgres actually holds ─────
#
# P1000 IS NOT A RARE EVENT ON A LONG-LIVED HOST, AND IT USED TO BE FOUND LATE.
#
# Postgres sets the role password ONLY when it initialises the data directory.
# If `postgres-data` already exists, changing POSTGRES_PASSWORD in .env does
# nothing to the running database — and `pg_isready`, which is what the compose
# healthcheck runs, asks "is the server accepting connections", NOT "are these
# credentials valid". So the stack reports `✓ Postgres healthy` and the deploy
# proceeds through a ~7 minute image build before `prisma migrate deploy` fails
# with:
#
#     P1000: Authentication failed ... credentials for `flowops` are not valid
#
# On 2026-11-23 that is exactly what happened. The cost is not the error, it is
# that the error arrives after the expensive work and reads like a database
# fault rather than a stale .env.
#
# This proves the password over TCP from a throwaway container, which is the
# same path Prisma takes. It is skipped when Postgres is not up yet: the normal
# flow starts it later, and a check that fires on a cold host would block every
# first deploy.
# Use `exec` on the already-running container rather than `run --rm`, which
# would stand up a second Postgres image just to ask one question. The repo
# already forbids `compose run` anywhere that could meet the database.
# NOTE: single-backslash alternation, expressed as grep -E. Written as
# grep 'Up\\|running' this matched NEITHER word, so PG_UP was always 0 and the
# check below never ran -- a guard that cannot fire, which is the same failure
# this whole pre-flight exists to fix.
PG_UP="$($COMPOSE ps postgres 2>/dev/null | grep -cE 'Up|running' || true)"
if [ "${PG_UP:-0}" -gt 0 ] && [ -n "${PG_PASS:-}" ]; then
  if ! $COMPOSE exec -T -e PGPASSWORD="$PG_PASS" postgres \
        psql -h postgres -U "$PG_USER" -d "${PG_DB:-flowops}" -tAc 'select 1' >/dev/null 2>&1; then
    # Every command printed below must be copy-pasteable. An earlier draft of
    # this message was not, in three separate ways, and each one would have
    # cost another failed deploy:
    #   * `tr -d '\\\\r\\\\n'` (double backslashes) deletes the literal
    #     characters backslash, r and n -- so the password silently lost every
    #     'n' and 'r' in it and was then written back corrupted;
    #   * the "prove it" command omitted PGPASSWORD, so it failed with
    #     "no password supplied" whatever the real answer was;
    #   * the ALTER ran inside a single-quoted shell string, so '$PGPASS' was
    #     literal and the role's password became the seven characters $PGPASS.
    # Prefer the shell form: read the value into a variable that the shell
    # expands, and let psql read the statement from its own argument.
    die "Postgres is running but REJECTS the credentials in .env -- the database was
       initialised with a different POSTGRES_PASSWORD, and a data directory is
       never re-initialised. Nothing else in this deploy can work until they agree.

       Prove it (the same TCP path Prisma uses):
         docker compose exec -T -e PGPASSWORD=\"\$(grep '^POSTGRES_PASSWORD=' .env | tail -1 | cut -d= -f2-)\" postgres \
           psql -h postgres -U ${PG_USER} -d ${PG_DB:-flowops} -c 'select 1'

       Fix WITHOUT losing data -- set the role's password to what .env says.
       Note the double quotes: single quotes would make \$PGPASS literal and
       set the password to the string \$PGPASS.
         PGPASS=\"\$(grep '^POSTGRES_PASSWORD=' .env | tail -1 | cut -d= -f2-)\"
         docker compose exec -T postgres psql -U ${PG_USER} -d postgres \\
           -c \"ALTER ROLE ${PG_USER} WITH PASSWORD '\$PGPASS';\"
         unset PGPASS

       Do NOT run 'docker compose down -v'. That deletes postgres-data and takes
       every tenant, shipment and invoice with it. This is credential drift,
       not a data problem."
  fi
  ok "Postgres accepts the credentials in .env (proven over TCP, not pg_isready)"
fi

ok "Pre-flight checks passed"

# ── 1. Pull latest source ────────────────────────────────────────────────────
if [[ "${SKIP_GIT_PULL:-0}" != "1" ]]; then
  log "Pulling latest from git ($(git rev-parse --abbrev-ref HEAD))"
  git pull --ff-only || die "git pull failed (commit/stash local changes first)"
fi

# ── 1b. Reclaim build cache before writing three images ──────────────────────
# Three images need a few GB, and the Docker build cache is what fills this disk:
# on 2026-11-20 it held 6.2GB of a 23GB filesystem (86% used). Nothing ever
# pruned it — the guard existed but its "installation" was a comment suggesting
# cron — so the deploy kept refilling a disk that was already too full, the API
# reported itself degraded, and the post-deploy check then refused the release.
#
# --safe-only is deliberate: `image prune -a` would delete the previous release,
# which is the rollback target. If cache reclaim alone cannot get under the hard
# threshold, disk-guard exits 3 and we stop *before* writing images onto a
# filesystem Postgres also writes to.
log "Reclaiming Docker build cache"
if [ -f "$SCRIPT_DIR/disk-guard.sh" ]; then
  # Invoked through bash, not as a path: the exec bit is not what keeps the
  # disk clean, and a checkout that lost it would silently skip the reclaim.
  if ! bash "$SCRIPT_DIR/disk-guard.sh" --safe-only; then
    die "disk is still above the hard threshold after reclaiming the build cache — free space before deploying (see above), then re-run"
  fi
else
  # Hygiene, not safety: a missing guard must not stop a deploy, but it must say
  # so, because the whole reason the disk filled up is that nobody noticed.
  log "WARNING: deploy/disk-guard.sh not found — build cache not reclaimed"
fi

# ── 2. Build images from current source (frontend bakes VITE_API_URL) ────────
log "Building images"
$COMPOSE build

# ── 3. Start database & cache first, provision RLS roles before api boots ───
log "Starting Postgres and Redis"
$COMPOSE up -d postgres redis

log "Waiting for Postgres to be healthy"
for i in $(seq 1 30); do
  if $COMPOSE ps postgres | grep -q "healthy"; then ok "Postgres healthy"; break; fi
  sleep 2
  [[ $i -eq 30 ]] && die "Postgres did not become healthy in 60s"
done

if $PHASE2_RLS_ACTIVE; then
  log "Provisioning Phase-2 RLS role split before starting API"
  if $ENFORCE_RLS && [[ -z "$APP_DB_URL" || -z "$PLAT_DB_URL" || "$APP_DB_USER" != "flowops_app" ]]; then
    FLOWOPS_COMPOSE_CMD="$COMPOSE" "$SCRIPT_DIR/rls-provision.sh" --init-env
  else
    FLOWOPS_COMPOSE_CMD="$COMPOSE" "$SCRIPT_DIR/rls-provision.sh" --apply
  fi
  APP_DB_URL="$(env_val DATABASE_URL)"
  PLAT_DB_URL="$(env_val PLATFORM_DATABASE_URL)"
  MIGRATE_URL="$(env_val MIGRATION_DATABASE_URL)"
  APP_DB_USER="$(extract_url_user "$APP_DB_URL")"
  PLAT_DB_USER="$(extract_url_user "$PLAT_DB_URL")"
fi

# ── 4. Sync schema as schema owner (before api starts serving traffic) ───────
log "Applying Prisma migrations (migrate deploy — non-destructive)"
# Always run migrations as the schema owner (MIGRATION_DATABASE_URL or
# POSTGRES_USER), never as flowops_app (which is NOSUPERUSER/non-owner once
# Phase 2 role-split is active).
$COMPOSE run --rm --no-deps -T \
  -e MIGRATE_URL="$MIGRATE_URL" \
  -e PG_USER="${PG_USER:-flowops}" \
  -e PG_PASS="$PG_PASS" \
  -e PG_DB="${PG_DB:-flowops}" \
  api sh -c '
    if [ -n "$MIGRATE_URL" ]; then
      DATABASE_URL="$MIGRATE_URL" ./node_modules/.bin/prisma migrate deploy
    else
      DB_URL="$(node -e "process.stdout.write(\"postgresql://\"+encodeURIComponent(process.env.PG_USER)+\":\"+encodeURIComponent(process.env.PG_PASS)+\"@postgres:5432/\"+encodeURIComponent(process.env.PG_DB)+\"?schema=public\")")"
      DATABASE_URL="$DB_URL" ./node_modules/.bin/prisma migrate deploy
    fi
  ' || die "prisma migrate deploy failed"
ok "Schema in sync"

# Newly migrated tables must be granted to flowops_app/flowops_platform before api starts
if $PHASE2_RLS_ACTIVE; then
  FLOWOPS_COMPOSE_CMD="$COMPOSE" "$SCRIPT_DIR/rls-provision.sh" --grant-only
fi

# ── 4a. Bring up full stack (api, frontend, driver-portal, cloudflared, backups)
log "Starting stack"
$COMPOSE up -d

# ── 4a-bis. A restart policy is only applied when the container is CREATED ────
#
# `compose up -d` recreates a container when its config changes, and it did not
# consider `restart:` a reason to recreate on every Compose version in use. So
# fixing docker-compose.otel.yml does NOT fix a container that is already
# running without a policy: the file says `always`, `docker inspect` still says
# `no`, and the next reboot kills the observability stack exactly as before.
#
# On 2026-11-23 jaeger, otel-collector and prometheus were running with no
# policy at all. Asserting the files (scripts/check-restart-policies.py) proves
# the intent; only this proves the running containers.
log "Verifying restart policies on the running containers"
# The service list is DERIVED, not written out. A hardcoded list is a guard
# whose input is maintained by hand: add an eleventh service to a compose file
# and it is silently unverified — which is exactly how jaeger, otel-collector and
# prometheus went unchecked in the first place. Compose knows the answer, so ask
# it.
POLICY_SERVICES="$($COMPOSE config --services 2>/dev/null | sort -u || true)"
if [ -z "$POLICY_SERVICES" ]; then
  warn "could not enumerate services from the compose model — restart policies unverified"
  POLICY_SERVICES="jaeger otel-collector prometheus api frontend driver-portal postgres redis cloudflared postgres-backup"
fi
POLICY_BAD=""
# shellcheck disable=SC2086
for svc in $POLICY_SERVICES; do
  cid="$($COMPOSE ps -q "$svc" 2>/dev/null | head -1 || true)"
  [ -n "$cid" ] || continue
  pol="$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$cid" 2>/dev/null || true)"
  # Docker reports an unset policy as "no", which is exactly the dangerous case.
  if [ -z "$pol" ] || [ "$pol" = "no" ]; then
    POLICY_BAD="$POLICY_BAD $svc"
  fi
done
if [ -n "$POLICY_BAD" ]; then
  warn "these containers have no restart policy and will NOT survive a reboot:${POLICY_BAD}"
  warn "  recreating them so the compose file's policy takes effect (brief outage)"
  # shellcheck disable=SC2086
  if $COMPOSE up -d --force-recreate $POLICY_BAD; then
    ok "recreated${POLICY_BAD} with their restart policy applied"
  else
    warn "could not recreate${POLICY_BAD} — check 'docker inspect' restart policies before rebooting"
  fi
else
  ok "every running container has a restart policy"
fi

log "Waiting for API to answer /health"
for i in $(seq 1 30); do
  if $COMPOSE exec -T api sh -c 'wget -qO- http://localhost:3000/health >/dev/null 2>&1'; then
    ok "API ready"
    break
  fi
  sleep 2
  [[ $i -eq 30 ]] && die "API did not answer /health in 60s"
done

# ── 4b. Plan-limit pre-flight (entitlement enforcement is live as of #140) ───
# Enforcement only blocks NEW creates beyond a plan limit, but a tenant already
# over a limit will get 403s on their next create. Report them up front. The
# guard runs INSIDE the api container (BACKEND_DIR=/app), reusing the built
# PLAN_ENTITLEMENTS + the container's DATABASE_URL.
log "Pre-flight: checking for tenants over their plan limits"
if $COMPOSE cp deploy/check-plan-overages.js api:/tmp/check-plan-overages.js 2>/dev/null; then
  set +e
  $COMPOSE exec -T -e BACKEND_DIR=/app api node /tmp/check-plan-overages.js
  GUARD_RC=$?
  set -e
  if [[ $GUARD_RC -eq 2 ]]; then
    if $ASSUME_YES; then
      printf '\033[1;33m! Overages found, but --yes set; continuing.\033[0m\n'
    else
      read -r -p $'\033[1;33mTenants are over limit (see above). Continue deploying anyway? [y/N] \033[0m' ans
      [[ "$ans" =~ ^[Yy]$ ]] || die "Aborted after schema sync. The stack is up but you chose to stop before seeding/finishing."
    fi
  elif [[ $GUARD_RC -ne 0 ]]; then
    printf '\033[1;33m! Pre-flight guard could not complete (rc=%s) — continuing.\033[0m\n' "$GUARD_RC"
  fi
else
  printf '\033[1;33m! Could not copy guard into the api container — skipping pre-flight.\033[0m\n'
fi

# ── 5. Optional first-time demo seed ─────────────────────────────────────────
if $SEED; then
  log "Seeding demo data (first-time only — safe/idempotent scripts)"
  $COMPOSE exec -T api node prisma/seed-demo-company.js   || true
  $COMPOSE exec -T api node prisma/seed-full-data.js      || true
  $COMPOSE exec -T api node prisma/seed-driver-pins.js    || true
  $COMPOSE exec -T api node prisma/seed-link-driver-user.js || true
  ok "Seed scripts finished"
fi

# ── 6. Health verification ───────────────────────────────────────────────────
log "Verifying"
sleep 3
$COMPOSE ps

# Runtime assertion: nothing in this project may be published on a public
# interface. Catches the case where a container kept a stale port binding.
LEAKED_PORTS="$(docker ps \
  --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME:-flowops}" \
  --format '{{.Names}}\t{{.Ports}}' \
  | awk -F'\t' '$2 ~ /0\.0\.0\.0:/ { print $1" -> "$2 }')"
if [[ -n "$LEAKED_PORTS" ]]; then
  printf '\033[1;31m✗ Containers are still publishing public ports:\033[0m\n%s\n' "$LEAKED_PORTS"
  printf '  Re-check: docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml config | grep -A2 ports:\n'
  exit 1
fi
ok "No container publishes a port on 0.0.0.0"
HEALTH=$($COMPOSE exec -T api sh -c 'wget -qO- http://localhost:3000/health 2>/dev/null || true')
echo "api /health -> ${HEALTH:-<no response>}"

# The pre-flight read the file; this reads the CONTAINER. A value in .env that
# never reaches the process is the failure mode that started all of this, so the
# deploy proves the running api, not the config it was rendered from.
# `|| true` for the same reason as the file read in 0e: `printenv` exits 1 when
# the variable is unset — the exact case the message below describes — and under
# `set -e` that would abort before the die could explain it.
RBAC_LIVE="$($COMPOSE exec -T api printenv RBAC_STRICT 2>/dev/null | tr -d '\r\n' || true)"
if [[ "$RBAC_LIVE" != "true" ]]; then
  die "The api container reports RBAC_STRICT='${RBAC_LIVE:-<unset>}' but .env says true.\n       The value did not reach the process — the stack is UP but not strict.\n       Check that docker-compose.yml still carries RBAC_STRICT in the api\n       environment allowlist, and re-run: docker compose ... up -d --force-recreate api"
fi
ok "api container is running with RBAC_STRICT=true"

# Same lesson, second key: the pre-flight read the FILE, this reads the PROCESS.
# `.env` can hold a perfectly good key that never reaches the api — that is
# precisely how the empty-key incident happened. printenv inside the container
# is the only evidence that counts.
ENC_LIVE="$($COMPOSE exec -T api printenv INTEGRATIONS_ENC_KEY 2>/dev/null | tr -d '\r\n' || true)"
# base64 -d exits non-zero on malformed input; under `set -e` that would kill the
# script instead of reporting "0 bytes", which is what the operator needs to see.
ENC_LIVE_BYTES="$(printf '%s' "$ENC_LIVE" | base64 -d 2>/dev/null | wc -c | tr -d ' ' || echo 0)"
if [[ "$ENC_LIVE_BYTES" != "32" ]]; then
  die "The api container's INTEGRATIONS_ENC_KEY is not a 32-byte key (${ENC_LIVE_BYTES:-0} bytes, value: '${ENC_LIVE:-<unset>}').\n       .env holds a valid one but it did not reach the process — the stack is UP\n       and integration secret storage is silently disabled.\n       Check that docker-compose.yml still carries INTEGRATIONS_ENC_KEY in the\n       api environment allowlist, then re-run:\n         docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml \\\n           -f docker-compose.otel.yml up -d --force-recreate api"
fi
ok "api container has a 32-byte INTEGRATIONS_ENC_KEY ($ENC_LIVE_BYTES bytes)"

if $PHASE2_RLS_ACTIVE; then
  APP_URL_LIVE="$($COMPOSE exec -T api printenv DATABASE_URL 2>/dev/null | tr -d '\r\n' || true)"
  PLAT_URL_LIVE="$($COMPOSE exec -T api printenv PLATFORM_DATABASE_URL 2>/dev/null | tr -d '\r\n' || true)"
  APP_LIVE_USER="$(extract_url_user "$APP_URL_LIVE")"
  PLAT_LIVE_USER="$(extract_url_user "$PLAT_URL_LIVE")"
  [[ "$APP_LIVE_USER" == "flowops_app" ]] \
    || die "api container DATABASE_URL connects as '${APP_LIVE_USER:-<unset>}', expected 'flowops_app'. Recreate api after updating .env."
  [[ "$PLAT_LIVE_USER" == "flowops_platform" ]] \
    || die "api container PLATFORM_DATABASE_URL connects as '${PLAT_LIVE_USER:-<unset>}', expected 'flowops_platform'."
  ok "api container uses Phase-2 RLS role split (flowops_app + flowops_platform)"
fi

# A healthy container is not proof that the browser is being served *this* build: nginx answers
# /healthz from a static file that never changes, so a frontend-only change that was not rebuilt
# deploys "successfully" and serves the previous bundle. Prove it by checking the routes in
# frontend/src/App.tsx against the entry chunk the container is actually serving.
if [[ "${SKIP_POST_DEPLOY_CHECK:-0}" != "1" && -x "$SCRIPT_DIR/post-deploy-check.sh" ]]; then
  log "Checking that the deployed bundle is this build"
  POST_CHECK_ARGS=()
  $PHASE2_RLS_ACTIVE && POST_CHECK_ARGS+=("--require-rls")
  if ! FLOWOPS_COMPOSE_CMD="$COMPOSE" "$SCRIPT_DIR/post-deploy-check.sh" "${POST_CHECK_ARGS[@]}"; then
    die "The stack is up but the frontend/DB post-deploy check failed. Nothing was rolled back — inspect the error above and re-run."
  fi
fi

cat <<'EOF'

──────────────────────────────────────────────────────────────────────
Deploy complete.

  • Frontend (SPA + proxy):  reachable ONLY as http://frontend:80 on the
                             compose network (cloudflared uses this — NOT
                             127.0.0.1:8080, no host port is bound)
  • Driver portal:           http://driver-portal:80 (compose network only)
  • API (internal only):     api:3000 inside the compose network
  • One Postgres, one volume (postgres-data) — no parallel DBs.

Next:
  • Confirm Cloudflare ingress maps app.flowop.work -> http://frontend:80
  • Prove the running frontend is serving this build:
      ./deploy/post-deploy-check.sh        # every route in App.tsx vs the served bundle
  • Debug the frontend from the host with:
      docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml \
        exec frontend curl -fsS localhost:80/healthz
  • Owner login: OWNER_SEED_EMAIL / OWNER_SEED_PASSWORD from .env
  • Tail logs:   docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml logs -f api

New in this batch (#140/#141):
  • Usage meters / plan enforcement  → Billing ▸ Plans (live immediately)
  • CLAW Autopilot (Enterprise)       → set a tenant to 'enterprise', AI ▸ CLAW Autopilot, toggle on, "Scan now"
  • SSO (Enterprise, OIDC)            → ADMIN ▸ Single Sign-On; needs API_PUBLIC_URL + APP_URL set in .env

To update later: just re-run  ./deploy/vps-deploy.sh
──────────────────────────────────────────────────────────────────────
EOF
