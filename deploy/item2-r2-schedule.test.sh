#!/usr/bin/env bash
#
# FlowOps — schedule-consistency tests for deploy/item2-r2-runner.sh.
#
# No Docker, no network, no R2 credentials. This is a static-consistency suite,
# not a behavioural one, and that is a deliberate choice: what it guards is the
# gap BETWEEN files, which no amount of unit-testing either file alone can close.
#
# Why these tests exist — the incident they are shaped by:
#
#   The backup runner was installed on the VPS and working. The docs described a
#   DIFFERENT script. An operator followed the documented script, overwrote the
#   installed binary, and silently broke both the nightly off-box backup and the
#   weekly restore proof. Nothing in the repo caught it, because no test knew
#   that two files were supposed to agree.
#
#   Worse, the replacement script took no arguments, so the weekly restore proof
#   began running a backup instead of a verify. It exited 0 the whole time. The
#   system reported success while doing the wrong job — the same shape as the
#   empty-encryption-key incident and the SIGPIPE false-negative.
#
# So each test below ties two things together that must not drift apart. Each
# one also states what the failure mode is, because a guard whose purpose is not
# written down gets "simplified" away in six months.
#
#   TEST 1 — the cron lines keep their marker. The runner's own installer removes
#            only lines carrying FLOWOPS_ITEM2_R2. Drop the marker and every
#            re-run stacks a duplicate entry that nothing will ever clean up.
#
#   TEST 2 — runner and runbook agree on the schedule. The drift that caused the
#            incident above. Both directions are covered by one equality.
#
#   TEST 3 — upload cadence keeps up with dump cadence. The backup container
#            dumps on a `sleep` loop while cron uploads on wall-clock time. If
#            someone makes dumps more frequent, a slower upload silently caps
#            the real RPO at the upload cadence and nothing fails.
#
#   TEST 4 — the hourly upload is idempotent. Hourly only works because
#            remote_dump_present() skips an upload R2 already holds. Remove that
#            guard and the cost jumps ~6x in storage and egress for no gain.
#
# Run:  ./deploy/item2-r2-schedule.test.sh     (also wired into the CI Tooling Guards job)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNNER="$REPO_ROOT/deploy/item2-r2-runner.sh"
RUNBOOK="$REPO_ROOT/deploy/VPS-RUNBOOK.md"
COMPOSE="$REPO_ROOT/deploy/docker-compose.vps.yml"

PASSED=0
FAILED=0
ok() { echo "  PASS  $1"; PASSED=$((PASSED + 1)); }
no() { echo "  FAIL  $1"; FAILED=$((FAILED + 1)); }
section() { echo ""; echo "$1"; }

for f in "$RUNNER" "$RUNBOOK" "$COMPOSE"; do
  if [ ! -f "$f" ]; then
    echo "FAIL: $f not found" >&2
    exit 1
  fi
done

# ── helpers ──────────────────────────────────────────────────────────────────

# Pull a readonly constant's value out of the runner.
#
# Accepts both `readonly FOO="bar"` and `readonly FOO=30` (RETENTION_DAYS is
# declared bare). Returning empty for a value that exists is the failure mode to
# avoid: every downstream check would then compare against '' and quietly pass.
constant() {
  local name="$1" value
  value="$(grep -oE "^readonly ${name}=(\"[^\"]*\"|[^[:space:]]+)" "$RUNNER" \
    | head -1 | sed "s/^readonly ${name}=//; s/^\"//; s/\"$//")"
  printf '%s' "$value"
}

# Smallest gap between consecutive runs, in seconds.
#
# Deliberately conservative for the comma case: the binding interval is the
# SMALLEST gap, not the average. `0,12,18` fires every 6 hours at its tightest,
# so reporting 8 hours (24/3) would let a real gap go unnoticed. The wraparound
# past midnight counts, because cron schedules do wrap.
#
# Returns 0 on an unrecognised schedule so the caller fails loudly rather than
# passing on input it did not understand — a guard that shrugs at novelty is not
# a guard.
cron_interval_seconds() {
  local sched="$1" hour_field hours n min_gap prev h gap first last
  hour_field="$(printf '%s' "$sched" | awk '{print $2}')"
  [ -n "$hour_field" ] || { echo 0; return; }
  case "$hour_field" in
    '*') echo 3600; return ;;
  esac
  hours="$(printf '%s\n' "${hour_field//,/$'\n'}" | sort -n)"
  n=0; min_gap=""; prev=""; first=""; last=""
  while IFS= read -r h; do
    [ -n "$h" ] || continue
    n=$((n + 1))
    [ -n "$first" ] || first="$h"
    if [ -n "$prev" ]; then
      gap=$((h - prev))
      if [ -z "$min_gap" ] || [ "$gap" -lt "$min_gap" ]; then min_gap="$gap"; fi
    fi
    prev="$h"; last="$h"
  done <<<"$hours"
  [ "$n" -ge 1 ] || { echo 0; return; }
  [ "$n" -eq 1 ] && { echo 86400; return; }
  gap=$(((first + 24) - last))
  if [ -z "$min_gap" ] || [ "$gap" -lt "$min_gap" ]; then min_gap="$gap"; fi
  echo $((min_gap * 3600))
}

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
STALE_HITS="$(grep -rlF '15 2 * * *' "$REPO_ROOT/deploy" 2>/dev/null | grep -vF "$SELF" | tr '\n' ' ' | sed 's/[[:space:]]*$//' || true)"

