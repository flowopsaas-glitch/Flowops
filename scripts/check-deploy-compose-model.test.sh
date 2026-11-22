#!/usr/bin/env bash
#
# FlowOps — every script that talks to the production stack must use the SAME
# compose model as the deploy.
#
# THE BUG THIS PREVENTS, IN FULL
# ------------------------------
# `deploy/vps-deploy.sh` originally built and started the stack WITHOUT
# `docker-compose.otel.yml`, then ran its "no host ports published" check against
# that narrower model. The stack it validated was not the stack it deployed:
# `up` recreated `api` with OTEL_EXPORTER_OTLP_ENDPOINT empty, the collector,
# Prometheus and Jaeger were reported as orphans, tracing silently switched off,
# and the follow-up observability step failed with "no trace in Jaeger" on a
# deploy that had printed a green tick.
#
# It was fixed by giving that script a single COMPOSE_FILES array. It was NOT
# fixed in the three other scripts that talk to the same stack, and the next
# deploy proved it:
#
#     §1.10  ✗ no trace in Jaeger for this run
#            ✗ it needs OTEL_EXPORTER_OTLP_ENDPOINT, which only comes from
#              docker-compose.otel.yml
#
# — a check blaming the deploy for a gap the CHECK's own compose model created.
#
# A comment saying "keep these in step" is not a mechanism. This is: the file set
# is defined once, and every script is asserted to use it.
#
# Run: ./scripts/check-deploy-compose-model.test.sh   (wired into CI Tooling Guards)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

PASSED=0
FAILED=0

ok()   { PASSED=$((PASSED + 1)); printf '  ✓ %s\n' "$1"; }
fail() { FAILED=$((FAILED + 1)); printf '  ✗ %s\n' "$1" >&2; }

# ── 1. The canonical file set ────────────────────────────────────────────────
# Read from the deploy script rather than restated here: a test that hardcodes
# its own copy of the answer passes while the thing it guards drifts.
DEPLOY="deploy/vps-deploy.sh"
if [ ! -f "$DEPLOY" ]; then
  fail "deploy/vps-deploy.sh is missing entirely"
  printf '\n%s passed, %s failed\n' "$PASSED" "$FAILED"
  exit 1
fi

CANONICAL="$(grep -E '^COMPOSE_FILES=' "$DEPLOY" | head -1)"
if [ -z "$CANONICAL" ]; then
  fail "could not read COMPOSE_FILES from $DEPLOY — the anchor for this whole check"
  printf '\n%s passed, %s failed\n' "$PASSED" "$FAILED"
  exit 1
fi
ok "canonical file set read from the deploy: ${CANONICAL#COMPOSE_FILES=}"

# The overlay must be IN that set. If someone removes it, every script below
# becomes consistently wrong, which is the quietest possible failure.
case "$CANONICAL" in
  *docker-compose.otel.yml*) ok "the observability overlay is part of the deployed model" ;;
  *) fail "COMPOSE_FILES in $DEPLOY does not include docker-compose.otel.yml — API tracing would be off" ;;
esac

# ── 2. Every script that reaches the production stack uses it ────────────────
# These are the scripts that run `compose` against the VPS stack. Each must
# include the overlay in its default command.
SCRIPTS="
deploy/vps-deploy.sh
deploy/staging-rehearsal.sh
deploy/post-deploy-check.sh
deploy/rls-provision.sh
"

for script in $SCRIPTS; do
  [ -f "$script" ] || { fail "$script is missing"; continue; }

  # Find the default compose command. Scripts name it COMPOSE or COMPOSE_BASE;
  # either is fine, and both are the ${FLOWOPS_COMPOSE_CMD:-...} fallback that
  # decides what runs when the operator does not override it.
  default_cmd="$(grep -E '^(COMPOSE|COMPOSE_BASE)="\$\{FLOWOPS_COMPOSE_CMD:-' "$script" | head -1)"

  if [ -z "$default_cmd" ]; then
    fail "$script has no COMPOSE/COMPOSE_BASE default command — cannot verify its compose model"
    continue
  fi

  case "$default_cmd" in
    *docker-compose.otel.yml*)
      ok "$(basename "$script") includes the observability overlay"
      ;;
    *'COMPOSE_FILES[*]'*)
      # The stronger form: the script defines the file set ONCE and references it,
      # so its compose commands cannot drift from its own definition. That is only
      # correct if that array carries the overlay — asserted above for the deploy
      # script, and re-asserted here so the indirection cannot hide a gap.
      if grep -qE '^COMPOSE_FILES=.*docker-compose\.otel\.yml' "$script"; then
        ok "$(basename "$script") uses a single COMPOSE_FILES array that includes the overlay"
      else
        fail "$(basename "$script") references COMPOSE_FILES but that array omits docker-compose.otel.yml"
      fi
      ;;
    *)
      fail "$(basename "$script") runs compose WITHOUT docker-compose.otel.yml:
      $default_cmd
      It inspects a stack that is not the one deployed. Add:
        -f docker-compose.otel.yml"
      ;;
  esac
done

# ── 3. No second, hardcoded compose invocation sends the reader astray ───────
# An error message telling an operator to run a compose command without the
# overlay recreates the fault by hand, at the moment they are already debugging.
# Only commands that RECREATE containers matter — `logs`, `config` and `ps` are
# read-only, and quoting a shorter form for those is not a hazard.
bad_hints="$(grep -nE 'docker compose -f docker-compose\.yml -f deploy/docker-compose\.vps\.yml[[:space:]]+\\\\?$' -A2 deploy/*.sh 2>/dev/null \
  | grep -E 'up -d|force-recreate|restart' | head -5 || true)"

if [ -n "$bad_hints" ]; then
  fail "a suggested command would recreate the stack without the otel overlay:
$bad_hints"
else
  ok "no suggested command recreates the stack without the overlay"
fi

# ── 4. The rehearsal's own claim about the overlay stays true ────────────────
# §1.10 prints "it needs OTEL_EXPORTER_OTLP_ENDPOINT, which only comes from
# docker-compose.otel.yml". That claim is load-bearing advice; if the base file
# ever starts setting the endpoint, the message becomes a lie that sends someone
# to the wrong file.
base_default="$(grep -E '^\s+OTEL_EXPORTER_OTLP_ENDPOINT:' docker-compose.yml | head -1)"
case "$base_default" in
  *'OTEL_EXPORTER_OTLP_ENDPOINT: ${OTEL_EXPORTER_OTLP_ENDPOINT:-}'*)
    ok "the base compose file still leaves the OTLP endpoint empty (the advice holds)"
    ;;
  *)
    fail "docker-compose.yml now sets OTEL_EXPORTER_OTLP_ENDPOINT ($base_default).
      §1.10 tells operators 'only docker-compose.otel.yml sets this' — update that
      message, or tracing will look configured when it is not."
    ;;
esac

overlay_sets="$(grep -cE 'OTEL_EXPORTER_OTLP_ENDPOINT: \$\{OTEL_EXPORTER_OTLP_ENDPOINT:-http' docker-compose.otel.yml || true)"
if [ "$overlay_sets" -ge 1 ]; then
  ok "the overlay provides a default endpoint for compose to merge"
else
  fail "docker-compose.otel.yml no longer defaults OTEL_EXPORTER_OTLP_ENDPOINT — the overlay is meant to be the thing that sets it"
fi

# ── summary ──────────────────────────────────────────────────────────────────
printf '\n%s passed, %s failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ] || exit 1
