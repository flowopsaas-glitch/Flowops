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
# deploy.sh is the one-command entry point named in the README and in
# setup-vps.sh's final instructions; it was running `up -d --build
# --remove-orphans` and `down --remove-orphans` WITHOUT the overlay, which on a
# real host removes prometheus, jaeger and otel-collector. Recipe-style scripts
# that only print a suggested command are not listed here: they are covered by
# the printed-command scan in section 3, which does not assume a variable name.
SCRIPTS="
deploy.sh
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

  # deploy.sh assembles its command conditionally instead of defaulting a single
  # variable: topology first, then the overlay appended. Handle that shape
  # explicitly rather than excluding the entry point from the check.
  if [ -z "$default_cmd" ] && grep -qE '^[[:space:]]*COMPOSE="docker compose -f' "$script"; then
    if grep -qE 'COMPOSE="\$COMPOSE -f docker-compose\.otel\.yml"' "$script"; then
      ok "$(basename "$script") assembles its compose command including the overlay"
      continue
    fi
    fail "$(basename "$script") assembles a compose command without docker-compose.otel.yml"
    continue
  fi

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

# ── 3. No printed compose command recreates the stack without the overlay ────
#
# An error message or a setup banner telling an operator to run `up -d` or
# `down --remove-orphans` without docker-compose.otel.yml does not just mislead:
# executed verbatim, it DELETES the observability stack (they are orphans to that
# model) — while the next check reports "no trace in Jaeger" and blames the app.
#
# Read-only verbs are deliberately exempt. `exec`, `logs`, `ps`, `config` against
# the shorter file set address the same running containers and cannot remove
# anything; demanding the overlay in every log-tailing hint would be noise, and
# noise is how a guard gets deleted.
#
# The previous implementation of this section required a trailing backslash and
# could never match. It was probe-tested: injecting a `up -d --force-recreate`
# hint left the suite green. This one is scanned per line across all deploy
# scripts and the entry point, and does not assume a variable name.
DESTRUCTIVE_RE='(^|[^a-z-])(up[[:space:]]+-d|down[[:space:]]|--remove-orphans|--force-recreate)'
bad_hints=""
for candidate in deploy/*.sh deploy.sh; do
  [ -f "$candidate" ] || continue
  # Skip the test files: they deliberately contain bad strings as fixtures, and
  # the driver itself is not an operator-facing instruction.
  case "$candidate" in *.test.sh) continue ;; esac
  while IFS= read -r line; do
    case "$line" in
      *docker-compose.vps.yml*) ;;
      *) continue ;;
    esac
    case "$line" in
      # Already carries the overlay: correct, whatever the verb.
      *docker-compose.otel.yml*) continue ;;
    esac
    # A compose invocation that is not preceded by the overlay.
    case "$line" in
      *"docker compose -f"*) ;;
      *) continue ;;
    esac
    if printf '%s' "$line" | grep -qE "$DESTRUCTIVE_RE"; then
      bad_hints="${bad_hints}${candidate}: $(printf '%s' "$line" | sed 's/^[[:space:]]*//')
"
    fi
  done < "$candidate"
done

if [ -n "$bad_hints" ]; then
  fail "a compose command without docker-compose.otel.yml can recreate or delete the observability stack:
${bad_hints%%
}
  Add -f docker-compose.otel.yml, or use the script that already builds the full set."
else
  ok "no printed compose command recreates the stack without the overlay"
fi

# deploy.sh is the entry point most likely to be run by hand, and it uses
# --remove-orphans on every up and down. Assert its composed command, assembled
# by a conditional rather than a single line.
if grep -qE 'COMPOSE="\$COMPOSE -f docker-compose\.otel\.yml"' deploy.sh; then
  ok "deploy.sh appends the observability overlay to its compose command"
else
  fail "deploy.sh does not append docker-compose.otel.yml — its --remove-orphans would delete the observability stack"
fi

if grep -qE 'up[[:space:]]+-d[[:space:]]+--build[[:space:]]+--remove-orphans' deploy.sh; then
  ok "deploy.sh's destructive verbs are the reason the overlay assertion above matters"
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

# ── N. Every service must survive a host reboot ──────────────────────────────
#
# Docker's default restart policy is `no`. A service that omits `restart:` is
# started by `compose up` and then NOT brought back when the host reboots.
#
# On 2026-11-23 jaeger, otel-collector and prometheus declared no policy at all,
# while everything in docker-compose.yml and the vps overlay declared `always`
# or `unless-stopped`. Docker is enabled at boot, so a reboot would have
# restored the application and silently left the whole observability stack
# dead — with no error possible, because a container that never started cannot
# log a failure. The stack had been up for weeks, so those containers were old
# rather than restarted, and nothing asserted this.
#
# The three files are merged the way Compose merges them: docker-compose.otel.yml
# has an `api:` block that overrides one key and inherits `restart: always` from
# docker-compose.yml, so judging that file alone reports a missing policy for a
# container that has one.
RESTART_MISSING="$(python3 scripts/check-restart-policies.py 2>/dev/null)" || RESTART_MISSING="__UNREADABLE__"
if [ "$RESTART_MISSING" = "__UNREADABLE__" ]; then
  fail "could not merge the compose files — restart policies unverified"
elif [ -z "${RESTART_MISSING// /}" ]; then
  ok "every service in the merged compose model declares a restart policy"
else
  fail "no restart policy for: ${RESTART_MISSING} — these will NOT come back after a host reboot"
fi

# ── summary ──────────────────────────────────────────────────────────────────
printf '\n%s passed, %s failed\n' "$PASSED" "$FAILED"
[ "$FAILED" -eq 0 ] || exit 1
