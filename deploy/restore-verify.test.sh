#!/usr/bin/env bash
#
# FlowOps — behaviour tests for deploy/restore-verify.sh.
#
# No Docker, no Postgres. `docker` is stubbed on PATH, so what runs here is the
# script's real ordering and decision logic with fake hands.
#
# WHY THIS EXISTS
# ---------------
# This script is the disaster path. It runs for the first time on the worst day
# you have with this system, which is precisely why it needs a test: it gets no
# second chance to be right.
#
# The defect it pins, found on review and never reported by an operator:
#
#   --restore-live dropped `public` on the LIVE database first, then restored
#   into the wreckage. Two things failed together:
#
#     1. a dump that could not load left you with an empty database, and
#     2. psql without ON_ERROR_STOP prints SQL errors and still EXITS 0, so the
#        script logged "LIVE restore complete" over a half-loaded database.
#
#   The one moment this script exists for was the moment that ordering failed.
#   item2-r2-runner.sh, which does the same job for the R2 path, already gets
#   it right — it passes ON_ERROR_STOP=1. That asymmetry is the proof this was
#   an oversight rather than a design choice.
#
# So these tests assert ORDER, not just outcome. "It exited 0" is not the
# question; "did DROP SCHEMA run before the dump was proven?" is.
#
# Run:  ./deploy/restore-verify.test.sh    (also wired into the CI Tooling Guards job)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$REPO_ROOT/deploy/restore-verify.sh"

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

# A dump that loads but carries no tenant data — the shape that must never be
# restored over a live database.
ZERO_COUNTS="companies: 0
users: 0
drivers: 0
waybills: 0
collections: 0"

# ── a sandbox per case: a docker stub + a healthy dump fixture ───────────────

new_case() {
  local d
  d="$(mktemp -d "$TMPROOT/case.XXXXXX")"
  mkdir -p "$d/bin" "$d/tmp"
  : >"$d/stub.log"

  cat >"$d/bin/docker" <<'STUB'
#!/usr/bin/env bash
# Every invocation is recorded, in order, so tests can assert on ORDERING.
printf '%s\n' "$*" >>"$STUB_LOG"

# Work out which psql this is.
#
#   - a LOAD pipes a dump in on stdin: it has -i and no -c.
#   - a one-off SQL command has -c. The `DROP SCHEMA public CASCADE` call also
#     carries -i (harmlessly, since psql with -c never reads stdin), so -i
#     alone is NOT enough to tell them apart — without the -c test this stub
#     fails the drop instead of the load, and case 5 passes for the wrong
#     reason.
#   - the LIVE load targets the production database, not a flowops_verify_ one.
target_db=""; is_load=0; has_c=0; prev=""
for a in "$@"; do
  case "$prev" in -d) target_db="$a" ;; -c) has_c=1 ;; esac
  [ "$a" = "-i" ] && is_load=1
  prev="$a"
done

if [ "$is_load" = "1" ] && [ "$has_c" = "0" ] \
   && [ "$target_db" = "${STUB_LIVE_DB:-flowops}" ] \
   && [[ "$target_db" != flowops_verify_* ]]; then
  cat >/dev/null || true
  exit "${STUB_LIVE_LOAD_EXIT:-0}"
fi

# A verify-mode load that reports 124. 124 is what bash itself returns when it
# cannot set up a pipeline (an unopenable redirection), as distinct from psql
# running and reporting SQL errors. The stub has to drain stdin first or the
# writer takes SIGPIPE and the pipeline fails for the wrong reason.
if [ "$is_load" = "1" ] && [ "$has_c" = "0" ] && [ "${STUB_DOCKER_EXIT_124:-0}" = "1" ]; then
  cat >/dev/null || true
  exit 124
fi

for a in "$@"; do
  case "$a" in
    # The core-table count query. Its output decides pass/fail, so it is the
    # one command whose stdout the script actually parses.
    *"SELECT 'companies'"*)
      if [ "${STUB_COUNTS_ZERO_ON_LIVE:-0}" = "1" ] \
         && [ "$target_db" = "${STUB_LIVE_DB:-flowops}" ]; then
        printf 'companies: 0\nusers: 0\ndrivers: 0\nwaybills: 0\ncollections: 0\n'
        exit 0
      fi
      printf '%s\n' "${STUB_COUNTS:-companies: 2
users: 5
drivers: 3
waybills: 40
collections: 7}"
      exit "${STUB_COUNTS_EXIT:-0}"
      ;;
  esac
done

