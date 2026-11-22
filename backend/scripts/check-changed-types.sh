#!/usr/bin/env bash
# Typecheck only the files you changed, against the BUILD config (what ships).
#
# WHY THIS EXISTS
# ---------------
# The sandbox installs an offline Prisma stub instead of running
# `prisma generate`, so `tsc` against it reports ~1,700 errors that are all the
# same artefact: every model method is typed `unknown`, so `.status`/`.pod`/`.id`
# on a query result fail. Filtering for your own paths and stopping there is how
# a REAL error hides — this exact sequence shipped a broken build: the filter was
# piped through `head -5`, the five `unknown` false positives filled the window,
# and the genuine TS2353 on the next line never printed.
#
# So: filter to the files you touched AND drop ONLY the stub class of error, then
# require silence. Anything else — a property that does not exist on one of your
# own types, a bad import, an arity mismatch — fails loudly.
#
# Usage: scripts/check-changed-types.sh [base-ref]   (default: origin/main)
set -uo pipefail
BASE="${1:-origin/main}"
cd "$(dirname "$0")/.." || exit 1

CHANGED=$(git diff --name-only "$BASE"...HEAD -- 'src/*.ts' | sed 's|^|^|')
if [ -z "$CHANGED" ]; then
  echo "check-changed-types: no changed .ts files under src/ — nothing to do"
  exit 0
fi

OUT=$(npx tsc --noEmit -p tsconfig.json 2>&1 | grep -E "^(src/)" | grep -E "$CHANGED")
# The stub artefact, in every phrasing tsc uses for it.
REAL=$(printf '%s\n' "$OUT" | grep -vE "does not exist on type 'unknown'|Type 'unknown' must have|Spread types may only be created from object types|Object is of type 'unknown'|Operator '[^']+' cannot be applied to types 'unknown'|Type 'unknown' is not assignable" | grep -v '^$')

if [ -n "$REAL" ]; then
  echo "$REAL"
  echo
  echo "check-changed-types: $(printf '%s\n' "$REAL" | wc -l | tr -d ' ') error(s) in changed files that are NOT the Prisma-stub artefact."
  exit 1
fi

echo "check-changed-types: changed files clean (Prisma-stub errors ignored, as documented)"
