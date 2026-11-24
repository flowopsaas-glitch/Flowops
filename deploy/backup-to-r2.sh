#!/usr/bin/env bash
#
# FlowOps — off-box database backup to Cloudflare R2.
#
# WHY: the postgres-backup container already dumps every 6h into a Docker
# volume ON THE SAME VPS. If that VPS/disk is lost, those backups die with it.
# This script copies a fresh, verified dump OFF the box into Cloudflare R2 so a
# total-host-loss is survivable. Run it from cron on the host (see below).
#
# WHAT IT DOES:
#   1. Takes a fresh gzip dump straight from the running postgres container.
#   2. Verifies the dump is non-trivial and gunzip-valid (a corrupt dump is
#      worse than no dump because it gives false confidence).
#   3. Uploads it to R2 under backups/YYYY/MM/.
#   4. Prunes remote objects older than RETENTION_DAYS.
#
# TRANSPORTS (R2_TRANSPORT=auto|aws|rclone):
#   aws    — aws CLI v2 with the app's CLOUDFLARE_R2_* env creds.
#   rclone — an rclone remote already configured on this host (root's config
#            lives at /root/.config/rclone/rclone.conf by default). Credentials
#            stay inside the rclone config — nothing to export, nothing to
#            paste anywhere.
#   auto   — aws when the creds are in the environment, else rclone.
#
# REQUIREMENTS ON THE HOST:
#   - docker (to reach the flowops-postgres-1 container)
#   - awscli v2  OR  rclone, depending on the transport
#   - aws: the R2 credentials + bucket from your .env (same ones the app uses)
#   - rclone: `rclone listremotes` shows your R2 remote (no env needed)
#
# ─────────────────────────────────────────────────────────────────────────────
# ⚠️  DO NOT INSTALL THIS SCRIPT AS /usr/local/bin/flowops-backup-r2.  ⚠️
# ─────────────────────────────────────────────────────────────────────────────
# That filename belongs to deploy/item2-r2-runner.sh, which is what actually
# runs on the VPS and what owns the root crontab. This header used to recommend
# `cp deploy/backup-to-r2.sh /usr/local/bin/flowops-backup-r2` followed by a
# no-argument cron entry. Following it on 2026-11-14 overwrote the installed
# runner and broke the off-box backup, because:
#
#   1. this script takes NO arguments, so the weekly job that should have run
#      `--verify-local` ran a backup instead — the restore proof silently became
#      a second backup, and still exited 0;
#   2. the copy predated the SIGPIPE fix, so the run died with "dump does not
#      look like a pg_dump file" on a perfectly healthy dump.
#
# The system reported success while doing the wrong job. Both scripts dump,
# validate and upload to R2, so the overlap is easy to miss — but only the item2
# runner is installed, scheduled, and covered by the restore proof.
#
# THIS SCRIPT IS A STANDALONE/AD-HOC TOOL. Use it for a one-off manual push:
#   ./deploy/backup-to-r2.sh
#
# TO INSTALL OR REPAIR THE SCHEDULED BACKUP, use the item2 runner instead:
#   install -o root -g root -m 0750 deploy/item2-r2-runner.sh /usr/local/bin/flowops-backup-r2
# See deploy/VPS-RUNBOOK.md for the schedule and the verification steps.
#
#   ./deploy/backup-to-r2.sh --check      # is the destination actually usable?
#
# --check dumps NOTHING and needs no database. It answers the one question the
# env vars cannot: can these credentials write an object to this bucket and read
# it back, right now?
#
# WHY IT EXISTS. On 2026-11-20 the rehearsal reached §1.7 and died with
#
#   ERROR : ... Failed to copy: failed to prepare upload: operation error S3:
#           CreateBucket, https response error StatusCode: 403 ... AccessDenied
#
# "CreateBucket" is rclone guessing: its S3 backend asks whether the bucket
# exists, and when the credentials cannot see it (an R2 token is scoped to
# specific buckets at creation) rclone assumes it does not and tries to create
# it. R2's S3 API can never create a bucket, so that attempt is always a 403 —
# and the message points at credentials rather than at the real fix, which is
# "the bucket does not exist, or this token is scoped to a different one".
#
# The rehearsal had already claimed a destination was configured: it checked
# that env vars were non-empty. Presence of a key is not proof of a writable
# bucket, and finding that out after a six-minute deploy is a design defect, so
# the rehearsal's preflight now runs this check before step 1.0.
#
# Exit codes: 0 ok · 1 usage/environment error · 2 destination unusable
#             (the reason and the fix are printed).
#
# CONFIG knobs (all optional):
#   R2_BACKUP_BUCKET   — bucket name (default: flowops-backups)
#   R2_RCLONE_REMOTE   — rclone remote name (auto-picked when only one exists)
#   R2_RCLONE_PATH     — path inside the remote (default: ${R2_BACKUP_BUCKET}/backups;
#                        set R2_RCLONE_PATH=backups if the remote root IS the bucket)
#   RETENTION_DAYS     — remote prune age (default: 30)
#   R2_TRANSPORT       — auto | aws | rclone

