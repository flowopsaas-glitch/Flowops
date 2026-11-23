#!/usr/bin/env bash
#
# FlowOps — behaviour & ordering tests for Phase-2 RLS deploy hardening:
#   - deploy/rls-provision.sh
#   - deploy/vps-deploy.sh
#   - deploy/post-deploy-check.sh
#
# No Docker daemon or real Postgres required: `docker` and `git` are stubbed
# inside a temporary workspace copy so the real scripts' pre-flight gates,
# provisioning ordering, .env handling, and live-container assertions execute.
#
# Run:  ./deploy/rls-deploy.test.sh   (wired into CI Tooling Guards)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMPROOT="$(mktemp -d)"
cleanup() { rm -rf "$TMPROOT"; }
trap cleanup EXIT

PASSED=0
FAILED=0
ok()  { echo "  PASS  $1"; PASSED=$((PASSED + 1)); }
no()  { echo "  FAIL  $1"; FAILED=$((FAILED + 1)); }
section() { echo ""; echo "$1"; }

VALID_ENC_KEY="$(openssl rand -base64 32 2>/dev/null || printf 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=')"

new_sandbox() {
  local d
  d="$(mktemp -d "$TMPROOT/case.XXXXXX")"
  mkdir -p "$d/repo/deploy" "$d/repo/scripts" "$d/repo/backend/scripts" "$d/repo/frontend/src" "$d/bin"
  cp "$REPO_ROOT/deploy/rls-provision.sh" "$d/repo/deploy/"
  cp "$REPO_ROOT/deploy/vps-deploy.sh" "$d/repo/deploy/"
  # vps-deploy.sh reclaims the Docker build cache before it builds. The real
  # script must be present so that wiring is exercised here, but the sandbox's
  # stub `df` reports nothing worth pruning, so it is a no-op.
  cp "$REPO_ROOT/deploy/disk-guard.sh" "$d/repo/deploy/"
  cp "$REPO_ROOT/deploy/post-deploy-check.sh" "$d/repo/deploy/"
  cp "$REPO_ROOT/backend/scripts/rls-roles.sql" "$d/repo/backend/scripts/"
  chmod +x "$d/repo/deploy/"*.sh

  # Minimal App.tsx routes & compose stub so post-deploy-check route scan works
  cat >"$d/repo/frontend/src/App.tsx" <<'APP'
<Route path="/login" element={<Login />} />
<Route path="/multimodal-switchboard" element={<MultimodalSwitchboard />} />
APP
  : >"$d/repo/docker-compose.yml"
  : >"$d/repo/deploy/docker-compose.vps.yml"

  cat >"$d/repo/scripts/check-compose-ports.sh" <<'PORTS'
#!/usr/bin/env bash
exit 0
PORTS
  chmod +x "$d/repo/scripts/check-compose-ports.sh"

  cat >"$d/bin/git" <<'GIT'
#!/usr/bin/env bash
case "${1:-}" in
  rev-parse) echo "main" ;;
  pull) exit 0 ;;
  *) exit 0 ;;
esac
GIT
  chmod +x "$d/bin/git"

  : >"$d/docker.log"
  cat >"$d/bin/docker" <<'DOCKER'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$STUB_LOG"

# Handle `docker ps ...`
if [[ "${1:-}" == "ps" ]]; then
  exit 0
fi

# Handle `docker compose ...`
# Strip `-f <file>` flags so positional subcommand is clear
args=()
seen_sub=0
while [[ $# -gt 0 ]]; do
  if [[ $seen_sub -eq 0 ]]; then
    case "$1" in
      compose) shift ;;
      -f) shift 2 ;;
      *) seen_sub=1; args+=("$1"); shift ;;
    esac
  else
    args+=("$1"); shift
  fi
done

