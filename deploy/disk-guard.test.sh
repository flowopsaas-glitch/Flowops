#!/usr/bin/env bash
#
# FlowOps — behaviour tests for deploy/disk-guard.sh.
#
# This script prunes Docker data, and it now runs inside `vps-deploy.sh` before
# every build. So the questions that matter are about refusal and scope, not
# about the happy path:
#
#   - below the soft threshold it must touch NOTHING;
#   - in --safe-only mode (what the deploy runs) it must never prune `-a`;
#     that deletes the previous release, i.e. the rollback target;
#   - it must never prune volumes — the database and the backups live there;
#   - above the hard threshold it must exit 3 so the deploy stops, rather than
#     writing images onto a filesystem Postgres also needs;
#   - an unreadable df must not abort anything.
#
# `df` and `docker` are stubbed: no Docker daemon, no privileged pruning, no
# network.
#
# Run: ./deploy/disk-guard.test.sh   (wired into CI Tooling Guards)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMPROOT="$(mktemp -d)"
cleanup() { rm -rf "$TMPROOT"; }
trap cleanup EXIT

PASSED=0
FAILED=0
ok() { echo "  PASS  $1"; PASSED=$((PASSED + 1)); }
no() { echo "  FAIL  $1"; FAILED=$((FAILED + 1)); }
section() { echo ""; echo "$1"; }
assert_contains() { case "$1" in *"$2"*) ok "$3" ;; *) no "$3 (missing: '$2')" ;; esac; }
assert_not_contains() { case "$1" in *"$2"*) no "$3 (unexpected: '$2')" ;; *) ok "$3" ;; esac; }
assert_eq() { if [ "$1" = "$2" ]; then ok "$3"; else no "$3 (expected '$2', got '$1')"; fi; }

# $1 = used% for the first read, $2 = used% for every later read (default: same)
new_sandbox() {
  local d first_pct="${1:-50}" later_pct="${2:-$1}"
  d="$(mktemp -d "$TMPROOT/case.XXXXXX")"
  mkdir -p "$d/bin" "$d/repo/deploy"
  cp "$REPO_ROOT/deploy/disk-guard.sh" "$d/repo/deploy/"
  chmod +x "$d/repo/deploy/disk-guard.sh"

  # df stub: the first invocation answers $first_pct, later ones $later_pct, so
  # a test can prove the script re-measures after pruning.
  cat >"$d/bin/df" <<STUB
#!/usr/bin/env bash
n=\$(cat "$d/df-count" 2>/dev/null || echo 0)
n=\$((n + 1)); echo "\$n" >"$d/df-count"
if [ "\$n" -le 1 ]; then
  pct="$first_pct"
else
  pct="$later_pct"
fi
case "\$*" in
  *-Pk*) printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 23068672 10000000 %s %s%% /\n' "\$((23068672 - 10000000))" "\$pct" ;;
  *)     printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 23068672 10000000 13068672 %s%% /\n' "\$pct" ;;
esac
STUB

  # docker stub: records what was pruned.
  cat >"$d/bin/docker" <<STUB
#!/usr/bin/env bash
echo "docker \$*" >>"$d/calls"
exit 0
STUB

  chmod +x "$d/bin/df" "$d/bin/docker"
  echo "$d"
}

run_guard() { # $1 = sandbox, rest = args. Sets OUT and RC.
  local d="$1"; shift
  OUT="$(cd "$d/repo" && PATH="$d/bin:$PATH" ./deploy/disk-guard.sh "$@" 2>&1)"
  RC=$?
  CALLS="$(cat "$d/calls" 2>/dev/null || true)"
}

# ── 1. below the soft threshold nothing is touched ──────────────────────────
section "below the soft threshold"
D="$(new_sandbox 50)"
run_guard "$D"
assert_eq "$RC" "0" "exits 0"
assert_eq "$CALLS" "" "no docker command was run"
assert_contains "$OUT" "Nothing to do" "says there was nothing to do"

