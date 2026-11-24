#!/usr/bin/env bash
#
# FlowOps — behaviour tests for deploy/staging-rehearsal.sh.
#
# The driver's whole value is its behaviour when something goes wrong: it must
# stop, say where it stopped, and never print SKIPPED as PASS. None of that can
# be verified by reading it, so every case below runs the real script against
# stub binaries in a throwaway copy of the tree.
#
# What is asserted:
#   - order: the steps run in the sequence the runbook defines
#   - fail-fast: a failing step stops the run, and the remainder is reported as
#     NOT RUN rather than omitted or counted as passed
#   - skip ≠ pass: unrun steps are SKIPPED with a reason, and --require-all turns
#     that into a non-zero exit
#   - preflight: a host missing several things is told all of them at once, and
#     nothing is executed
#   - ranges: --from/--to select exactly the requested steps, including 1.10
#     (the dotted id that a naive numeric comparison silently misorders)
#
# No Docker daemon, no Postgres, no network.
#
# Run: ./deploy/staging-rehearsal.test.sh   (wired into CI Tooling Guards)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMPROOT="$(mktemp -d)"
CURRENT_SECTION=""
# A failing assertion has to be readable where the failure is reported. Opening
# a private-repo Actions log to find out which of 160 assertions failed is a
# billed round trip, and the log expires; an annotation survives on the check
# run, and a suite that dies mid-file (set -u, a stray expansion) reports the
# section it died in instead of an exit code.
cleanup() {
  local rc=$?
  rm -rf "$TMPROOT"
  if [ "$rc" -ne 0 ]; then
    printf '::error title=staging rehearsal suite::aborted in section "%s" (rc=%s, %s passed, %s failed)\n' \
      "${CURRENT_SECTION:-<none>}" "$rc" "$PASSED" "$FAILED"
  fi
}
trap cleanup EXIT

PASSED=0
FAILED=0
ok()   { echo "  PASS  $1"; PASSED=$((PASSED + 1)); }
no()   {
  echo "  FAIL  $1"
  printf '::error title=staging rehearsal::%s\n' "${1//%/%%}"
  FAILED=$((FAILED + 1))
}
section() { CURRENT_SECTION="$1"; echo ""; echo "$1"; }

assert_contains() { # haystack needle label
  case "$1" in *"$2"*) ok "$3" ;; *) no "$3 (missing: '$2')" ;; esac
}
assert_not_contains() {
  case "$1" in *"$2"*) no "$3 (unexpected: '$2')" ;; *) ok "$3" ;; esac
}
assert_row() { # haystack step pattern label
  if printf '%s\n' "$1" | grep -qE "^ *$2 +.*$3"; then ok "$4"; else no "$4 (no '$3' row for step $2)"; fi
}
# The §1.7 upload is `backup-to-r2.sh` with no arguments; the preflight's write
# probe is `backup-to-r2.sh --check`. Asserting the *upload* did not run has to
# distinguish them, or the probe makes this assertion pass for the wrong reason
# (or fail for one).
assert_no_backup_upload() { # calls label
  if printf '%s\n' "$1" | grep -qE '^backup-to-r2[[:space:]]*$'; then
    no "$2 (an upload was attempted)"
  else
    ok "$2"
  fi
}

assert_eq() { # actual expected label
  if [ "$1" = "$2" ]; then ok "$3"; else no "$3 (expected '$2', got '$1')"; fi
}

# ── sandbox ──────────────────────────────────────────────────────────────────
# $1 = mode: "valid" | "bad-env"
new_sandbox() {
  local d mode="${1:-valid}"
  d="$(mktemp -d "$TMPROOT/case.XXXXXX")"
  mkdir -p "$d/repo/deploy" "$d/repo/backend/prisma/migrations" "$d/repo/frontend/node_modules" "$d/bin"

  cp "$REPO_ROOT/deploy/staging-rehearsal.sh" "$d/repo/deploy/"
  chmod +x "$d/repo/deploy/staging-rehearsal.sh"
  # The browser smoke suite lives beside the driver and is mounted into the
  # Playwright container; §1.6 must refuse to run without it.
  mkdir -p "$d/repo/deploy/live-smoke"
  cp "$REPO_ROOT/deploy/live-smoke/"*.ts "$d/repo/deploy/live-smoke/"

  # A lockfile with a version that exists nowhere else: if the driver hardcoded
  # (or guessed) a Playwright version, the assertion below would fail.
  cat >"$d/repo/frontend/package-lock.json" <<'LOCK'
{
  "packages": {
    "node_modules/@playwright/test": {
      "version": "9.9.9-locked",
      "dev": true
    }
  }
}
LOCK

  # Two migrations on disk; the stub postgres will report two applied.
  mkdir -p "$d/repo/backend/prisma/migrations/20260101000000_a" "$d/repo/backend/prisma/migrations/20260102000000_b"
  : >"$d/repo/docker-compose.yml"
  : >"$d/repo/deploy/docker-compose.vps.yml"

  # Sibling scripts the driver orchestrates. Each records its invocation so the
  # test can assert order; failure is armed by touching a file.
  local s
  for s in rls-provision vps-deploy post-deploy-check backup-to-r2 restore-verify; do
    cat >"$d/repo/deploy/$s.sh" <<STUB
#!/usr/bin/env bash
echo "$s \$*" >>"\$CALLS"
# The §1.7 destination check is not the §1.7 upload. Arm them separately so a
# test can prove preflight blocks on an unusable bucket without pretending the
# backup step itself ran.
if [ "$s" = "backup-to-r2" ] && [ "\${1:-}" = "--check" ]; then
  if [ -f "$d/fail-backup-check" ]; then
    echo "[stub] ERROR: bucket 'flowops-backups' is not in this account"
    echo "[stub]   CAUSE: bucket 'flowops-backups' does not exist in this R2 account"
    echo "[stub]   FIX:   Create bucket 'flowops-backups', or set R2_BACKUP_BUCKET"
    exit 2
  fi
  exit 0
fi
[ -f "$d/fail-$s" ] && { echo "stub $s failing" >&2; exit 1; }
if [ "$s" = "rls-provision" ] && [ "\${1:-}" = "--init-env" ]; then
  grep -q '^DATABASE_URL=.*flowops_app' "$d/repo/.env" 2>/dev/null || \
    echo "DATABASE_URL=postgresql://flowops_app:generated@postgres:5432/flowops?schema=public" >>"$d/repo/.env"
  grep -q '^PLATFORM_DATABASE_URL=.*flowops_platform' "$d/repo/.env" 2>/dev/null || \
    echo "PLATFORM_DATABASE_URL=postgresql://flowops_platform:generated@postgres:5432/flowops?schema=public" >>"$d/repo/.env"
  grep -q '^MIGRATION_DATABASE_URL=.*' "$d/repo/.env" 2>/dev/null || \
    echo "MIGRATION_DATABASE_URL=postgresql://flowops:generated@postgres:5432/flowops?schema=public" >>"$d/repo/.env"
fi
exit 0
STUB
    chmod +x "$d/repo/deploy/$s.sh"
  done

  # .env — "valid" is an already-provisioned host; "fresh" is what
  # .env.production.example actually produces (no DATABASE_URL at all, blank
  # platform/migration URLs, RLS_ENFORCE=false). The fresh case is the one that
  # matters: a driver that rejects it cannot run on a new host.
  if [ "$mode" = "fresh" ]; then
    cat >"$d/repo/.env" <<'ENV'
POSTGRES_USER=flowops
POSTGRES_PASSWORD=Sup3r-secret-value
POSTGRES_DB=flowops
PLATFORM_DATABASE_URL=
MIGRATION_DATABASE_URL=
RLS_ENFORCE=false
RBAC_STRICT=true
INTEGRATIONS_ENC_KEY=Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=
CLOUDFLARE_ACCOUNT_ID=acct123
CLOUDFLARE_R2_ACCESS_KEY_ID=ak
CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk
CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills
R2_BACKUP_BUCKET=flowops-backups
ENV
  elif [ "$mode" = "placeholder-key" ]; then
    sed -e 's/^INTEGRATIONS_ENC_KEY=.*/INTEGRATIONS_ENC_KEY=CHANGE_ME_RUN_openssl_rand_base64_32/' <<'ENV' >"$d/repo/.env"
DATABASE_URL=postgresql://flowops_app:pw@postgres:5432/flowops?schema=public
PLATFORM_DATABASE_URL=postgresql://flowops_platform:pw@postgres:5432/flowops?schema=public
MIGRATION_DATABASE_URL=postgresql://flowops:pw@postgres:5432/flowops?schema=public
POSTGRES_USER=flowops
POSTGRES_PASSWORD=Sup3r-secret-value
RBAC_STRICT=true
RLS_ENFORCE=true
INTEGRATIONS_ENC_KEY=Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=
CLOUDFLARE_ACCOUNT_ID=acct123
CLOUDFLARE_R2_ACCESS_KEY_ID=ak
CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk
CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills
R2_BACKUP_BUCKET=flowops-backups
APP_URL=https://staging.example.test
ENV
  elif [ "$mode" = "rclone-only" ]; then
    cat >"$d/repo/.env" <<'ENV'
POSTGRES_USER=flowops
POSTGRES_PASSWORD=Sup3r-secret-value
DATABASE_URL=postgresql://flowops_app:pw@postgres:5432/flowops?schema=public
PLATFORM_DATABASE_URL=postgresql://flowops_platform:pw@postgres:5432/flowops?schema=public
MIGRATION_DATABASE_URL=postgresql://flowops:pw@postgres:5432/flowops?schema=public
RBAC_STRICT=true
RLS_ENFORCE=true
INTEGRATIONS_ENC_KEY=Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=
R2_TRANSPORT=rclone
APP_URL=https://staging.example.test
ENV
  elif [ "$mode" = "r2-example" ] || [ "$mode" = "r2-no-account" ]; then
    {
      cat <<'ENV'
POSTGRES_USER=flowops
POSTGRES_PASSWORD=Sup3r-secret-value
DATABASE_URL=postgresql://flowops_app:pw@postgres:5432/flowops?schema=public
PLATFORM_DATABASE_URL=postgresql://flowops_platform:pw@postgres:5432/flowops?schema=public
MIGRATION_DATABASE_URL=postgresql://flowops:pw@postgres:5432/flowops?schema=public
RBAC_STRICT=true
RLS_ENFORCE=true
INTEGRATIONS_ENC_KEY=Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE=
ENV
      [ "$mode" = "r2-example" ] && echo "CLOUDFLARE_ACCOUNT_ID=acct123"
      cat <<'ENV'
CLOUDFLARE_R2_ACCESS_KEY_ID=ak
CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk
CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills
APP_URL=https://staging.example.test
ENV
    } >"$d/repo/.env"
  elif [ "$mode" = "bad-env" ]; then
    cat >"$d/repo/.env" <<'ENV'
DATABASE_URL=postgresql://postgres:secret@postgres:5432/flowops?schema=public
PLATFORM_DATABASE_URL=postgresql://wrong_role:pw@postgres:5432/flowops?schema=public
RBAC_STRICT=false
RLS_ENFORCE=true
INTEGRATIONS_ENC_KEY=short
MIGRATION_DATABASE_URL=postgresql://flowops:secret@postgres:5432/flowops?schema=public
ENV
  else
    cat >"$d/repo/.env" <<'ENV'
POSTGRES_USER=flowops
POSTGRES_PASSWORD=Sup3r-secret-value
DATABASE_URL=postgresql://flowops_app:pw@postgres:5432/flowops?schema=public
PLATFORM_DATABASE_URL=postgresql://flowops_platform:pw@postgres:5432/flowops?schema=public
MIGRATION_DATABASE_URL=postgresql://flowops:pw@postgres:5432/flowops?schema=public
RBAC_STRICT=true
RLS_ENFORCE=true
INTEGRATIONS_ENC_KEY=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
CLOUDFLARE_ACCOUNT_ID=acct123
CLOUDFLARE_R2_ACCESS_KEY_ID=ak
CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk
CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills
R2_BACKUP_BUCKET=flowops-backups
APP_URL=https://staging.example.test
ENV
  fi

  # docker: logs every call; answers the migration-count query; reports memory.
  cat >"$d/bin/docker" <<STUB
#!/usr/bin/env bash
echo "docker \$*" >>"\$CALLS"
case "\$*" in
  "compose version"*) exit 0 ;;
