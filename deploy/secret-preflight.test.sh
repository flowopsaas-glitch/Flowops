#!/usr/bin/env bash
#
# FlowOps — behaviour tests for the secret-VALUE pre-flight in vps-deploy.sh.
#
# The pre-flight asserts that .env does not still hold a template placeholder.
# The reasons it exists are specific, and so are the tests:
#
#   - the templates publish JWT_SECRET=CHANGE_ME_... in a PUBLIC repo, so an API
#     booted on one signs tokens anyone can forge;
#   - deploy/.env.production also ships OWNER_SEED_PASSWORD=CHANGE_ME_..., and
#     AuthModule seeds the platform-owner account from it;
#   - the API now refuses to start on those values, so without this check the
#     deploy failure is a crash-looping container instead of a sentence;
#   - `set -euo pipefail` plus a `grep` that finds nothing used to kill the
#     script BEFORE `die` could explain why. That is why the lookups end in
#     `|| true`, and why "key absent entirely" is a case here.
#
# The loop is EXTRACTED FROM THE REAL SCRIPT rather than copied, so this test
# fails if the real one is edited into something weaker.
#
# Run: ./deploy/secret-preflight.test.sh   (wired into CI Tooling Guards)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$REPO_ROOT/deploy/vps-deploy.sh"
TMPROOT="$(mktemp -d)"
trap 'rm -rf "$TMPROOT"' EXIT

