#!/usr/bin/env bash
#
# FlowOps — behaviour tests for deploy/backup-to-r2.sh.
#
# No Docker, no network, no R2 credentials. `docker` and `rclone` are stubbed on
# PATH, so what runs here is the script's real verification and upload logic
# with fake hands.
#
# What is pinned, and why each one is worth a test:
#
#   1. THE HEADER CHECK. This is the bug that made an operator distrust a good
#      backup. `zcat "$f" | head -c 4096 | grep -q "PostgreSQL database dump"`
#      is wrong under `set -o pipefail`: `head` exits after 4096 bytes, `zcat`
#      is killed by SIGPIPE (141), pipefail makes the pipeline non-zero, and the
#      `if !` reports it as "dump does not look like a pg_dump file". The dump
#      was healthy. The check was broken and asserted the opposite of the truth,
#      which is the worst property a safety check can have — it is the same
#      shape as the empty-encryption-key incident, where a green deploy hid a
#      broken feature.
#
#      It survived because the script shipped without the executable bit, so no
#      run ever reached the line. Two latent defects, each masking the other.
#
#   2. THE REFUSALS. A backup is only worth having if the script refuses to
#      upload a bad one: a dump with no pg_dump header, and a dump too small to
#      be real (the classic "auth error piped into gzip"). Each refusal is a
#      test, and each one also asserts that nothing was uploaded — a script that
#      detects a bad dump and uploads it anyway is worse than one that does not
#      look.
#
#   3. THE HAPPY PATH. The regression test for (1) is the positive case: a
#      well-formed dump must reach the upload. On the broken version this case
#      died at verification and never called rclone at all.
#
# Run:  ./deploy/backup-to-r2.test.sh     (also wired into the CI Tooling Guards job)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$REPO_ROOT/deploy/backup-to-r2.sh"

TMPROOT="$(mktemp -d)"
cleanup() { rm -rf "$TMPROOT"; }
trap cleanup EXIT

if [ ! -f "$SCRIPT" ]; then
  echo "FAIL: $SCRIPT not found" >&2
  exit 1
fi

PASSED=0
FAILED=0
ok()  { echo "  PASS  $1"; PASSED=$((PASSED + 1)); }
no()  { echo "  FAIL  $1"; FAILED=$((FAILED + 1)); }
section() { echo ""; echo "$1"; }

# ── a sandbox per case: stubs on PATH + a capture dir for the upload ─────────

new_case() {
  local d
  d="$(mktemp -d "$TMPROOT/case.XXXXXX")"
  mkdir -p "$d/bin" "$d/capture"
  : >"$d/stub.log"

  # `docker` stands in for `docker exec … pg_dump …`: emit the fixture.
  cat >"$d/bin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >>"$STUB_LOG"
[ -n "${DUMP_FIXTURE:-}" ] && cat "$DUMP_FIXTURE"
exit 0
STUB

  # `rclone` stands in for the R2 upload. copyto lands the file in a capture
  # dir so the test can assert on what would have been uploaded — except the
  # destination probe, which the script deletes again and which must therefore
  # never be counted as an uploaded backup.
  #
  # The backend is steerable per case, because the destination check's whole job
  # is to tell four different R2 failures apart:
  #   RCLONE_LSD        present (default) | empty | denied   — what listing shows
  #   RCLONE_LSD_BUCKET the bucket name listing reports
  #   RCLONE_COPYTO_ERROR  text rclone prints, and fails, on upload
  #   RCLONE_READBACK_ERROR  text rclone prints, and fails, on the read-back
  #   RCLONE_READBACK_JUNK=1 the object reads back, with the wrong bytes
  #   RCLONE_DELETEFILE_FAIL  the probe uploaded but cannot be cleaned up
  cat >"$d/bin/rclone" <<'STUB'
#!/usr/bin/env bash
echo "rclone $*" >>"$STUB_LOG"
SIDE="$(dirname "$STUB_LOG")/remote-probe-object"
case "$1" in
  listremotes) echo "flowops-r2:" ;;
  "config")
    echo "Configuration file is stored at:"
    echo "${RCLONE_CONFIG_PATH:-/root/.config/rclone/rclone.conf}" ;;
  lsd)
    case "${RCLONE_LSD:-present}" in
      denied) echo "ERROR : Failed to list buckets: AccessDenied: Access Denied (403)" >&2; exit 1 ;;
      empty) exit 0 ;;
      *) printf '          -1 2026-01-01 00:00:00        -1 %s\n' "${RCLONE_LSD_BUCKET:-flowops-backups}" ;;
    esac
    ;;
  copyto)
    # Two directions. Downloading the probe back (source is the remote) is the
    # read-back proof; uploading it (destination is the remote) is the write
    # proof. They are steerable separately because they fail for different
    # reasons in R2.
    case "$2" in
      *_flowops-probe.txt)
        if [ -n "${RCLONE_READBACK_ERROR:-}" ]; then
          printf 'ERROR : %s\n' "$RCLONE_READBACK_ERROR" >&2
          exit 1
        fi
        if [ "${RCLONE_READBACK_JUNK:-}" = "1" ]; then
          printf 'bytes that are not what was uploaded\n' >"$3"
        else
          cp "$SIDE" "$3"
        fi
        ;;
      *)
        if [ -n "${RCLONE_COPYTO_ERROR:-}" ]; then
          printf 'ERROR : %s\n' "$RCLONE_COPYTO_ERROR" >&2
          exit 1
        fi
        case "$3" in
          *_flowops-probe.txt) cp "$2" "$SIDE" ;;
          *) mkdir -p "$CAPTURE"; cp "$2" "$CAPTURE/$(basename "$3")" ;;
        esac
        ;;
    esac
    ;;
  deletefile)
    if [ "${RCLONE_DELETEFILE_FAIL:-}" = "1" ]; then
      echo "ERROR : deletefile: AccessDenied" >&2
      exit 1
    fi
    ;;
  delete) : ;;