# Any other psql reading a dump from stdin must DRAIN it. If it exits early the
# writer gets SIGPIPE, and under `set -o pipefail` that alone fails the load —
# the same class of bug as backup-to-r2.sh's header check.
[ "$is_load" = "1" ] && cat >/dev/null
exit "${STUB_PSQL_EXIT:-0}"
STUB

  chmod +x "$d/bin/docker"

  # Clears the script's own 10KB floor. Random bytes do not compress, so the
  # gzipped size stays above it.
  { printf -- '--\n-- PostgreSQL database dump\n--\n'; head -c 20480 /dev/urandom; } \
    | gzip >"$d/dump.sql.gz"

  echo "$d"
}

run_script() {
  local d="$1"; shift
  (
    export PATH="$d/bin:$PATH"
    export STUB_LOG="$d/stub.log"
    export RESTORE_GRACE_SECONDS=0
    # Honour a caller-supplied path. Without the `:-` default this export
    # overwrote whatever the caller set, so a test that deliberately pointed
    # these at an unwritable location silently got the writable one instead —
    # the case passed for the wrong reason, which is the same trap as the
    # dangling continuation in verify-r2.test.sh.
    export VERIFY_ERR_FILE="${VERIFY_ERR_FILE:-$d/tmp/verify_err}"
    export VERIFY_COUNTS_ERR_FILE="${VERIFY_COUNTS_ERR_FILE:-$d/tmp/counts_err}"
    export PG_CONTAINER=flowops-postgres-1
    export POSTGRES_USER=flowops
    export POSTGRES_DB=flowops
    # Knobs are forwarded only when the caller set them, so a case reads as
    #   rc="$( STUB_X=1; run_script "$d" ... )"
    # and the subshell keeps that setting from leaking into the next case.
    [ -n "${STUB_COUNTS:-}" ]         && export STUB_COUNTS
    [ -n "${STUB_COUNTS_EXIT:-}" ]    && export STUB_COUNTS_EXIT
    [ -n "${STUB_PSQL_EXIT:-}" ]      && export STUB_PSQL_EXIT
    [ -n "${STUB_LIVE_LOAD_EXIT:-}" ] && export STUB_LIVE_LOAD_EXIT
    [ -n "${STUB_DOCKER_EXIT_124:-}" ] && export STUB_DOCKER_EXIT_124
    [ -n "${STUB_COUNTS_ZERO_ON_LIVE:-}" ] && export STUB_COUNTS_ZERO_ON_LIVE
    bash "$SCRIPT" "$@" >"$d/out.log" 2>&1
  )
  echo "$?"
}

dropped_live_schema() { grep -c "DROP SCHEMA public CASCADE" "$1/stub.log" 2>/dev/null | tr -d ' '; }
ran_verify()          { grep -c "CREATE DATABASE flowops_verify" "$1/stub.log" 2>/dev/null | tr -d ' '; }
used_on_error_stop()  { grep -c "ON_ERROR_STOP=1" "$1/stub.log" 2>/dev/null | tr -d ' '; }

# ── 1. verify mode ──────────────────────────────────────────────────────────

section "Verify mode"

d="$(new_case)"
rc="$(run_script "$d" "$d/dump.sql.gz")"
[ "$rc" -eq 0 ] && ok "exits 0 on a healthy dump" || no "exited $rc: $(tail -2 "$d/out.log")"
grep -q "VERIFY PASSED" "$d/out.log" && ok "reports VERIFY PASSED" \
  || no "did not report VERIFY PASSED"
[ "$(dropped_live_schema "$d")" -eq 0 ] && ok "never drops the live schema" \
  || no "verify mode dropped the live schema"

# ── 2. verify mode refuses a dump with no tenant data ───────────────────────

section "Verify mode refuses a dump with no real data"

d="$(new_case)"
rc="$( STUB_COUNTS="$ZERO_COUNTS"; run_script "$d" "$d/dump.sql.gz" )"
[ "$rc" -ne 0 ] && ok "refuses a zero-company dump" || no "accepted a zero-company dump"
grep -q "ZERO companies" "$d/out.log" && ok "refusal names the reason" \
  || no "refusal did not name the reason"

# ── 3. THE REGRESSION: restore-live verifies BEFORE it destroys ─────────────

section "restore-live proves the dump before dropping the live schema"

d="$(new_case)"
# A dump that loads but carries no tenant data. On the original script this
# case silently destroyed the database and then reported success.
rc="$( STUB_COUNTS="$ZERO_COUNTS"; run_script "$d" --restore-live --i-understand "$d/dump.sql.gz" )"
[ "$rc" -ne 0 ] && ok "refuses to restore an unverified dump" \
  || no "proceeded with a dump that did not verify"
[ "$(dropped_live_schema "$d")" -eq 0 ] \
  && ok "DROP SCHEMA never ran — live data survives" \
  || no "dropped the live schema despite a failed verification"
[ "$(ran_verify "$d")" -ge 1 ] && ok "verification actually ran" \
  || no "no verification attempted before the restore"

