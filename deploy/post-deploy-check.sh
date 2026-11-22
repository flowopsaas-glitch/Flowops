#!/usr/bin/env bash
#
# FlowOps — post-deploy check: is the SPA actually serving the build we just made?
#
# `docker compose up` reports a container as healthy as soon as nginx answers
# /healthz, and nginx answers /healthz from a static file that never changes. A
# deploy can therefore "succeed" while the browser is still being served the
# previous bundle — which is exactly what a frontend-only merge looks like when
# the image was not rebuilt.
#
# This script fetches the entry bundle out of the running frontend container and
# proves that the routes defined in frontend/src/App.tsx are present in it. Route
# paths are string literals that survive minification, and the SPA's route table
# lives in the entry chunk, so their presence is evidence that the deployed
# bundle is the one built from this checkout.
#
# It reads App.tsx rather than keeping its own list, so a new route is checked
# automatically and cannot drift.
#
# Usage:
#   ./deploy/post-deploy-check.sh               # against the running stack
#   ./deploy/post-deploy-check.sh --require-rls # fail if Phase-2 RLS role split is inactive
#   ./deploy/post-deploy-check.sh --quiet       # only report failures
#
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# The observability overlay is part of the deployed model, not an accessory:
# docker-compose.yml defaults OTEL_EXPORTER_OTLP_ENDPOINT to empty and only
# docker-compose.otel.yml sets it. A command run without the overlay inspects a
# stack that does not exist — the same class of bug that made ./deploy/vps-deploy.sh
# validate one compose model and start another. Kept in step with COMPOSE_FILES in
# that script; scripts/check-deploy-compose-model.test.sh fails CI if these drift.
COMPOSE="${FLOWOPS_COMPOSE_CMD:-docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml}"
QUIET=false
REQUIRE_RLS=false
for arg in "$@"; do
  case "$arg" in
    --quiet|-q) QUIET=true ;;
    --require-rls) REQUIRE_RLS=true ;;
    *) printf 'Unknown flag: %s\n' "$arg" >&2; exit 2 ;;
  esac
done