esac
case "\$*" in
  *printenv*OTEL_EXPORTER_OTLP_ENDPOINT*)
    [ -f "$d/otel-endpoint-unset" ] || printf 'http://otel-collector:4318\n'
    exit 0 ;;
  *pg_isready*) exit 0 ;;
  *_prisma_migrations*) printf '2\n'; exit 0 ;;
  *metrics*) printf '# HELP flowops_up\nflowops_up 1\n'; exit 0 ;;
  *logs*api*)
    # Models pino-http with SILENT_PATHS: a product request is logged, a health
    # probe is not. A stub that logged everything would let a correlation check
    # pass while pointed at /api/v1/health — which is the bug this suite catches.
    #
    # The id it logs is the one the drill actually SENT, taken from the curl stub
    # below. That is what the API does (genReqId honours an inbound x-request-id),
    # and it is what makes the propagation assertion meaningful instead of a
    # comparison between two strings the stub made up independently.
    [ -f "$d/logs-silent" ] && exit 0
    # $d/log-lag: N empty answers, then the line — Docker's log driver writes
    # asynchronously, and a cold container trails the response by a moment.
    if [ -f "$d/log-lag" ]; then
      lag="\$(cat "$d/log-lag" 2>/dev/null || true)"
      if [ "\${lag:-0}" -gt 0 ]; then
        printf '%s' "\$((lag - 1))" >"$d/log-lag"
        exit 0
      fi
    fi
    # The real shape: pino-http's serializers produce {"req":{"id":…}}, not a
    # top-level reqId. A stub with the wrong shape let the drill's evidence
    # function "prove" the request logger was absent on a stack that had it.
    if [ -f "$d/logs-other-ids" ]; then
      printf '{"req":{"id":"someone-else","method":"GET","url":"/api/v1/public/tools/rates"},"res":{"statusCode":200}}\n'
      exit 0
    fi
    if [ -f "$d/logs-other-url" ]; then
      printf '{"req":{"id":"someone-else","method":"GET","url":"/api/v1/waybills"},"res":{"statusCode":200}}\n'
      exit 0
    fi
    rid="\$(cat "$d/last-rid" 2>/dev/null || true)"
    [ -n "\$rid" ] || rid='rid-rates'
    [ -f "$d/id-rewritten" ] && rid='rid-rewritten'
    # The boot line is independent of the request lines: a process that decided
    # not to trace still logs that decision, once, at startup.
    [ -f "$d/tracing-off" ] && [ ! -f "$d/no-boot-line" ] \
      && printf '{"level":30,"time":1763722345,"pid":1,"msg":"Tracing off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)","context":"Bootstrap"}\n'
    if [ -f "$d/no-trace-id" ]; then
      printf '{"req":{"id":"%s","method":"GET","url":"/api/v1/public/tools/rates"},"res":{"statusCode":200}}\n' "\$rid"
    else
      # trace_id is snake_case: buildLoggerParams' mixin is traceContextFields().
      # It carries the id the drill SENT when a traceparent arrived — that is
      # what propagation means. $d/log-own-trace models an API that mints its
      # own id instead.
      tid="\$(cat "$d/last-trace" 2>/dev/null || true)"
      [ -n "\$tid" ] || tid='4bf92f3577b34da6a3ce929d0e0e4736'
      [ -f "$d/log-own-trace" ] && tid='4bf92f3577b34da6a3ce929d0e0e4736'
      printf '{"req":{"id":"%s","method":"GET","url":"/api/v1/public/tools/rates"},"res":{"statusCode":200},"trace_id":"%s","span_id":"00f067aa0ba902b7"}\n' "\$rid" "\$tid"
    fi
    exit 0 ;;
  *printenv*LOG_LEVEL*)
    printf 'info\n'; exit 0 ;;
  *" ps"*)
    # docker compose ps: the whole project. Without --all compose shows only
    # running containers, so an exited one disappears — which is precisely how
    # "the container died at startup" gets reported as "nothing is running".
    show_all=false
    case "\$*" in *--all*) show_all=true ;; esac
    printf 'NAME                    SERVICE          STATUS\n'
    printf 'flowops-api-1           api              running\n'
    if [ -f "$d/ps-prom-exited" ]; then
      [ "\$show_all" = true ] && printf 'flowops-prometheus      prometheus       Exited (1) 4 minutes ago\n'
    else
      printf 'flowops-prometheus      prometheus       running\n'
    fi
    printf 'flowops-jaeger          jaeger           running\n'
    printf 'flowops-otel-collector  otel-collector   running\n'
    exit 0 ;;
esac
case "\$1" in
  stats) [ -f "$d/no-stats" ] || printf '128MiB / 1GiB\n'; exit 0 ;;
  run) [ -f "$d/fail-docker-run" ] && { echo "stub browser smoke failing" >&2; exit 1; }; exit 0 ;;
esac
exit 0
STUB

  # curl: health endpoints answer; -si prints a request id header for
  # correlation, -w prints a status code. The status is steerable because the
  # soak treats 2xx as healthy and everything else as a failure — a stub that
  # always prints headers would never exercise that branch.
  #   $d/health-code  e.g. 503 for a down stack, 000 for an unreachable one
  cat >"$d/bin/curl" <<STUB
#!/usr/bin/env bash
echo "curl \$*" >>"\$CALLS"
# Remember an inbound correlation id: the API echoes it back and logs it, which
# is the whole reason a client-chosen id is useful.
for a in "\$@"; do
  case "\$a" in
    x-request-id:*) printf '%s' "\${a#x-request-id: }" >"$d/last-rid" ;;
    # W3C traceparent: 00-<32 hex trace>-<16 hex span>-01
    traceparent:*) printf '%s' "\${a#traceparent: 00-}" | cut -d- -f1 >"$d/last-trace" ;;
  esac
