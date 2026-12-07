#!/usr/bin/env bash
#
# FlowOps — Phase 2 PostgreSQL RLS role-split provisioning & verification.
#
# Applies backend/scripts/rls-roles.sql idempotently against the compose
# Postgres container, syncs SCRAM/MD5 passwords for `flowops_app` (strict RLS)
# and `flowops_platform` (platform cross-tenant scope) without leaking secrets,
# and asserts directly from pg_roles + pg_db_role_setting that neither role
# holds SUPERUSER or BYPASSRLS and that app.rls_strict is 'on' vs 'off'.
#
# Usage:
#   ./deploy/rls-provision.sh               # apply SQL + sync role passwords from .env + verify
#   ./deploy/rls-provision.sh --init-env    # also generate Phase 2 URLs into .env if absent
#   ./deploy/rls-provision.sh --grant-only  # re-apply GRANTS/defaults after prisma migrate deploy
#   ./deploy/rls-provision.sh --check       # read-only posture check against live postgres + .env
#   ./deploy/rls-provision.sh --grant-only --revoke-platform
#                                           # ALSO revoke flowops_app from the 4 platform and 4
#                                           # credential tables. Production needs explicit approval.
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
RLS_SQL="$REPO_ROOT/backend/scripts/rls-roles.sql"

log()  { printf '\n\033[1;36m▶ %s\033[0m\n' "$*"; }
ok()   { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

MODE="apply"
INIT_ENV=false
REVOKE_PLATFORM=false
for arg in "$@"; do
  case "$arg" in
    --apply) MODE="apply" ;;
    --grant-only) MODE="grant-only" ;;
    --check) MODE="check" ;;
    --init-env) INIT_ENV=true ;;
    --revoke-platform) REVOKE_PLATFORM=true ;;
    --help|-h)
      sed -n '1,20p' "$0"
      exit 0
      ;;
    *) die "Unknown flag: $arg (use --apply, --init-env, --grant-only, --check, or --revoke-platform)" ;;
  esac
done

[[ -f .env ]] || die "No .env at repo root ($REPO_ROOT/.env)"
[[ -f "$RLS_SQL" ]] || die "Missing $RLS_SQL"