say()  { $QUIET || printf '%s\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }
fail() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
ok()   { $QUIET || printf '\033[1;32m✓ %s\033[0m\n' "$*"; }

# Auto-require strict RLS verification whenever .env configures Phase-2 mode
if [[ -f .env ]] && ! $REQUIRE_RLS; then
  env_rls="$(grep -E '^RLS_ENFORCE=' .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r\n' | sed "s/^['\"]//; s/['\"]$//" || true)"
  env_plat="$(grep -E '^PLATFORM_DATABASE_URL=' .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r\n' | sed "s/^['\"]//; s/['\"]$//" || true)"
  env_db="$(grep -E '^DATABASE_URL=' .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r\n' | sed "s/^['\"]//; s/['\"]$//" || true)"
  if [[ "$env_rls" == "true" ]] || [[ -n "$env_plat" ]] || [[ "$env_db" == *"://flowops_app:"* ]] || [[ "$env_db" == *"://flowops_app@"* ]]; then
    REQUIRE_RLS=true
  fi
fi

[[ -f frontend/src/App.tsx ]] || fail "frontend/src/App.tsx not found — run from the repository checkout"

# ── 1. nginx is up ───────────────────────────────────────────────────────────
$COMPOSE exec -T frontend sh -c 'curl -fsS http://localhost:80/healthz >/dev/null' \
  || fail "frontend /healthz did not answer (container down?)"
ok "frontend /healthz"

# ── 2. index.html names an entry bundle ──────────────────────────────────────
ASSET="$($COMPOSE exec -T frontend sh -c \
  'curl -fsS http://localhost:80/ | grep -oE "/assets/[^\"]+\.js" | head -1' | tr -d '\r')"
[[ -n "$ASSET" ]] || fail "index.html references no /assets/*.js — is nginx serving the repo root instead of the built SPA?"
ok "entry bundle: $ASSET"

# ── 3. fetch it ──────────────────────────────────────────────────────────────
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
$COMPOSE exec -T frontend sh -c "curl -fsS 'http://localhost:80${ASSET}'" > "$TMP" \
  || fail "could not fetch ${ASSET} from the frontend container"
BYTES=$(wc -c < "$TMP" | tr -d ' ')
[[ "$BYTES" -gt 10000 ]] || fail "entry bundle is only ${BYTES} bytes — truncated or a placeholder"
ok "entry bundle fetched (${BYTES} bytes)"

# ── 4. every route in App.tsx must be present in the bundle ──────────────────
mapfile -t ROUTES < <(grep -oE 'path="/[^"]*"' frontend/src/App.tsx | sed 's/path="//; s/"$//' | sort -u)
[[ "${#ROUTES[@]}" -gt 0 ]] || fail "no routes found in App.tsx — parser drift, fix this script"

MISSING=()
for route in "${ROUTES[@]}"; do
  if ! grep -qF -- "\"${route}\"" "$TMP" && ! grep -qF -- "${route}" "$TMP"; then
    MISSING+=("$route")
  fi
done

if [[ "${#MISSING[@]}" -gt 0 ]]; then
  printf '\033[1;31m✗ %d of %d routes are missing from the deployed bundle:\033[0m\n' \
    "${#MISSING[@]}" "${#ROUTES[@]}" >&2
  printf '    %s\n' "${MISSING[@]:0:10}" >&2
  if [[ "${#MISSING[@]}" -gt 10 ]]; then
    printf '    … and %d more\n' "$(( ${#MISSING[@]} - 10 ))" >&2
  fi
  cat >&2 <<'MSG'

  The container is healthy but is not serving the build from this checkout.
  Most often the image was not rebuilt after a frontend change. Re-run:

    ./deploy/vps-deploy.sh

  If that still fails, confirm the bundle changed:
    docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml \
      -f docker-compose.otel.yml \
      exec frontend ls -l /usr/share/nginx/html/assets | head
MSG
  exit 1
fi

say "✓ all ${#ROUTES[@]} routes present in the deployed bundle"

# ── 5. the API is reachable through the same proxy the browser uses ─────────
# nginx proxies only /api/ and /socket.io/. The API's own `/health` is on the
# container root and is therefore invisible through the tunnel, and nginx's SPA
# fallback (`try_files $uri $uri/ /index.html`) answers any other path with
# index.html + 200 — so a wrong health URL looks healthy forever. Check the
# public probe through the proxy, and insist that it is JSON.
# `|| true`: a failed `docker compose exec` (frontend container absent or
# restarting) exits non-zero, and under `set -e` that aborted the whole check with
# no output — so the branch below that reports "could not reach the proxy" was
# unreachable precisely when it was needed. Capture the failure and let it be
# diagnosed, instead of dying silently.
API_RAW="$($COMPOSE exec -T frontend sh -c \
  'curl -sS -m 15 -w "\n%{http_code} %{content_type}" http://localhost:80/api/v1/health' 2>/dev/null | tr -d '\r' || true)"
API_META="$(printf '%s' "$API_RAW" | tail -1)"
API_CODE="${API_META%% *}"
API_TYPE="${API_META#* }"
API_BODY="$(printf '%s' "$API_RAW" | sed '$d' | head -c 300)"

# The internal probe is the only place the diagnostics survive: the public body
# is deliberately redacted to {status,db,ts}. When the public probe says 503,
# this is what tells an operator *why*. Best effort — it must never be the thing
# that fails the check.
API_INTERNAL="$($COMPOSE exec -T api node -e \
  'fetch("http://localhost:3000/health").then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.exit(0))' \
  2>/dev/null | head -c 800 || true)"

# Name the cause, rather than naming one hypothesis.
#
# The previous text said "The proxy path is broken, or the route is not
# registered" for *any* non-200. On 2026-11-20 it was neither: the proxy was
# fine, the route was fine, and the API was answering 503 because the disk was
# 86% full — the API said so in the body the check had already printed, and the
# error told the operator to go and look at nginx.
why_not_serving() {
  case "$API_INTERNAL" in
    *"database unreachable"*|*'"db":"unreachable"'*)
      printf '  → the API cannot reach the database (db: unreachable).\n' >&2
      printf '    Check Postgres: %s ps postgres; %s logs --tail=50 api\n' "$COMPOSE" "$COMPOSE" >&2
      return 0 ;;
    *'"status":"down"'*)
      printf '  → the API reports it cannot serve. %s\n' \
        "The issues array above names the condition." >&2
      return 0 ;;
  esac
  if [ -z "$API_INTERNAL" ]; then
    printf '  → the api container did not answer its own /health, so this may be the\n' >&2
    printf '    proxy or the route after all: nothing is listening to proxy to. Check:\n' >&2
    printf '      %s ps api\n' "$COMPOSE" >&2
    printf '      %s logs --tail=80 api\n' "$COMPOSE" >&2
  else
    printf '  → the API answered its own /health but the proxied route did not. That\n' >&2
    printf '    is a proxy or route problem. Check:\n' >&2
    printf '      %s exec frontend cat /etc/nginx/conf.d/default.conf\n' "$COMPOSE" >&2
  fi
}

