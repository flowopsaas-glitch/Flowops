#!/usr/bin/env bash
#
# FlowOps — behaviour tests for scripts/check-compose-ports.sh.
#
# WHY THIS FILE EXISTS
# --------------------
# That script is the only thing standing between the tunnel-only posture and a
# compose file that quietly re-publishes 8080/8081 on 0.0.0.0. It had NO tests.
#
# The cost of that showed up on the production host:
#
#     ✓ Docker Compose 5.5.1 (>= 2.24.4)
#     could not parse compose config as JSON: Expecting value: line 1 column 1 (char 0)
#
# The cause was `2>&1` folding Compose's stderr warnings into the JSON document,
# which fails only where the .env is incomplete — i.e. exactly on a real server
# and never on the machine the change was written on. Every case below runs the
# real script against a stubbed `docker`, so the parse path, the stderr path and
# the port assertions are all exercised without a daemon.
#
# Run: ./scripts/check-compose-ports.test.sh   (wired into CI Tooling Guards)
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMPROOT="$(mktemp -d)"
PASSED=0
FAILED=0
CURRENT_CASE=""

cleanup() {
  local rc=$?
  rm -rf "$TMPROOT"
  if [ "$rc" -ne 0 ]; then
    printf '::error title=check-compose-ports suite::aborted in "%s" (rc=%s, %s passed, %s failed)\n' \
      "${CURRENT_CASE:-<none>}" "$rc" "$PASSED" "$FAILED"
  fi
}
trap cleanup EXIT

section() { CURRENT_CASE="$1"; printf '\n── %s\n' "$1"; }
ok()      { PASSED=$((PASSED + 1)); printf '  ✓ %s\n' "$1"; }
fail()    { FAILED=$((FAILED + 1)); printf '  ✗ %s\n' "$1" >&2; }

assert_eq() { # $1 actual, $2 expected, $3 label
  if [ "$1" = "$2" ]; then ok "$3"; else fail "$3 (expected '$2', got '$1')"; fi
}
assert_contains() {
  case "$1" in *"$2"*) ok "$3" ;; *) fail "$3 (missing '$2' in: $(printf '%s' "$1" | head -c 300))" ;; esac
}
assert_not_contains() {
  case "$1" in *"$2"*) fail "$3 (unexpectedly found '$2')" ;; *) ok "$3" ;; esac
}

# ── A stub `docker` whose `compose config` behaviour each case controls ──────
# STUB_STDOUT: what to print on stdout (the JSON document)
# STUB_STDERR: what to print on stderr (Compose warnings)
# STUB_RC:     exit code
make_stub() { # $1 = sandbox dir
  local d="$1"
  mkdir -p "$d/bin"
  cat >"$d/bin/docker" <<'STUB'
#!/usr/bin/env bash
# `docker compose version` must work for the version gate.
if [ "$1" = "compose" ] && [ "$2" = "version" ]; then
  echo "${STUB_COMPOSE_VERSION:-v2.29.7}"
  exit 0
fi
if [ "$1" = "compose" ] && [[ " $* " == *" config "* ]]; then
  [ -n "${STUB_STDERR:-}" ] && printf '%s\n' "$STUB_STDERR" >&2
  [ -n "${STUB_STDOUT:-}" ] && printf '%s' "$STUB_STDOUT"
  exit "${STUB_RC:-0}"
fi
exit 0
STUB
  chmod +x "$d/bin/docker"
}

run_check() { # $1 = sandbox dir, rest = script args. Sets OUT and RC.
  local d="$1"; shift
  OUT="$(cd "$d" && PATH="$d/bin:$PATH" \
    STUB_STDOUT="${STUB_STDOUT:-}" STUB_STDERR="${STUB_STDERR:-}" STUB_RC="${STUB_RC:-0}" \
    "${REPO_ROOT:-$SCRIPT_DIR/..}/scripts/check-compose-ports.sh" "$@" 2>&1)"
  RC=$?
}