sub="${args[0]:-}"
case "$sub" in
  version)
    echo "2.29.1"
    exit 0
    ;;
  ps)
    # `ps -q <svc>`: which containers exist, before inspecting their policy.
    # THIS CASE IS WHY THE STUB MATTERS. Without it every `ps -q` returned
    # empty, the deploy skipped every service at `[ -n "$cid" ] || continue`,
    # and tests asserting "a restart policy is repaired" PASSED because
    # nothing was ever checked. A stub that returns nothing makes dead code
    # look green.
    if [[ " ${args[*]} " == *" -q "* ]]; then
      printf 'cid-%s\n' "${args[${#args[@]}-1]}"; exit 0
    fi
    if [[ " ${args[*]} " == *" postgres "* ]]; then
      echo "flowops-postgres-1   Up 2 minutes (healthy)"
    elif [[ " ${args[*]} " == *" --services "* ]]; then
      printf 'api\nfrontend\ndriver-portal\npostgres\nredis\n'
    fi
    exit 0
    ;;
  build|up|cp)
    # up --force-recreate <svc>... is how vps-deploy repairs a container whose
    # restart policy was never applied. Record it so the test can assert the
    # repair happened rather than merely printed advice.
    printf 'UP:%s\n' "${args[*]}" >>"$STUB_LOG"
    exit 0
    ;;
  config)
    # The deploy asks compose for TWO different things and needs different
    # answers for each:
    #   config --services      -> the service list, so policies are checked for
    #                             services nobody hardcoded
    #   config --format json   -> the merged model; the ports check parses it
    # Returning nothing for --services made the derived list fall back to the
    # hardcoded one (the test passed for the wrong reason); returning early for
    # ALL config calls starved the ports check and failed an unrelated step.
    # Match precisely, fall through for everything else.
    if [[ " ${args[*]} " == *" --services "* ]]; then
      printf '%s\n' ${STUB_SERVICES:-api frontend driver-portal postgres redis cloudflared postgres-backup jaeger otel-collector prometheus}
      exit 0
    fi
    if [[ " ${args[*]} " == *"--format"*"json"* ]]; then
      echo '{"services":{}}'
      exit 0
    fi
    exit 0
    ;;
  inspect)
    # `docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' <cid>`
    printf '%s\n' "${STUB_RESTART_POLICY:-always}"
    exit 0
    ;;
  run)
    # e.g. compose run --rm --no-deps -T ... api sh -c '...'
    #
    # ONLY the migrate invocation is logged as MIGRATE_INVOKED. The credential
    # pre-flight also uses `compose run` (a throwaway postgres container to
    # prove the password over TCP), and logging that too inserted a phantom
    # "migrate" into the ordering this suite asserts — pg=7 rls1=10 mig=5.
    # The ordering assertions are about migrate, so only migrate is recorded.
    if [[ " ${args[*]} " == *" printenv "* || " ${args[*]} " == *" psql "* ]]; then
      exit 0
    fi
    if [[ " ${args[*]} " == *" postgres "* && " ${args[*]} " != *" api "* ]]; then
      # credential probe: report success unless the case asks for a stale password
      [ "${STUB_PG_AUTH:-ok}" = "ok" ] && exit 0
      echo "P1000" >&2; exit 1
    fi
    printf 'MIGRATE_INVOKED:%s\n' "${args[*]}" >>"$STUB_LOG"
    exit 0
    ;;
  exec)
    cmd_str="${args[*]}"
    if [[ "$cmd_str" == *" postgres psql "* ]]; then
      sql_arg=""
      has_f_stdin=0
      for ((i=0; i<${#args[@]}; i++)); do
        if [[ "${args[$i]}" == "-c" && $((i+1)) -lt ${#args[@]} ]]; then
          sql_arg="${args[$((i+1))]}"
        fi
        if [[ "${args[$i]}" == "-f" && $((i+1)) -lt ${#args[@]} && "${args[$((i+1))]}" == "-" ]]; then
          has_f_stdin=1
        fi
      done
      if [[ "$has_f_stdin" == "1" ]]; then
        stdin_sql="$(cat)"
        if [[ "$stdin_sql" == *"app_tenant_guard"* || "$stdin_sql" == *"GRANT SELECT"* ]]; then
          printf 'SQL_RLS_ROLES_APPLIED\n' >>"$STUB_LOG"
        fi
        if [[ "$stdin_sql" == *"ALTER ROLE flowops_app"* ]]; then
          printf 'SQL_PW_SYNC_APP\n' >>"$STUB_LOG"
        fi
        if [[ "$stdin_sql" == *"ALTER ROLE flowops_platform"* ]]; then
          printf 'SQL_PW_SYNC_PLAT\n' >>"$STUB_LOG"
        fi
        exit 0
      fi
      if [[ "$sql_arg" == *"FROM pg_roles"* ]]; then
        # Single-line construction: the previous multi-line ${VAR:-default}
        # carried a stray brace and produced a duplicate row, which made the
        # fixture disagree with any real psql output.
        if [[ -n "${STUB_PG_ROLES:-}" ]]; then
          printf '%s\n' "$STUB_PG_ROLES"
        else
          printf '%s\n' 'flowops_app|f|f|{app.rls_strict=on}' 'flowops_platform|f|f|{app.rls_strict=off}'
        fi
        exit 0
      fi
      exit 0
    fi

    if [[ "$cmd_str" == *" api printenv RBAC_STRICT"* ]]; then
      echo "${STUB_RBAC_LIVE:-true}"
      exit 0
    fi
    if [[ "$cmd_str" == *" api printenv INTEGRATIONS_ENC_KEY"* ]]; then
      echo "${STUB_ENC_LIVE:-$STUB_DEFAULT_ENC_KEY}"
      exit 0
    fi
    if [[ "$cmd_str" == *" api printenv DATABASE_URL"* ]]; then
      if [[ -f "$STUB_REPO/.env" ]]; then
        grep -E '^DATABASE_URL=' "$STUB_REPO/.env" | tail -1 | cut -d= -f2-
      fi
      exit 0
    fi
    if [[ "$cmd_str" == *" api printenv PLATFORM_DATABASE_URL"* ]]; then
      if [[ -f "$STUB_REPO/.env" ]]; then
        grep -E '^PLATFORM_DATABASE_URL=' "$STUB_REPO/.env" | tail -1 | cut -d= -f2-
      fi
      exit 0
    fi
    if [[ "$cmd_str" == *" api sh -c wget -qO- http://localhost:3000/health"* ]]; then
      echo '{"status":"ok","db":"connected"}'
      exit 0
    fi
    if [[ "$cmd_str" == *" api node /tmp/check-plan-overages.js"* ]]; then
      exit 0
    fi
    if [[ "$cmd_str" == *" api node -e "*"localhost:3000/health"* ]]; then
      # The internal probe: the only place the issues[] array survives.
      if [[ -n "${STUB_HEALTH_DIR:-}" ]] && [[ -f "$STUB_HEALTH_DIR/api-internal" ]]; then
        cat "$STUB_HEALTH_DIR/api-internal"
      else
        echo '{"status":"ok","db":"connected"}'
      fi
      exit 0
    fi
    if [[ "$cmd_str" == *" api node -e "* ]]; then
      printf '%s\n' "${STUB_API_DB_POSTURE:-APP|flowops_app|off|false|on
PLAT|flowops_platform|off|false|off}"
      exit 0
    fi
    if [[ "$cmd_str" == *" frontend sh -c "* ]]; then
      if [[ "$cmd_str" == *"/healthz"* ]]; then
        exit 0
      elif [[ "$cmd_str" == *"grep -oE"* ]]; then
        echo "/assets/index-test123.js"
        exit 0
      elif [[ "$cmd_str" == *"/assets/index-test123.js"* ]]; then
        printf 'padding:%012000d "/login" "/multimodal-switchboard"\n' 0
        exit 0
      elif [[ "$cmd_str" == *"/api/v1/health"* ]]; then
        body='{"status":"ok","db":"connected"}'
        meta='200 application/json'
        if [[ -n "${STUB_HEALTH_DIR:-}" ]]; then
          [[ -f "$STUB_HEALTH_DIR/api-health-body" ]] && body="$(cat "$STUB_HEALTH_DIR/api-health-body")"
          [[ -f "$STUB_HEALTH_DIR/api-health-meta" ]] && meta="$(cat "$STUB_HEALTH_DIR/api-health-meta")"
        fi
        printf '%s\n%s\n' "$body" "$meta"
        exit 0
      fi
    fi
    if [[ "$cmd_str" == *" driver-portal sh -c "* ]]; then
      exit 0
    fi
    exit 0
    ;;
esac
exit 0
DOCKER
  chmod +x "$d/bin/docker"

  printf '%s' "$d"
}

write_base_env() {
  local env_file="$1"
  cat >"$env_file" <<ENV
VITE_API_URL=/api/v1
POSTGRES_USER=flowops
POSTGRES_PASSWORD=super_secret_pg_pw
POSTGRES_DB=flowops
JWT_SECRET=jwt_secret_value
OWNER_SEED_EMAIL=owner@flowops.local
OWNER_SEED_PASSWORD=owner_pw
CORS_ORIGINS=https://app.flowop.work
RBAC_STRICT=true
INTEGRATIONS_ENC_KEY=${VALID_ENC_KEY}
ENV
}

section "1b. Stale Postgres credentials are caught BEFORE the image build"

# Postgres sets the role password only at initdb. On a host whose postgres-data
# predates a POSTGRES_PASSWORD change, `pg_isready` still reports healthy (it
# asks "accepting connections?", not "are these credentials valid"), so the
# deploy built three images for ~7 minutes and then failed at
# `prisma migrate deploy` with P1000. The check below proves the password over
# TCP before any building starts.

# The stub docker answers `compose run ... psql` — steer it with STUB_PG_AUTH.
d_cred="$(new_sandbox)"
write_base_env "$d_cred/repo/.env"
cat >>"$d_cred/repo/.env" <<'CRED'
PLATFORM_DATABASE_URL=
CRED
sed -i 's/^DATABASE_URL=.*//' "$d_cred/repo/.env" 2>/dev/null || true

# 1. credentials rejected -> die, and nothing gets built
cat >"$d_cred/bin/docker" <<'DOC'
#!/usr/bin/env bash
ARGS="$*"
case " $ARGS " in
  *" ps "*)            echo "flowops-postgres-1   running"; exit 0 ;;
  *" version "*)       echo "Docker Compose version v5.5.1"; exit 0 ;;
  *" psql "*)          [ "${STUB_PG_AUTH:-ok}" = "ok" ] && { echo 1; exit 0; } ; echo "P1000 auth failed" >&2; exit 1 ;;
  *" build "*)         echo BUILD >>"$STUB_LOG"; exit 0 ;;
  *" config "*)        exit 0 ;;
  *)                   exit 0 ;;
esac
DOC
chmod +x "$d_cred/bin/docker"

OUT="$(PATH="$d_cred/bin:$PATH" STUB_LOG="$d_cred/docker.log" STUB_REPO="$d_cred/repo" \
      STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$d_cred/none" STUB_PG_AUTH=cached \
      bash "$d_cred/repo/deploy/vps-deploy.sh" 2>&1)"