if [ "$API_CODE" != "200" ]; then
  # The content type says who answered. nginx's SPA fallback answers text/html;
  # anything JSON came from the API itself. So a JSON 503 means the API is up and
  # reporting that it cannot serve — which is the opposite of "the route is not
  # registered".
  case "$API_TYPE" in
    *application/json*)
      printf '\033[1;31m✗ /api/v1/health answered HTTP %s: the API is reachable and reports it cannot serve\033[0m\n' "$API_CODE" >&2
      ;;
    *)
      printf '\033[1;31m✗ /api/v1/health through the frontend proxy returned HTTP %s (%s)\033[0m\n' "$API_CODE" "'$API_TYPE'" >&2
      ;;
  esac
  printf '    body: %s\n' "$API_BODY" >&2
  printf '    api /health (internal, not proxied): %s\n\n' "${API_INTERNAL:-<no answer>}" >&2
  why_not_serving
  printf '\n  A deploy does not report success while the public probe is down.\n' >&2
  exit 1
fi

case "$API_TYPE" in
  *application/json*) : ;;
  *)
    printf '\033[1;31m✗ /api/v1/health answered HTTP 200 as %s, not JSON\033[0m\n' "'${API_TYPE}'" >&2
    printf '    That is nginx serving index.html (the SPA fallback) — the request never\n' >&2
    printf '    reached the API. A monitor reading only the status code calls this healthy.\n' >&2
    exit 1
    ;;
esac

# Match on the parsed intent, not on a byte-for-byte serialisation: JSON spacing
# is not part of anyone's contract.
#
# `degraded` is a 200 on purpose (see PublicHealthController): pressure that does
# not stop the service. Failing here is how a disk at 86% blocked a deploy that
# was otherwise fine — and it would have failed *after* the new release was
# already running, leaving the operator with a half-rolled-out stack.
if printf '%s' "$API_BODY" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"'; then
  ok "api /api/v1/health via the proxy: HTTP 200, ${API_TYPE}, status ok"
elif printf '%s' "$API_BODY" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"degraded"'; then
  warn "api /api/v1/health via the proxy: HTTP 200, but the API reports degraded"
  printf '      api /health (internal): %s\n' "${API_INTERNAL:-<no answer>}"
  printf '      Serving, so the deploy continues. Disk pressure at this size is\n'
  printf '      usually the Docker build cache — ./deploy/disk-guard.sh reclaims it.\n'
else
  printf '\033[1;31m✗ API reports an unrecognised status through the proxy\033[0m\n' >&2
  printf '    body: %s\n' "$API_BODY" >&2
  printf '    api /health (internal): %s\n' "${API_INTERNAL:-<no answer>}" >&2
  exit 1
fi

# ── 6. Driver Portal container check (when running) ──────────────────────────
if $COMPOSE ps --status running --services 2>/dev/null | grep -qx 'driver-portal'; then
  $COMPOSE exec -T driver-portal sh -c 'curl -fsS http://localhost:80/healthz >/dev/null' \
    || fail "driver-portal /healthz did not answer"
  ok "driver-portal /healthz"
fi