COMPOSE_ARGS=(-f docker-compose.yml -f deploy/docker-compose.vps.yml)
CLEAN_JSON='{"services":{"api":{"ports":[]},"web":{"ports":[{"target":3000,"published":"","protocol":"tcp"}]}}}'

# ── 1. The bug that broke the production deploy ──────────────────────────────
section "Compose warnings on stderr do not corrupt the parse"
D="$TMPROOT/warn"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT="$CLEAN_JSON"
STUB_STDERR='WARN[0000] The "SMTP_PASS" variable is not set. Defaulting to a blank string.'
run_check "$D" "${COMPOSE_ARGS[@]}"
assert_eq "$RC" "0" "a stderr warning does not fail the check"
assert_contains "$OUT" "PASS: no host ports published" "the document was still parsed"
assert_not_contains "$OUT" "could not parse compose config as JSON" "the JSONDecodeError is gone"
# The warning is shown, not swallowed: it is real information about the .env.
assert_contains "$OUT" "SMTP_PASS" "the warning is surfaced to the operator"

section "a warning that mentions JSON does not become the document"
D="$TMPROOT/warn2"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT="$CLEAN_JSON"
STUB_STDERR='WARN[0000] invalid JSON in compose file, falling back'
run_check "$D" "${COMPOSE_ARGS[@]}"
assert_eq "$RC" "0" "parsed on stdout alone"
assert_contains "$OUT" "PASS: no host ports published" "still passes on the real document"

# ── 2. Real failures still fail ───────────────────────────────────────────────
section "a genuine compose failure is reported with its stderr"
D="$TMPROOT/fail"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT=""
STUB_STDERR='no such file or directory: docker-compose.yml'
STUB_RC=1
run_check "$D" "${COMPOSE_ARGS[@]}"
assert_eq "$RC" "1" "non-zero exit propagates"
assert_contains "$OUT" "docker compose config failed" "says the config command failed"
assert_contains "$OUT" "no such file or directory" "quotes Compose's own message"

section "empty stdout with exit 0 is refused, not parsed as an empty document"
D="$TMPROOT/empty"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT=""
STUB_RC=0
run_check "$D" "${COMPOSE_ARGS[@]}"
assert_eq "$RC" "1" "an empty document is not a pass"
assert_contains "$OUT" "no JSON object on stdout" "names the actual problem"

section "non-JSON stdout is refused with a pointer to what arrived"
D="$TMPROOT/garbage"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT='not json at all'
run_check "$D" "${COMPOSE_ARGS[@]}"
assert_eq "$RC" "1" "garbage fails"
assert_contains "$OUT" "no JSON object on stdout" "the guard fires before python"

# ── 3. The port assertions themselves ────────────────────────────────────────
section "a published port on 0.0.0.0 fails the check"
D="$TMPROOT/exposed"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT='{"services":{"api":{"ports":[{"target":3000,"published":"8080","host_ip":"0.0.0.0","protocol":"tcp"}]}}}'
run_check "$D" "${COMPOSE_ARGS[@]}"
assert_eq "$RC" "1" "host binding is an offender"
assert_contains "$OUT" "FAIL: these services publish ports" "reported as a failure"
assert_contains "$OUT" "!reset" "explains the list-merge fix"

section "a missing host_ip is treated as 0.0.0.0, not as loopback"
D="$TMPROOT/noip"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT='{"services":{"api":{"ports":[{"target":3000,"published":"8080"}]}}}'
run_check "$D" "${COMPOSE_ARGS[@]}"
assert_eq "$RC" "1" "an unspecified bind is not silently allowed"
assert_contains "$OUT" "8080" "the offender is named"