# ── Safe .env & URL parsing helpers (never source arbitrary shell) ───────────
env_val() {
  local key="$1" raw
  raw="$(grep -E "^${key}=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r\n' || true)"
  # Strip matching outer quotes if an operator quoted a secret
  if [[ ${#raw} -ge 2 ]]; then
    if [[ "${raw:0:1}" == '"' && "${raw: -1}" == '"' ]] || [[ "${raw:0:1}" == "'" && "${raw: -1}" == "'" ]]; then
      raw="${raw:1:${#raw}-2}"
    fi
  fi
  printf '%s' "$raw"
}

urldecode() {
  local s="${1:-}" out="" i hex
  local len=${#s}
  for (( i=0; i<len; i++ )); do
    local ch="${s:$i:1}"
    if [[ "$ch" == "%" && $((i + 2)) -lt $len ]]; then
      hex="${s:$((i + 1)):2}"
      if [[ "$hex" =~ ^[0-9A-Fa-f]{2}$ ]]; then
        printf -v ch "\\x${hex}"
        out+="$ch"
        i=$((i + 2))
        continue
      fi
    fi
    out+="$ch"
  done
  printf '%s' "$out"
}

urlencode() {
  local s="${1:-}" out="" i c hex
  local len=${#s}
  for (( i=0; i<len; i++ )); do
    c="${s:$i:1}"
    case "$c" in
      [a-zA-Z0-9._~-]) out+="$c" ;;
      *)
        printf -v hex '%02X' "'$c"
        out+="%${hex}"
        ;;
    esac
  done
  printf '%s' "$out"
}

extract_url_user() {
  local url="${1:-}" rest creds
  [[ -n "$url" ]] || return 0
  rest="${url#*://}"
  [[ "$rest" == *"@"* ]] || return 0
  creds="${rest%%@*}"
  urldecode "${creds%%:*}"
}

extract_url_pass() {
  local url="${1:-}" rest creds
  [[ -n "$url" ]] || return 0
  rest="${url#*://}"
  [[ "$rest" == *"@"* ]] || return 0
  creds="${rest%%@*}"
  [[ "$creds" == *":"* ]] || return 0
  urldecode "${creds#*:}"
}

sql_escape() {
  printf '%s' "${1//\'/\'\'}"
}

rand_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24
  else
    head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

set_env_kv() {
  local key="$1" val="$2" tmp
  tmp="$(mktemp "$REPO_ROOT/.env.rls.XXXXXX")"
  FLOWOPS_KV_KEY="$key" FLOWOPS_KV_VAL="$val" awk '
    BEGIN { k = ENVIRON["FLOWOPS_KV_KEY"]; v = ENVIRON["FLOWOPS_KV_VAL"]; found = 0 }
    index($0, k "=") == 1 {
      if (!found) { print k "=" v; found = 1 }
      next
    }
    { print }
    END { if (!found) print k "=" v }
  ' .env > "$tmp"
  chmod 600 "$tmp" 2>/dev/null || true
  mv "$tmp" .env
}

PG_USER="$(env_val POSTGRES_USER)"
PG_USER="${PG_USER:-flowops}"
PG_PASS="$(env_val POSTGRES_PASSWORD)"
PG_DB="$(env_val POSTGRES_DB)"
PG_DB="${PG_DB:-flowops}"
[[ -n "$PG_PASS" ]] || die "POSTGRES_PASSWORD is empty in .env"

APP_URL_VAL="$(env_val DATABASE_URL)"
PLAT_URL_VAL="$(env_val PLATFORM_DATABASE_URL)"
MIG_URL_VAL="$(env_val MIGRATION_DATABASE_URL)"
APP_ROLE_USER="$(extract_url_user "$APP_URL_VAL")"

if $INIT_ENV; then
  changed=false
  if [[ -n "$APP_URL_VAL" && "$APP_ROLE_USER" != "flowops_app" ]]; then
    if [[ "$APP_ROLE_USER" == "$PG_USER" ]]; then
      if [[ -z "$MIG_URL_VAL" ]]; then
        MIG_URL_VAL="$APP_URL_VAL"
        set_env_kv "MIGRATION_DATABASE_URL" "$MIG_URL_VAL"
        ok "Promoted legacy '${PG_USER}' DATABASE_URL to MIGRATION_DATABASE_URL"
      fi
      APP_URL_VAL=""
      changed=true
    else
      die "Cannot auto-promote DATABASE_URL owned by unexpected role '${APP_ROLE_USER:-<unknown>}' (expected '${PG_USER}' or 'flowops_app')"
    fi
  fi
  if [[ -z "$APP_URL_VAL" ]]; then
    gen_app_pw="${FLOWOPS_APP_PASSWORD:-$(rand_secret)}"
    APP_URL_VAL="postgresql://flowops_app:$(urlencode "$gen_app_pw")@postgres:5432/${PG_DB}?schema=public"
    set_env_kv "DATABASE_URL" "$APP_URL_VAL"
    changed=true
    ok "Initialized DATABASE_URL (flowops_app) in .env"
  fi
  if [[ -z "$PLAT_URL_VAL" ]]; then
    gen_plat_pw="${FLOWOPS_PLATFORM_PASSWORD:-$(rand_secret)}"
    PLAT_URL_VAL="postgresql://flowops_platform:$(urlencode "$gen_plat_pw")@postgres:5432/${PG_DB}?schema=public"
    set_env_kv "PLATFORM_DATABASE_URL" "$PLAT_URL_VAL"
    changed=true
    ok "Initialized PLATFORM_DATABASE_URL (flowops_platform) in .env"
  fi
  if [[ -z "$MIG_URL_VAL" ]]; then
    MIG_URL_VAL="postgresql://$(urlencode "$PG_USER"):$(urlencode "$PG_PASS")@postgres:5432/${PG_DB}?schema=public"
    set_env_kv "MIGRATION_DATABASE_URL" "$MIG_URL_VAL"
    changed=true
    ok "Initialized MIGRATION_DATABASE_URL (${PG_USER}) in .env"
  fi
  if [[ "$(env_val RLS_ENFORCE)" != "true" ]]; then
    set_env_kv "RLS_ENFORCE" "true"
    changed=true
    ok "Set RLS_ENFORCE=true in .env"
  fi
  $changed || ok ".env already carries Phase-2 RLS URLs"
fi

APP_ROLE_USER="$(extract_url_user "$APP_URL_VAL")"
PLAT_ROLE_USER="$(extract_url_user "$PLAT_URL_VAL")"

if [[ -n "$APP_URL_VAL" && "$APP_ROLE_USER" != "flowops_app" ]]; then
  die "DATABASE_URL must connect as 'flowops_app' in Phase-2 RLS mode (found '${APP_ROLE_USER:-<unknown>}')"
fi
if [[ -n "$PLAT_URL_VAL" && "$PLAT_ROLE_USER" != "flowops_platform" ]]; then
  die "PLATFORM_DATABASE_URL must connect as 'flowops_platform' (found '${PLAT_ROLE_USER:-<unknown>}')"
fi

run_psql_stdin() {
  $COMPOSE exec -T -e PGPASSWORD="$PG_PASS" postgres \
    psql -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB" "$@"
}

if [[ "$MODE" != "check" ]]; then
  log "Applying Phase-2 RLS roles & table grants (backend/scripts/rls-roles.sql)"
  {
    if [[ "$REVOKE_PLATFORM" == "true" ]]; then
      log "Revoke requested: flowops_app loses the platform and credential tables"
      echo "SET flowops.platform_revoke = 'on';"
    fi
    cat "$RLS_SQL"
  } | run_psql_stdin -f - >/dev/null \
    || die "Failed executing backend/scripts/rls-roles.sql against postgres"
  ok "rls-roles.sql applied (roles, app.rls_strict defaults, grants, default privileges)"

  if [[ "$MODE" == "apply" ]]; then
    app_pw="${FLOWOPS_APP_PASSWORD:-$(extract_url_pass "$APP_URL_VAL")}"
    plat_pw="${FLOWOPS_PLATFORM_PASSWORD:-$(extract_url_pass "$PLAT_URL_VAL")}"

    if [[ -n "$app_pw" ]]; then
      printf "SET standard_conforming_strings = on;\nALTER ROLE flowops_app WITH LOGIN PASSWORD '%s';\n" "$(sql_escape "$app_pw")" \
        | run_psql_stdin -f - >/dev/null
      ok "Synced flowops_app password with .env"
    else
      warn "No password available for flowops_app (set DATABASE_URL or FLOWOPS_APP_PASSWORD)"
    fi

    if [[ -n "$plat_pw" ]]; then
      printf "SET standard_conforming_strings = on;\nALTER ROLE flowops_platform WITH LOGIN PASSWORD '%s';\n" "$(sql_escape "$plat_pw")" \
        | run_psql_stdin -f - >/dev/null
      ok "Synced flowops_platform password with .env"
    else
      warn "No password available for flowops_platform (set PLATFORM_DATABASE_URL or FLOWOPS_PLATFORM_PASSWORD)"
    fi
  fi
fi

# ── Verify live role attributes in Postgres (fail-closed) ──────────────────
#
# The query is deliberately unchanged. It works: a live host returns
# `flowops_app|false|false|{app.rls_strict=on}` — correct posture, spelled the
# way psql spells it (boolean::text is true/false; a text[] is {…}). The defect
# was in the comparison below, which assumed `f` and a bare `app.rls_strict=on`
# and therefore rejected every real server. Fixing the parser is provable from
# that captured output; rewriting the query was not, so it was not rewritten.
ROLE_REPORT="$(
  run_psql_stdin -At -F '|' -c "
    SELECT rolname,
           rolsuper::text,
           rolbypassrls::text,
           COALESCE((
             SELECT string_agg(s.setconfig::text, ',')
               FROM pg_db_role_setting s
              WHERE s.setrole = pg_roles.oid
                AND s.setdatabase IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
           ), '')
      FROM pg_roles
     WHERE rolname IN ('flowops_app', 'flowops_platform')
     ORDER BY rolname;
  " | tr -d '\r'
)"

# psql renders what the client asks for, and the two obvious spellings differ:
# a boolean column prints as t/f, while boolean::text prints as true/false, and a
# text[] prints as {app.rls_strict=on} rather than app.rls_strict=on. An earlier
# version compared against exactly one of those spellings and therefore could
# never pass against a real server — every --enforce-rls run died at this line.
# Normalise whatever arrives, then compare one canonical form.
normalise_role_row() {
  local row="$1" name super bypass settings kv strict=""
  # Field-by-field on purpose: a sed over the whole row consumes the delimiters,
  # so "|false|false|" only has its first half rewritten and the row silently
  # becomes "f|false".
  #
  # No pipelines here either. Under `set -o pipefail`, `... | head -1` makes the
  # whole pipeline fail with SIGPIPE (141) whenever the producer is still
  # writing — which aborted this function mid-way, non-deterministically. It
  # passed for one role and truncated the other, which is exactly how it would
  # have behaved on a real host at 3am.
  name="$(printf '%s' "$row" | cut -d'|' -f1)"
  super="$(printf '%s' "$row" | cut -d'|' -f2)"
  bypass="$(printf '%s' "$row" | cut -d'|' -f3)"
  settings="$(printf '%s' "$row" | cut -d'|' -f4- | tr -d '{}')"
  super="${super/#true/t}";   super="${super/#false/f}"
  bypass="${bypass/#true/t}"; bypass="${bypass/#false/f}"
  settings="${settings//,/ }"
  for kv in $settings; do
    case "$kv" in
      app.rls_strict=*) strict="${kv#app.rls_strict=}" ;;
    esac
  done
  printf '%s|%s|%s|%s' "$name" "$super" "$bypass" "$strict"
}

# `tail -1` rather than `head -1`: tail drains its input, so it cannot trigger
# SIGPIPE under pipefail, and the last row is the settled state if the report
# ever carries a role twice.
APP_RAW="$(printf '%s\n' "$ROLE_REPORT" | grep '^flowops_app|' | tail -1 || true)"
PLAT_RAW="$(printf '%s\n' "$ROLE_REPORT" | grep '^flowops_platform|' | tail -1 || true)"

[[ -n "$APP_RAW" ]] || die "PostgreSQL role 'flowops_app' does not exist"
[[ -n "$PLAT_RAW" ]] || die "PostgreSQL role 'flowops_platform' does not exist"

APP_ROW="$(normalise_role_row "$APP_RAW")"
PLAT_ROW="$(normalise_role_row "$PLAT_RAW")"

[[ "$APP_ROW" == "flowops_app|f|f|on" ]] \
  || die "Invalid flowops_app posture: '$APP_RAW' (expected rolsuper=f, rolbypassrls=f, app.rls_strict=on)"
[[ "$PLAT_ROW" == "flowops_platform|f|f|off" ]] \
  || die "Invalid flowops_platform posture: '$PLAT_RAW' (expected rolsuper=f, rolbypassrls=f, app.rls_strict=off)"

ok "PostgreSQL RLS role-split verified: flowops_app (strict=on, no bypass) & flowops_platform (strict=off, no bypass)"