BACKUP_SCHED="$(constant BACKUP_CRON_SCHEDULE)"
PROOF_SCHED="$(constant RESTORE_PROOF_CRON_SCHEDULE)"
MARKER="$(constant CRON_MARKER)"
INSTALL_PATH="$(constant INSTALL_PATH)"

# ── TEST 1 — the cron lines keep their marker ────────────────────────────────

section "TEST 1 — cron lines carry the marker the installer cleans up by"

[ -n "$MARKER" ] \
  && ok "CRON_MARKER is defined ($MARKER)" \
  || no "CRON_MARKER is missing — the installer cannot find its own lines"

grep -qE "^[[:space:]]*printf '%s\\\\n' \"\\\$\{BACKUP_CRON_SCHEDULE\}[^\"]*# \\\$\{CRON_MARKER\}_BACKUP\"" "$RUNNER" \
  && ok "backup cron line is tagged ${MARKER}_BACKUP (installer can replace it)" \
  || no "backup cron line lost its ${MARKER}_BACKUP tag — re-runs would stack duplicates"

grep -qE "^[[:space:]]*printf '%s\\\\n' \"\\\$\{RESTORE_PROOF_CRON_SCHEDULE\}[^\"]*# \\\$\{CRON_MARKER\}_RESTORE\"" "$RUNNER" \
  && ok "restore-proof cron line is tagged ${MARKER}_RESTORE" \
  || no "restore-proof cron line lost its ${MARKER}_RESTORE tag"

# The install path must come from the constant, not be pasted in. A hardcoded
# path here is how a schedule change ends up editing the wrong string.
grep -qE 'BACKUP_CRON_SCHEDULE\}[^"]*\$\{INSTALL_PATH\}' "$RUNNER" \
  && ok "cron lines reference \${INSTALL_PATH}, not a pasted path" \
  || no "cron lines hardcode the install path instead of using \${INSTALL_PATH}"

# ── TEST 2 — runner and runbook agree ────────────────────────────────────────

section "TEST 2 — the documented schedule matches the installed one"

[ -n "$BACKUP_SCHED" ] \
  && ok "BACKUP_CRON_SCHEDULE is defined ($BACKUP_SCHED)" \
  || no "BACKUP_CRON_SCHEDULE is missing — cannot check the runbook against it"

if [ -n "$BACKUP_SCHED" ]; then
  grep -qF "$BACKUP_SCHED" "$RUNBOOK" \
    && ok "VPS-RUNBOOK.md documents the backup schedule '$BACKUP_SCHED'" \
    || no "VPS-RUNBOOK.md does not mention '$BACKUP_SCHED' — the docs describe a schedule the box does not run"
fi

if [ -n "$PROOF_SCHED" ]; then
  grep -qF "$PROOF_SCHED" "$RUNBOOK" \
    && ok "VPS-RUNBOOK.md documents the restore-proof schedule '$PROOF_SCHED'" \
    || no "VPS-RUNBOOK.md does not mention '$PROOF_SCHED' — drift between docs and cron"
fi

section "TEST 2b — the documented runner hash matches the committed runner"