done
case "\$*" in
  # Prometheus and Jaeger, steerable because the step now tells "not running"
  # apart from "running and failing" — two different operator actions.
  */-/healthy*)
    if [ -f "$d/prom-down" ]; then
      echo "curl: (7) Failed to connect to prom.test port 9090" >&2; exit 7
    fi
    printf 'Prometheus is Healthy.\n'; exit 0 ;;
  # Two queries reach this group now: the target's value, and the age of that
  # value (time() - timestamp(up)). A single canned up=1 answer cannot tell a
  # live scrape from a 19-hour-old last-known state — which is exactly the
  # failure the age check exists to catch — so the age query is steerable on
  # its own, and this branch must match it BEFORE the generic one below.
  *api/v1/query*timestamp*)
    if [ -f "$d/prom-no-age" ]; then printf '{"data":{"result":[]}}'
    elif [ -f "$d/prom-nan-age" ]; then printf '{"data":{"result":[{"value":[1700000000,"NaN"]}]}}'
    elif [ -f "$d/prom-stale" ]; then printf '{"data":{"result":[{"value":[1700000000,"69556.2"]}]}}'
    else printf '{"data":{"result":[{"value":[1700000000,"12.4"]}]}}'; fi
    exit 0 ;;
  *api/v1/query*)
    if [ -f "$d/prom-not-up" ]; then printf '{"data":{"result":[{"value":[1,"0"]}]}}'
    else printf '{"data":{"result":[{"value":[1,"1"]}]}}'; fi
    exit 0 ;;
  # otel-collector health endpoint (13133), newly probed by §1.10. Steerable
  # so the three states are distinguishable: answering, wedged (port open, no
  # response) and absent. Without these the new check would be untested — the
  # stub would take the catch-all and the branch could be dead code forever.
  *:13133*)
    if [ -f "$d/otel-wedged" ]; then
      echo "curl: (52) Empty reply from server" >&2; exit 52
    fi
    printf 'Server available\n'; exit 0 ;;

  *api/v1/rules*)
    if [ -f "$d/no-rules" ]; then printf '{"data":{"groups":[]}}'
    else printf '{"data":{"groups":[{"rules":[{"name":"FlowOpsApiNotScraped"}]}]}}'; fi
    exit 0 ;;
  # GET /api/traces/<id>. Steerable: $d/trace-missing never delivers, and
  # $d/trace-countdown models export lag — N "not yet" answers, then the trace.
  */api/traces/*)
    if [ -f "$d/trace-missing" ]; then printf '{"data":null}'; exit 0; fi
    if [ -f "$d/trace-minted" ]; then printf '{"data":null}'; exit 0; fi
    # Jaeger can only answer for a trace the API was actually told about. This
    # is what makes the assertion meaningful: the drill must SEND the id it
    # later queries, not invent one and ask anyway.
    url=''
    for a in "\$@"; do case "\$a" in *api/traces/*) url="\$a" ;; esac; done
    want="\${url##*/api/traces/}"
    have="\$(cat "$d/last-trace" 2>/dev/null || true)"
    if [ -z "\$have" ] || [ "\$want" != "\$have" ]; then printf '{"data":null}'; exit 0; fi
    if [ -f "$d/trace-countdown" ]; then
      n="\$(cat "$d/trace-countdown")"
      if [ "\$n" -gt 0 ]; then
        printf '%s' "\$((n - 1))" >"$d/trace-countdown"
        printf '{"data":null}'; exit 0
      fi
    fi
    printf '{"data":[{"traceID":"x","spans":[{"spanID":"a"},{"spanID":"b"}]}]}'
    exit 0 ;;
  # The time-bounded query: flowops-api traces, each with the startTime Jaeger
  # really returns. $d/trace-stale models the thing that fooled a host run — a
  # trace store that holds only OLD traces, which the query will happily return
  # because `start=` is a request, not a guarantee.
  */api/traces\?*)
    since="\$(printf '%s' "\$*" | grep -o 'start=[0-9]*' | head -1 | cut -d= -f2)"
    [ -n "\$since" ] || since=0
    if [ -f "$d/jaeger-empty" ] || [ -f "$d/trace-missing" ] || [ -f "$d/trace-stale" ]; then
      # Enough trace-shaped JSON that a "count the traceIDs" check would pass;
      # their startTime is an hour before the request.
      old="\$(( since / 1000000 - 3600 ))"
      printf '{"data":[{"traceID":"old1","startTime":%s},{"traceID":"old2","startTime":%s}]}' "\$((old * 1000000))" "\$(((old + 1) * 1000000))"
      exit 0
    fi
    now="\$(date +%s)"
    printf '{"data":[{"traceID":"abc","startTime":%s},{"traceID":"def","startTime":%s}]}' "\$((now * 1000000))" "\$((now * 1000000))"
    exit 0 ;;
  *api/services*)
    if [ -f "$d/jaeger-down" ]; then
      echo "curl: (7) Failed to connect to jaeger.test port 16686" >&2; exit 7
    fi
    if [ -f "$d/jaeger-empty" ]; then printf '{"data":["jaeger-query"]}'
    else printf '{"data":["flowops-api","jaeger-query"]}'; fi
    exit 0 ;;
  *'%{http_code}'*)
    case "\$*" in
      *health*) if [ -f "$d/health-code" ]; then cat "$d/health-code"; else printf '200'; fi ;;
      *) printf '200' ;;
    esac
    exit 0 ;;
esac
for a in "\$@"; do
  case "\$a" in
    *public/tools/rates*)
      if [ -f "$d/id-rewritten" ]; then printf 'x-request-id: rid-rewritten\r\n'; exit 0; fi
      if [ -f "$d/last-rid" ]; then printf 'x-request-id: %s\r\n' "\$(cat "$d/last-rid")"; exit 0; fi
      printf 'x-request-id: rid-rates\r\n'; exit 0 ;;
    *healthz*|*health*) printf 'x-request-id: rid-health\r\n'; exit 0 ;;
  esac
done
exit 0
STUB

  # ss: what is actually listening. Loopback by default, because that is what
  # the overlay is supposed to publish; $d/ss-exposed models a regression that
  # rebinds Prometheus to 0.0.0.0, and $d/ss-none a host where nothing came up.
  cat >"$d/bin/ss" <<STUB
#!/usr/bin/env bash
echo "ss \$*" >>"\$CALLS"
[ -f "$d/ss-none" ] && exit 0
if [ -f "$d/ss-exposed" ]; then
  printf 'LISTEN 0 4096 0.0.0.0:9090 0.0.0.0:*\n'
  printf 'LISTEN 0 4096 127.0.0.1:16686 0.0.0.0:*\n'
  printf 'LISTEN 0 4096 127.0.0.1:4318 0.0.0.0:*\n'
  exit 0
fi
printf 'LISTEN 0 4096 127.0.0.1:9090 0.0.0.0:*\n'
printf 'LISTEN 0 4096 127.0.0.1:16686 0.0.0.0:*\n'
printf 'LISTEN 0 4096 127.0.0.1:4318 0.0.0.0:*\n'
STUB
  chmod +x "$d/bin/ss"

  # npx: the live Playwright suite.
  cat >"$d/bin/npx" <<STUB
#!/usr/bin/env bash
echo "npx \$*" >>"\$CALLS"
[ -f "$d/fail-npx" ] && exit 1
exit 0
STUB

  if [ "$mode" = "rclone-only" ]; then
    cat >"$d/bin/rclone" <<STUB
#!/usr/bin/env bash
[ "\$1" = "listremotes" ] && echo "r2:"
exit 0
STUB
    chmod +x "$d/bin/rclone"
  fi
  chmod +x "$d/bin/docker" "$d/bin/curl" "$d/bin/npx"
  echo "$d"
}

run_driver() { # $1 = sandbox dir, rest = args. Sets OUT and RC.
  local d="$1"; shift
  # REHEARSAL_TRACE_WAIT is the driver's export-lag budget; the suite keeps it
  # small so a "never arrives" case costs seconds, not the 30s a host gets.
  OUT="$(cd "$d/repo" && CALLS="$d/calls" PATH="$d/bin:$PATH" REHEARSAL_SOAK_INTERVAL=1 \
    REHEARSAL_TRACE_WAIT="${REHEARSAL_TRACE_WAIT:-2}" \
    ./deploy/staging-rehearsal.sh "$@" 2>&1)"
  RC=$?
  CALLS="$(cat "$d/calls" 2>/dev/null || true)"
}

# ── 1. dry run executes nothing ──────────────────────────────────────────────
section "dry run"
D="$(new_sandbox)"
run_driver "$D" --dry-run
assert_eq "$RC" "0" "dry run exits 0"
assert_eq "$CALLS" "" "dry run executed nothing"
assert_contains "$OUT" "1.1" "plan lists step 1.1"
assert_contains "$OUT" "1.10" "plan lists step 1.10"
assert_contains "$OUT" "Observability live" "plan lists observability"
assert_not_contains "$OUT" "docker compose" "plan does not execute compose"

# ── 2. happy path: order, and everything after deploy verified ───────────────
section "happy path (1.0–1.8)"
D="$(new_sandbox)"
run_driver "$D" --yes --to 1.8
assert_eq "$RC" "0" "rehearsal exits 0"
# THE OVERLAY BELONGS IN THIS ASSERTION. It used to expect the narrower file set,
# which is how the driver came to run §1.0 against a compose model that omitted
# docker-compose.otel.yml — reporting the observability containers as orphans and
# then, at §1.10, finding no traces and blaming the deploy. The test encoded the
# bug and passed. Assert the model that actually runs.
assert_contains "$CALLS" "docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml up -d postgres redis" "step 1.0 brings infra up on the DEPLOYED compose model"
assert_contains "$CALLS" "rls-provision --init-env" "step 1.1 provisions roles"
assert_contains "$CALLS" "run --rm --no-deps -T -e MIGRATE_URL=" "step 1.2 migrates as the DDL role"
assert_contains "$CALLS" "rls-provision --grant-only" "step 1.3 re-grants"
assert_contains "$CALLS" "rls-provision --check" "step 1.4 asserts posture from pg_roles"
assert_contains "$CALLS" "vps-deploy --enforce-rls --yes" "step 1.5 deploys"
assert_contains "$CALLS" "post-deploy-check --require-rls" "step 1.5 verifies the served bundle and live posture"
assert_contains "$CALLS" "backup-to-r2" "step 1.7 backs up off-box"
assert_contains "$CALLS" "restore-verify --latest-local" "step 1.8 rehearses a restore"
assert_contains "$OUT" "2/2 migrations applied, no drift" "step 1.2 proves the applied count"

# order: rls-provision --check must come before the deploy
POS_CHECK="$(printf '%s\n' "$CALLS" | grep -n "rls-provision --check" | head -1 | cut -d: -f1)"
POS_DEPLOY="$(printf '%s\n' "$CALLS" | grep -n "vps-deploy" | head -1 | cut -d: -f1)"
if [ -n "$POS_CHECK" ] && [ -n "$POS_DEPLOY" ] && [ "$POS_CHECK" -lt "$POS_DEPLOY" ]; then
  ok "posture check runs before the deploy (runbook §1.4 ordering defect corrected)"
else
  no "posture check did not run before the deploy (check=$POS_CHECK deploy=$POS_DEPLOY)"
fi

# order: post-deploy-check must come AFTER vps-deploy — it needs the stack
POS_PDC="$(printf '%s\n' "$CALLS" | grep -n "post-deploy-check" | head -1 | cut -d: -f1)"
if [ -n "$POS_PDC" ] && [ -n "$POS_DEPLOY" ] && [ "$POS_DEPLOY" -lt "$POS_PDC" ]; then
  ok "bundle verification runs after the deploy, not before it"
else
  no "post-deploy-check ran before vps-deploy (deploy=$POS_DEPLOY pdc=$POS_PDC)"
fi

# ── 3. fail-fast, and the remainder is reported as NOT RUN ───────────────────
section "fail-fast"
D="$(new_sandbox)"
: >"$D/fail-vps-deploy"
run_driver "$D" --yes --to 1.8
assert_eq "$RC" "1" "a failed deploy exits 1"
assert_contains "$CALLS" "vps-deploy" "the failing step ran"
assert_not_contains "$CALLS" "post-deploy-check" "no verification after the failure"
assert_no_backup_upload "$CALLS" "no backup after the failure"
assert_not_contains "$CALLS" "restore-verify" "no restore after the failure"
assert_contains "$OUT" "stopped at 1.5" "summary names where it stopped"
assert_contains "$OUT" "NOT RUN" "unexecuted steps are reported, not omitted"
assert_contains "$OUT" "Nothing after it was exercised" "summary states the consequence"