set -euo pipefail

log() { echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*"; }
die() { log "ERROR: $*"; exit 1; }
DEST_UNUSABLE=2

usage() { sed -n '2,/^set -euo/{/^set -euo/d;p}' "$0"; }

CHECK_ONLY=false
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=true ;;
    --help|-h) usage; exit 0 ;;
    *) printf 'Unknown argument: %s (supported: --check)\n' "$arg" >&2; exit 1 ;;
  esac
done

# ── Config (override via environment) ────────────────────────────────────────
PG_CONTAINER="${PG_CONTAINER:-flowops-postgres-1}"
POSTGRES_USER="${POSTGRES_USER:-flowops}"
POSTGRES_DB="${POSTGRES_DB:-flowops}"
# Backups get their OWN bucket. Falling back to CLOUDFLARE_R2_BUCKET_NAME put the
# dumps in the same bucket as the customer documents, reachable with the same app
# token — so one leaked upload credential could delete the POD signatures and the
# backups of their index together. An off-box backup that shares a blast radius
# with the thing it backs up is not an off-box backup.
#
# `R2_BACKUP_BUCKET` is therefore the only accepted name here. It used to fall
# back to the app bucket, and the staging rehearsal merely *mentioned* the
# overlap as an `info`, so a host configured the documented way shipped with the
# two colocated and nothing ever failed.
R2_BUCKET="${R2_BACKUP_BUCKET:-flowops-backups}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
R2_TRANSPORT="${R2_TRANSPORT:-auto}"
R2_RCLONE_REMOTE="${R2_RCLONE_REMOTE:-}"
R2_RCLONE_PATH="${R2_RCLONE_PATH:-${R2_BUCKET}/backups}"

# ── Refuse to write backups into the assets bucket ───────────────────────────
#
# This is the belt to R2_BACKUP_BUCKET's braces: an operator who exports the app
# bucket into R2_BACKUP_BUCKET, or a wrapper script that passes it through,
# would otherwise recreate the colocation this file now avoids by default.
if [ -n "${CLOUDFLARE_R2_BUCKET_NAME:-}" ] && [ "$R2_BUCKET" = "${CLOUDFLARE_R2_BUCKET_NAME}" ]; then
  die "refusing to write backups into '${R2_BUCKET}', which is the application's file-storage bucket. Set R2_BACKUP_BUCKET to a separate bucket so one compromised upload token cannot reach the backups."
fi