# ── 7. Live database role & RLS strictness posture inside running api ────────
# Inspects pg_roles + app.rls_strict from INSIDE the api container using its
# actual DATABASE_URL and PLATFORM_DATABASE_URL (without printing secrets).
DB_POSTURE="$($COMPOSE exec -T api node -e '
const { PrismaClient } = require("@prisma/client");
const sql = `SELECT current_user::text AS role, current_setting('\''is_superuser'\'') AS superuser, (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass, COALESCE(NULLIF(current_setting('\''app.rls_strict'\'', true), '\'''\''), '\''off'\'') AS strict`;
(async () => {
  const appClient = new PrismaClient();
  try {
    const [r] = await appClient.$queryRawUnsafe(sql);
    console.log(`APP|${r.role}|${r.superuser}|${Boolean(r.bypass)}|${String(r.strict).toLowerCase()}`);
  } finally {
    await appClient.$disconnect();
  }
  const platUrl = (process.env.PLATFORM_DATABASE_URL || "").trim();
  if (!platUrl) {
    console.log("PLAT|<unset>|off|false|off");
    return;
  }
  const platClient = new PrismaClient({ datasources: { db: { url: platUrl } } });
  try {
    const [p] = await platClient.$queryRawUnsafe(sql);
    console.log(`PLAT|${p.role}|${p.superuser}|${Boolean(p.bypass)}|${String(p.strict).toLowerCase()}`);
  } finally {
    await platClient.$disconnect();
  }
})().catch((e) => { console.error(e.message || e); process.exit(1); });
' 2>&1 | tr -d '\r')" || fail "Could not inspect live DB RLS posture from api container: ${DB_POSTURE:-<empty>}"

APP_LINE="$(printf '%s\n' "$DB_POSTURE" | grep '^APP|' | tail -1 || true)"
PLAT_LINE="$(printf '%s\n' "$DB_POSTURE" | grep '^PLAT|' | tail -1 || true)"
[[ -n "$APP_LINE" && -n "$PLAT_LINE" ]] || fail "Unexpected DB RLS posture output: ${DB_POSTURE}"

IFS='|' read -r _ APP_ROLE APP_SUPER APP_BYPASS APP_STRICT <<< "$APP_LINE"
IFS='|' read -r _ PLAT_ROLE PLAT_SUPER PLAT_BYPASS PLAT_STRICT <<< "$PLAT_LINE"

if $REQUIRE_RLS; then
  [[ "$APP_SUPER" == "off" && "$APP_BYPASS" == "false" && "$APP_STRICT" == "on" ]] \
    || fail "Phase-2 RLS required, but api DATABASE_URL role '${APP_ROLE}' reported superuser=${APP_SUPER}, bypass=${APP_BYPASS}, app.rls_strict=${APP_STRICT} (expected off/false/on)."
  [[ "$PLAT_ROLE" != "<unset>" ]] \
    || fail "Phase-2 RLS required, but PLATFORM_DATABASE_URL is unset inside the running api container."
  [[ "$PLAT_SUPER" == "off" && "$PLAT_BYPASS" == "false" && "$PLAT_STRICT" == "off" ]] \
    || fail "Phase-2 RLS required, but PLATFORM_DATABASE_URL role '${PLAT_ROLE}' reported superuser=${PLAT_SUPER}, bypass=${PLAT_BYPASS}, app.rls_strict=${PLAT_STRICT} (expected off/false/off)."
  ok "db RLS strict: app=${APP_ROLE} (strict=${APP_STRICT}, no bypass) / platform=${PLAT_ROLE} (strict=${PLAT_STRICT}, no bypass)"
else
  if [[ "$APP_SUPER" == "on" || "$APP_BYPASS" == "true" ]]; then
    warn "db RLS inert (Phase 1): api connects as '${APP_ROLE}' (superuser=${APP_SUPER}, bypass=${APP_BYPASS}). Run ./deploy/vps-deploy.sh --enforce-rls to enable strict RLS."
  else
    ok "db role posture: app=${APP_ROLE} (strict=${APP_STRICT}), platform=${PLAT_ROLE} (strict=${PLAT_STRICT})"
  fi
fi

$QUIET || printf '\n\033[1;32mPost-deploy check passed\033[0m — the running frontend serves %s and reaches the API\n' "$ASSET"