section "loopback bindings are refused without the allowlist"
D="$TMPROOT/loop"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT='{"services":{"prometheus":{"ports":[{"target":9090,"published":"9090","host_ip":"127.0.0.1","protocol":"tcp"}]}}}'
run_check "$D" "${COMPOSE_ARGS[@]}"
assert_eq "$RC" "1" "loopback still needs permission"

section "loopback is permitted for the named service only"
D="$TMPROOT/loopok"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT='{"services":{"prometheus":{"ports":[{"target":9090,"published":"9090","host_ip":"127.0.0.1","protocol":"tcp"}]}}}'
(
  cd "$D" && PATH="$D/bin:$PATH" STUB_STDOUT="$STUB_STDOUT" STUB_RC=0 \
    ALLOWED_LOOPBACK_SERVICES="prometheus,jaeger,otel-collector" \
    "$SCRIPT_DIR/check-compose-ports.sh" "${COMPOSE_ARGS[@]}" >"$D/out" 2>&1
)
RC=$?
OUT="$(cat "$D/out")"
assert_eq "$RC" "0" "the named observability service may bind loopback"
assert_contains "$OUT" "Loopback-only bindings" "and the exception is stated out loud"

section "a loopback exception on ONE service does not license another"
D="$TMPROOT/loopmix"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT='{"services":{"prometheus":{"ports":[{"target":9090,"published":"9090","host_ip":"127.0.0.1"}]},"api":{"ports":[{"target":3000,"published":"3000","host_ip":"127.0.0.1"}]}}}'
(
  cd "$D" && PATH="$D/bin:$PATH" STUB_STDOUT="$STUB_STDOUT" STUB_RC=0 \
    ALLOWED_LOOPBACK_SERVICES="prometheus,jaeger,otel-collector" \
    "$SCRIPT_DIR/check-compose-ports.sh" "${COMPOSE_ARGS[@]}" >"$D/out" 2>&1
)
RC=$?
OUT="$(cat "$D/out")"
assert_eq "$RC" "1" "api on loopback is still an offender when not named"
assert_contains "$OUT" "api" "and it is identified"

# ── 4. The version gate ──────────────────────────────────────────────────────
section "an old Compose is refused before the config is even read"
D="$TMPROOT/old"; mkdir -p "$D"; make_stub "$D"
STUB_STDOUT="$CLEAN_JSON"
STUB_COMPOSE_VERSION=v2.20.0
(
  cd "$D" && PATH="$D/bin:$PATH" STUB_COMPOSE_VERSION=v2.20.0 STUB_STDOUT="$CLEAN_JSON" \
    "$SCRIPT_DIR/check-compose-ports.sh" "${COMPOSE_ARGS[@]}" >"$D/out" 2>&1
)
RC=$?
OUT="$(cat "$D/out")"
assert_eq "$RC" "1" "old Compose fails"
assert_contains "$OUT" "2.24.4 required" "names the minimum"
assert_contains "$OUT" "!reset" "explains why"

section "the production version reported by the host is accepted"
D="$TMPROOT/v5"; mkdir -p "$D"; make_stub "$D"
(
  cd "$D" && PATH="$D/bin:$PATH" STUB_COMPOSE_VERSION=v5.5.1 STUB_STDOUT="$CLEAN_JSON" \
    "$SCRIPT_DIR/check-compose-ports.sh" "${COMPOSE_ARGS[@]}" >"$D/out" 2>&1
)
RC=$?
OUT="$(cat "$D/out")"
assert_eq "$RC" "0" "5.5.1 passes the minimum (the host's actual version)"
assert_contains "$OUT" "5.5.1" "and the version is echoed"

section "no compose files at all is a usage error, not a pass"
D="$TMPROOT/usage"; mkdir -p "$D"; make_stub "$D"
run_check "$D"
assert_eq "$RC" "2" "missing -f is exit 2"
assert_contains "$OUT" "usage:" "and says how to call it"

# ── summary ──────────────────────────────────────────────────────────────────
printf '\n%s passed, %s failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ] || exit 1