RC=$?
if [[ $RC -ne 0 ]] && [[ "$OUT" == *"REJECTS the credentials"* ]]; then
  ok "a password the database does not hold is refused in pre-flight"
else
  no "stale credentials not caught in pre-flight (rc=$RC)"
fi
if [[ "$OUT" == *"down -v"* ]]; then
  ok "and the destructive fix is explicitly ruled out"
else
  no "message does not warn against down -v"
fi
if ! grep -q BUILD "$d_cred/docker.log" 2>/dev/null; then
  ok "nothing was built before the credential problem was reported"
else
  no "the build ran before the credentials were checked — the 7 minutes were spent again"
fi
if [[ "$OUT" == *"ALTER ROLE"* ]]; then
  ok "the message carries the non-destructive repair"
else
  no "no repair given"
fi

# 2. credentials accepted -> no complaint
d_ok="$(new_sandbox)"
write_base_env "$d_ok/repo/.env"
OUT="$(PATH="$d_ok/bin:$PATH" STUB_LOG="$d_ok/docker.log" STUB_REPO="$d_ok/repo" \
      STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$d_ok/none" STUB_PG_AUTH=ok \
      bash "$d_ok/repo/deploy/vps-deploy.sh" 2>&1)"
RC=$?
if [[ "$OUT" == *"accepts the credentials in .env"* ]]; then
  ok "matching credentials are confirmed out loud, not assumed"
else
  no "the check does not confirm success when credentials are valid"
fi

section "1c. The credential guard can actually fire (it could not, twice)"

# Both defects below were found by reading the diff, not by the suite, which is
# why the regression tests come with the fix.
#
# BUG 1, fatal: the up-check was written `grep -c 'Up\\|running'`. grep receives
# a literal backslash-pipe, matches neither word, returns 0 -- so PG_UP was
# always 0 and the credential check NEVER RAN. A guard that cannot fire is
# indistinguishable from a guard that passes, and this is the same failure mode
# this pre-flight was written to fix.
#
# BUG 2, data-damaging: the printed repair used `tr -d '\\\\r\\\\n'`, which deletes
# the literal characters backslash, r and n. On a password containing 'n' it
# silently wrote back a CORRUPTED password -- so following the advice made the
# situation worse and produced the same P1000 with a different cause.
#
# These tests therefore do not stub `ps` with a canned "running" line. They
# feed the exact shape real `docker compose ps` emits and assert the guard runs.

d_up="$(new_sandbox)"
write_base_env "$d_up/repo/.env"
cat >"$d_up/bin/docker" <<'DOC'
#!/usr/bin/env bash
ARGS="$*"
case " $ARGS " in
  *"config --format json"*|*" config "*) echo '{"services":{}}'; exit 0 ;;
  *" ps "*)
      # VERBATIM column layout from `docker compose ps`. The previous version of
      # this stub lost a quote on the header printf and stayed at the shell's
      # continuation prompt, so `ps` produced no usable output, PG_UP read 0 and
      # the guard looked dead when it was not. A stub has to emit the real shape
      # or it tests the stub.
      printf 'NAME                IMAGE          COMMAND   SERVICE   CREATED      STATUS\n'
      printf 'flowops-postgres-1  postgres:16    ""        postgres  2 hours ago  Up 2 hours (healthy)\n'
      exit 0 ;;
  *" version "*) echo "Docker Compose version v5.5.1"; exit 0 ;;
  *" exec "*)    exit 1 ;;
  *)             exit 0 ;;
esac
DOC
chmod +x "$d_up/bin/docker"

OUT="$(PATH="$d_up/bin:$PATH" STUB_LOG="$d_up/docker.log" STUB_REPO="$d_up/repo" \
      STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$d_up/none" \
      bash "$d_up/repo/deploy/vps-deploy.sh" 2>&1)"
RC=$?
if [[ $RC -ne 0 ]] && [[ "$OUT" == *"REJECTS the credentials"* ]]; then
  ok "a running Postgres with rejected credentials is caught (guard is reachable)"
else
  no "the credential guard did not fire on real 'compose ps' output (rc=$RC) — it is dead code"
fi