esac
exit 0
STUB

  chmod +x "$d/bin/docker" "$d/bin/rclone"
  echo "$d"
}

# Run the script under test inside a case sandbox. Echoes the exit status.
run_backup() {
  local d="$1"
  (
    export PATH="$d/bin:$PATH"
    export STUB_LOG="$d/stub.log"
    export CAPTURE="$d/capture"
    export DUMP_FIXTURE="$d/dump.sql"
    export R2_TRANSPORT=rclone
    export R2_RCLONE_REMOTE=flowops-r2
    # Caller-overridable: the production layout is "<bucket>/backups", while most
    # cases here only care about the filename. A hard assignment silently ignored
    # the override and made the placement test pass for the wrong reason.
    export R2_RCLONE_PATH="${R2_RCLONE_PATH:-backups}"
    export RETENTION_DAYS=30
    bash "$SCRIPT" >"$d/out.log" 2>&1
  )
  echo "$?"
}

# Run only the destination check. Nothing else about the script changes, so a
# failure here is the check's own verdict, not a dump problem in disguise.
run_check() {
  local d="$1"
  (
    export PATH="$d/bin:$PATH"
    export STUB_LOG="$d/stub.log"
    export CAPTURE="$d/capture"
    export DUMP_FIXTURE="$d/dump.sql"
    export R2_TRANSPORT=rclone
    export R2_RCLONE_REMOTE=flowops-r2
    export R2_RCLONE_PATH="${R2_RCLONE_PATH:-backups}"
    bash "$SCRIPT" --check >"$d/out.log" 2>&1
  )
  echo "$?"
}

uploaded_count() { find "$1/capture" -type f | wc -l | tr -d ' '; }
dumped() { grep -q '^docker ' "$1/stub.log" 2>/dev/null; }

# ── fixtures ────────────────────────────────────────────────────────────────

# Two sizes are load-bearing here, and getting either wrong makes the test lie.
#
#   - GZIPPED size must clear the script's 10KB floor, so the payload has to be
#     incompressible. Random bytes are; a wall of repeated characters collapses
#     to nothing and trips the size check instead of the one under test.
#
#   - UNCOMPRESSED size must exceed the pipe buffer (64KB on Linux). Under the
#     bug, SIGPIPE only happens when `zcat` still has data to write after `head`
#     exits at 4096 bytes — a dump that fits in the buffer is written in full,
#     so no SIGPIPE, and the broken check passes. Measured: 20KB -> status 0,
#     128KB -> status 141.
#
#     That size dependence is why this defect survived every small test anyone
#     might have run, and why it took a real 376KB backup to surface. 256KB is
#     comfortably past the threshold.
random_tail() { head -c 262144 /dev/urandom; }

valid_dump() {
  {
    printf -- '--\n-- PostgreSQL database dump\n--\n\n'
    printf 'SET statement_timeout = 0;\n'
    random_tail
  } >"$1/dump.sql"
}

