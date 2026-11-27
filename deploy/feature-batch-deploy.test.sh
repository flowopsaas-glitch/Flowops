#!/usr/bin/env bash
# feature-batch-deploy.test.sh — guards over a script that pushes schema to LIVE.
#
# WHY THIS EXISTS
# ---------------
# `feature-batch-deploy.sh` runs `prisma db push` against a production database,
# then rebuilds and restarts services. `db push` is not additive by default: it
# will DROP a column, and Prisma's own default answer to "this will destroy data"
# is to refuse and exit — which, inside a script with no `set -e` and no `--force`
# flag, means the deploy carries on as though the schema step succeeded.
#
# That is the failure this file pins: a schema push that silently did nothing is
# worse than one that failed loudly, because everything after it is built against
# a schema the database does not have.
#
# The script cannot be run here (it needs a repo checkout, node, and a live
# database), so what is tested is that the dangerous step stays guarded and that
# the failure mode above cannot come back.

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SELF_DIR/feature-batch-deploy.sh"

PASS=0; FAIL=0
ok()  { PASS=$((PASS + 1)); printf '  PASS  %s\n' "$*"; }
no()  { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
section() { printf '\n%s\n─────────────────────────────────────────────\n' "$*"; }

[ -f "$SCRIPT" ] || { echo "missing $SCRIPT"; exit 1; }

section "a schema push that fails must stop the deploy"

# THE DEFECT: `npx prisma db push` on its own. Without a check, a refused push
# (Prisma exits non-zero when it would destroy data, and on a dropped column it
# will) leaves the script continuing to build and restart against a stale schema.
if grep -qE '^\s*npx prisma db push\s*$' "$SCRIPT"; then
  no "prisma db push runs unchecked — a refused push would not stop the deploy"
else
  ok "prisma db push is no longer a bare command"
fi

# The safety here is `set -e`, not a hand-written status check. That is a real
# mechanism but a fragile one: it depends on an ERREXIT that any `set +e`,
# `|| true` or `if` condition silently cancels. Both halves are therefore pinned —
# that the errexit exists, and that the push is not sitting in a construct that
# would neutralise it.
# Anchored on the `e` inside the option cluster. The first version used
# '^set -.*e', which matches "set -uo pipefail" through the e in "pipefail" — so
# deleting errexit left the check green. That is the exact failure this file is
# about: an assertion that passes for the wrong reason.
ERE_OPTS="$(sed -n 's/^set -\([a-z]*\) .*/\1/p' "$SCRIPT" | head -1)"
case "$ERE_OPTS" in
  *e*) ok "the script runs under errexit (set -$ERE_OPTS), so a refused push aborts" ;;
  *)   no "no errexit in 'set -$ERE_OPTS': a refused db push would not stop the deploy" ;;
esac

push_ctx="$(grep -nE 'npx prisma db push' "$SCRIPT" | head -1)"
case "$push_ctx" in
  *'||'*|*'if '*|*'&&'*)
    no "the push is inside a construct that cancels errexit: $push_ctx" ;;
  *)
    ok "the push is a bare command, so errexit does apply to it" ;;
esac

# And errexit must not have been disabled earlier without being restored.
plus_e="$(grep -cE '^\s*set \+e' "$SCRIPT")"
minus_e="$(grep -cE '^\s*set -e' "$SCRIPT")"
if [ "$plus_e" -eq 0 ]; then
  ok "errexit is never disabled"
else
  [ "$minus_e" -ge "$plus_e" ] \
    && ok "errexit is disabled $plus_e time(s) and restored every time" \
    || no "errexit is disabled more often than it is restored ($plus_e vs $minus_e)"
fi

section "the destructive default is not enabled"

# `db push --accept-data-loss` would turn a refusal into a DROP. It must never
# appear without the operator having typed it deliberately.
grep -qE 'db push[^#]*--force-reset' "$SCRIPT" \
  && no "db push can force-reset the database" \
  || ok "no --force-reset on db push"

grep -qE 'db push[^#]*--accept-data-loss' "$SCRIPT" \
  && no "db push can accept data loss" \
  || ok "no --accept-data-loss on db push"

section "the operator can see what will happen before it does"

# A dry-run path must exist for the schema step, or the first indication of a
# destructive change is the production outage.
if grep -qE 'migrate diff|db execute --dry-run|DRY_RUN' "$SCRIPT"; then
  ok "there is a way to see the schema delta before applying it"
else
  no "no dry-run path: the first sign of a destructive change is the outage"
fi

# The advisory diff must not be able to KILL the deploy. This script runs under
# `set -u`, so a bare $DATABASE_URL reference aborts when the variable comes from
# backend/.env rather than the shell — which is the normal case here. An advisory
# safety message that stops a working deployment is worse than no message.
if grep -qE '\$\{DATABASE_URL:-\}' "$SCRIPT"; then
  ok "the diff guards DATABASE_URL, so set -u cannot abort the deploy"
else
  no "a bare \$DATABASE_URL under set -u would abort the deploy when unset"
fi

section "preflight stops a bad run before it writes anything"

# Required executables are checked before the first mutating step.
git_line="$(grep -n 'command -v git' "$SCRIPT" | head -1 | cut -d: -f1)"
push_line="$(grep -n 'npx prisma db push' "$SCRIPT" | head -1 | cut -d: -f1)"
if [ -n "$git_line" ] && [ -n "$push_line" ] && [ "$git_line" -lt "$push_line" ]; then
  ok "toolchain preflight happens before the schema push (line $git_line < $push_line)"
else
  no "preflight is not before the schema push"
fi

# A hard branch guard: the script must not silently deploy whatever branch is checked out.
grep -q 'git checkout' "$SCRIPT" && ok "the target branch is explicit" \
  || no "the script deploys whatever branch happens to be checked out"

# Every failure path must be loud.
grep -q 'die()' "$SCRIPT" && ok "has a die() for fatal paths" || no "no die() helper"
grep -q 'exit 1' "$SCRIPT" && ok "exits non-zero on a fatal path" || no "never exits non-zero"

printf '\n─────────────────────────────────────────────\n'
printf 'feature-batch-deploy: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
