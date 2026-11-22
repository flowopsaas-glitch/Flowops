#!/usr/bin/env bash
#
# FlowOps — assert a merged Compose config publishes no host ports.
#
# The VPS/production posture is "tunnel-only": cloudflared reaches the
# containers over the Docker network by service name, so nothing should be
# bound to a host interface. This script catches the failure mode where an
# override file *looks* like it removes ports but Compose's list-merge rules
# keep the base file's bindings (see deploy/docker-compose.vps.yml).
#
# Usage:
#   ./scripts/check-compose-ports.sh -f docker-compose.yml -f deploy/docker-compose.vps.yml
#   ALLOW_LOOPBACK=1 ./scripts/check-compose-ports.sh -f docker-compose.yml -f docker-compose.prod.yml
#
# Env:
#   ALLOW_LOOPBACK=1   permit ports bound explicitly to 127.0.0.1 / ::1
#   ALLOWED_LOOPBACK_SERVICES=prometheus,jaeger,otel-collector
#                      permit loopback-only bindings, but only for the named
#                      services. Every other service must still publish nothing.
#                      This exists because the deploy script used to run this
#                      check WITHOUT the observability overlay and report a
#                      clean bill of health for a compose model that was not the
#                      one running; then the real `up` used the overlay, which
#                      binds 127.0.0.1 on purpose, and the posture was never
#                      re-verified. Naming the services keeps the exception as
#                      narrow as the documented one.
#   COMPOSE_MIN_VERSION  minimum Docker Compose release (default 2.24.4 —
#                        the release that understands !reset / !override)
#
# Exit codes:
#   0  no unexpected host port bindings
#   1  host port bindings found (or Compose too old / config invalid)
#   2  bad usage
#
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

COMPOSE_MIN_VERSION="${COMPOSE_MIN_VERSION:-2.24.4}"
ALLOW_LOOPBACK="${ALLOW_LOOPBACK:-0}"
ALLOWED_LOOPBACK_SERVICES="${ALLOWED_LOOPBACK_SERVICES:-}"