# Same size, no header: pg_dump wrote something that is not a dump.
headerless_dump() {
  {
    printf -- 'ERROR:  relation "nonexistent" does not exist\n'
    random_tail
  } >"$1/dump.sql"
}

# The "auth error piped into gzip" shape — a few bytes of stderr.
tiny_dump() {
  printf 'pg_dump: error: connection to server failed\n' >"$1/dump.sql"
}

# ── 1. a healthy dump reaches the upload ────────────────────────────────────

section "A healthy dump is uploaded"

d="$(new_case)"; valid_dump "$d"
rc="$(run_backup "$d")"
[ "$rc" -eq 0 ] \
  && ok "script exits 0 on a well-formed dump" \
  || no "script exited $rc on a well-formed dump: $(tail -3 "$d/out.log")"
grep -q "Verification passed" "$d/out.log" \
  && ok "verification passes (the SIGPIPE regression)" \
  || no "verification failed: $(grep -i "aborting\|error" "$d/out.log" | head -2)"
[ "$(uploaded_count "$d")" -eq 1 ] \
  && ok "exactly one file uploaded" \
  || no "expected 1 upload, got $(uploaded_count "$d")"

# ── 1b. backups must not share the assets bucket ────────────────────────────
#
# Until this was a failure, `R2_BUCKET` fell back to `CLOUDFLARE_R2_BUCKET_NAME`,
# so a host configured exactly the way .env.production.example shipped wrote its
# database dumps into the same bucket as its POD signatures, reachable with the
# same token. One leaked upload credential would then reach the customer
# documents AND the backups of their index. An off-box backup sharing a blast
# radius with the thing it protects is not an off-box backup.

section "Backups refuse to share the application's bucket"

d="$(new_case)"; valid_dump "$d"
rc="$(
  export CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills
  export R2_BACKUP_BUCKET=flowops-waybills
  run_check "$d"
)"
[ "$rc" -eq 1 ] \
  && ok "writing into the assets bucket is refused" \
  || no "expected refusal (1), got $rc: $(tail -2 "$d/out.log")"
grep -q "application's file-storage bucket" "$d/out.log" \
  && ok "the refusal says WHICH bucket and why" \
  || no "refusal message missing the reason: $(tail -2 "$d/out.log")"
grep -q "Set R2_BACKUP_BUCKET" "$d/out.log" \
  && ok "the refusal names the variable to set" \
  || no "refusal did not name R2_BACKUP_BUCKET"

# The default must be a DIFFERENT bucket, not the app's. Asserting only that the
# colocated case fails would still pass if the fallback had been swapped for
# another name that happens to collide later.
d="$(new_case)"; valid_dump "$d"
rc="$(
  export CLOUDFLARE_R2_BUCKET_NAME=acme-assets
  unset R2_BACKUP_BUCKET
  run_check "$d"
)"
grep -q "refusing to write backups into 'flowops-backups'" "$d/out.log" \
  && no "an unset R2_BACKUP_BUCKET still inherited the assets bucket" \
  || ok "an unset R2_BACKUP_BUCKET defaults to flowops-backups, not the assets bucket"

# ── 2. a dump with no pg_dump header is refused ─────────────────────────────

section "A dump with no pg_dump header is refused and not uploaded"

d="$(new_case)"; headerless_dump "$d"
rc="$(run_backup "$d")"
[ "$rc" -ne 0 ] \
  && ok "script refuses to upload it" \
  || no "script exited 0 on a headerless dump"
grep -q "does not look like a pg_dump file" "$d/out.log" \
  && ok "refusal names the right reason" \
  || no "refusal did not name the reason"
[ "$(uploaded_count "$d")" -eq 0 ] \
  && ok "nothing uploaded" \
  || no "uploaded $(uploaded_count "$d") file(s) it had just rejected"

# ── 3. a suspiciously small dump is refused ─────────────────────────────────

section "A suspiciously small dump is refused and not uploaded"

d="$(new_case)"; tiny_dump "$d"
rc="$(run_backup "$d")"
[ "$rc" -ne 0 ] \
  && ok "script refuses to upload it" \
  || no "script exited 0 on a tiny dump"
grep -q "suspiciously small" "$d/out.log" \
  && ok "refusal names the right reason" \
  || no "refusal did not name the reason"