# ── Resolve transport ────────────────────────────────────────────────────────
if [ "$R2_TRANSPORT" = "auto" ]; then
  if [ -n "${CLOUDFLARE_R2_ACCESS_KEY_ID:-}" ] \
     && [ -n "${CLOUDFLARE_R2_SECRET_ACCESS_KEY:-}" ] \
     && [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
    R2_TRANSPORT="aws"
  elif command -v rclone >/dev/null 2>&1 && [ -n "$(rclone listremotes 2>/dev/null)" ]; then
    R2_TRANSPORT="rclone"
  else
    die "no transport available: set CLOUDFLARE_R2_* + CLOUDFLARE_ACCOUNT_ID (aws), or configure an rclone remote (rclone config)"
  fi
fi

case "$R2_TRANSPORT" in
  aws)
    command -v aws >/dev/null 2>&1 || die "aws transport selected but the aws CLI is not installed"
    ACCOUNT_ID="${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is required for the aws transport}"
    R2_ENDPOINT="https://${ACCOUNT_ID}.r2.cloudflarestorage.com"
    # R2 uses S3-compatible auth. Map the app's R2 keys onto the aws CLI vars.
    export AWS_ACCESS_KEY_ID="${CLOUDFLARE_R2_ACCESS_KEY_ID:?CLOUDFLARE_R2_ACCESS_KEY_ID is required for the aws transport}"
    export AWS_SECRET_ACCESS_KEY="${CLOUDFLARE_R2_SECRET_ACCESS_KEY:?CLOUDFLARE_R2_SECRET_ACCESS_KEY is required for the aws transport}"
    export AWS_DEFAULT_REGION="auto"
    ;;
  rclone)
    command -v rclone >/dev/null 2>&1 || die "rclone transport selected but rclone is not installed"
    if [ -z "$R2_RCLONE_REMOTE" ]; then
      # `|| true`: `rclone listremotes` exits non-zero on a broken config or a
      # bad binary. Under `set -e` that aborted the backup with no output at all,
      # so the two diagnostics below ("no rclone remotes configured" / "multiple
      # remotes found") could never print — the failing case was the silent one.
      # A backup that stops without saying why is worse than one that says the
      # wrong thing, because nobody knows to look.
      REMOTES="$(rclone listremotes 2>/dev/null | tr -d ':' || true)"
      REMOTE_COUNT="$(printf '%s\n' "$REMOTES" | grep -c . || true)"
      [ "$REMOTE_COUNT" -ge 1 ] || die "no rclone remotes configured (see: rclone listremotes)"
      [ "$REMOTE_COUNT" -eq 1 ] || die "multiple rclone remotes found — set R2_RCLONE_REMOTE to one of: $(printf '%s ' $REMOTES)"
      R2_RCLONE_REMOTE="$REMOTES"
    fi
    log "rclone transport: remote '${R2_RCLONE_REMOTE}', path prefix '${R2_RCLONE_PATH}'"
    ;;
  *)
    die "unknown R2_TRANSPORT='${R2_TRANSPORT}' (use: aws, rclone, or auto)"
    ;;
esac

# ── Destination check (also run on its own with --check) ─────────────────────
#
# One question: can these credentials write an object here and read it back,
# now? Everything below is best-effort diagnosis around one real round trip —
# listing, error codes and bucket names are hints that turn a raw S3 error into
# an instruction.
#
# `--s3-no-check-bucket` on every rclone call is load-bearing: without it,
# rclone asks whether the bucket exists and, when the token cannot see it,
# assumes it does not and attempts CreateBucket — which R2's S3 API always
# rejects with 403, producing an error that blames credentials when the truth
# is "wrong or missing bucket". The probe is the check; creation is never ours.

diagnose_destination_error() {
  local err="$1" bucket="$2" target="$3"
  case "$err" in
    *NoSuchBucket*|*"404"*|*CreateBucket*)
      log "  CAUSE: bucket '${bucket}' does not exist in this R2 account (or is not visible to these credentials)."
      log "  FIX:   Create it — Cloudflare dashboard → R2 → Create bucket → name it '${bucket}' —"
      log "         or point R2_BACKUP_BUCKET at a bucket that already exists."
      ;;
    *AccessDenied*|*"403"*|*Forbidden*)
      log "  CAUSE: these credentials cannot write to bucket '${bucket}'."
      log "         An R2 API token is scoped to specific buckets when it is created,"
      log "         so a token for another bucket sees this one as missing or forbidden."
      log "  FIX:   Create/rotate a token with Object Read & Write on '${bucket}', or set"
      log "         R2_BACKUP_BUCKET to a bucket this token already owns."
      ;;
    *"Could not resolve host"*|*"no such host"*|*timeout*|*"connection refused"*)
      log "  CAUSE: the R2 endpoint is unreachable from this host (DNS, egress or proxy)."
      log "  FIX:   Check outbound HTTPS and DNS, then re-run: $0 --check"
      ;;
    *)
      log "  CAUSE: the write probe failed and the error did not match a known shape."
      log "  RAW:   ${err}"
      ;;
  esac
  # No claim about the bucket's state: a probe that was refused wrote nothing,
  # but a probe that succeeded and then failed to delete did leave an object.
  log "  Probe target: ${target} — no dump was taken."
  return "$DEST_UNUSABLE"
}