if [[ $# -eq 0 ]]; then
  echo "usage: $0 -f <compose file> [-f <compose file> ...]" >&2
  exit 2
fi

die() { printf '\033[1;31m✗ %s\033[0m\n' "$*" >&2; exit 1; }
ok()  { printf '\033[1;32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m! %s\033[0m\n' "$*"; }

command -v python3 >/dev/null || die "python3 is required to parse the merged compose config"

# ── 1. Compose version gate ──────────────────────────────────────────────────
# `!reset` needs Compose 2.24+, `!override` needs 2.24.4+. Older releases
# either error on the tag or silently ignore it, re-publishing host ports.
command -v docker >/dev/null      || die "docker not installed"
docker compose version >/dev/null || die "docker compose v2 plugin not installed"

COMPOSE_VERSION="$(docker compose version --short 2>/dev/null || true)"
COMPOSE_VERSION="${COMPOSE_VERSION#v}"
[[ -n "$COMPOSE_VERSION" ]] || die "could not determine docker compose version"

if ! printf '%s\n%s\n' "$COMPOSE_MIN_VERSION" "$COMPOSE_VERSION" | sort -V -C; then
  die "Docker Compose >= ${COMPOSE_MIN_VERSION} required, found ${COMPOSE_VERSION}.
       docker-compose.vps.yml / docker-compose.prod.yml use !reset / !override
       to unbind host ports; older Compose merges port lists instead.
       Upgrade: sudo apt-get update && sudo apt-get install -y docker-compose-plugin"
fi
ok "Docker Compose ${COMPOSE_VERSION} (>= ${COMPOSE_MIN_VERSION})"

# ── 2. Resolve the merged config ─────────────────────────────────────────────
#
# STDOUT AND STDERR ARE CAPTURED SEPARATELY, AND THAT IS THE WHOLE POINT.
#
# This used to be `config --format json 2>&1`, which folded Compose's
# diagnostics into the document being parsed. Compose warns on stderr whenever
# the host .env is incomplete — the production VPS emits
#
#     WARN[0000] The "SMTP_PASS" variable is not set. Defaulting to a blank string.
#
# — so the merged stream began with that line instead of `{` and json.load
# failed with "Expecting value: line 1 column 1 (char 0)". The deploy died in
# pre-flight blaming the compose files, and it failed on exactly the host that
# matters and nowhere else, because everywhere else the .env is complete.
#
# A warning is not a failure and must not become one: stdout is the document,
# stderr is a note, and only a non-zero exit is an error.
CONFIG_ERR="$(mktemp)"
trap 'rm -f "$CONFIG_ERR"' EXIT

if ! CONFIG_JSON="$(docker compose "$@" config --format json 2>"$CONFIG_ERR")"; then
  die "docker compose config failed for: $*
$(cat "$CONFIG_ERR")"
fi

# Compose warnings are worth SHOWING — swallowing the SMTP_PASS line would just
# move the surprise to whichever step reads that variable next — but they are
# context, never part of the JSON.
if [[ -s "$CONFIG_ERR" ]]; then
  warn "docker compose wrote to stderr while rendering the config (not fatal, not parsed):"
  sed 's/^/    /' "$CONFIG_ERR" >&2
fi

# Belt and braces: something that does not begin with `{` is not the document,
# and saying so here beats a json traceback (or a silent PASS on empty input,
# which `json.load` of an empty string would also have produced as an error —
# but which a future `|| true` could turn into a green check).
if [[ "${CONFIG_JSON:0:1}" != "{" ]]; then
  die "docker compose config produced no JSON object on stdout (got: ${CONFIG_JSON:0:120})"
fi

# ── 3. Assert no host-facing ports ───────────────────────────────────────────
printf '%s' "$CONFIG_JSON" | ALLOW_LOOPBACK="$ALLOW_LOOPBACK" \
  ALLOWED_LOOPBACK_SERVICES="$ALLOWED_LOOPBACK_SERVICES" python3 -c '
import json, os, sys

allow_loopback = os.environ.get("ALLOW_LOOPBACK") == "1"
allowed_services = {
    name.strip()
    for name in (os.environ.get("ALLOWED_LOOPBACK_SERVICES") or "").split(",")
    if name.strip()
}
try:
    cfg = json.load(sys.stdin)
except json.JSONDecodeError as exc:
    print("could not parse compose config as JSON: %s" % exc, file=sys.stderr)
    sys.exit(1)

offenders = []
allowed = []
for name, svc in sorted((cfg.get("services") or {}).items()):
    for port in (svc.get("ports") or []):
        published = port.get("published")
        if published in (None, ""):
            continue  # container-internal port only (expose-style) - fine
        host_ip = port.get("host_ip") or "0.0.0.0"
        target = port.get("target")
        proto = port.get("protocol") or "tcp"
        entry = "%-16s %s:%s -> %s/%s" % (name, host_ip, published, target, proto)
        loopback_only = host_ip in ("127.0.0.1", "::1", "localhost")
        if loopback_only and (allow_loopback or name in allowed_services):
            allowed.append(entry)
        else:
            offenders.append(entry)

if allowed:
    print("Loopback-only bindings (permitted by ALLOW_LOOPBACK / ALLOWED_LOOPBACK_SERVICES):")
    for entry in allowed:
        print("  " + entry)
    print()

if offenders:
    print("FAIL: these services publish ports on a non-loopback host interface:")
    for entry in offenders:
        print("  " + entry)
    print()
    print("Compose APPENDS list fields across -f files. To remove a binding set")
    print("in a base file, the override must use `ports: !reset []` (or")
    print("`ports: !override [...]` to replace it) - a bare `ports: []` is a no-op.")
    sys.exit(1)

print("PASS: no host ports published (tunnel-only posture intact)")
'