# The printed repair must not carry the tr that corrupts passwords.
if [[ "$OUT" == *"tr -d"* ]] && [[ "$OUT" != *"tr -d '\\r\\n'"* ]]; then
  no "the repair still contains a backslash-escaping tr"
elif [[ "$OUT" == *"tr -d '\\\\r\\\\n'"* ]]; then
  no "the repair contains tr -d with doubled backslashes, which corrupts any password containing n or r"
else
  ok "the repair does not mangle passwords through tr escaping"
fi

# It must expand the password, not pass the literal string $PGPASS.
if [[ "$OUT" == *'WITH PASSWORD'* ]]; then
  if grep -q 'WITH PASSWORD' <<<"$OUT" && grep -q "\"ALTER ROLE" <<<"$OUT"; then
    ok "the ALTER is quoted so the shell expands \$PGPASS"
  else
    no "the ALTER is single-quoted, so the password would become the literal \$PGPASS"
  fi
fi

# And the "prove it" command must actually supply a password.
if [[ "$OUT" == *"Prove it"* ]] && [[ "$OUT" == *"PGPASSWORD="* ]]; then
  ok "the 'prove it' command supplies a password"
else
  no "the 'prove it' command omits PGPASSWORD and would always report an auth failure"
fi

section "1a. Pre-flight RBAC_STRICT advice works from every starting state"

# The pre-flight refuses to deploy unless .env has `RBAC_STRICT=true` exactly.
# Correct — non-strict production silently allows routes with no access
# decision. But on 2026-11-22 the failure sent an operator in a circle:
#
#   * .env had NO RBAC_STRICT line at all;
#   * the suggested `sed -i 's/^#*RBAC_STRICT=.*/RBAC_STRICT=true/'` matched
#     nothing, exited 0, and changed nothing;
#   * the next run failed identically, with no indication why.
#
# And a separate trap: a CRLF line ending makes `grep '^RBAC_STRICT=true$'`
# fail while the message prints `found: RBAC_STRICT=true` — true, rejected,
# unexplained. Both are covered below.

run_rbac_case() { # $1 = env body, sets OUT and RC
  local d; d="$(new_sandbox)"
  # Start from the suite's complete env, then REPLACE the RBAC_STRICT line with
  # the variant under test. Hand-rolling the file here dropped required keys and
  # the run died on OWNER_SEED_EMAIL long before reaching the RBAC check — which
  # is why the first version of these tests failed for the wrong reason.
  write_base_env "$d/repo/.env"
  sed -i '/^RBAC_STRICT=/d' "$d/repo/.env"
  [ -n "$1" ] && printf '%s\n' "$1" >>"$d/repo/.env"
  OUT="$(PATH="$d/bin:$PATH" STUB_LOG="$d/docker.log" STUB_REPO="$d/repo" \
        STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$d/none" \
        bash "$d/repo/deploy/vps-deploy.sh" 2>&1)"
  RC=$?
  CASE_DOCKER_LOG="$d/docker.log"
}

# absent entirely
run_rbac_case ''
if [[ $RC -ne 0 ]] && [[ "$OUT" == *"RBAC_STRICT must be"*"not set at all"* ]]; then
  ok "an absent RBAC_STRICT is refused and reported as absent"
else
  no "absent RBAC_STRICT not reported clearly (rc=$RC)"
fi
if [[ "$OUT" == *"grep -v '^#*RBAC_STRICT='"* ]]; then
  ok "the fix works when the line does not exist (the old sed advice did nothing)"
else
  no "advice still relies on a substitution that cannot match an absent line"
fi
if ! grep -q "compose.*up -d" "$CASE_DOCKER_LOG" 2>/dev/null; then
  ok "and nothing was started"
else
  no "containers moved despite failing pre-flight"
fi

# commented out
run_rbac_case '#RBAC_STRICT=false'
if [[ $RC -ne 0 ]] && [[ "$OUT" == *"only commented out"* ]]; then
  ok "a commented-out RBAC_STRICT is named as commented out, not 'missing'"
else
  no "commented-out RBAC_STRICT not distinguished (rc=$RC)"
fi

# set to false
run_rbac_case 'RBAC_STRICT=false'
if [[ $RC -ne 0 ]] && [[ "$OUT" == *"RBAC_STRICT=false"* ]]; then
  ok "a false RBAC_STRICT shows the value it found"
else
  no "false RBAC_STRICT not quoted back (rc=$RC)"
fi

# CRLF: the value is right, the line ending is not
d_crlf="$(new_sandbox)"
write_base_env "$d_crlf/repo/.env"
sed -i 's/^RBAC_STRICT=true.*/RBAC_STRICT=true\r/' "$d_crlf/repo/.env"
OUT="$(PATH="$d_crlf/bin:$PATH" STUB_LOG="$d_crlf/docker.log" STUB_REPO="$d_crlf/repo" \
      STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$d_crlf/none" \
      bash "$d_crlf/repo/deploy/vps-deploy.sh" 2>&1)"
RC=$?
if [[ $RC -ne 0 ]] && [[ "$OUT" == *"CRLF"* ]]; then
  ok "a CRLF line ending is named as the cause, not left as 'true but rejected'"
else
  no "CRLF .env not diagnosed (rc=$RC)"
fi

# 1d-bis. A service the deploy does not know about by name must still be
# checked. The list used to be hardcoded, so an eleventh service added to a
# compose file was silently unverified — the same shape of gap that let jaeger,
# otel-collector and prometheus go unchecked for weeks. The list is derived from
# `compose config --services` now; this proves a NEW service is included.
d_new="$(new_sandbox)"
write_base_env "$d_new/repo/.env"
OUT="$(PATH="$d_new/bin:$PATH" STUB_LOG="$d_new/docker.log" STUB_REPO="$d_new/repo" \
      STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$d_new/none" \
      STUB_RESTART_POLICY=no \
      STUB_SERVICES="api frontend brand-new-service" \
      bash "$d_new/repo/deploy/vps-deploy.sh" 2>&1)"
if [[ "$OUT" == *"brand-new-service"* ]]; then
  ok "a service absent from any hardcoded list is still checked (list is derived)"
else
  no "the deploy only checks services it knows by name — a new one would go unverified"
fi

section "1d. A restart policy that was never applied is repaired, not assumed"