# ── Where the probe lives ────────────────────────────────────────────────────
# At the ROOT of the backup bucket, under a fixed name — deliberately NOT under
# the backups/ prefix.
#
# The hourly scheduler (item2-r2-runner.sh) validates the bucket layout before
# it writes anything: any object under backups/ that is not a timestamped
# `flowops_YYYYMMDD_HHMMSS.sql.gz` makes it abort. A probe left behind by a
# killed run (Ctrl-C, a 45s timeout, a dropped connection between write and
# delete) would therefore stop the off-box backup — the check would break the
# very thing it exists to protect. At the root, with a name that scheduler
# explicitly allows, a leftover is inert.
#
# The fixed name is also what keeps probes from accumulating. Its cost is that
# two checks running at the same second can overwrite each other and see a byte
# mismatch; the message says exactly that, and a re-run settles it. That is a
# smaller failure than silently poisoning the scheduler.
#
# The name is pinned against item2-r2-runner.sh's root allowlist by
# deploy/item2-r2-schedule.test.sh — renaming it in one file fails the suite.
PROBE_NAME="_flowops-probe.txt"
# The bucket the uploads land in: the first segment of R2_RCLONE_PATH (which
# defaults to "<bucket>/backups"), falling back to R2_BUCKET when the path is a
# single segment because the remote root already is the bucket.
BUCKET_ROOT="${R2_RCLONE_PATH%%/*}"
[ -n "$BUCKET_ROOT" ] || BUCKET_ROOT="$R2_BUCKET"