# ── 4. restore-live on a dump that verifies ─────────────────────────────────

section "restore-live on a dump that verifies"

d="$(new_case)"
rc="$(run_script "$d" --restore-live --i-understand "$d/dump.sql.gz")"
[ "$rc" -eq 0 ] && ok "exits 0" || no "exited $rc: $(tail -2 "$d/out.log")"
[ "$(ran_verify "$d")" -ge 1 ] && ok "verified first" || no "did not verify first"
[ "$(dropped_live_schema "$d")" -eq 1 ] && ok "then dropped the live schema exactly once" \
  || no "live schema drops: $(dropped_live_schema "$d")"
[ "$(used_on_error_stop "$d")" -ge 1 ] \
  && ok "live load uses ON_ERROR_STOP=1" \
  || no "live load lacks ON_ERROR_STOP — partial restores would exit 0"
grep -q "LIVE restore complete" "$d/out.log" && ok "reports completion" \
  || no "did not report completion"

# ── 5. a part-way failure is loud, not a success message ────────────────────

section "A part-way restore failure is loud"

d="$(new_case)"
# Only the LIVE load fails, so verification still passes and the script reaches
# the drop-and-reload. It then has to admit it broke part-way rather than
# printing "LIVE restore complete" over a half-loaded database.
rc="$( STUB_LIVE_LOAD_EXIT=3; run_script "$d" --restore-live --i-understand "$d/dump.sql.gz" )"
[ "$rc" -ne 0 ] && ok "exits non-zero when the live load fails" \
  || no "exited 0 despite a failed live load"
grep -q "RESTORE FAILED PART-WAY" "$d/out.log" && ok "says so explicitly" \
  || no "did not say the restore failed part-way"
if grep -q "LIVE restore complete" "$d/out.log"; then
  no "claimed 'LIVE restore complete' over a failed restore"
else
  ok "does not claim success over a failed restore"
fi

# ── 6. restore-live still requires explicit confirmation ────────────────────

section "restore-live refuses without --i-understand"

d="$(new_case)"
rc="$(run_script "$d" --restore-live "$d/dump.sql.gz")"
[ "$rc" -ne 0 ] && ok "refuses without --i-understand" || no "ran without --i-understand"
[ "$(dropped_live_schema "$d")" -eq 0 ] && ok "nothing dropped" || no "dropped anyway"

# ── 7. the script itself ────────────────────────────────────────────────────

# ── the restore must actually be checked ────────────────────────────────────

section "A load that could not run is not a PASS"

# THE DEFECT: the stderr capture for the dump load is a redirection on a docker
# command:
#
#   feed_dump | docker exec -i ... psql ... 2>"$VERIFY_ERR_FILE"
#
# If that file cannot be opened — a full disk, a tightened /tmp, a bad TMPDIR,
# a rotated directory — bash fails to set the pipeline up and the LOAD NEVER
# RUNS. It reports 124, and the script's
#   if ! feed_dump | docker exec ...; then log "issues"; fi
# treats a failed redirect as "warn, keep going". The timeout's own stderr was
# itself the unwritable file, so the operator saw NOTHING.
#
# The counts query then runs against an EMPTY temp database. With empty counts
# the script correctly dies "ZERO companies" — but with plausible counts
# (any stub, any error path that yields a non-empty result) it printed
# "VERIFY PASSED" having loaded ZERO BYTES of the dump.
#
# This is the same false-PASS class as live-migration-adoption.sh: a check that
# could not measure, reporting success. Pinned here so it cannot come back.

d="$(new_case)"
# An err file inside a directory that does not exist == a redirection that cannot open.
rc="$(E_ERR="$d/nope/verify_err"       VERIFY_ERR_FILE="$d/nope/verify_err" VERIFY_COUNTS_ERR_FILE="$d/tmp/counts_err"       STUB_COUNTS="companies: 3
users: 9
drivers: 4
waybills: 11
collections: 2"       run_script "$d" "$d/dump.sql.gz")"
load_bytes="$(grep -c 'STDIN' "$d/stub.log" 2>/dev/null | tr -d ' ')"
[ "$rc" -ne 0 ] \
  && ok "an unopenable stderr file FAILS the run (rc=$rc)" \
  || no "an unopenable stderr file still exits 0 — VERIFY PASSED with nothing loaded"

grep -q "cannot write to" "$d/out.log" 2>/dev/null \
  && ok "names the file it cannot write, before anything is attempted" \
  || no "does not say which file blocked the restore"

# And the operator must be able to SEE the problem, which means the message
# cannot also be going to the unwritable file.
grep -qi "verify failed\|cannot\|unable" "$d/out.log" 2>/dev/null \
  && ok "the failure reaches stdout, not just the unusable file" \
  || no "the failure is invisible"