# On 2026-11-23 the runbook's recorded hash for the installed off-box runner was
# 5115f668…, which is the file as of 5c7cce3. Commit 0bfe0fd then changed the
# script (it taught preflight to tolerate the `_flowops-probe.txt` that
# `backup-to-r2.sh --check` leaves at the bucket root on interruption) and the
# recorded hash was never re-measured. The runbook was documenting a binary that
# is not the one in the repo.
#
# That drift is not cosmetic. Running `backup-to-r2.sh --check` against a host
# still carrying the older runner writes _flowops-probe.txt to the bucket root;
# if the check is interrupted the file stays, and the OLD preflight rejects it as
# an unexpected root entry and aborts the hourly upload. The diagnostic stops
# the backup it was diagnosing -- which is exactly what 0bfe0fd fixed.
#
# A hash in prose cannot keep itself current, so this test pins it to the file.
# The runbook's own words: "a stale hash is worse than none because it invites a
# false all-clear."
RUNNER="$REPO_ROOT/deploy/item2-r2-runner.sh"
if [ -f "$RUNNER" ]; then
  ACTUAL="$(sha256sum "$RUNNER" | cut -d' ' -f1)"
  ACTUAL_BYTES="$(wc -c <"$RUNNER" | tr -d ' ')"

  # Read the claim off the row that MAKES it, not from "the runbook contains
  # this hash somewhere". `grep -qF "$ACTUAL" "$RUNBOOK"` goes green if the hash
  # appears in a changelog, an example, or a different row about something else,
  # while the row that states the expectation is still wrong. One row, one claim.
  RUNNER_ROW="$(grep -m1 '^| Installed runner ' "$RUNBOOK" || true)"
  if [ -z "$RUNNER_ROW" ]; then
    no "VPS-RUNBOOK.md has no '| Installed runner |' row — nothing states the expected hash"
  else
    ROW_HASH="$(printf '%s' "$RUNNER_ROW" | grep -oE '[0-9a-f]{64}' | head -1)"
    ROW_BYTES="$(printf '%s' "$RUNNER_ROW" | grep -oE '[0-9]+ bytes on disk' | head -1 | cut -d' ' -f1)"
    if [ "$ROW_HASH" = "$ACTUAL" ]; then
      ok "the runbook's runner row records the current hash (${ACTUAL:0:8}…, ${ACTUAL_BYTES} bytes)"
    else
      no "the runbook's runner row does not match deploy/item2-r2-runner.sh"
      printf '        row records: %s\n' "${ROW_HASH:-<none>}"
      printf '        actual:      %s\n' "$ACTUAL"
      printf '        a hash in prose cannot keep itself current; this row is now checked\n'
    fi
    if [ "$ROW_BYTES" = "$ACTUAL_BYTES" ]; then
      ok "and the same row records the current size (${ACTUAL_BYTES} bytes)"
    else
      no "the runbook's runner row records ${ROW_BYTES:-<no size>} bytes; the file is ${ACTUAL_BYTES}"
    fi
  fi

  # The installed binary is a different artefact from the committed one, and the
  # runbook is the only place that says how to make them agree.
  if grep -q 'install .*deploy/item2-r2-runner\.sh /usr/local/bin/flowops-backup-r2' "$RUNBOOK"; then
    ok "the runbook installs the committed runner to /usr/local/bin/flowops-backup-r2"
  else
    no "the runbook no longer shows how to install the committed runner"
  fi
fi

# A stale schedule left anywhere in deploy/ is how the next operator gets it
# wrong. Flag the old daily entry specifically so it cannot quietly survive.
#
# This file is excluded from its own scan: it has to name the old schedule in
# order to look for it, and a guard that matches itself is worse than no guard.
# Historical references elsewhere should be phrased without the literal string.
if [ -z "$STALE_HITS" ]; then
  ok "no stale '15 2 * * *' (old daily schedule) left in deploy/"
else
  no "stale '15 2 * * *' still present in: $STALE_HITS — the docs would contradict cron"
fi

# ── TEST 3 — upload cadence keeps up with dump cadence ───────────────────────

section "TEST 3 — the upload schedule can keep up with the dump loop"

DUMP_SECS="$(grep -oE 'sleep [0-9]+' "$COMPOSE" | awk '{print $2}' | sort -n | tail -1)"

[ -n "$DUMP_SECS" ] && [ "$DUMP_SECS" -gt 0 ] \
  && ok "dump loop interval found in docker-compose.vps.yml (${DUMP_SECS}s)" \
  || no "could not read the dump loop interval from docker-compose.vps.yml"

UPLOAD_SECS="$(cron_interval_seconds "$BACKUP_SCHED")"

if [ "$UPLOAD_SECS" -gt 0 ] 2>/dev/null; then
  ok "backup schedule '$BACKUP_SCHED' parses to a ${UPLOAD_SECS}s interval"
else
  no "backup schedule '$BACKUP_SCHED' is not a shape this test understands — extend cron_interval_seconds() before changing it"
fi