[ "$(uploaded_count "$d")" -eq 0 ] \
  && ok "nothing uploaded" \
  || no "uploaded $(uploaded_count "$d") file(s) it had just rejected"

# ── 4. the verification predicate itself ────────────────────────────────────

section "The header check is not a pipefail trap"

# Reject the shape that caused the incident outright. It looks correct, reads
# correct, and is wrong: under pipefail a SIGPIPE from `head` is reported as a
# bad dump. Kept as a guard so nobody reintroduces it while tidying up.
# Comment lines are excluded: the script's own header comment quotes the broken
# shape as a warning, and matching that would flag the very commit that fixed it.
if grep -vE '^[[:space:]]*#' "$SCRIPT" | grep -qE 'zcat[^|]*\|[^|]*head[^|]*\|[^|]*grep'; then
  no "header check is a zcat|head|grep pipeline (SIGPIPE under pipefail)"
else
  ok "header check is not a zcat|head|grep pipeline"
fi

# ── 4b. the destination check ───────────────────────────────────────────────
#
# On 2026-11-20 the rehearsal passed preflight (every R2 variable was set), ran
# for six minutes, took a full dump and then died at §1.7 with
#
#   Failed to copy: failed to prepare upload: operation error S3: CreateBucket,
#   https response error StatusCode: 403 ... AccessDenied
#
# `CreateBucket` is rclone guessing: when these credentials cannot see the
# bucket it assumes the bucket is absent and tries to create it. R2 never
# creates buckets over the S3 API, so that guess always ends in 403 and always
# blames the wrong thing. The cases below pin the two behaviours that fix it:
# the check must prove writability *before* the dump, and it must translate the
# raw S3 error into the actual cause.

section "The destination check proves writability without dumping"

d="$(new_case)"
rc="$(run_check "$d")"
[ "$rc" -eq 0 ] \
  && ok "--check exits 0 when the bucket is writable" \
  || no "--check exited $rc: $(tail -3 "$d/out.log")"
grep -q "destination OK" "$d/out.log" \
  && ok "--check says the destination is writable" \
  || no "--check did not confirm the destination"
dumped "$d" && no "--check dumped the database (it must not)" || ok "--check takes no dump"
grep -qE '^rclone copyto flowops-r2:[^ ]*/_flowops-probe\.txt ' "$d/stub.log"  \
  && ok "the proof is a real write probe, not a listing" \
  || no "no probe object was written"
grep -qE '^rclone deletefile flowops-r2:[^ ]*/_flowops-probe\.txt' "$d/stub.log"  \
  && ok "the probe object is deleted again" \
  || no "the probe object was left in the bucket"
[ "$(uploaded_count "$d")" -eq 0 ] \
  && ok "the probe is not counted as a backup" \
  || no "the probe was captured as an uploaded backup"

section "The probe is written where the hourly scheduler tolerates it"

# item2-r2-runner.sh validates the bucket layout before every upload and aborts
# on any object under backups/ that is not a timestamped dump, and on any
# bucket-root entry that is not `backups/` or an allowlisted probe name. A probe
# inside the backups prefix would therefore let this check break the schedule it
# exists to protect — and only after a killed run, i.e. never in a test that
# watches the happy path.
d="$(new_case)"
rc="$(R2_RCLONE_PATH=flowops-backups/backups run_check "$d")"
[ "$rc" -eq 0 ] || no "exited $rc: $(tail -3 "$d/out.log")"
PROBE_CALLS="$(grep -E '_flowops-probe\.txt' "$d/stub.log")"
case "$PROBE_CALLS" in
  *"flowops-r2:flowops-backups/_flowops-probe.txt"*)
    ok "the probe sits at the bucket root (real R2_RCLONE_PATH layout)" ;;
  *) no "the probe was not written to the bucket root: $(printf '%s' "$PROBE_CALLS" | head -1)" ;;
esac
case "$PROBE_CALLS" in
  *"/backups/_flowops-probe"*|*"backups/backups/_flowops-probe"*)
    no "the probe was written under the backups/ prefix the scheduler validates" ;;
  *) ok "the probe never touches the backups/ prefix" ;;
esac

section "A bucket that is not there is named as missing"

d="$(new_case)"
rc="$(RCLONE_LSD=empty run_check "$d")"
[ "$rc" -eq 2 ] \
  && ok "a missing bucket exits 2 (destination unusable)" \
  || no "expected exit 2 for a missing bucket, got $rc"