# The precheck above catches the common cause, but a redirection can still fail
# after it passes (the directory is removed mid-run, the filesystem goes
# read-only). rc=124 means the pipeline could not be set up, so no byte of the
# dump was sent. If the counts query still returns something plausible — which a
# stub does on purpose — the run would otherwise report a pass over an empty
# database. That is why 124 is its own fatal case, and why it is pinned
# separately from the precheck.
d="$(new_case)"
rc="$(STUB_DOCKER_EXIT_124=1 \
      STUB_COUNTS="companies: 3
users: 9" \
      run_script "$d" "$d/dump.sql.gz")"
[ "$rc" -ne 0 ] \
  && ok "a load whose pipeline never started FAILS even when counts look plausible (rc=$rc)" \
  || no "rc=124 was treated as a warning — VERIFY PASSED without loading the dump"
grep -q "NOT LOADED AT ALL" "$d/out.log" 2>/dev/null \
  && ok "says the dump was not loaded at all" \
  || no "does not distinguish 'never loaded' from 'loaded with errors'"

section "A live restore must prove the live database afterwards"

# verify_dump_loadable proves the dump loads into a TEMP database. It says
# nothing about what happened to the LIVE one. --restore-live dropped
# `public`, piped the dump in, and then printed "LIVE restore complete" with no
# query against the live database at all. A load that silently did nothing (or
# half-worked) would be reported as a successful recovery.
d="$(new_case)"
rc="$(STUB_LIVE_LOAD_EXIT=0 run_script "$d" "$d/dump.sql.gz" --restore-live --i-understand)"
# The SQL is passed as a single argv element containing newlines, and `-d flowops`
# comes BEFORE it. The first version of this pattern had the two the other way
# round, so it could never match and the assertion was unprovable in both
# directions — a test that fails for the right reason by accident is no better
# than one that passes for the wrong reason.
# `grep -c` counts LINES, and the SQL argument spans several lines, so the
# pattern and the SQL are never on the same line and -c always returned 0.
# Count OCCURRENCES across the whole log instead.
live_counts="$(grep -o -- '-d flowops' "$d/stub.log" 2>/dev/null | wc -l | tr -d ' ')"
[ "${live_counts:-0}" -ge 2 ] \
  && ok "the live database is queried after the restore, not only dropped" \
  || no "nothing queries the LIVE database after restoring into it"

if [ "$rc" -eq 0 ]; then
  grep -q "LIVE restore complete" "$d/out.log" 2>/dev/null \
    && ok "a good restore still reports success" \
    || no "a good restore no longer says it completed"
fi

# A live load that exits non-zero must abort, not print success.
d="$(new_case)"
rc="$(STUB_LIVE_LOAD_EXIT=3 run_script "$d" "$d/dump.sql.gz" --restore-live --i-understand)"
[ "$rc" -ne 0 ] && ok "a failing live load exits non-zero (rc=$rc)" || no "a failing live load exits 0"
grep -q "LIVE restore complete" "$d/out.log" 2>/dev/null \
  && no "claims completion over a failed load" \
  || ok "does not claim completion over a failed load"

# The live database can come back with the schema present and NO rows. That is
# the shape a half-finished restore leaves, and it is not a recovery. It must be
# fatal, because the next thing the operator does is restart the api.
d="$(new_case)"
# Counts are plausible during verify (temp DB) but zero on the LIVE database;
# STUB_COUNTS_ZERO_ON_LIVE switches the stub by target database.
rc="$(STUB_COUNTS_ZERO_ON_LIVE=1 run_script "$d" "$d/dump.sql.gz" --restore-live --i-understand)"
[ "$rc" -ne 0 ] \
  && ok "a live restore holding ZERO companies exits non-zero (rc=$rc)" \
  || no "an empty live database was reported as a successful recovery"
grep -q "ZERO companies" "$d/out.log" 2>/dev/null \
  && ok "names the problem as zero companies" \
  || no "does not say why the live restore is not a recovery"
grep -q "LIVE restore complete" "$d/out.log" 2>/dev/null \
  && no "claims completion over an empty live database" \
  || ok "does not claim completion over an empty live database"

section "Script hygiene"

bash -n "$SCRIPT" && ok "bash -n" || no "syntax error"
[ -x "$SCRIPT" ] && ok "is executable" || no "not executable"
grep -q 'set -euo pipefail' "$SCRIPT" && ok "strict mode" || no "not strict"

# ── result ──────────────────────────────────────────────────────────────────

echo ""
echo "───────────────────────────────────────────────────"
if [ "$FAILED" -eq 0 ]; then
  echo "restore-verify: ${PASSED} passed, 0 failed"
  exit 0
fi
echo "restore-verify: ${PASSED} passed, ${FAILED} failed"
exit 1