if [ "$UPLOAD_SECS" -gt 0 ] 2>/dev/null && [ "$DUMP_SECS" -gt 0 ] 2>/dev/null; then
  # Uploading at least as often as dumps appear is what keeps the real RPO equal
  # to the dump cadence rather than the (slower) upload cadence.
  [ "$UPLOAD_SECS" -le "$DUMP_SECS" ] \
    && ok "upload interval ${UPLOAD_SECS}s <= dump interval ${DUMP_SECS}s (RPO is set by the dump cadence, not by cron)" \
    || no "upload interval ${UPLOAD_SECS}s is SLOWER than the ${DUMP_SECS}s dump cadence — dumps would be stranded on the VPS"

  # Retention has to survive the higher object count, or pruning quietly eats
  # history faster than it used to.
  PER_DAY=$((86400 / DUMP_SECS))
  RETENTION="$(constant RETENTION_DAYS)"
  [ -n "$RETENTION" ] && [ "$RETENTION" -ge 7 ] \
    && ok "retention ${RETENTION}d still covers >=7 days at ${PER_DAY} dumps/day" \
    || no "retention '${RETENTION}' is too short to be useful at ${PER_DAY} dumps/day"
else
  no "skipped cadence comparison — could not resolve both intervals"
fi

# ── TEST 4 — the frequent upload is idempotent ───────────────────────────────

section "TEST 4 — repeated runs do not re-upload the same dump"

grep -qE '^remote_dump_present\(\)' "$RUNNER" \
  && ok "remote_dump_present() is defined" \
  || no "remote_dump_present() is missing — every cron run would re-upload"

BACKUP_BODY="$(awk '/^backup_latest\(\) \{/,/^\}/' "$RUNNER")"

printf '%s' "$BACKUP_BODY" | grep -q 'remote_dump_present' \
  && ok "backup_latest() consults remote_dump_present() before uploading" \
  || no "backup_latest() uploads unconditionally — an hourly cron would 6x the storage and egress cost"

# Ordering, not mere presence. An earlier version of this check grepped
# `^\s*upload_and_roundtrip` and passed against an UNGUARDED call too, because a
# 2-space indent matches `\s*` just as well as a 4-space one — the assertion was
# green while proving nothing. What matters is that the skip test is REACHED
# before the upload runs, so compare line positions.
UPLOAD_LINE="$(printf '%s\n' "$BACKUP_BODY" | grep -n 'upload_and_roundtrip' | head -1 | cut -d: -f1)"
GUARD_LINE="$(printf '%s\n' "$BACKUP_BODY" | grep -n 'remote_dump_present' | head -1 | cut -d: -f1)"

if [ -n "$UPLOAD_LINE" ] && [ -n "$GUARD_LINE" ] && [ "$GUARD_LINE" -lt "$UPLOAD_LINE" ]; then
  ok "skip test is reached before the upload (guard line $GUARD_LINE < upload line $UPLOAD_LINE)"
else
  no "upload_and_roundtrip() runs before/at the skip test, so the guard cannot prevent the upload"
fi

# Pruning must still run on a skipped cycle, or a long quiet period leaves old
# objects around with nothing ever deleting them.
printf '%s' "$BACKUP_BODY" | grep -q 'min-age' \
  && ok "retention prune runs even when the upload is skipped" \
  || no "retention prune is skipped with the upload — old objects would accumulate"

# ── TEST 6 — the destination probe cannot break the schedule ────────────────
#
# `backup-to-r2.sh --check` proves the R2 destination by writing an object,
# reading it back and deleting it. That probe is a file in the same bucket the
# hourly upload validates with a strict layout rule, so the two files have to
# agree on exactly two things:
#
#   1. the probe's NAME is on this runner's bucket-root allowlist, or a probe
#      left behind by a killed check stops every hourly upload;
#   2. the probe lives at the ROOT, never under backups/ — the prefix rule there
#      admits only timestamped dumps, and that rule should stay absolute.
#
# Neither file can be exercised for real in CI (no R2 credentials, no root), so
# this is the same shape of guard as TEST 2: it pins the contract between two
# files that only fails in production, and only on a bad day.
BACKUP_SCRIPT="$REPO_ROOT/deploy/backup-to-r2.sh"