# ── 4. skip is never a pass ─────────────────────────────────────────────────
section "skipped steps are unproven, not passed"
D="$(new_sandbox)"
run_driver "$D" --yes
assert_eq "$RC" "0" "lenient run with skips exits 0"
assert_row "$OUT" "1\.9" "SKIPPED" "soak is recorded as SKIPPED, not passed"
assert_contains "$OUT" "unproven" "skip carries a reason"
assert_contains "$OUT" "Not proven by this run" "summary lists what was not proven"
assert_contains "$OUT" "- 1.9 Soak" "soak is named in the not-proven list"
assert_row "$OUT" "1\.10" "SKIPPED" "observability is recorded as SKIPPED"

D="$(new_sandbox)"
run_driver "$D" --yes --require-all
assert_eq "$RC" "2" "--require-all turns a skip into a go-live failure"
assert_contains "$OUT" "This is not a go-live pass" "the incomplete verdict says so plainly"

# ── 5. preflight: all problems at once, nothing executed ────────────────────
section "preflight"
D="$(new_sandbox bad-env)"
run_driver "$D" --yes
assert_eq "$RC" "3" "preflight failure exits 3"
assert_contains "$OUT" "flowops_app" "missing app role is named"
assert_contains "$OUT" "flowops_platform" "missing platform role is named"
assert_contains "$OUT" "RBAC_STRICT must be true" "RBAC_STRICT is named"
assert_contains "$OUT" "INTEGRATIONS_ENC_KEY" "a too-short encryption key is named"
assert_contains "$OUT" "no off-box backup destination" "missing R2 is caught before step 1.7"
assert_contains "$OUT" "nothing was executed" "preflight states that nothing ran"
assert_not_contains "$CALLS" "up -d postgres" "no step ran after a preflight failure"
assert_not_contains "$CALLS" "rls-provision" "no step script ran after a preflight failure"

# ── 5b. soak executes and measures, rather than being an untested branch ────
section "soak"
D="$(new_sandbox)"
run_driver "$D" --yes --from 1.9 --to 1.9 --soak-seconds 4
assert_eq "$RC" "0" "a short soak passes when health holds and memory is flat"
assert_contains "$CALLS" "stats" "the soak sampled container memory"
assert_contains "$OUT" "no health failures" "the soak reports health failures explicitly"
assert_not_contains "$OUT" "SKIPPED" "a requested soak is not skipped"

# ── 5c. the soak: a failure has a shape, and an unmeasured PASS says so ─────
#
# §1.9 exists to answer one question — does the stack hold — and it reported a
# failure as a count: "3 health check(s) failed". Three of what? A 503 from the
# API and a DNS failure look identical in that sentence, and the operator is
# told nothing about which they have. The detail is now carried.
section "the soak reports what failed, not just how often"

D="$(new_sandbox)"; printf '503' >"$D/health-code"
run_driver "$D" --yes --from 1.9 --to 1.9 --soak-seconds 2
assert_eq "$RC" "1" "a stack that answers 503 fails the soak"
assert_contains "$OUT" "health check(s) failed during the soak" "the failure is stated"
assert_contains "$OUT" "HTTP 503" "the status code is reported"
assert_contains "$OUT" "the stack did not hold" "the verdict says what it means"

# The other half: when docker stats cannot measure the container, health is the
# ONLY thing proven. A bare PASS row would read as "no leak", which is the exact
# question the soak exists to answer — so the note column must carry it.
section "a soak that could not measure memory says so in the summary"

D="$(new_sandbox)"; touch "$D/no-stats"
run_driver "$D" --yes --from 1.9 --to 1.9 --soak-seconds 2 --report "$D/report.md"
assert_eq "$RC" "0" "health alone still lets the step finish"
assert_contains "$OUT" "memory NOT measured" "the limit of the proof is stated on the console"
assert_contains "$(cat "$D/report.md" 2>/dev/null || true)" "memory NOT measured" "the report's note column carries it, not only the console"

# ── 5d. a step that dies before returning a status is not a pass ────────────
#
# Found the hard way, in this file's own history. A multi-line `${code:-000} ${
# err:-…}` expansion is a RUNTIME bad substitution: `bash -n` passes it, and when
# it fires inside a command substitution it aborts the enclosing `for` loop — no
# row is recorded, execution falls through to the summary, and the driver
# reported "passed 0 · failed 0 · not run 0 / Rehearsal passed — 0 step(s)
# executed". A rehearsal that proved nothing, described as a pass.
#
# The injection below still changes one copy of the driver, because the defect is
# a property of the loop rather than of any one step — but it targets the
# invariant the guard enforces (records against the plan) and not the
# bash-version-specific abort that first exposed it: whether a runtime bad
# substitution abandons the enclosing `for` loop differs between bash 5.1 and
# 5.2, so reproducing THAT here would be a test that passes on one runner and
# fails on another. `record` is neutered instead: every planned step runs and
# none is recorded, which is the condition the guard exists for, however it
# arises.
section "a step that dies without a result is not counted as a pass"

D="$(new_sandbox)"
python3 - "$D/repo/deploy/staging-rehearsal.sh" <<'PYEOF'
import sys
path = sys.argv[1]
src = open(path, encoding='utf-8').read()
needle = 'record() {'
assert src.count(needle) == 1, 'record() definition moved — update this injection'
src = src.replace(needle, 'record() { return 0;', 1)
open(path, 'w', encoding='utf-8').write(src)
PYEOF
run_driver "$D" --yes --from 1.9 --to 1.9 --soak-seconds 2
assert_eq "$RC" "1" "a run that recorded no result exits non-zero"
assert_contains "$OUT" "could not account for every planned step" "the gap is named"
assert_contains "$OUT" "no result recorded for [1.9]" "the step that vanished is named"
assert_not_contains "$OUT" "Rehearsal passed" "an empty result set is never reported as a pass"

# ── 6. ranges, including the dotted 1.10 ───────────────────────────────────
section "step ranges"
D="$(new_sandbox)"
run_driver "$D" --yes --from 1.7 --to 1.8
assert_eq "$RC" "0" "subset run exits 0"
assert_contains "$CALLS" "backup-to-r2" "1.7 selected"
assert_contains "$CALLS" "restore-verify" "1.8 selected"
assert_not_contains "$CALLS" "rls-provision" "1.1–1.4 not selected"
assert_not_contains "$CALLS" "vps-deploy" "1.5 not selected"

D="$(new_sandbox)"
run_driver "$D" --yes --from 1.10 --observability
assert_eq "$RC" "0" "1.10 is addressable as a range bound"
assert_contains "$OUT" "[1.10] Observability live" "1.10 ran (dotted ids compare correctly)"
assert_not_contains "$OUT" "[1.9]" "1.9 was not pulled in by a numeric misread"

# ── 6b. §1.10's correlation check must ask a question the pipeline answers ──
#
# The drill used to correlate on GET /api/v1/health. That path is in
# backend/src/observability/logging.ts SILENT_PATHS, so pino-http writes no
# access line for it: the id came back in the response header and could never be
# found in the log, so §1.10 reported "x-request-id … not found in api logs" on
# a perfectly healthy stack. The drill asked the one question the pipeline is
# configured not to answer. These cases pin the fix and its premise.
section "§1.10 proves log correlation on a request that is actually logged"

D="$(new_sandbox)"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "0" "an observability run passes on a healthy stack"
assert_contains "$CALLS" "public/tools/rates" "the correlation request is a product request"
assert_contains "$OUT" "findable in api logs" "the id returned to the client is found in the log"
assert_contains "$OUT" "health probes stay out of the access log" "probe silence is proven, not assumed"

# The premise: if /api/v1/health were ever removed from SILENT_PATHS, the silence
# assertion above would be wrong, and the correlating request would be free to
# drift back to a path that is logged — silently reversing the reason for this.
SILENT_PATHS_SRC="$(grep -oE 'SILENT_PATHS = \[[^]]*\]' "$REPO_ROOT/backend/src/observability/logging.ts" 2>/dev/null || true)"
assert_contains "$SILENT_PATHS_SRC" "/api/v1/health" "SILENT_PATHS still excludes the health probe"
assert_not_contains "$SILENT_PATHS_SRC" "public/tools/rates" "the correlation route is not silenced"

# The operator-facing version of the same drill lives in OBSERVABILITY.md §7. If
# it keeps telling people to correlate on /api/v1/health, they will conclude the
# log pipeline is broken — the same wrong answer, one document over.
OBS_DOC="$REPO_ROOT/docs/OBSERVABILITY.md"
assert_contains "$(cat "$OBS_DOC" 2>/dev/null)" "SILENT_PATHS" "§7 names the silence rule that makes health useless for correlation"
assert_contains "$(grep -A8 'Correlation' "$OBS_DOC" 2>/dev/null)" "public/tools/rates" "§7 correlates on a request that is logged"

section "§1.10 fails when the log pipeline drops a logged request"

D="$(new_sandbox)"; touch "$D/logs-silent"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "1" "a request whose id never reaches the log fails the step"
assert_contains "$OUT" "absent from api logs" "the symptom is stated plainly"
# A distinctive phrase, not just "LOG_LEVEL": the drill also prints the
# container's LOG_LEVEL as a diagnostic, so a substring that both satisfy would
# pass after the cause list was deleted. Mutation found that; this is the fix.
assert_contains "$OUT" "Causes, in order of likelihood" "several possible causes are named, not one diagnosis"
assert_not_contains "$OUT" "health probes stay out of the access log" "silence is not claimed when correlation already failed"

# ── 6b-bis. the id a client sends is the id you can search for ───────────────
#
# The first real §1.10 run searched the api log for the id it *saw in the
# response header* and found nothing. Two things can produce that: the id is not
# logged at all, or the id in the header is not the id in the log. Sending our
# own id — which the API honours (genReqId) — removes the second possibility and
# leaves a check that fails only when logging is genuinely broken.
section "§1.10 sends its own correlation id and finds it"

D="$(new_sandbox)"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "0" "the drill passes when the api honours and logs the id"
assert_contains "$CALLS" "-H x-request-id: reh-" "the correlation request carries an id we chose"
assert_contains "$CALLS" "-H traceparent: 00-" "the request carries a sampled W3C traceparent"
assert_contains "$OUT" "findable in api logs" "the id is found in the log"