# `restart:` is applied when a container is CREATED. Fixing the compose file
# therefore does not fix a container that is already running without a policy:
# the file says `always`, `docker inspect` still says `no`, and the next reboot
# kills the service. On 2026-11-23 jaeger, otel-collector and prometheus were
# running with no policy at all while every other service had one.
d_pol="$(new_sandbox)"
write_base_env "$d_pol/repo/.env"
OUT="$(PATH="$d_pol/bin:$PATH" STUB_LOG="$d_pol/docker.log" STUB_REPO="$d_pol/repo" \
      STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$d_pol/none" \
      STUB_RESTART_POLICY=no \
      bash "$d_pol/repo/deploy/vps-deploy.sh" 2>&1)"
RC=$?
if [[ "$OUT" == *"will NOT survive a reboot"* ]]; then
  ok "an unapplied restart policy is reported rather than assumed fixed"
else
  no "no warning about containers that would not survive a reboot (rc=$RC)"
fi
if grep -q 'UP:.*force-recreate' "$d_pol/docker.log" 2>/dev/null; then
  ok "and the containers are actually recreated so the policy takes effect"
else
  no "the deploy warns about the policy but never applies it — the reboot would still kill them"
fi

# The healthy case must be quiet: a check that fires when nothing is wrong is a
# check people learn to ignore.
d_ok="$(new_sandbox)"
write_base_env "$d_ok/repo/.env"
OUT="$(PATH="$d_ok/bin:$PATH" STUB_LOG="$d_ok/docker.log" STUB_REPO="$d_ok/repo" \
      STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$d_ok/none" \
      STUB_RESTART_POLICY=always \
      bash "$d_ok/repo/deploy/vps-deploy.sh" 2>&1)"
if [[ "$OUT" == *"every running container has a restart policy"* ]]; then
  ok "a healthy stack says so, and recreates nothing"
else
  no "the healthy path does not confirm the policies it checked"
fi
if ! grep -q 'UP:.*force-recreate' "$d_ok/docker.log" 2>/dev/null; then
  ok "and no containers were recreated for nothing"
else
  no "containers were force-recreated on a healthy stack — that is a needless outage"
fi

section "1. Pre-flight Phase-2 RLS split invariants (deploy/vps-deploy.sh)"

c1="$(new_sandbox)"
write_base_env "$c1/repo/.env"
printf 'DATABASE_URL=postgresql://flowops_app:apppw@postgres:5432/flowops?schema=public\n' >>"$c1/repo/.env"
out="$(PATH="$c1/bin:$PATH" STUB_LOG="$c1/docker.log" STUB_REPO="$c1/repo" STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$c1/none" bash "$c1/repo/deploy/vps-deploy.sh" 2>&1)"
rc=$?
if [[ $rc -ne 0 ]] && [[ "$out" == *"PLATFORM_DATABASE_URL is empty"* ]] && ! grep -q "compose.*up -d" "$c1/docker.log"; then
  ok "rejects flowops_app DATABASE_URL without PLATFORM_DATABASE_URL before starting containers"
else
  no "did not reject flowops_app without PLATFORM_DATABASE_URL (rc=$rc)"
fi

c2="$(new_sandbox)"
write_base_env "$c2/repo/.env"
printf 'PLATFORM_DATABASE_URL=postgresql://flowops_platform:platpw@postgres:5432/flowops?schema=public\n' >>"$c2/repo/.env"
out="$(PATH="$c2/bin:$PATH" STUB_LOG="$c2/docker.log" STUB_REPO="$c2/repo" STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$c2/none" bash "$c2/repo/deploy/vps-deploy.sh" 2>&1)"
rc=$?
if [[ $rc -ne 0 ]] && [[ "$out" == *"must use non-superuser 'flowops_app'"* ]] && ! grep -q "compose.*up -d" "$c2/docker.log"; then
  ok "rejects PLATFORM_DATABASE_URL while DATABASE_URL still defaults to superuser"
else
  no "did not reject PLATFORM_DATABASE_URL with superuser DATABASE_URL (rc=$rc)"
fi

c3="$(new_sandbox)"
write_base_env "$c3/repo/.env"
printf 'RLS_ENFORCE=true\n' >>"$c3/repo/.env"
out="$(PATH="$c3/bin:$PATH" STUB_LOG="$c3/docker.log" STUB_REPO="$c3/repo" STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$c3/none" bash "$c3/repo/deploy/vps-deploy.sh" 2>&1)"
rc=$?
if [[ $rc -ne 0 ]] && [[ "$out" == *"RLS_ENFORCE=true"* ]] && ! grep -q "compose.*up -d" "$c3/docker.log"; then
  ok "rejects RLS_ENFORCE=true when role-split URLs are missing"
else
  no "did not reject RLS_ENFORCE=true without URLs (rc=$rc)"
fi

section "1b. The deploy builds and starts ONE compose model — the production one"

# 2026-11-21: ./deploy/vps-deploy.sh built and started the stack WITHOUT
# docker-compose.otel.yml. The `up` therefore recreated `api` with
# OTEL_EXPORTER_OTLP_ENDPOINT empty (the base file defaults it to empty), the
# collector/prometheus/jaeger containers were reported as "orphans", tracing
# switched off silently — and the deploy still reported a clean port posture,
# because the port check had been pointed at the narrower file set. §1.10 failed
# 40 minutes later with an empty Jaeger, three steps from the cause.
#
# These assertions are about the SECOND argument of every compose call and the
# first argument of the port check, because that is exactly what was wrong.

c_ot="$(new_sandbox)"
write_base_env "$c_ot/repo/.env"
printf 'DATABASE_URL=postgresql://flowops_app:apppw@postgres:5432/flowops?schema=public\n' >>"$c_ot/repo/.env"
printf 'PLATFORM_DATABASE_URL=postgresql://flowops_platform:platpw@postgres:5432/flowops?schema=public\n' >>"$c_ot/repo/.env"
out="$(PATH="$c_ot/bin:$PATH" STUB_LOG="$c_ot/docker.log" STUB_REPO="$c_ot/repo" STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$c_ot/none" bash "$c_ot/repo/deploy/vps-deploy.sh" --enforce-rls --yes 2>&1)"
rc=$?

BUILD_LINE="$(grep -E '^compose .* build$' "$c_ot/docker.log" | head -1)"
UP_LINE="$(grep -E '^compose .* up -d$' "$c_ot/docker.log" | head -1)"

case "$BUILD_LINE" in
  *docker-compose.otel.yml*) ok "the image build names the observability overlay" ;;
  *) no "the build does not include docker-compose.otel.yml: ${BUILD_LINE:-<no build call>}" ;;