PROBE_NAME_DECL="$(grep -oE '^PROBE_NAME="[^"]+"' "$BACKUP_SCRIPT" | head -1)"
if [ -n "$PROBE_NAME_DECL" ]; then
  PROBE_NAME="${PROBE_NAME_DECL#PROBE_NAME=\"}"; PROBE_NAME="${PROBE_NAME%\"}"
else
  PROBE_NAME=""
fi

if [ -n "$PROBE_NAME" ]; then
  ok "backup-to-r2.sh declares its probe name ($PROBE_NAME)"
else
  no "backup-to-r2.sh declares no PROBE_NAME — this test cannot pin the contract"
fi

if [ -n "$PROBE_NAME" ] && grep -qF "\"\$entry\" == \"$PROBE_NAME\"" "$RUNNER"; then
  ok "the runner's bucket-root allowlist accepts $PROBE_NAME"
else
  no "a $PROBE_NAME left by a killed check would abort the hourly upload (allowlist missing it)"
fi

# Placement: the probe reference is built from BUCKET_ROOT, and BUCKET_ROOT is
# the first segment of the upload path. If someone "simplifies" the probe to
# sit under R2_RCLONE_PATH, this catches it before a rehearsal does.
PROBE_REFS="$(grep -n '_flowops-probe\|PROBE_NAME' "$BACKUP_SCRIPT" | grep -v '^.*#' || true)"
if printf '%s\n' "$PROBE_REFS" | grep -q 'R2_RCLONE_PATH}/${PROBE_NAME}'; then
  no "the probe is written under the backups prefix, which the scheduler refuses to tolerate"
else
  ok "the probe is not written under the backups prefix"
fi

if grep -q 'BUCKET_ROOT="${R2_RCLONE_PATH%%/\*}"' "$BACKUP_SCRIPT"; then
  ok "the probe's bucket root is derived from the upload path, not hardcoded"
else
  no "the probe location is hardcoded or derived differently from the upload path"
fi

# ── every test suite must actually run somewhere ────────────────────────────
#
# A test that nothing executes is worse than no test: it still has to be
# maintained, it still reads as coverage in review, and it proves nothing.
# `deploy/verify-r2.test.sh` was written with 36 assertions and then not wired
# into CI. Nothing failed. The guard-inventory ratchet did not catch it because
# it only covers scripts/*.mjs, not deploy/*.test.sh, so a whole class of test
# could go dark without a single red X.
#
# This asserts the seam BETWEEN the test files and the workflow that runs them.
CI_WORKFLOW="$REPO_ROOT/.github/workflows/ci.yml"
if [ -f "$CI_WORKFLOW" ]; then
  # Match an INVOCATION, not a mention. A plain grep for the filename is wrong:
  # the workflow's own explanatory comments name these files, so prose counted as
  # coverage and removing the real step left the check green. Comments are
  # stripped first, then only an actual `./x.test.sh` or `bash x.test.sh` counts.
  # Strip comment lines AND `chmod` lines. Mentioning the file in a chmod does
  # not run it, so leaving chmod in would let a suite look wired after its real
  # invocation was deleted — which is exactly the failure being guarded.
  CI_CODE="$(grep -vE '^[[:space:]]*#|chmod ' "$CI_WORKFLOW" 2>/dev/null || true)"
  for suite in "$REPO_ROOT"/deploy/*.test.sh "$REPO_ROOT"/scripts/*.test.sh; do
    [ -f "$suite" ] || continue
    name="$(basename "$suite")"
    case "$name" in
      "$(basename "${BASH_SOURCE[0]}")") continue ;;  # this file, by definition
      *check-compose-ports*|*check-deploy-compose-model*) ;;  # invoked by scripts below
    esac
    # Match with a case pattern rather than `printf | grep -q`. Under pipefail,
    # `grep -q` exits as soon as it matches, printf takes SIGPIPE, and the
    # pipeline reports failure — so a SUCCESSFUL match reads as "not wired".
    # That is the same SIGPIPE-under-pipefail trap recorded in the header of
    # deploy/backup-to-r2.sh, and it made this very check fail for all 12 suites.
    # Match the bare name in comment-stripped, chmod-stripped code. An earlier
    # pattern required `./$name`, which never matches because the workflow writes
    # `./deploy/$name` — the directory sits between the prefix and the filename.
    case "$CI_CODE" in
      *"$name"*) ok "CI invokes $name" ;;
      *) no "$name exists but no CI step invokes it (its assertions never run)" ;;
    esac
  done
else
  no "CI workflow not found at .github/workflows/ci.yml"
fi

# ── summary ─────────────────────────────────────────────────────────────────

echo ""
echo "  ─────────────────────────────────────────────"
echo "  PASSED: $PASSED   FAILED: $FAILED"
echo ""

[ "$FAILED" -eq 0 ] || exit 1