check_destination() {
  local probe_file err buckets found probe_ref

  case "$R2_TRANSPORT" in
    rclone)
      probe_ref="${R2_RCLONE_REMOTE}:${BUCKET_ROOT}/${PROBE_NAME}"
      # Which config, and whose? The rehearsal runs as whoever invoked it, and an
      # rclone remote of the same name under a different home directory can hold
      # a token for a different bucket — the shape that makes the same bucket
      # look present to cron (as root) and missing to an operator (as themselves).
      log "rclone config: $(rclone config file 2>/dev/null | tail -1) (running as $(id -un 2>/dev/null || echo unknown))"
      # Hints only: a bucket-scoped token legitimately cannot list buckets, so a
      # failed list proves nothing and must not become a verdict.
      if buckets="$(rclone lsd "${R2_RCLONE_REMOTE}:" 2>&1)"; then
        # `rclone lsd` rows are "-1 <date> <time> -1 <name>"; the name is the
        # last field, not the fourth (that one is the object count).
        found="no"
        while IFS= read -r name; do
          if [ "$name" = "$R2_BUCKET" ]; then found="yes"; fi
        done < <(printf '%s\n' "$buckets" | awk 'NF {print $NF}')
        if [ "$found" = "no" ]; then
          log "ERROR: bucket '${R2_BUCKET}' is not in this account (the token can list buckets, and it is not there)."
          log "  CAUSE: this token sees: $(printf '%s\n' "$buckets" | awk 'NF {print $NF}' | tr '\n' ' ')"
          log "  FIX:   Cloudflare dashboard → R2 → Create bucket → '${R2_BUCKET}', or set R2_BACKUP_BUCKET"
          log "         to one of the buckets listed above."
          return "$DEST_UNUSABLE"
        fi
        log "bucket '${R2_BUCKET}' exists"
      else
        case "$buckets" in
          *AccessDenied*|*403*|*Forbidden*)
            log "note: this token cannot list buckets — normal for a bucket-scoped R2 token; probing '${R2_BUCKET}' directly"
            ;;
          *)
            log "note: bucket listing unavailable; probing '${R2_BUCKET}' directly"
            ;;
        esac
      fi

      local probe_file readback_file
      probe_file="$(mktemp)"
      readback_file="$(mktemp)"
      printf 'flowops destination probe %s\n' "$probe_ref" >"$probe_file"
      if err="$(rclone copyto "$probe_file" "$probe_ref" \
                 --s3-no-check-bucket --retries 1 2>&1)"; then
        # Read it back, byte for byte. §1.8 restores from R2 and a bucket that
        # accepts writes but refuses reads (or silently returns something else)
        # is not a backup destination. This is the same round trip the installed
        # scheduler (item2-r2-runner.sh) performs after every upload.
        err=""
        if ! err="$(rclone copyto "$probe_ref" "$readback_file" \
                      --s3-no-check-bucket --retries 1 2>&1)" \
           || ! cmp -s "$probe_file" "$readback_file"; then
          rm -f "$probe_file" "$readback_file"
          log "ERROR: the probe uploaded to '${R2_BUCKET}' but could not be read back intact."
          log "  CAUSE: ${err:-the bytes read back differ from the bytes written}"
          log "  FIX:   this token needs Object Read & Write on '${R2_BUCKET}' — write-only is not a backup."
          log "         (a restore in §1.8 would fail here, not at 3am.)"
          return "$DEST_UNUSABLE"
        fi
        rm -f "$probe_file" "$readback_file"
        # Leave nothing behind in the bucket: a probe object is not a backup.
        rclone deletefile "$probe_ref" --s3-no-check-bucket >/dev/null 2>&1 \
          || log "note: probe object ${probe_ref} could not be deleted — it is harmless, and the hourly scheduler tolerates it"
        log "destination OK: ${R2_RCLONE_REMOTE}:${BUCKET_ROOT}/ accepts writes and reads back intact"
        return 0
      fi
      rm -f "$probe_file" "$readback_file"
      # `|| true` so the diagnosis prints in full and the verdict is returned
      # explicitly, rather than the exit status short-circuiting under `set -e`.
      diagnose_destination_error "$err" "$R2_BUCKET" "${probe_ref}" || true
      return "$DEST_UNUSABLE"
      ;;
    aws)
      local probe_file readback_file
      probe_file="$(mktemp)"
      readback_file="$(mktemp)"
      probe_ref="s3://${R2_BUCKET}/${PROBE_NAME}"
      printf 'flowops destination probe %s\n' "$probe_ref" >"$probe_file"
      if err="$(aws s3 cp "$probe_file" "$probe_ref" \
                 --endpoint-url "$R2_ENDPOINT" --only-show-errors 2>&1)"; then
        err=""
        if ! err="$(aws s3 cp "$probe_ref" "$readback_file" \
                      --endpoint-url "$R2_ENDPOINT" --only-show-errors 2>&1)" \
           || ! cmp -s "$probe_file" "$readback_file"; then
          rm -f "$probe_file" "$readback_file"
          log "ERROR: the probe uploaded to '${R2_BUCKET}' but could not be read back intact."
          log "  CAUSE: ${err:-the bytes read back differ from the bytes written}"
          log "  FIX:   this token needs Object Read & Write on '${R2_BUCKET}' — write-only is not a backup."
          return "$DEST_UNUSABLE"
        fi
        rm -f "$probe_file" "$readback_file"
        aws s3 rm "$probe_ref" --endpoint-url "$R2_ENDPOINT" \
          --only-show-errors >/dev/null 2>&1 \
          || log "note: probe object ${probe_ref} could not be deleted — it is harmless, and the hourly scheduler tolerates it"
        log "destination OK: s3://${R2_BUCKET}/ (${R2_ENDPOINT}) accepts writes and reads back intact"
        return 0
      fi
      rm -f "$probe_file" "$readback_file"
      diagnose_destination_error "$err" "$R2_BUCKET" "s3://${R2_BUCKET}/ (${R2_ENDPOINT})" || true
      return "$DEST_UNUSABLE"
      ;;
  esac
}

if $CHECK_ONLY; then
  log "Checking the off-box destination (no dump, no database) ..."
  log "bucket: ${R2_BUCKET} (${R2_TRANSPORT} transport)"
  check_destination || exit "$DEST_UNUSABLE"
  exit 0
fi

# The upload path checks first, so a missing bucket is reported as a missing
# bucket instead of as a failed copy halfway through.
check_destination || exit "$DEST_UNUSABLE"

STAMP="$(date +%Y%m%d_%H%M%S)"
YEAR="$(date +%Y)"; MONTH="$(date +%m)"
TMP_DIR="$(mktemp -d)"
LOCAL_FILE="${TMP_DIR}/flowops_${STAMP}.sql.gz"
REMOTE_KEY="backups/${YEAR}/${MONTH}/flowops_${STAMP}.sql.gz"

cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT

# ── 1. Fresh dump from the live container ────────────────────────────────────
log "Dumping ${POSTGRES_DB} from ${PG_CONTAINER} ..."
docker exec "$PG_CONTAINER" pg_dump -U "$POSTGRES_USER" "$POSTGRES_DB" | gzip > "$LOCAL_FILE"