# A proxy that mints its own id is not fatal — the returned id is still the one a
# support ticket would quote — but the drill must say so rather than silently
# search for something else.
D="$(new_sandbox)"; touch "$D/id-rewritten"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "0" "a replaced id is a warning, not a failure"
assert_contains "$OUT" "replaced the id we sent" "the replacement is reported"
assert_contains "$OUT" "searching for the returned one" "the fallback is stated"

# The three ways "absent from api logs" happens, told apart by evidence rather
# than by a guess. Without this the operator gets a verdict and picks a file.
section "§1.10 quotes the boot decision correctly, or says it has none"

# The host run printed:
#   Tracing off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)"}
#   no Tracing line found in the api log
# Both wrong, from ONE command: `grep -o 'Tracing off.*'` ran to end-of-record
# (so the citation kept the JSON's closing punctuation) and `grep -m1` closed
# the pipe early, so `$COMPOSE logs` exited 141 and, under `pipefail`, the `||`
# fallback fired on a line that had matched. The evidence contradicted itself
# and named a cause it had not established.

# (a) absent boot line -> says so, and names the endpoint instead of guessing
D="$(new_sandbox)"; touch "$D/trace-missing" "$D/no-trace-id" "$D/no-boot-line"
REHEARSAL_TRACE_WAIT=2 run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "1" "a run with no traces and no boot line still fails"
assert_contains "$OUT" "no 'Tracing ON/off' line in the api log for the last 30 minutes" \
  "the absence is stated as an absence"
assert_not_contains "$OUT" "no Tracing line found in the api log" \
  "the old self-contradicting placeholder is gone"
assert_contains "$OUT" "OTEL_EXPORTER_OTLP_ENDPOINT=[http://otel-collector:4318]" \
  "the running process is asked directly, not inferred from a log line"
assert_contains "$OUT" "Restart it and read the first line" "a boot line is a thing you can go and get"

# (b) a boot line that says the endpoint is missing -> cited as the cause
D="$(new_sandbox)"; touch "$D/trace-missing" "$D/no-trace-id" "$D/tracing-off" "$D/otel-endpoint-unset"
REHEARSAL_TRACE_WAIT=2 run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "1" "tracing switched off at boot fails the trace check"
assert_contains "$OUT" "Tracing off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)" "the API's own sentence is quoted"
# The record's JSON punctuation, the level, the pid and the context must not
# travel with the quote — this is terminal output, not a JSON dump.
assert_not_contains "$OUT" '"context":"Bootstrap"' "the quote is the decision, not the whole record"
assert_not_contains "$OUT" 'is not set)"}' "no trailing record punctuation in the citation"
assert_contains "$OUT" "OTEL_EXPORTER_OTLP_ENDPOINT=[]" "an empty endpoint in the process is shown as empty"
CASE_OUT="$OUT"

