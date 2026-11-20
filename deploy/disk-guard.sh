#!/usr/bin/env bash
#
# FlowOps — disk guard. Keeps the VPS from filling up (a full disk stops
# Postgres writes = total outage). Safe to run from cron every few hours.
#
# WHAT IT DOES:
#   1. Reports current root-fs usage.
#   2. If usage >= SOFT_PCT, prunes dangling Docker images + build cache
#      (safe — running containers are untouched).
#   3. If still >= HARD_PCT after that, also prunes ALL unused images and old
#      Docker logs, and prints the biggest offenders so you can act.
#   4. Never touches volumes (your DB data + backups live in volumes) unless
#      you explicitly opt in — it will NOT run `docker volume prune`.
#
# --safe-only: the tier a DEPLOY may run on its own.
#
# `deploy/vps-deploy.sh` calls this before it builds three images, because the
# build cache is what fills the disk. It uses --safe-only deliberately: pruning
# `-a` (every unused image) inside a deploy would delete the previous release
# you would roll back to. The aggressive tier stays a decision a human makes,
# and above HARD_PCT this exits 3 so the deploy stops instead of writing images
# onto a filesystem Postgres also needs.
#
# WHY THIS IS WIRED IN NOW
#
# On 2026-11-20 the host reached 86% (6.2GB of it unused build cache). Nothing
# ran this script — its installation was a header comment suggesting cron — so
# the disk stayed full, the API reported itself degraded, and the deploy refused
# to run. The remediation existed and nothing invoked it.
#
# Exit: 0 nothing to do / reclaimed; 3 (with --safe-only) still at/above HARD_PCT.
#
# INSTALL (run once on the VPS):
#   sudo cp deploy/disk-guard.sh /usr/local/bin/flowops-disk-guard
#   sudo chmod +x /usr/local/bin/flowops-disk-guard
#   # every 4 hours:
#   ( crontab -l 2>/dev/null; echo '17 */4 * * * /usr/local/bin/flowops-disk-guard >> /var/log/flowops-disk.log 2>&1' ) | crontab -

set -euo pipefail

SOFT_PCT="${SOFT_PCT:-75}"   # start reclaiming dangling images/cache here
HARD_PCT="${HARD_PCT:-85}"   # aggressive reclaim + report here
SAFE_ONLY=false

for arg in "$@"; do
  case "$arg" in
    --safe-only) SAFE_ONLY=true ;;
    --help|-h) sed -n '2,/^set -euo/{/^set -euo/d;p}' "$0"; exit 0 ;;
    *) echo "Unknown flag: $arg (use --safe-only)" >&2; exit 2 ;;
  esac
done

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
# `df -P /`: column 5 is "Capacity". Anything unparseable is reported as empty
# and treated as "unknown" — a disk guard must never abort a deploy because df
# printed something unexpected.
usage_pct() { df -P / 2>/dev/null | awk 'NR==2 {gsub("%","",$5); print $5}' || true; }
is_pct() { case "${1:-}" in ''|*[!0-9]*) return 1 ;; *) return 0 ;; esac; }

PCT="$(usage_pct)"
if ! is_pct "$PCT"; then
  log "Could not read root filesystem usage (df said '${PCT:-<nothing>}'). Nothing to do."
  exit 0
fi
log "Root filesystem usage: ${PCT}%"

if [ "$PCT" -lt "$SOFT_PCT" ]; then
  log "Below soft threshold (${SOFT_PCT}%). Nothing to do."
  exit 0
fi

log "At/above soft threshold (${SOFT_PCT}%). Reclaiming dangling images + build cache (safe)..."
before_kb="$(df -Pk / 2>/dev/null | awk 'NR==2 {print $4}' || echo "")"
docker image prune -f >/dev/null 2>&1 || true
docker builder prune -f >/dev/null 2>&1 || true

PCT="$(usage_pct)"
is_pct "$PCT" || PCT=0
after_kb="$(df -Pk / 2>/dev/null | awk 'NR==2 {print $4}' || echo "")"
if is_pct "${before_kb:-}" && is_pct "${after_kb:-}" && [ "$after_kb" -ge "$before_kb" ]; then
  log "After safe prune: ${PCT}% (reclaimed $(( (after_kb - before_kb) / 1024 )) MB)"
else
  log "After safe prune: ${PCT}%"
fi

if $SAFE_ONLY; then
  if [ "$PCT" -ge "$HARD_PCT" ]; then
    log "STILL at/above the hard threshold (${PCT}% >= ${HARD_PCT}%) after reclaiming cache."
    log "The deploy will not write images onto a filesystem Postgres shares."
    log "Free space by hand, then re-run. Safe next steps, largest first:"
    log "  docker system df                 # what is actually using the space"
    log "  docker image prune -a -f         # unused images (removes rollback targets)"
    log "  du -xh /var/lib/docker | sort -rh | head"
    exit 3
  fi
  log "Safe reclaim complete, below the hard threshold (${HARD_PCT}%)."
  exit 0
fi

if [ "$PCT" -ge "$HARD_PCT" ]; then
  log "Still at/above hard threshold (${HARD_PCT}%). Aggressive reclaim of ALL unused images..."
  docker image prune -a -f >/dev/null 2>&1 || true
  # Truncate large container logs (json-file driver) — keeps containers running.
  find /var/lib/docker/containers/ -name '*-json.log' -size +50M -exec truncate -s 0 {} \; 2>/dev/null || true
  PCT="$(usage_pct)"
  log "After aggressive reclaim: ${PCT}%"
  log "Biggest space users (top 10):"
  # Bounded: `du -xh /` walks every inode on the box and can take minutes on a
  # full filesystem — which is exactly when this runs. Twenty seconds of a
  # partial answer beats a cron job that never prints its verdict.
  timeout 20 du -xh / 2>/dev/null | sort -rh | head -10 || true
  log "  (du bounded at 20s; for the real breakdown: docker system df)"
  if [ "$PCT" -ge "$HARD_PCT" ]; then
    log "WARNING: disk STILL at ${PCT}% after full reclaim. Manual investigation needed."
  fi
fi

log "Done. Note: DB data and backups live in Docker VOLUMES and are never pruned by this script."