pass=0
fail=0
ok()   { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
bad()  { fail=$((fail + 1)); printf '  FAIL %s\n' "$1"; }

# ── Build a harness around the REAL loop, with the REAL die(), verbatim ──────
HARNESS="$TMPROOT/harness.sh"
{
  printf '#!/usr/bin/env bash\nset -euo pipefail\n'
  # The real die(), extracted, so a change to its behaviour is caught too.
  sed -n 's/^\(die()  {.*\)$/\1/p' "$SCRIPT" | head -1
  # BOTH loops, extracted and de-indented: the presence check (which requires
  # JWT_SECRET) and the value check (which validates a value only if present).
  # Covering one without the other is how a harness passes while the script
  # fails — exactly what happened when the value loop first landed.
  sed -n '/^for k in POSTGRES_PASSWORD JWT_SECRET OWNER_SEED_EMAIL/,/^done$/p' \
    "$SCRIPT" | sed 's/^  //'
  sed -n '/^for k in JWT_SECRET JWT_REFRESH_SECRET OWNER_SEED_PASSWORD; do$/,/^done$/p' \
    "$SCRIPT" | sed 's/^  //'
  printf 'echo PREFLIGHT_PASSED\n'
} > "$HARNESS"
chmod +x "$HARNESS"

if ! grep -q PREFLIGHT_PASSED "$HARNESS"; then
  echo "FATAL: could not extract the pre-flight loop from $SCRIPT" >&2
  exit 1
fi
if ! grep -q 'die()' "$HARNESS"; then
  echo "FATAL: could not extract die() from $SCRIPT" >&2
  exit 1
fi

# Run the harness against a given .env content. Echoes stdout+stderr, strips
# ANSI, returns the harness exit code.
run_case() {
  local body="$1"
  printf '%s\n' "$body" > "$TMPROOT/.env"
  ( cd "$TMPROOT" && ./harness.sh 2>&1 | sed 's/\x1b\[[0-9;]*m//g' )
  return "${PIPESTATUS[0]}"
}

expect_blocked() {
  local name="$1" body="$2" want="$3" out
  out="$(run_case "$body" || true)"
  if grep -q PREFLIGHT_PASSED <<<"$out"; then
    bad "$name — pre-flight PASSED but should have blocked"
    return
  fi
  if ! grep -q "$want" <<<"$out"; then
    bad "$name — blocked, but not for the expected reason ($want)"
    return
  fi
  ok "$name"
}

expect_allowed() {
  local name="$1" body="$2" out
  out="$(run_case "$body" || true)"
  if grep -q PREFLIGHT_PASSED <<<"$out"; then
    ok "$name"
  else
    bad "$name — blocked a legitimate deploy: $(head -1 <<<"$out")"
  fi
}

HEX32_A="$(openssl rand -hex 32)"
HEX32_B="$(openssl rand -hex 32)"

echo "── placeholders shipped in this repository must be refused ──"
expect_blocked "deploy/.env.production spelling" \
  'OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_SECRET=CHANGE_ME_RUN_openssl_rand_hex_32
JWT_REFRESH_SECRET=CHANGE_ME_DIFFERENT_FROM_JWT_SECRET
OWNER_SEED_PASSWORD=CHANGE_ME_STRONG_OWNER_PASSWORD' \
  'PLACEHOLDER'

expect_blocked ".env.production.example spelling" \
  'OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_SECRET=CHANGE_ME_RUN_COMMAND_ABOVE
JWT_REFRESH_SECRET=CHANGE_ME_DIFFERENT_FROM_JWT_SECRET
OWNER_SEED_PASSWORD=CHANGE_ME_STRONG_OWNER_PASSWORD' \
  'PLACEHOLDER'

expect_blocked ".env.selfhosted.example spelling (lowercase)" \
  "OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_SECRET=change-me-long-random-jwt-secret
JWT_REFRESH_SECRET=change-me-different-long-random-refresh-secret
OWNER_SEED_PASSWORD=change-me-please" \
  'PLACEHOLDER'

expect_blocked "placeholder wrapped in quotes" \
  "OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_SECRET=\"CHANGE_ME_X\"
JWT_REFRESH_SECRET=$HEX32_B
OWNER_SEED_PASSWORD=$HEX32_B" \
  'PLACEHOLDER'

expect_blocked "owner seed is the ONLY placeholder (the auth bypass)" \
  "OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_SECRET=$HEX32_A
JWT_REFRESH_SECRET=$HEX32_B
OWNER_SEED_PASSWORD=CHANGE_ME_STRONG_OWNER_PASSWORD" \
  'OWNER_SEED_PASSWORD'

echo "── the failure mode that killed the script silently ──"
expect_blocked "JWT_SECRET absent entirely" \
  "SOMETHING=else
OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_REFRESH_SECRET=$HEX32_B
OWNER_SEED_PASSWORD=$HEX32_B" \
  'Missing JWT_SECRET'
expect_blocked "JWT_SECRET present but empty" \
  "JWT_SECRET=
OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_REFRESH_SECRET=$HEX32_B
OWNER_SEED_PASSWORD=$HEX32_B" \
  'present but EMPTY'

# The value loop must not have quietly become a second presence requirement:
# rls-deploy.test.sh's .env fixture has no JWT_REFRESH_SECRET, and an earlier
# draft of this loop failed 25 of its assertions by demanding one.
expect_allowed "JWT_REFRESH_SECRET absent is NOT this loop's business" \
  "JWT_SECRET=$HEX32_A
OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
OWNER_SEED_PASSWORD=$HEX32_B"

expect_blocked "JWT_REFRESH_SECRET present but a placeholder" \
  "JWT_SECRET=$HEX32_A
OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_REFRESH_SECRET=CHANGE_ME_X
OWNER_SEED_PASSWORD=$HEX32_B" \
  'JWT_REFRESH_SECRET'

echo "── a legitimate deploy must not be blocked ──"
expect_allowed "freshly generated hex secrets" \
  "JWT_SECRET=$HEX32_A
OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_REFRESH_SECRET=$HEX32_B
OWNER_SEED_PASSWORD=$HEX32_B"

expect_allowed "CI smoke password is weak, not published" \
  "JWT_SECRET=$HEX32_A
OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_REFRESH_SECRET=$HEX32_B
OWNER_SEED_PASSWORD=SmokeTest123!"

expect_allowed "a secret that merely contains 'latest'" \
  "JWT_SECRET=latest-$HEX32_A
OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_REFRESH_SECRET=$HEX32_B
OWNER_SEED_PASSWORD=$HEX32_B"

echo "── die() must render multi-line messages as multiple lines ──"
die_out="$(run_case 'OWNER_SEED_EMAIL=owner@flowops.local
POSTGRES_PASSWORD=x
CORS_ORIGINS=https://app.flowop.work
JWT_SECRET=CHANGE_ME_X
JWT_REFRESH_SECRET=ok
OWNER_SEED_PASSWORD=ok' || true)"
lines="$(grep -c . <<<"$die_out")"
if [ "$lines" -gt 2 ]; then
  ok "die() prints a readable multi-line message ($lines lines)"
else
  bad "die() collapsed its multi-line message onto $lines line(s) — check %b vs %s"
fi

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