esac
case "$UP_LINE" in
  *docker-compose.otel.yml*) ok "the stack start names the observability overlay" ;;
  *) no "the stack start does not include docker-compose.otel.yml: ${UP_LINE:-<no up call>}" ;;
esac
case "$BUILD_LINE" in
  *deploy/docker-compose.vps.yml*) ok "the build keeps the VPS overlay too" ;;
  *) no "the build lost deploy/docker-compose.vps.yml: ${BUILD_LINE:-<no build call>}" ;;
esac

# The port check must see the same files, and be told which services are
# permitted to bind loopback — otherwise it either passes a model nobody runs
# or fails on the observability ports it was never told about.
# The port check is a script, not a docker call, so assert on the wiring that
# feeds it: the same file set the deploy builds, plus a named loopback
# exception. Without the first it validates a model nobody runs; without the
# second it fails on the observability ports it was never told about.
if grep -q 'ALLOWED_LOOPBACK_SERVICES="$OBS_SERVICES"' "$c_ot/repo/deploy/vps-deploy.sh" \
   && grep -q 'check-compose-ports.sh "${COMPOSE_FILES\[@\]}"' "$c_ot/repo/deploy/vps-deploy.sh"; then
  ok "the port check runs on the deploy's own file set, with a named loopback exception"
else
  no "the port check is not wired to the deploy's file set"
fi

# The exception must be narrow: the overlay publishes exactly three services on
# loopback, and the deploy names exactly those.
OBS_NAMES="$(printf '%s' "prometheus,jaeger,otel-collector" | tr ',' '\n')"
OBS_IN_COMPOSE="$(grep -cE '^  (prometheus|jaeger|otel-collector):' "$REPO_ROOT/docker-compose.otel.yml")"
if [[ "$OBS_IN_COMPOSE" -eq 3 ]]; then
  ok "the overlay still defines the three observable services the deploy exempts"
else
  no "the overlay defines ${OBS_IN_COMPOSE} of the 3 services the deploy exempts"
fi

section "2. --enforce-rls cutover ordering, grant refresh, .env persistence & live probe"

c4="$(new_sandbox)"
write_base_env "$c4/repo/.env"
out="$(PATH="$c4/bin:$PATH" STUB_LOG="$c4/docker.log" STUB_REPO="$c4/repo" STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$c4/none" bash "$c4/repo/deploy/vps-deploy.sh" --enforce-rls --yes 2>&1)"
rc=$?
if [[ $rc -eq 0 ]]; then
  ok "vps-deploy.sh --enforce-rls exits 0 on healthy stack"
else
  no "vps-deploy.sh --enforce-rls failed (rc=$rc): $out"
fi

line_pg_up="$(grep -n "up -d postgres redis" "$c4/docker.log" | head -1 | cut -d: -f1)"
line_rls_1="$(grep -n "SQL_RLS_ROLES_APPLIED" "$c4/docker.log" | head -1 | cut -d: -f1)"
line_mig="$(grep -n "MIGRATE_INVOKED" "$c4/docker.log" | head -1 | cut -d: -f1)"
line_rls_2="$(grep -n "SQL_RLS_ROLES_APPLIED" "$c4/docker.log" | tail -1 | cut -d: -f1)"
line_full_up="$(grep -nE "compose.* up -d$" "$c4/docker.log" | head -1 | cut -d: -f1)"
if [[ -n "$line_pg_up" && -n "$line_rls_1" && -n "$line_mig" && -n "$line_rls_2" && -n "$line_full_up" ]] \
   && [[ $line_pg_up -lt $line_rls_1 && $line_rls_1 -lt $line_mig && $line_mig -lt $line_rls_2 && $line_rls_2 -lt $line_full_up ]]; then
  ok "provisions roles BEFORE migrate, re-grants AFTER migrate, and starts api only AFTER grants"
else
  no "incorrect deploy ordering: pg=$line_pg_up rls1=$line_rls_1 mig=$line_mig rls2=$line_rls_2 full_up=$line_full_up"
fi

if grep -q '^DATABASE_URL=postgresql://flowops_app:' "$c4/repo/.env" \
   && grep -q '^PLATFORM_DATABASE_URL=postgresql://flowops_platform:' "$c4/repo/.env" \
   && grep -q '^MIGRATION_DATABASE_URL=postgresql://flowops:' "$c4/repo/.env" \
   && grep -q '^RLS_ENFORCE=true$' "$c4/repo/.env"; then
  ok "--enforce-rls persists flowops_app, flowops_platform, MIGRATION_DATABASE_URL, and RLS_ENFORCE=true into .env"
else
  no "--enforce-rls did not persist expected URLs into .env"
fi

section "3. post-deploy-check.sh --require-rls live container posture assertions"

c5="$(new_sandbox)"
write_base_env "$c5/repo/.env"
out="$(PATH="$c5/bin:$PATH" STUB_LOG="$c5/docker.log" STUB_API_DB_POSTURE=$'APP|flowops|on|true|off\nPLAT|<unset>|off|false|off' bash "$c5/repo/deploy/post-deploy-check.sh" --require-rls 2>&1)"
if [[ $? -ne 0 ]] && [[ "$out" == *"superuser=on"* ]]; then
  ok "post-deploy-check --require-rls rejects api running as superuser"
else
  no "post-deploy-check --require-rls accepted superuser"
fi

out="$(PATH="$c5/bin:$PATH" STUB_LOG="$c5/docker.log" STUB_API_DB_POSTURE=$'APP|flowops_app|off|false|off\nPLAT|flowops_platform|off|false|off' bash "$c5/repo/deploy/post-deploy-check.sh" --require-rls 2>&1)"
if [[ $? -ne 0 ]] && [[ "$out" == *"app.rls_strict=off"* ]]; then
  ok "post-deploy-check --require-rls rejects flowops_app when app.rls_strict is off"
else
  no "post-deploy-check --require-rls accepted flowops_app with strict=off"
fi

out="$(PATH="$c5/bin:$PATH" STUB_LOG="$c5/docker.log" STUB_API_DB_POSTURE=$'APP|flowops_app|off|false|on\nPLAT|<unset>|off|false|off' bash "$c5/repo/deploy/post-deploy-check.sh" --require-rls 2>&1)"
if [[ $? -ne 0 ]] && [[ "$out" == *"PLATFORM_DATABASE_URL is unset"* ]]; then
  ok "post-deploy-check --require-rls rejects missing PLATFORM_DATABASE_URL"