# ── 2. Verify the dump before trusting it ────────────────────────────────────
SIZE_BYTES="$(stat -c%s "$LOCAL_FILE" 2>/dev/null || stat -f%z "$LOCAL_FILE")"
log "Dump size: ${SIZE_BYTES} bytes"
# A real FlowOps dump is comfortably > 10KB even near-empty; anything tiny means
# the dump failed (e.g. auth error piped into gzip).
if [ "$SIZE_BYTES" -lt 10240 ]; then
  die "dump is suspiciously small (<10KB). Aborting — NOT uploading a bad backup."
fi
# gunzip integrity check + confirm it contains real SQL.
if ! gzip -t "$LOCAL_FILE"; then
  die "gzip integrity check failed. Aborting."
fi
# This check must NOT be written as `zcat … | head -c 4096 | grep -q …`.
#
# `head` exits after 4096 bytes, so `zcat` is killed by SIGPIPE (141), and under
# `set -o pipefail` that makes the whole pipeline non-zero — which the old `if`
# then reported as "dump does not look like a pg_dump file". The dump was fine;
# the check was broken, and it said the opposite of the truth. On 2026-11-14 a
# healthy 376KB dump was rejected with that message.
#
# Nobody caught it because the script shipped without the executable bit (see
# the commit that fixed its mode), so no run ever reached this line before.
#
# Capturing the head of the dump into a variable keeps the early SIGPIPE from
# being read as a verdict. The pattern match below is what actually decides.
DUMP_HEADER="$( { zcat "$LOCAL_FILE" | head -c 4096; } 2>/dev/null || true )"
case "$DUMP_HEADER" in
  *"PostgreSQL database dump"*) ;;
  *) die "dump does not look like a pg_dump file. Aborting." ;;
esac
log "Verification passed (valid gzip + pg_dump header)."

# ── 3. Upload to R2 ──────────────────────────────────────────────────────────
log "Uploading via ${R2_TRANSPORT} ..."
case "$R2_TRANSPORT" in
  aws)
    log "  -> r2://${R2_BUCKET}/${REMOTE_KEY}"
    aws s3 cp "$LOCAL_FILE" "s3://${R2_BUCKET}/${REMOTE_KEY}" \
      --endpoint-url "$R2_ENDPOINT" \
      --only-show-errors
    ;;
  rclone)
    log "  -> ${R2_RCLONE_REMOTE}:${R2_RCLONE_PATH}/${YEAR}/${MONTH}/flowops_${STAMP}.sql.gz"
    rclone copyto "$LOCAL_FILE" \
      "${R2_RCLONE_REMOTE}:${R2_RCLONE_PATH}/${YEAR}/${MONTH}/flowops_${STAMP}.sql.gz" \
      --s3-no-check-bucket
    ;;
esac
log "Upload complete."

# ── 4. Prune remote objects older than RETENTION_DAYS ────────────────────────
case "$R2_TRANSPORT" in
  aws)
    CUTOFF="$(date -u -d "${RETENTION_DAYS} days ago" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null \
              || date -u -v-"${RETENTION_DAYS}"d +%Y-%m-%dT%H:%M:%SZ)"
    log "Pruning R2 objects older than ${CUTOFF} ..."
    aws s3api list-objects-v2 \
      --bucket "$R2_BUCKET" --prefix "backups/" \
      --endpoint-url "$R2_ENDPOINT" \
      --query "Contents[?LastModified<'${CUTOFF}'].Key" --output text 2>/dev/null \
      | tr '\t' '\n' | grep -v '^$' | while read -r key; do
          log "  deleting old backup: $key"
          aws s3 rm "s3://${R2_BUCKET}/${key}" --endpoint-url "$R2_ENDPOINT" --only-show-errors
        done || log "  (prune skipped — no old objects or listing unavailable)"
    ;;
  rclone)
    log "Pruning remote objects older than ${RETENTION_DAYS}d under ${R2_RCLONE_REMOTE}:${R2_RCLONE_PATH} ..."
    rclone delete "${R2_RCLONE_REMOTE}:${R2_RCLONE_PATH}" --min-age "${RETENTION_DAYS}d" 2>/dev/null \
      || log "  (prune skipped — no old objects or listing unavailable)"
    ;;
esac

log "DONE. Off-box backup safe in R2 (${R2_TRANSPORT}): ${REMOTE_KEY}"
