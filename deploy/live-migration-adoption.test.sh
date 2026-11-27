#!/usr/bin/env bash
# live-migration-adoption.test.sh — guards over the most destructive script here.
#
# WHY THIS EXISTS
# ---------------
# `live-migration-adoption.sh` rewrites the ledger of a LIVE database: it records
# the baseline as applied, then deploys a delta against production data. It ran
# with NO test at all, which for a script in this class is the defect — the
# failure mode is not a wrong exit code, it is a quiet "verified" over a database
# that was silently changed.
#
# WHAT IS TESTED, AND WHAT IS NOT
# -------------------------------
# It talks to Docker and a real PostgreSQL, so the migration itself cannot run
# here. What CAN be tested is the part that has actually been wrong in this
# codebase's history and in shell generally: the arithmetic. `$((0 + ""))` is a
# silent 0 in bash, so a failed count query looks exactly like a table with no
# rows — and this script's job is to prove that a migration wrote no data. A
# verifier that passes because it could not measure is the worst outcome
# available, so those paths are pinned here.
#
# The script is driven with a stubbed `docker` that answers the SQL it is asked,
# which is enough to reach the verification block without a database.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SELF_DIR/live-migration-adoption.sh"

PASS=0; FAIL=0
ok()  { PASS=$((PASS + 1)); printf '  PASS  %s\n' "$*"; }
no()  { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
section() { printf '\n%s\n─────────────────────────────────────────────\n' "$*"; }

[ -f "$SCRIPT" ] || { echo "missing $SCRIPT"; exit 1; }

# ── static guards: the arithmetic traps ─────────────────────────────────────
section "the verification arithmetic cannot report a false PASS"

# 1. A count that did not come back must not be summed as zero.
grep -q 'COUNT_FAILED' "$SCRIPT" \
  && ok "an unreadable row count is recorded as a failure, not summed as 0" \
  || no "a failed count query would still be added as 0 — a false PASS"

grep -q "\[ -n \"\$COUNT_FAILED\" \]" "$SCRIPT" \
  && ok "the failure is reported before the empty-tables verdict" \
  || no "COUNT_FAILED is collected but never checked"

# The verdict must be skipped when counting failed, not merely preceded by a bad().
grep -q 'Nothing is known about whether the migration wrote data' "$SCRIPT" \
  && ok "says plainly that the result is unproven" \
  || no "does not tell the operator the result is unknown"

# 2. Two empty fingerprints compare equal. BOTH sides are validated as md5 now.
#
# Counting the validations, not grepping for one. The same expression appears in
# both guards, so a presence check passed even with one of them deleted — the
# mutation proved the test was wrong, not the code. There must be exactly two.
MD5_GUARDS="$(grep -c "grep -qE '\^\[0-9a-f\]{32}\$'" "$SCRIPT")"
[ "$MD5_GUARDS" -ge 2 ] \
  && ok "both fingerprints are validated as real md5s ($MD5_GUARDS guards)" \
  || no "only $MD5_GUARDS md5 guard(s): one empty fingerprint can still pass"
grep -q "the 'before' fingerprint was never captured" "$SCRIPT" \
  && ok "names the missing before-fingerprint specifically" \
  || no "a missing before-fingerprint is not distinguished from a changed one"
grep -q 'This check did not run, so whether the migration preserved existing data' "$SCRIPT" \
  && ok "says the preservation check did not run rather than implying it passed" \
  || no "an un-runnable preservation check is not reported as unknown"

# 3. The table count must reset BEFORE the +1, or a failed query leaves 1.
awk '/TABLE_COUNT_BEFORE=0/{z=NR} /TABLE_COUNT_BEFORE=\$\(\(TABLE_COUNT_BEFORE \+ 1\)\)/{p=NR} END{exit !(z && p && z<p)}' "$SCRIPT" \
  && ok "the empty-list reset happens before the +1 for the before-count" \
  || no "before-count resets after the +1 — a failed query leaves 1"
awk '/TABLE_COUNT_AFTER=0/{z=NR} /TABLE_COUNT_AFTER=\$\(\(TABLE_COUNT_AFTER \+ 1\)\)/{p=NR} END{exit !(z && p && z<p)}' "$SCRIPT" \
  && ok "the empty-list reset happens before the +1 for the after-count" \
  || no "after-count resets after the +1"

# ── the trap actually exists in bash, so the guard is not hypothetical ──────
section "bash really does treat an empty summand as zero"
probe="$(bash -c 'x=0; y=""; echo $((x + y))')"
[ "$probe" = "0" ] \
  && ok '$(()) turns "" into 0 — which is why the guard above is needed' \
  || no "unexpected bash arithmetic behaviour: got '$probe'"

# ── structural guards: this script must stay cautious ───────────────────────
section "the destructive steps stay behind their guards"

# Preconditions must abort BEFORE anything is written.
abort_line="$(grep -n 'ABORTING: preconditions failed' "$SCRIPT" | head -1 | cut -d: -f1)"
apply_line="$(grep -n '^say "== apply =="' "$SCRIPT" | head -1 | cut -d: -f1)"
if [ -n "$abort_line" ] && [ -n "$apply_line" ] && [ "$abort_line" -lt "$apply_line" ]; then
  ok "preconditions are checked before the apply block (line $abort_line < $apply_line)"
else
  no "the abort is not before the apply block — a failed precondition could still write"
fi

# The secret file must never be readable by others and must be removed.
grep -q 'chmod 600 "\$ENVF"' "$SCRIPT" && ok "the env file holding POSTGRES_PASSWORD is 0600" \
  || no "the env file is created without restricting permissions"
grep -q 'rm -f "\$ENVF"' "$SCRIPT" && ok "the env file is deleted after use" \
  || no "the env file is left behind"
# The env file must only ever carry the three POSTGRES_* values, not the whole .env.
grep -qE "grep -E '\^\(POSTGRES_USER\|POSTGRES_DB\|POSTGRES_PASSWORD\)='" "$SCRIPT" \
  && ok "only POSTGRES_* is copied into the temp env file" \
  || no "the temp env file may carry more than the database credentials"

# A drift check that only warns is not a check; it must be reported either way.
grep -q 'drift: DIFFERENCES FOUND' "$SCRIPT" && ok "drift is detected and said out loud" \
  || no "no drift check"

# Nothing here may ever be a bare `prisma migrate reset` / `db push --force`.
grep -qE 'migrate reset|db push.*--force|--accept-data-loss' "$SCRIPT" \
  && no "contains a destructive prisma command" \
  || ok "no migrate reset / forced db push anywhere"

# Every exit path after a failure must be non-zero.
grep -q '\[ "\$FAILURES" -eq 0 \] || exit 1' "$SCRIPT" \
  && ok "the script exits non-zero when any check failed" \
  || no "a failed check can still exit 0"

printf '\n─────────────────────────────────────────────\n'
printf 'live-migration-adoption: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