else
  no "post-deploy-check --require-rls accepted unset PLATFORM_DATABASE_URL"
fi

out="$(PATH="$c5/bin:$PATH" STUB_LOG="$c5/docker.log" STUB_API_DB_POSTURE=$'APP|flowops_app|off|false|on\nPLAT|flowops_platform|off|false|off' bash "$c5/repo/deploy/post-deploy-check.sh" --require-rls 2>&1)"
if [[ $? -eq 0 ]] && [[ "$out" == *"db RLS strict: app=flowops_app"* ]]; then
  ok "post-deploy-check --require-rls passes when both roles match Phase-2 strict split"
else
  no "post-deploy-check --require-rls failed on valid split: $out"
fi

section "3b. post-deploy-check.sh health diagnosis (what a failed probe is allowed to claim)"

# On 2026-11-20 the API answered 503 because the host disk was 86% full. The
# check printed "The proxy path is broken, or the route is not registered" and
# sent the operator to nginx — for a fault with nothing to do with nginx. These
# cases pin the claim: a JSON answer means the API answered, and the reason must
# come from the internal probe.
c5h="$(new_sandbox)"
write_base_env "$c5h/repo/.env"
mkdir -p "$c5h/health"


# (a) the production case: JSON 503, database unreachable
printf '%s\n' '{"statusCode":503,"message":"Internal server error","path":"/api/v1/health","timestamp":"2026-11-20T10:48:59.942Z"}' >"$c5h/health/api-health-body"
printf '%s\n' '503 application/json' >"$c5h/health/api-health-meta"
printf '%s\n' '{"status":"down","db":"unreachable","issues":["database unreachable"],"ts":"2026-11-20T10:48:59.942Z"}' >"$c5h/health/api-internal"
out="$(PATH="$c5h/bin:$PATH" STUB_LOG="$c5h/docker.log" STUB_HEALTH_DIR="$c5h/health" STUB_API_DB_POSTURE=$'APP|flowops_app|off|false|on\nPLAT|flowops_platform|off|false|off' bash "$c5h/repo/deploy/post-deploy-check.sh" --require-rls 2>&1)"
rc=$?
if [[ $rc -ne 0 ]] && [[ "$out" == *"the API is reachable and reports it cannot serve"* ]]; then
  ok "a JSON 503 is reported as the API saying it cannot serve"
else
  no "a JSON 503 was misreported: $out"
fi
if [[ "$out" == *"cannot reach the database"* ]]; then
  ok "names the real cause, taken from the internal probe"
else
  no "did not name the database as the cause: $out"
fi
if [[ "$out" == *"proxy path is broken"* ]]; then
  no "still blames the proxy for an API-answered 503"
else
  ok "does not blame the proxy for an API-answered 503"
fi

# (b) 200 + degraded (the 86%-disk case once the sentinel stopped 503-ing):
# the deploy must proceed, having said so.
printf '%s\n' '{"status":"degraded","db":"connected","ts":"2026-11-20T10:48:59.942Z"}' >"$c5h/health/api-health-body"
printf '%s\n' '200 application/json' >"$c5h/health/api-health-meta"
printf '%s\n' '{"status":"degraded","db":"connected","issues":["Disk: warning (86% used)"],"ts":"2026-11-20T10:48:59.942Z"}' >"$c5h/health/api-internal"
out="$(PATH="$c5h/bin:$PATH" STUB_LOG="$c5h/docker.log" STUB_HEALTH_DIR="$c5h/health" STUB_API_DB_POSTURE=$'APP|flowops_app|off|false|on\nPLAT|flowops_platform|off|false|off' bash "$c5h/repo/deploy/post-deploy-check.sh" --require-rls 2>&1)"
rc=$?
if [[ $rc -eq 0 ]] && [[ "$out" == *"reports degraded"* ]]; then
  ok "a serving-but-degraded API does not fail the deploy, and is reported"
else
  no "degraded-but-serving API failed the deploy (rc=$rc): $out"
fi
if [[ "$out" == *"Disk: warning (86% used)"* ]]; then
  ok "shows the pressure that made it degraded"
else
  no "did not show the reason it is degraded: $out"
fi

# (c) non-JSON at a non-200 code: now the proxy/route hypothesis is the honest one
printf '%s\n' '<html><body>502 Bad Gateway</body></html>' >"$c5h/health/api-health-body"
printf '%s\n' '502 text/html' >"$c5h/health/api-health-meta"
out="$(PATH="$c5h/bin:$PATH" STUB_LOG="$c5h/docker.log" STUB_HEALTH_DIR="$c5h/health" STUB_API_DB_POSTURE=$'APP|flowops_app|off|false|on\nPLAT|flowops_platform|off|false|off' bash "$c5h/repo/deploy/post-deploy-check.sh" --require-rls 2>&1)"
rc=$?
if [[ $rc -ne 0 ]] && [[ "$out" == *"through the frontend proxy returned HTTP 502"* ]]; then
  ok "a non-JSON 502 is reported as a proxy-level failure"
else
  no "a non-JSON 502 was misreported: $out"
fi

section "4. rls-provision.sh --check role attribute verification"

c6="$(new_sandbox)"
write_base_env "$c6/repo/.env"
out="$(PATH="$c6/bin:$PATH" STUB_LOG="$c6/docker.log" STUB_PG_ROLES=$'flowops_app|t|f|{app.rls_strict=on}\nflowops_platform|f|f|{app.rls_strict=off}' bash "$c6/repo/deploy/rls-provision.sh" --check 2>&1)"
if [[ $? -ne 0 ]] && [[ "$out" == *"Invalid flowops_app posture"* ]]; then
  ok "rls-provision --check rejects superuser flowops_app"
else
  no "rls-provision --check did not reject superuser flowops_app"
fi

out="$(PATH="$c6/bin:$PATH" STUB_LOG="$c6/docker.log" bash "$c6/repo/deploy/rls-provision.sh" --check 2>&1)"
if [[ $? -eq 0 ]] && [[ "$out" == *"PostgreSQL RLS role-split verified"* ]]; then
  ok "rls-provision --check passes on clean Phase-2 roles"
else
  no "rls-provision --check failed on clean roles: $out"
fi