# ── 2. the safe tier prunes cache, never images-to-be-deleted wholesale ─────
section "soft threshold, safe tier"
D="$(new_sandbox 86 60)"
run_guard "$D"
assert_eq "$RC" "0" "exits 0 after reclaiming"
assert_contains "$CALLS" "docker image prune -f" "prunes dangling images"
assert_contains "$CALLS" "docker builder prune -f" "prunes the build cache"
assert_contains "$OUT" "reclaimed" "reports how much was reclaimed"
assert_contains "$OUT" "Root filesystem usage: 86%" "reports the starting usage"
assert_contains "$OUT" "After safe prune: 60%" "re-measures after pruning"

# ── 3. --safe-only must never delete the rollback target ────────────────────
section "--safe-only scope"
D="$(new_sandbox 88 70)"
run_guard "$D" --safe-only
assert_eq "$RC" "0" "exits 0 when the reclaim brought it below the hard line"
assert_contains "$CALLS" "docker builder prune -f" "still reclaims the build cache"
assert_not_contains "$CALLS" "image prune -a" "never prunes all unused images (the rollback target)"
assert_not_contains "$CALLS" "volume prune" "never prunes volumes (the database and its backups)"
assert_contains "$OUT" "Safe reclaim complete" "says the safe reclaim sufficed"

# ── 4. still above the hard line: stop the deploy ───────────────────────────
section "--safe-only above the hard threshold"
D="$(new_sandbox 96 95)"
run_guard "$D" --safe-only
assert_eq "$RC" "3" "exits 3 so the deploy stops"
assert_contains "$OUT" "STILL at/above the hard threshold" "says the reclaim was not enough"
assert_contains "$OUT" "docker system df" "names the first diagnostic command"
assert_contains "$OUT" "docker image prune -a -f" "names the next step, and that it costs rollback targets"
assert_not_contains "$CALLS" "image prune -a" "the refusal itself does not delete anything further"

# ── 5. the cron path still escalates, exactly as before ─────────────────────
section "cron path (no flags)"
D="$(new_sandbox 96 92)"
# The aggressive branch walks the filesystem with `du`; the stub PATH does not
# cover that, so the run is bounded and the ASSERTION is on the decision line,
# which is printed before the walk.
OUT="$(cd "$D/repo" && PATH="$D/bin:$PATH" timeout 8 ./deploy/disk-guard.sh 2>&1 || true)"
assert_contains "$OUT" "Aggressive reclaim" "escalates above the hard threshold"
# The docker stub records to a file, not to stdout, so this assertion survives
# the timeout that stops the `du` walk.
assert_contains "$(cat "$D/calls" 2>/dev/null || true)" "docker image prune -a -f" \
  "prunes all unused images on the cron path"

# ── 6. an unreadable df must not stop a deploy ──────────────────────────────
section "unreadable df"
D="$(new_sandbox 50)"
cat >"$D/bin/df" <<'STUB'
#!/usr/bin/env bash
echo "df: cannot read table of mounted file systems" >&2
exit 1
STUB
chmod +x "$D/bin/df"
run_guard "$D" --safe-only
assert_eq "$RC" "0" "exits 0 rather than blocking the deploy"
assert_contains "$OUT" "Could not read root filesystem usage" "says why it did nothing"
assert_eq "$CALLS" "" "pruned nothing on an unreadable df"

# ── 7. a nonsense percentage is refused, not compared ──────────────────────
section "unparseable percentage"
D="$(new_sandbox 50)"
cat >"$D/bin/df" <<'STUB'
#!/usr/bin/env bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda1 23068672 100 200 -\n'
STUB
chmod +x "$D/bin/df"
run_guard "$D" --safe-only
assert_eq "$RC" "0" "exits 0"
assert_eq "$CALLS" "" "pruned nothing when the percentage was not a number"

# ── 8. unknown flags are refused ───────────────────────────────────────────
section "flags"
D="$(new_sandbox 50)"
run_guard "$D" --force
assert_eq "$RC" "2" "an unknown flag exits 2"

echo ""
echo "disk-guard.test.sh — $PASSED passed, $FAILED failed"
[ "$FAILED" -eq 0 ] || exit 1
exit 0