# (c) an early reader must not turn a match into "not found" (SIGPIPE + pipefail)
#
# The host bug was `$COMPOSE logs | grep -m1 … || echo "not found"` under
# `pipefail`: grep stops after the match, the producer dies of SIGPIPE (141), and
# the `||` branch fires on a line that had already matched. The evidence said
# both "Tracing off (…)" and "no Tracing line found", in one breath.
#
# Modelled here rather than in the docker stub because the property is about the
# shell, not about docker: a producer larger than the pipe buffer, read by
# `grep -m1`, through a frame that must strip the JSON envelope — with the same
# helper the drill uses, run in the same shell options set (set -uo pipefail).
# $d/big-boot: the boot line first, then ~200KB, so the reader is always early.
BIG="$TMPROOT/bigboot.log"
{
  printf '{"level":30,"pid":1,"msg":"Tracing off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)","context":"Bootstrap"}\n'
  i=0; while [ "$i" -lt 2500 ]; do
    printf '{"level":30,"pid":1,"req":{"id":"noise-%s","method":"GET","url":"/api/v1/waybills"},"res":{"statusCode":200},"msg":"request completed"}\n' "$i"
    i=$((i + 1))
  done
} >"$BIG"
BIG_BYTES="$(wc -c <"$BIG" | tr -d ' ')"
CITED="$(set -uo pipefail;   cat "$BIG" | grep -F 'Tracing ' | tail -1 || true)"
CITED_LINE="$(printf '%s' "$CITED" | sed -n 's/.*"msg":"\([^"]*\)".*/\1/p')"
assert_contains "$CITED_LINE" "Tracing off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)" \
  "the citation survives a ${BIG_BYTES}-byte log (no SIGPIPE, no doubled verdict)"
assert_not_contains "$CITED_LINE" '"context"' "and still quotes only the decision"
if [ "${BIG_BYTES:-0}" -gt 131072 ]; then
  ok "the frame really is larger than a default pipe buffer (${BIG_BYTES} bytes)"
else
  no "the frame is only ${BIG_BYTES} bytes — it would not force an early read"
fi

# (d) the deploy script is the reason the endpoint goes missing, and §1.10 says
#     so where an operator will read it — next to the failure, not in a doc.
#     Asserted on the frame (b) actually printed, not on an empty variable: a
#     $OUT captured before the case would make this pass or fail for the wrong
#     reason, which is the defect class under review.
assert_contains "$CASE_OUT" "a deploy run without that file recreates api with the endpoint EMPTY" \
  "the likely cause of an empty endpoint is named at the point of failure"

section "§1.10 gives the access line a moment to be written"

# The response finishes before the log driver has flushed the line. One grep is
# a race; the drill polls LOG_WAIT seconds. This models a container that trails
# by two reads.
D="$(new_sandbox)"; printf '2' >"$D/log-lag"
REHEARSAL_LOG_WAIT=6 run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "0" "a log line that arrives late still correlates"
assert_contains "$OUT" "findable in api logs" "the id is found after the wait"
LOG_CALLS="$(printf '%s\n' "$CALLS" | grep -c 'logs api')"
if [ "${LOG_CALLS:-0}" -ge 3 ]; then
  ok "the drill retried the log read (${LOG_CALLS} reads)"
else
  no "the drill grepped once (${LOG_CALLS} log reads)"
fi

section "§1.10 says WHICH traces Jaeger has, so a stale one cannot pass as current"

# The 12:43 host run displayed `Tracing off (…)…is not set)"}` — a line this
# build cannot print, from a container started before the fix. The drill had not
# invented it; it read a stale log. The lesson is not "read better", it is "show
# the identity and the time of what you are citing".

# (a) fewer traces than the drill just saw
D="$(new_sandbox)"; touch "$D/trace-minted" "$D/log-own-trace" "$D/trace-count-lag"
REHEARSAL_TRACE_WAIT=2 run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "0" "a propagation gap is still a warning, not a failure"
assert_contains "$OUT" "but not the trace id we sent" "the mismatch is reported"
assert_contains "$OUT" "newest of them:" "the trace it did find is identified"
assert_contains "$OUT" "started " "and timed, so 'stale' is a fact rather than a suspicion"

# (b) only a trace older than this run: the drill must NOT call it current
D="$(new_sandbox)"; touch "$D/trace-minted" "$D/log-own-trace" "$D/trace-stale"
REHEARSAL_TRACE_WAIT=2 run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "1" "a trace that predates the run does not excuse the drill"
assert_not_contains "$OUT" "but not the trace id we sent" \
  "an old trace is not offered as this run's propagation evidence"
assert_contains "$OUT" "newest flowops-api trace started" "the age is stated with its timestamp"
assert_contains "$OUT" "before this check" "and quantified"

section "§1.10 says which of the three log failures it is"

D="$(new_sandbox)"; touch "$D/logs-silent"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "1" "no access lines at all fails the step"
assert_contains "$OUT" "api log lines in the last 5 minutes: 0" "the empty log is counted"
assert_contains "$OUT" "wrote NOTHING to stdout" "an empty log is named as such"
assert_not_contains "$OUT" "the id is replaced downstream" "the wrong diagnosis is not offered"

D="$(new_sandbox)"; touch "$D/logs-other-ids"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "1" "other ids but not ours fails the step"
assert_contains "$OUT" "served this path but logged other ids" "the partial log is named as such"
assert_contains "$OUT" "someone-else" "the ids it did log are quoted"
assert_contains "$OUT" "last request line:" "a redacted access line is shown, so the shape is not a guess"

# Request lines exist, but none for OUR path: the request never reached this
# container. That is a different failure from "served but logged another id",
# and it is the one a proxy cache or a second container on the network name
# produces.
D="$(new_sandbox)"; touch "$D/logs-other-url"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "1" "a path the api never logged fails the step"
assert_contains "$OUT" "the request never reached THIS container" "the reachability distinction is made"
assert_not_contains "$OUT" "served this path but logged other ids" "the wrong diagnosis is not offered"
assert_not_contains "$OUT" "wrote NOTHING to stdout" "a non-empty log is not called empty"

# ── 6c. §1.10 must name the cause, not the verdict ──────────────────────────
#
# First real run of this step on the host, 2026-11-20:
#
#   ✓ /metrics answers from inside the api container
#   ✗ Prometheus does not report the API as up
#   ✗ no FlowOps alert rules loaded
#   ✗ Jaeger does not list flowops-api
#
# `ss -ltn` showed 16686 and nothing else: no 9090, no 4318. Prometheus and the
# collector had never started. Three "findings" were really one dead container,
# and the operator was pointed at scrape configs and rule files that were fine.
# Reachability is now asked before the verdict, and the failure path prints what
# compose thinks of the service.
section "§1.10 distinguishes a dead endpoint from a failing one"

D="$(new_sandbox)"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability \
  --prom-url http://prom.test --jaeger-url http://jaeger.test
assert_eq "$RC" "0" "a healthy observability stack passes with URLs given"
assert_contains "$OUT" 'Prometheus reports up{job="flowops-backend"} 1' "the scrape target is up"
assert_contains "$OUT" "alert rules are loaded" "the rules are loaded"
assert_contains "$OUT" "the trace of this run's own request is in Jaeger" "the API is exporting traces, for the request this run made"
assert_contains "$OUT" "bound to loopback only" "the unauthenticated endpoints are not published"
assert_contains "$CALLS" "/api/v1/query" "the drill actually queried Prometheus"

section "§1.10 says Prometheus is not answering instead of blaming the scrape"

D="$(new_sandbox)"; touch "$D/prom-down"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test --jaeger-url http://jaeger.test
assert_eq "$RC" "1" "an unreachable Prometheus fails the step"
assert_contains "$OUT" "Prometheus is not answering at http://prom.test" "the endpoint that is down is named"
assert_contains "$OUT" "nothing about metrics can be concluded" "the limit of the evidence is stated"
assert_contains "$OUT" "prometheus: flowops-prometheus" "the container's own state is printed"
assert_contains "$OUT" "Failed to connect" "curl's words are quoted, not paraphrased"
# The old, misleading verdicts must be gone: with the process down, "scrape
# target missing" and "rules not loaded" are assertions about nothing.
assert_not_contains "$OUT" "does not report the API as up" "no scrape verdict is issued for a dead process"
assert_not_contains "$OUT" "no FlowOps alert rules loaded" "no rule verdict is issued for a dead process"

# The exact 2026-11-20 shape: not listening, and the container is there but dead.
# `ps` (without --all) would have hidden it and answered "nothing running".
D="$(new_sandbox)"; touch "$D/prom-down" "$D/ps-prom-exited"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_eq "$RC" "1" "a dead container is not a pass"
assert_contains "$OUT" "Exited (1)" "the exit status is shown, not hidden by a running-only view"

section "§1.10 refuses a last-known 'up' that has stopped being scraped"

# The exact host run, 2026-11-20: a green tick next to a trace 69,556 s old.
# Prometheus keeps the last value of `up` forever, so up=1 on its own only says
# the API was scrapeable at some point. The step must look at WHEN, not just WHAT.
D="$(new_sandbox)"; touch "$D/prom-stale"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test --jaeger-url http://jaeger.test
assert_eq "$RC" "1" "a stale sample fails the step even though up=1"
assert_contains "$OUT" "up=1 but the newest sample is 69556s old" "the age and the value are reported together"
assert_contains "$OUT" "limit 300s" "the bound it was judged against is stated"
assert_contains "$OUT" "the target is stale, not healthy" "the verdict names the real condition"
assert_contains "$OUT" "the last successful scrape, whenever that was" "the meaning of a cached 'up' is spelled out"
assert_not_contains "$OUT" "Prometheus reports up{job=\"flowops-backend\"} 1, sampled" "no green tick for a stale target"

# A fresh sample must carry its age, so the operator can see the check is live
# rather than assume a tick means "forever". The happy path above asserts the
# pass; this asserts it is quantified.
D="$(new_sandbox)"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_contains "$OUT" "sampled 12s ago" "the passing verdict carries the sample age"

# An empty answer to the age query means the timestamp could not be read. That is
# unproven freshness, and it must not fall through to the other branch's pass.
D="$(new_sandbox)"; touch "$D/prom-no-age"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_eq "$RC" "1" "an unreadable sample timestamp fails rather than passing"
assert_contains "$OUT" "returned no sample timestamp" "the missing measurement is named"
assert_contains "$OUT" "scrape age unproven" "the limit of the evidence is stated"

# The threshold is configurable, because 300s is a judgement about scrape
# interval + scrape timeout, not a law. Prove the override is honoured.
D="$(new_sandbox)"; touch "$D/prom-stale"
PROM_UP_MAX_AGE_SECONDS=999999 run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_contains "$OUT" "sampled 69556s ago" "a raised threshold accepts an old-but-known sample"
assert_contains "$OUT" "within 999999s" "the override is the bound actually applied"

# A threshold that is not a number of seconds must not be silently coerced. awk
# would read "5m" as 5 and the step would then enforce a five-SECOND bound while
# printing it as though someone had asked for it — a limit nobody meant.
D="$(new_sandbox)"; touch "$D/prom-stale"
PROM_UP_MAX_AGE_SECONDS=5m run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_contains "$OUT" "is not a positive whole number of seconds" "a malformed threshold is called out"
assert_contains "$OUT" "using 300" "the fallback used instead is stated"
assert_contains "$OUT" "limit 300s" "the fallback is the bound actually applied"

# Zero would make every scrape "too old" and read as a permanent outage.
D="$(new_sandbox)"; touch "$D/prom-stale"
PROM_UP_MAX_AGE_SECONDS=0 run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_contains "$OUT" "is not a positive whole number of seconds" "zero is rejected rather than enforced"

# The collector probe. docker-compose.otel.yml defines no healthcheck for
# otel-collector (the image has no shell), and says §1.10 asks the host instead
# — it did not, so a wedged collector was indistinguishable from a healthy one
# and surfaced only as "no trace in Jaeger", blamed on the API's exporter.
D="$(new_sandbox)"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_contains "$OUT" "otel-collector health endpoint answers on 127.0.0.1:13133" \
  "the collector is asked directly, from the host"

# Wedged: port open, endpoint silent. Must NOT be reported as a missing
# container, because the fix is different (restart the collector vs start it).
D="$(new_sandbox)"; touch "$D/otel-wedged"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_contains "$OUT" "listens on 13133 but its health endpoint did not answer" \
  "a wedged collector is named as wedged, not as absent"
assert_contains "$OUT" "open port + no response is a wedged collector" \
  "and the distinction is spelled out for the operator"
assert_contains "$OUT" "curl exit 52" \
  "curl's exit code is quoted so the operator can tell a wedge from a refusal"

# A non-numeric age must be refused, not coerced. Prometheus can answer NaN for
# a computed expression, and `awk -v age=NaN 'BEGIN{exit !(age > max)}'` compares
# NaN as 0 — which PASSES. A target whose age cannot be read must never be
# reported as fresh.
D="$(new_sandbox)"; touch "$D/prom-nan-age"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_eq "$RC" "1" "a non-numeric sample age fails the step"
assert_contains "$OUT" "non-numeric sample age" "the unreadable value is named"
assert_not_contains "$OUT" "sampled" "and no green tick is printed for it"

section "§1.10 still diagnoses a live Prometheus with a bad scrape target"

D="$(new_sandbox)"; touch "$D/prom-not-up"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_eq "$RC" "1" "a target that is down fails the step"
assert_contains "$OUT" "Prometheus is answering but does not report the API as up" "the distinction is made explicitly"
assert_contains "$OUT" "/targets" "the operator is sent to the target list"
assert_contains "$OUT" "alert rules are loaded" "rules are still checked when Prometheus is alive"

section "§1.10 notices alert rules that never loaded"

D="$(new_sandbox)"; touch "$D/no-rules"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --prom-url http://prom.test
assert_eq "$RC" "1" "missing rules fail the step"
assert_contains "$OUT" "has no FlowOps alert rules loaded" "the missing rules are named"
assert_contains "$OUT" "flowops-alerts.yml" "the file that should have loaded them is named"

section "§1.10 separates a dead Jaeger from one that has never seen the API"

D="$(new_sandbox)"; touch "$D/jaeger-down"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "1" "an unreachable Jaeger fails the step"
assert_contains "$OUT" "Jaeger is not answering at http://jaeger.test" "the dead UI is named as dead"
assert_contains "$OUT" "jaeger: flowops-jaeger" "the container state is printed"

# An empty service list is NOT a failure when our own trace is there. This is
# the case that failed on the host on 2026-11-21: /api/services answers "never,
# in the retention window", while the trace for the request this run just made
# was still in the SDK's 5-second batch. Export is asynchronous; the check now
# polls for the trace it can name, instead of judging the pipeline on a snapshot
# taken in the first second.
D="$(new_sandbox)"; touch "$D/jaeger-empty"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "0" "a stale service list alone does not fail the step"
assert_contains "$OUT" "the trace of this run's own request is in Jaeger" "our own trace is the evidence, not a service list"

# Nothing exported at all: no trace under our id, and none from this run.
D="$(new_sandbox)"; touch "$D/trace-missing" "$D/no-trace-id" "$D/tracing-off"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "1" "nothing exported fails the step"
assert_contains "$OUT" "no trace in Jaeger for this run" "the gap is named, with the wait"
assert_contains "$OUT" "Tracing off (OTEL_EXPORTER_OTLP_ENDPOINT is not set)" "the API's own boot line is quoted, not paraphrased"

# The trace check no longer reads the log at all: the id is chosen by the drill
# and sent as a sampled traceparent, so an access line without a trace_id does
# not weaken it.
D="$(new_sandbox)"; touch "$D/no-trace-id"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "0" "an access line without a trace id does not affect the trace check"
assert_contains "$OUT" "the trace of this run's own request is in Jaeger" "the trace is found by the id we sent"

# The API ignored our traceparent and minted its own: a propagation gap. The
# drill must say that rather than accusing the export pipeline.
D="$(new_sandbox)"; touch "$D/trace-minted" "$D/log-own-trace"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "0" "traces from this run are enough when the API mints its own id"
assert_contains "$OUT" "but not the trace id we sent" "the propagation gap is stated"
assert_contains "$OUT" "a propagation gap, not a broken pipeline" "the distinction is made explicit"

section "§1.10 waits for the export pipeline instead of guessing"

D="$(new_sandbox)"; printf '2' >"$D/trace-countdown"
REHEARSAL_TRACE_WAIT=8 run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "0" "a trace that arrives late still passes"
assert_contains "$OUT" "the trace of this run's own request is in Jaeger" "the trace is found after the wait"
TRACE_CALLS="$(printf '%s\n' "$CALLS" | grep -c 'api/traces')"
if [ "${TRACE_CALLS:-0}" -ge 2 ]; then
  ok "the drill polled ${TRACE_CALLS} times instead of judging the first second"
else
  no "the drill judged the first snapshot (${TRACE_CALLS} trace queries)"
fi

D="$(new_sandbox)"; touch "$D/trace-missing"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability --jaeger-url http://jaeger.test
assert_eq "$RC" "1" "a trace that never arrives fails the step"
assert_contains "$OUT" "no trace in Jaeger for this run after" "the wait is stated, with the trace id"
assert_contains "$OUT" "otel-collector: flowops-otel-collector" "the collector's state is printed"

section "§1.10 refuses to publish the observability UIs on all interfaces"

D="$(new_sandbox)"; touch "$D/ss-exposed"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "1" "an exposed endpoint fails the step"
assert_contains "$OUT" "exposed beyond loopback: 0.0.0.0:9090" "the offending binding is named"
assert_contains "$OUT" "have no authentication" "why it matters is stated"

D="$(new_sandbox)"; touch "$D/ss-none"
run_driver "$D" --yes --from 1.10 --to 1.10 --observability
assert_eq "$RC" "0" "nothing published is not a security failure"
assert_contains "$OUT" "no observability endpoint is exposed beyond loopback" "the true claim is made"
assert_contains "$OUT" "not published on this host: 9090 16686 4318" "what is missing is listed"
assert_not_contains "$OUT" "bound to loopback only" "a port that is not listening is not called bound"

# ── 7. a FRESH host — the case the driver exists for ────────────────────────
section "fresh host (.env.production.example as shipped)"
D="$(new_sandbox fresh)"
run_driver "$D" --yes --to 1.3
assert_eq "$RC" "0" "a fresh .env passes preflight and reaches the schema steps"
assert_contains "$OUT" "fresh .env" "preflight recognises an unprovisioned host"
assert_contains "$CALLS" "rls-provision --init-env" "step 1.1 provisions the roles it was missing"
assert_contains "$CALLS" "rls-provision --grant-only" "step 1.3 runs after provisioning"
assert_not_contains "$OUT" "Preflight failed" "preflight does not reject the state §1.1 exists to fix"

# the api image is built before 1.2 needs it, so a build failure is not
# reported as a migration failure
D="$(new_sandbox fresh)"
run_driver "$D" --yes --to 1.2
assert_contains "$CALLS" "build api" "step 1.0 builds the api image that step 1.2 runs"

# ── 8. a fresh host with no URL cannot prove health in the soak ─────────────
section "soak without a target"
D="$(new_sandbox fresh)"
run_driver "$D" --yes --from 1.9 --to 1.9 --soak-seconds 2
assert_eq "$RC" "0" "a soak with no health target is skipped, not failed"
assert_row "$OUT" "1\.9" "SKIPPED" "the soak reports SKIPPED"
assert_contains "$OUT" "half a result" "the skip reason explains what could not be proven"

# ── 9. the forwarded report carries the skip reasons ───────────────────────
section "report artifact"
D="$(new_sandbox)"
run_driver "$D" --yes --to 1.8 --report "$D/report.md"
if [ -f "$D/report.md" ]; then ok "report written"; else no "report not written"; fi
REPORT_TXT="$(cat "$D/report.md" 2>/dev/null || true)"
assert_contains "$REPORT_TXT" "| Note |" "the report has a note column"
assert_contains "$REPORT_TXT" "2/2 migrations applied" "the report keeps per-step evidence, not just verdicts"

# ── 10. placeholders are refused before anything runs ──────────────────────
section "example placeholders"
D="$(new_sandbox placeholder-key)"
run_driver "$D" --yes
assert_eq "$RC" "3" "a CHANGE_ME encryption key fails preflight"
assert_contains "$OUT" "placeholder" "the placeholder key is named as such"
assert_not_contains "$CALLS" "up -d postgres" "nothing ran"

# ── 11. R2 configuration as the repository actually names it ────────────────
section "backup destination names"
D="$(new_sandbox r2-example)"
run_driver "$D" --yes --to 1.1
assert_eq "$RC" "3" "backups pointed at the uploads bucket FAIL preflight, it is not a note"
assert_not_contains "$OUT" "no off-box backup destination" "CLOUDFLARE_R2_BUCKET_NAME is recognised as the bucket"
assert_contains "$OUT" "Set R2_BACKUP_BUCKET" "the fix is named"
assert_contains "$OUT" "same bucket" "the reason is given, not just the rule"
assert_not_contains "$CALLS" "up -d postgres" "nothing ran"

# The colocation is a blast-radius problem, not a naming one: one leaked upload
# token reaching both the POD signatures and the dumps of their index. So the
# check must compare the RESOLVED bucket against whatever this deployment
# actually uses for assets — NOT against a hardcoded 'flowops-waybills'. A tenant
# who renamed their bucket to `acme-assets` has exactly the same problem, and a
# name-matching check would wave it through.
D="$(new_sandbox r2-same-bucket-renamed)"
sed -i 's/^CLOUDFLARE_R2_BUCKET_NAME=.*/CLOUDFLARE_R2_BUCKET_NAME=acme-assets/' "$D/repo/.env"
sed -i '/^R2_BACKUP_BUCKET=/d' "$D/repo/.env"
run_driver "$D" --yes --to 1.1
assert_eq "$RC" "3" "an unset R2_BACKUP_BUCKET no longer inherits the assets bucket, whatever it is called"
assert_contains "$OUT" "acme-assets" "the offending bucket is named, so the operator can see which one"
assert_contains "$OUT" "Set R2_BACKUP_BUCKET" "the operator is told what to set"

D="$(new_sandbox rclone-only)"
run_driver "$D" --yes --to 1.1
assert_eq "$RC" "0" "an rclone remote counts as an off-box destination"

D="$(new_sandbox r2-no-account)"
run_driver "$D" --yes --to 1.1
assert_eq "$RC" "3" "aws credentials without CLOUDFLARE_ACCOUNT_ID fail preflight"
assert_contains "$OUT" "CLOUDFLARE_ACCOUNT_ID" "the missing account id is named"
assert_not_contains "$CALLS" "up -d postgres" "nothing ran"

# ── 11b. the preflight proves the destination, not just its variables ───────
#
# 2026-11-20: every R2 variable was set, preflight said "rclone remote present —
# backup will use it", the run deployed for six minutes, took a full dump and
# died at §1.7 with `CreateBucket ... 403 AccessDenied`. Presence of a key is not
# proof of a writable bucket. These cases pin the preflight to the proof and
# nothing less.
section "preflight probes the off-box destination"

D="$(new_sandbox)"; touch "$D/fail-backup-check"
run_driver "$D" --yes
assert_eq "$RC" "3" "an unusable backup destination fails preflight"
assert_contains "$OUT" "off-box backup destination is not usable" "the destination is named as the problem"
assert_contains "$OUT" "does not exist in this R2 account" "the check's own cause is quoted, not guessed"
assert_contains "$OUT" "R2_BACKUP_BUCKET" "the fix names the variable that changes the destination"
assert_contains "$OUT" "nothing was executed" "preflight states that nothing ran"
assert_not_contains "$CALLS" "up -d postgres" "no step ran after the destination failed"
if printf '%s\n' "$CALLS" | grep -qE '^backup-to-r2[[:space:]]*$'; then
  no "a full backup dump was attempted during preflight"
else
  ok "preflight probes the destination without taking a dump"
fi

section "a writable destination is reported as verified"

D="$(new_sandbox)"
run_driver "$D" --yes --to 1.7
assert_eq "$RC" "0" "a writable destination passes preflight"
assert_contains "$CALLS" "backup-to-r2 --check" "preflight ran the real check"
assert_contains "$OUT" "off-box destination verified" "the pass is reported as a probe, not an assumption"
assert_contains "$OUT" "write probe to the backup bucket succeeded" "the proof is stated"

section "a check that never ran is not a destination verdict"

# If `timeout` is missing (a stripped container image), the check exits 127 and
# nothing has been proven about R2. The preflight must not report that as
# "destination is not usable" — that is the same overreach as trusting env vars.
D="$(new_sandbox)"
cat >"$D/bin/timeout" <<'STUB'
#!/usr/bin/env bash
echo "timeout: command not found" >&2
exit 127
STUB
chmod +x "$D/bin/timeout"
run_driver "$D" --yes
assert_eq "$RC" "3" "a check that could not execute fails preflight"
assert_contains "$OUT" "could not be executed" "the failure is named as an execution problem"
assert_not_contains "$OUT" "destination is not usable" "R2 is not blamed for a local failure"
assert_contains "$OUT" "command not found" "the underlying reason is quoted"

section "the probe is scoped to the steps that need it"

D="$(new_sandbox)"; touch "$D/fail-backup-check"
run_driver "$D" --yes --from 1.9 --to 1.9 --soak-seconds 2
assert_eq "$RC" "0" "a range without §1.7 is not blocked by the destination"
assert_not_contains "$CALLS" "backup-to-r2 --check" "the check is skipped when §1.7 is out of range"

section "§1.7 says what failed and where to look"

D="$(new_sandbox)"; touch "$D/fail-backup-to-r2"
run_driver "$D" --yes --from 1.7 --to 1.7
assert_eq "$RC" "1" "a failed off-box backup fails the rehearsal"
assert_contains "$OUT" "no off-box backup exists" "the consequence is still stated"
assert_contains "$OUT" "cause in the output above" "the message points at the cause instead of inventing one"
assert_contains "$OUT" "backup-to-r2.sh --check" "the operator is given the command that diagnoses it"

# ── 12. the preflight may only name env vars this repo actually uses ───────
section "env names are real"
# Both P0s in this driver came from inventing a name instead of reading the
# repository: CLOUDFLARE_R2_BUCKET exists nowhere, while the shipped example and
# backup-to-r2.sh use CLOUDFLARE_R2_BUCKET_NAME / R2_BACKUP_BUCKET. This asserts
# the driver's vocabulary against the files that define it.
DRIVER_NAMES="$(grep -oE 'CLOUDFLARE_[A-Z_]+|R2_[A-Z_]+' "$REPO_ROOT/deploy/staging-rehearsal.sh" | sort -u)"
REPO_NAMES="$( { grep -ohE 'CLOUDFLARE_[A-Z_]+|R2_[A-Z_]+' "$REPO_ROOT/deploy/backup-to-r2.sh" "$REPO_ROOT/.env.production.example" "$REPO_ROOT/deploy/item2-r2-runner.sh" 2>/dev/null; } | sort -u)"
UNKNOWN=""
while IFS= read -r n; do
  [ -n "$n" ] || continue
  printf '%s\n' "$REPO_NAMES" | grep -qx "$n" || UNKNOWN="$UNKNOWN $n"
done <<<"$DRIVER_NAMES"
if [ -z "$UNKNOWN" ]; then
  ok "every Cloudflare/R2 name in the driver is defined by the repo"
else
  no "driver names variables the repo never defines:$UNKNOWN"
fi

# ── 13. the live browser smoke (§1.6) ──────────────────────────────────────
# The first real run of this driver deployed five steps and then failed at §1.6
# with "frontend/node_modules missing — run 'npm ci --prefix frontend'". A deploy
# host has no Node toolchain and nothing installs one. Worse, the suite it
# wanted to run signs in as `admin@live-e2e.test` against rows seeded by
# backend/scripts/seed-fullstack-e2e.mjs — on a live host that is either a
# guaranteed failure or test writes into real data.
section "live browser smoke (§1.6)"

D="$(new_sandbox)"
rm -rf "$D/repo/frontend/node_modules"
run_driver "$D" --yes --from 1.6 --to 1.6
assert_eq "$RC" "0" "§1.6 passes on a host with no frontend/node_modules"
assert_contains "$CALLS" "docker run --rm" "the smoke runs in a disposable container"
assert_contains "$CALLS" "E2E_BASE_URL=https://staging.example.test" "the container is pointed at APP_URL"
assert_contains "$CALLS" "/src:ro" "the suite is mounted read-only from the checkout"
assert_contains "$CALLS" "mcr.microsoft.com/playwright:v9.9.9-locked-noble" "the Playwright image is the version frontend/package-lock.json pins, not a guess"
assert_not_contains "$OUT" "npm ci --prefix frontend" "the driver no longer asks the host for a Node toolchain"
if printf '%s\n' "$CALLS" | grep -qE '^npx '; then
  no "Playwright ran from the host checkout"
else
  ok "nothing runs Playwright from the host checkout"
fi

# A page that throws in the browser must fail the rehearsal, at 1.6, and stop.
D="$(new_sandbox)"
: >"$D/fail-docker-run"
run_driver "$D" --yes --to 1.8
assert_eq "$RC" "1" "a browser failure fails the rehearsal"
assert_contains "$OUT" "stopped at 1.6" "the summary names step 1.6"
assert_contains "$OUT" "browser smoke failed" "the failure names the browser smoke"
assert_no_backup_upload "$CALLS" "no backup is attempted after the smoke failed"

# The version guard must name the file it could not read.
D="$(new_sandbox)"
rm -f "$D/repo/frontend/package-lock.json"
run_driver "$D" --yes --from 1.6 --to 1.6
assert_eq "$RC" "1" "a missing lockfile fails the step"
assert_contains "$OUT" "frontend/package-lock.json" "the missing lockfile is named"

# ... and so must the missing suite.
D="$(new_sandbox)"
rm -rf "$D/repo/deploy/live-smoke"
run_driver "$D" --yes --from 1.6 --to 1.6
assert_eq "$RC" "1" "a missing smoke suite fails the step"
assert_contains "$OUT" "live-smoke.spec.ts" "the missing suite is named"

# A version string from a lockfile ends up in an image tag and in a shell word
# inside the container command; nothing outside semver characters may get through.
D="$(new_sandbox)"
python3 - "$D/repo/frontend/package-lock.json" <<'PYEOF'
import json, sys
p = sys.argv[1]
with open(p) as f:
    data = json.load(f)
data["packages"]["node_modules/@playwright/test"]["version"] = "1.60.0; rm -rf /"
with open(p, "w") as f:
    json.dump(data, f)
PYEOF
run_driver "$D" --yes --from 1.6 --to 1.6
assert_eq "$RC" "1" "a malformed version in the lockfile fails the step"
assert_contains "$OUT" "refusing to use it in an image tag" "the malformed version is refused, not interpolated"

# ... and a one-line (minified) lockfile must still be read, not misreported as
# unreadable: npm writes it pretty-printed, but that is not a guarantee.
D="$(new_sandbox)"
printf '{"packages":{"node_modules/@playwright/test":{"version":"8.8.8-min","dev":true}}}\n' \
  >"$D/repo/frontend/package-lock.json"
run_driver "$D" --yes --from 1.6 --to 1.6
assert_eq "$RC" "0" "a minified lockfile is parsed, not rejected"
assert_contains "$CALLS" "mcr.microsoft.com/playwright:v8.8.8-min-noble" "the version is read from a single-line lockfile"

SMOKE_SRC="$(cat "$REPO_ROOT/deploy/live-smoke/live-smoke.spec.ts")"
# Comments describe the mistakes; only executable lines can repeat them.
SMOKE_CODE="$(grep -vE '^[[:space:]]*(//|\*|/\*)' "$REPO_ROOT/deploy/live-smoke/live-smoke.spec.ts")"

# A status assertion must cover the 2xx family, not one member of it. The first
# real run of §1.6 failed here: the calculator POSTs to /public/tools/import-duty,
# NestJS answers 201, and the smoke demanded 200 — a page that worked perfectly
# reported as broken, and the operator sent looking at the host.
assert_not_contains "$SMOKE_CODE" "toBe(200)" "the smoke accepts the 2xx family, not one status code"
assert_not_contains "$SMOKE_CODE" "toBe(201)" "the smoke accepts the 2xx family, not one status code"
assert_not_contains "$SMOKE_CODE" ".status(), \"public" "no endpoint is asserted by raw status code"

# The same run also hit a strict-mode violation: /login carries "Sign in" and
# "Sign in with SSO", so a loose name matcher resolves to two buttons and the
# check cannot run at all. Exact matching is what frontend/e2e/auth.spec.ts does.
assert_contains "$SMOKE_CODE" 'name: "Sign in", exact: true' "the sign-in button is matched exactly, not by substring"

# The one thing this smoke must never do: sign in. If it typed credentials it
# would either fail on a host without the seed or write fixtures into real data
# on a host with it. It types nothing, anywhere.
assert_not_contains "$SMOKE_SRC" ".fill(" "the production smoke types nothing into any form"
assert_not_contains "$SMOKE_SRC" "FlowOpsLive!" "the production smoke carries no seeded password"
assert_not_contains "$SMOKE_SRC" 'fill("admin@live-e2e.test"' "the production smoke carries no seeded account"

# The smoke may not accept an apology where it asked for a computation.
#
# On 2026-11-20 the landed-cost check passed while the page had never computed
# anything: the assertion accepted the page's own "could not reach the
# calculator" text as success, and the HS check accepted "Nothing matched" as an
# honest empty state — for a catalogue that is static and non-empty. Both were
# green on a host where both tools were broken.
assert_contains "$SMOKE_CODE" '"the calculator said nothing at all after submitting"' \
  "the calculator check distinguishes silence from an honest error"
assert_contains "$SMOKE_CODE" 'rendered an error instead of figures' \
  "an error is reported as the failure it is, with the page's own words"
assert_contains "$SMOKE_CODE" 'await expect(breakdown.first()).toBeVisible()' \
  "the calculator must render the breakdown, not just stop waiting"
assert_not_contains "$SMOKE_CODE" 'Could not reach the calculator/i).count()' \
  "an error message does not satisfy the calculator check"
assert_contains "$SMOKE_CODE" 'the API answered, but the client did not find the rows in it' \
  "an empty HS result on the mount catalogue is named as a client/envelope fault"
assert_not_contains "$SMOKE_CODE" '(await empty.count())' \
  "the HS check does not count the empty state as a pass"

# ── 14. the command §1.10 documents must not undo what §1.5 proved ──────────
#
# §1.10 tells an operator to bring up the observability stack. The obvious
# command — base file + docker-compose.otel.yml — merges onto the BASE file,
# which publishes frontend 8080 and driver-portal 8081 on 0.0.0.0 and carries no
# memory limits. Running it on the VPS re-creates both containers with those
# ports open: the tunnel-only posture §1.5 certifies, silently undone by the step
# that comes after it. The production overlay is not optional there, and this
# pins the documentation to that fact instead of trusting prose to hold.
section "the §1.10 bring-up command keeps the production overlay"

GO_LIVE_DOC="$REPO_ROOT/docs/PRODUCTION-READINESS-GO-LIVE-RUNBOOK-2026-11-19.md"
ROW_110="$(grep -E '^\| 1\.10 \|' "$GO_LIVE_DOC" 2>/dev/null || true)"
assert_contains "$ROW_110" "docker-compose.otel.yml" "§1.10 documents bringing the observability stack up"
assert_contains "$ROW_110" "deploy/docker-compose.vps.yml" "§1.10 keeps the production overlay (no re-published host ports)"
assert_contains "$ROW_110" "docs/OBSERVABILITY.md" "§1.10 points at the checks that decide it"

# And the overlay itself must not publish an unauthenticated UI to the internet.
#
# Both mapping shapes are captured — "9090:9090" and "127.0.0.1:9090:9090" — and
# the count is asserted. The first version of this check only matched the
# three-field form, so a regression to the two-field "9090:9090" (a 0.0.0.0
# binding) matched NOTHING and the guard passed while the port was wide open.
OTEL_PORTS="$(grep -oE '"[^"]+"' "$REPO_ROOT/docker-compose.otel.yml" 2>/dev/null | tr -d '"' \
  | grep -E '^[0-9]+:[0-9]+$|^[0-9.]+:[0-9]+:[0-9]+$' || true)"
OTEL_PORT_COUNT="$(printf '%s\n' "$OTEL_PORTS" | grep -c . || true)"
if [ "${OTEL_PORT_COUNT:-0}" -lt 5 ]; then
  no "only ${OTEL_PORT_COUNT:-0} published ports found in docker-compose.otel.yml — this check would prove nothing"
else
  ok "the overlay publishes ${OTEL_PORT_COUNT} host ports, all accounted for below"
  LOOPBACK=yes
  while IFS= read -r mapping; do
    [ -n "$mapping" ] || continue
    case "$mapping" in
      127.0.0.1:*) ;;
      *) LOOPBACK=no; printf '    not loopback: %s\n' "$mapping" ;;
    esac
  done <<<"$OTEL_PORTS"
  if [ "$LOOPBACK" = "yes" ]; then
    ok "every observability UI is bound to 127.0.0.1 (Prometheus/Jaeger have no auth)"
  else
    no "an observability UI is published on 0.0.0.0 — unauthenticated Prometheus/Jaeger on a public IP"
  fi
fi

# ── summary ─────────────────────────────────────────────────────────────────
echo ""
echo "staging-rehearsal.test.sh — $PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ] || exit 1
exit 0