# The string a real host produced. psql rendered booleans via ::text as
# "false" and the text[] as "{app.rls_strict=on}", while the assertion expected
# "f|f|" and a bare "app.rls_strict=on" — so --enforce-rls could never complete
# on real infrastructure. Captured from a live VPS run, not invented.
out="$(PATH="$c6/bin:$PATH" STUB_LOG="$c6/docker.log" \
  STUB_PG_ROLES=$'flowops_app|false|false|{app.rls_strict=on}\nflowops_platform|false|false|{app.rls_strict=off}' \
  bash "$c6/repo/deploy/rls-provision.sh" --check 2>&1)"
if [[ $? -eq 0 ]] && [[ "$out" == *"PostgreSQL RLS role-split verified"* ]]; then
  ok "rls-provision --check accepts the row format a real server actually emits"
else
  no "rls-provision --check rejected the real server's own output: $out"
fi

# and the same row with a superuser is still refused — normalising must not
# normalise away the thing the check exists to catch
out="$(PATH="$c6/bin:$PATH" STUB_LOG="$c6/docker.log" \
  STUB_PG_ROLES=$'flowops_app|true|false|{app.rls_strict=on}\nflowops_platform|f|f|{app.rls_strict=off}' \
  bash "$c6/repo/deploy/rls-provision.sh" --check 2>&1)"
if [[ $? -ne 0 ]] && [[ "$out" == *"Invalid flowops_app posture"* ]]; then
  ok "normalisation does not mask a superuser role"
else
  no "a superuser flowops_app passed the check after normalisation"
fi

section "5. Legacy superuser DATABASE_URL auto-promotion under --enforce-rls / --init-env"

c7="$(new_sandbox)"
write_base_env "$c7/repo/.env"
printf 'DATABASE_URL=postgresql://flowops:legacy_owner_pw@postgres:5432/flowops?schema=public\n' >>"$c7/repo/.env"
out="$(PATH="$c7/bin:$PATH" STUB_LOG="$c7/docker.log" STUB_REPO="$c7/repo" STUB_DEFAULT_ENC_KEY="$VALID_ENC_KEY" CLOUDFLARED_CONFIG="$c7/none" bash "$c7/repo/deploy/vps-deploy.sh" --enforce-rls --yes 2>&1)"
rc=$?
if [[ $rc -eq 0 ]] \
   && grep -q '^DATABASE_URL=postgresql://flowops_app:' "$c7/repo/.env" \
   && grep -q '^PLATFORM_DATABASE_URL=postgresql://flowops_platform:' "$c7/repo/.env" \
   && grep -q '^MIGRATION_DATABASE_URL=postgresql://flowops:legacy_owner_pw@postgres:5432/flowops?schema=public$' "$c7/repo/.env" \
   && grep -q '^RLS_ENFORCE=true$' "$c7/repo/.env"; then
  ok "--enforce-rls promotes legacy superuser DATABASE_URL to MIGRATION_DATABASE_URL and rotates to flowops_app"
else
  no "--enforce-rls did not auto-promote legacy DATABASE_URL cleanly (rc=$rc): $out"
fi

c8="$(new_sandbox)"
write_base_env "$c8/repo/.env"
printf 'DATABASE_URL=postgresql://custom_dba:otherpw@postgres:5432/flowops?schema=public\n' >>"$c8/repo/.env"
out="$(PATH="$c8/bin:$PATH" STUB_LOG="$c8/docker.log" bash "$c8/repo/deploy/rls-provision.sh" --init-env 2>&1)"
if [[ $? -ne 0 ]] && [[ "$out" == *"unexpected role 'custom_dba'"* ]]; then
  ok "rls-provision --init-env fails closed when DATABASE_URL belongs to an unexpected custom role"
else
  no "rls-provision --init-env did not reject unexpected custom role: $out"
fi

section "6. rls-provision --init-env promotes a legacy superuser DATABASE_URL on its own"

# `--enforce-rls` (section 5) is the path the deploy script drives, but the
# documented operator command is `./deploy/rls-provision.sh --init-env`. An
# earlier build promoted the legacy URL only via the deploy wrapper, so an
# operator following the runbook got a hard failure on the flowops_app check
# with the superuser URL left in place. Pin the promotion to --init-env itself.

c9="$(new_sandbox)"
write_base_env "$c9/repo/.env"
printf 'DATABASE_URL=postgresql://flowops:legacy_owner_pw@postgres:5432/flowops?schema=public\n' >>"$c9/repo/.env"
out="$(PATH="$c9/bin:$PATH" STUB_LOG="$c9/docker.log" bash "$c9/repo/deploy/rls-provision.sh" --init-env 2>&1)"
rc=$?
if [[ $rc -eq 0 ]] \
   && grep -q '^DATABASE_URL=postgresql://flowops_app:' "$c9/repo/.env" \
   && grep -q '^PLATFORM_DATABASE_URL=postgresql://flowops_platform:' "$c9/repo/.env" \
   && grep -q '^MIGRATION_DATABASE_URL=postgresql://flowops:legacy_owner_pw@postgres:5432/flowops?schema=public$' "$c9/repo/.env" \
   && grep -q '^RLS_ENFORCE=true$' "$c9/repo/.env"; then
  ok "--init-env alone promotes legacy superuser DATABASE_URL and writes the Phase-2 URLs"
else
  no "--init-env did not promote a legacy superuser DATABASE_URL (rc=$rc): $out"
fi

# The promoted MIGRATION_DATABASE_URL must keep the ORIGINAL password: it is the
# only credential that can still run DDL once DATABASE_URL has been rotated to
# the non-superuser app role. Losing it means migrations can never run again.
c10="$(new_sandbox)"
write_base_env "$c10/repo/.env"
printf 'DATABASE_URL=postgresql://flowops:legacy_owner_pw@postgres:5432/flowops?schema=public\n' >>"$c10/repo/.env"
PATH="$c10/bin:$PATH" STUB_LOG="$c10/docker.log" bash "$c10/repo/deploy/rls-provision.sh" --init-env >/dev/null 2>&1 || true
if PATH="$c10/bin:$PATH" STUB_LOG="$c10/docker.log" bash "$c10/repo/deploy/rls-provision.sh" --check >/dev/null 2>&1; then
  ok "a promoted .env passes --check on the second run (idempotent re-provision)"
else
  no "promoted .env failed --check on re-run — provisioning is not idempotent"
fi

echo ""
echo "Results: $PASSED passed, $FAILED failed"
[[ $FAILED -eq 0 ]]