grep -q "is not in this account" "$d/out.log" \
  && ok "the message says the bucket is not in the account" \
  || no "the missing bucket was not named: $(tail -2 "$d/out.log")"
grep -q "Create bucket" "$d/out.log" \
  && ok "the fix is spelled out (create the bucket)" \
  || no "no actionable fix was printed"
grep -q "this token sees:" "$d/out.log" \
  && ok "the buckets the token can see are listed (it may be the wrong token)" \
  || no "the reachable buckets were not listed"
grep -q "rclone config:" "$d/out.log" \
  && ok "the rclone config and user are named (root vs operator differs)" \
  || no "the check does not say which config it used"

section "The 2026-11-20 shape: CreateBucket 403 becomes a real diagnosis"

d="$(new_case)"
rc="$(RCLONE_LSD=denied RCLONE_COPYTO_ERROR='failed to prepare upload: operation error S3: CreateBucket, https response error StatusCode: 403, api error AccessDenied: Access Denied' run_check "$d")"
[ "$rc" -eq 2 ] \
  && ok "the failing copy exits 2" \
  || no "expected exit 2, got $rc"
grep -q "does not exist in this R2 account" "$d/out.log" \
  && ok "the cause is named: the bucket does not exist for these credentials" \
  || no "the cause was not named: $(tail -3 "$d/out.log")"
grep -q "R2_BACKUP_BUCKET" "$d/out.log" \
  && ok "the operator is told the variable that changes the destination" \
  || no "no variable was named"
if grep -q "operation error S3" "$d/out.log"; then
  no "the raw rclone error was echoed instead of diagnosed"
else
  ok "the raw rclone error is translated, not copied through"
fi
# The regression guard proper: rclone must never be in a position to create a
# bucket in the first place, which is what --s3-no-check-bucket prevents.
if [ -n "$(grep -E '^rclone copyto ' "$d/stub.log" | grep -v -- '--s3-no-check-bucket')" ]; then
  no "a copy ran without --s3-no-check-bucket (rclone may attempt CreateBucket)"
else
  ok "every copy passes --s3-no-check-bucket, so R2 is never asked to create a bucket"
fi

section "The probe must read back, not just write"

# §1.8 restores from R2. A bucket that accepts writes and refuses reads passes a
# write-only check and fails the restore — worth knowing before the deploy, not
# during it.
d="$(new_case)"
rc="$(run_check "$d")"
[ "$rc" -eq 0 ] && ok "a readable bucket passes" || no "exited $rc: $(tail -3 "$d/out.log")"
grep -qE '^rclone copyto flowops-r2:[^ ]*/_flowops-probe\.txt ' "$d/stub.log"  \
  && ok "the probe object is downloaded again" \
  || no "the probe was never read back"
grep -q "reads back intact" "$d/out.log" \
  && ok "the pass claims exactly what was proven" \
  || no "the success message does not mention the read-back"

d="$(new_case)"
rc="$(RCLONE_READBACK_ERROR='AccessDenied: Access Denied (403)' run_check "$d")"
[ "$rc" -eq 2 ] \
  && ok "an unreadable object fails the check" \
  || no "expected exit 2 for an unreadable object, got $rc"
grep -q "could not be read back intact" "$d/out.log" \
  && ok "the failure names the read, not the write" \
  || no "the read failure was not named: $(tail -2 "$d/out.log")"
grep -q "Object Read & Write" "$d/out.log" \
  && ok "the fix names the permission that is missing" \
  || no "no permission was named"

d="$(new_case)"
rc="$(RCLONE_READBACK_JUNK=1 run_check "$d")"
[ "$rc" -eq 2 ] \
  && ok "an object that reads back with different bytes fails the check" \
  || no "expected exit 2 for a corrupt read-back, got $rc"
grep -q "bytes read back differ" "$d/out.log" \
  && ok "the mismatch is reported as a mismatch" \
  || no "a byte mismatch was not reported"

section "A write denial that is not about creation is described differently"

d="$(new_case)"
rc="$(RCLONE_LSD=denied RCLONE_COPYTO_ERROR='AccessDenied: Access Denied (403)' run_check "$d")"
[ "$rc" -eq 2 ] \
  && ok "the denied write exits 2" \
  || no "expected exit 2, got $rc"
grep -q "cannot write to bucket" "$d/out.log" \
  && ok "a plain denial is reported as a permission problem" \
  || no "the denial was not described: $(tail -2 "$d/out.log")"
if grep -q "does not exist in this R2 account" "$d/out.log"; then
  no "every 403 was reported as a missing bucket (one diagnosis for two causes)"
else
  ok "the two 403 shapes are told apart"
fi

section "A probe that cannot be cleaned up is reported, not hidden"

d="$(new_case)"
rc="$(RCLONE_DELETEFILE_FAIL=1 run_check "$d")"
[ "$rc" -eq 0 ] \
  && ok "a writable bucket still passes when only cleanup failed" \
  || no "expected exit 0, got $rc"
grep -q "could not be deleted" "$d/out.log" \
  && ok "the leftover probe object is called out" \
  || no "a leftover probe object was not reported"
if grep -q "nothing was written or left behind" "$d/out.log"; then
  no "the check claims nothing was left behind while a probe remained"
else
  ok "the check makes no claim about the bucket's state"
fi

section "An unusable destination aborts before the dump"

# The defect this closes cost a six-minute deploy *and* a full dump. The check
# runs first, so the dump never happens.
d="$(new_case)"; valid_dump "$d"
rc="$(RCLONE_LSD=empty run_backup "$d")"
[ "$rc" -eq 2 ] \
  && ok "an unusable destination exits 2" \
  || no "expected exit 2, got $rc"
dumped "$d" && no "a dump was taken for a destination that cannot be written" \
            || ok "no dump is taken for a destination that cannot be written"
grep -q "Dump size" "$d/out.log" \
  && no "the run reached the dump before failing" \
  || ok "the run fails before the dump"
[ "$(uploaded_count "$d")" -eq 0 ] \
  && ok "nothing was uploaded" \
  || no "uploaded $(uploaded_count "$d") file(s)"

section "The upload never asks rclone to create a bucket either"

d="$(new_case)"; valid_dump "$d"
rc="$(run_backup "$d")"
[ "$rc" -eq 0 ] && ok "the healthy path still uploads" || no "exited $rc: $(tail -2 "$d/out.log")"
if [ -n "$(grep -E '^rclone copyto .*\.sql\.gz' "$d/stub.log" | grep -v -- '--s3-no-check-bucket')" ]; then
  no "the backup upload can trigger CreateBucket"
else
  ok "the backup upload passes --s3-no-check-bucket"
fi

section "Arguments are validated"

d="$(new_case)"
rc="$( ( export PATH="$d/bin:$PATH"; bash "$SCRIPT" --chek >"$d/out.log" 2>&1 ); echo $? )"
[ "$rc" -ne 0 ] \
  && ok "an unknown flag is refused" \
  || no "an unknown flag was accepted"
grep -q "Unknown argument" "$d/out.log" \
  && ok "the refusal names the flag" \
  || no "the refusal was silent"

section "The runbook quotes what the tool actually prints"

# VPS-RUNBOOK's verdict table tells an operator to search the log for a string.
# A table that quotes a message the script no longer emits is worse than no
# table: it sends someone looking for a line that can never appear. Both
# directions are pinned here.
RUNBOOK="$REPO_ROOT/deploy/VPS-RUNBOOK.md"
for verdict in \
  "is not in this account" \
  "does not exist in this R2 account" \
  "cannot write to bucket" \
  "could not be read back intact" \
  "the R2 endpoint is unreachable from this host" ; do
  grep -qF "$verdict" "$SCRIPT" \
    && ok "the script prints: $verdict" \
    || no "the runbook documents a verdict the script cannot print: $verdict"
  grep -qF "$verdict" "$RUNBOOK" \
    && ok "the runbook quotes it: $verdict" \
    || no "the script prints a verdict the runbook does not document: $verdict"
done

# ── 5. the script itself ────────────────────────────────────────────────────

section "Script hygiene"

bash -n "$SCRIPT" && ok "bash -n" || no "syntax error"
[ -x "$SCRIPT" ] && ok "is executable" || no "not executable"
grep -q 'set -euo pipefail' "$SCRIPT" && ok "strict mode" || no "not strict"

# ── result ──────────────────────────────────────────────────────────────────

echo ""
echo "───────────────────────────────────────────────────"
if [ "$FAILED" -eq 0 ]; then
  echo "backup-to-r2: ${PASSED} passed, 0 failed"
  exit 0
fi
echo "backup-to-r2: ${PASSED} passed, ${FAILED} failed"
exit 1
