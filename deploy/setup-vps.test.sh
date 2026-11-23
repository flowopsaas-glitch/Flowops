#!/usr/bin/env bash
#
# FlowOps — behaviour tests for the .env provisioning step of setup-vps.sh.
#
# WHY THIS EXISTS
# ---------------
# `deploy/setup-vps.sh` is the one-shot installer, run as
# `curl -fsSL .../setup-vps.sh | bash`. Its Step 7 is the only thing standing
# between a public template and a working deployment: it copies the template to
# `.env` and rewrites five placeholders by EXACT STRING with `sed`.
#
# Nothing tested that. And `sed -i 's|CHANGE_ME_FOO|secret|'` on a file that no
# longer contains CHANGE_ME_FOO does not fail — it exits 0 and changes nothing.
# So a template edit, or a typo in one of the five sed patterns, produces an
# installer that prints ".env created with auto-generated secrets ✓" while
# handing the operator a .env whose JWT_SECRET is a value published in this
# public repository. That is the exact defect class the boot guard in
# backend/src/main.ts now refuses to start on — which turns a silent
# misconfiguration into a crash-loop, but only AFTER the operator has been told
# the install succeeded.
#
# This suite extracts the real Step 7 from the real script and runs it against
# the real template, then asks the only question that matters: did any
# placeholder survive?
#
# Run: ./deploy/setup-vps.test.sh   (wired into CI Tooling Guards)
#
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$REPO_ROOT/deploy/setup-vps.sh"
TMPROOT="$(mktemp -d)"
trap 'rm -rf "$TMPROOT"' EXIT

pass=0
fail=0
ok()  { pass=$((pass + 1)); printf '  ok   %s\n' "$1"; }
bad() { fail=$((fail + 1)); printf '  FAIL %s\n' "$1"; }

echo "── the template must be the .example form, not a tracked .env ──"
if [ -f "$REPO_ROOT/deploy/.env.production.example" ]; then
  ok "deploy/.env.production.example exists"
else
  bad "deploy/.env.production.example is missing — the copy source must be an .example file"
fi
if [ -f "$REPO_ROOT/deploy/.env.production" ]; then
  bad "deploy/.env.production is still present — a tracked .env is what published the owner seed password"
else
  ok "no tracked deploy/.env.production"
fi

echo "── setup-vps.sh must not copy a non-.example file ──"
COPIED="$(grep -oE 'cp +[^ ]*\.env[^ ]* +\.env' "$SCRIPT" | head -1 || true)"
case "$COPIED" in
  *".example"*) ok "copies from an .example template ($COPIED)" ;;
  "")           bad "no 'cp <template> .env' found in setup-vps.sh — did Step 7 move?" ;;
  *)            bad "copies from a NON-example file: $COPIED" ;;
esac

echo "── Step 7 against the REAL template: no placeholder may survive ──"
# Extract the real copy+sed block, verbatim, so this test fails if the real one
# is edited into something weaker.
# The workspace must exist before the extracted script is written into it.
mkdir -p "$TMPROOT/work/deploy"
WORK="$TMPROOT/work"

STEP7="$TMPROOT/work/step7.sh"   # lives beside the tree it operates on
{
  printf '#!/usr/bin/env bash\nset -euo pipefail\n'
  printf 'log()  { :; }\nwarn() { :; }\n'
  # The copy line and every sed -i line that follows it, in order.
  # Extract the WHOLE `if [ ! -f .env ]; then ... fi` block, verbatim.
  # Testing the copy and the seds without the secret-generation lines above them
  # would test something the script never runs: the seds interpolate variables
  # that block creates. POSIX awk has no \s, so [[:space:]]* is spelled out; an
  # extraction that silently matched nothing would make this suite vacuous.
  awk '/if \[ ! -f \.env \]; then/{f=1}
       f{print}
       f && /^[[:space:]]*fi[[:space:]]*$/{exit}' "$SCRIPT"
} > "$STEP7"
chmod +x "$STEP7"

if ! grep -q "cp " "$STEP7"; then
  echo "FATAL: could not extract the copy step from $SCRIPT" >&2
  exit 1
fi
if ! grep -q "sed -i" "$STEP7"; then
  echo "FATAL: could not extract any sed -i from $SCRIPT" >&2
  exit 1
fi
if ! grep -q "openssl rand" "$STEP7"; then
  echo "FATAL: extracted block generates no secrets — the extraction is wrong" >&2
  exit 1
fi

TEMPLATE="$(ls "$REPO_ROOT"/deploy/.env.production.example "$REPO_ROOT"/deploy/.env.production 2>/dev/null | head -1)"
if [ -z "$TEMPLATE" ]; then
  echo "FATAL: no deploy env template found" >&2
  exit 1
fi
cp "$TEMPLATE" "$WORK/deploy/.env.production.example"
cp "$TEMPLATE" "$WORK/deploy/.env.production" 2>/dev/null || true
( cd "$WORK" && ./step7.sh >/dev/null 2>&1 ) || true

if [ -f "$WORK/.env" ]; then
  ok "Step 7 produced a .env"
else
  bad "Step 7 produced no .env"
fi

# Only ASSIGNMENTS count. The template's own header says "fill in every value
# marked CHANGE_ME" — that is documentation, not a value, and flagging it would
# teach the operator that this suite cries wolf. A placeholder in a VALUE is the
# defect; the word in prose is the instruction explaining the defect.
SURVIVED="$(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$WORK/.env" 2>/dev/null \
  | grep -oE 'CHANGE_ME[A-Za-z0-9_]*' | sort -u | tr '\n' ' ' || true)"
if [ -z "$SURVIVED" ]; then
  ok "no CHANGE_ME placeholder survived the rewrite"
else
  bad "these placeholders survived — the sed pattern no longer matches the template: $SURVIVED"
fi

echo "── every secret the installer rewrites must be non-empty and distinct ──"
val() { grep "^$1=" "$WORK/.env" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '\r\n'; }
JWT="$(val JWT_SECRET)"; REF="$(val JWT_REFRESH_SECRET)"; PG="$(val POSTGRES_PASSWORD)"; OWN="$(val OWNER_SEED_PASSWORD)"
[ -n "$JWT" ] && ok "JWT_SECRET is set" || bad "JWT_SECRET is empty"
[ -n "$REF" ] && ok "JWT_REFRESH_SECRET is set" || bad "JWT_REFRESH_SECRET is empty"
[ -n "$PG" ]  && ok "POSTGRES_PASSWORD is set" || bad "POSTGRES_PASSWORD is empty"
[ -n "$OWN" ] && ok "OWNER_SEED_PASSWORD is set" || bad "OWNER_SEED_PASSWORD is empty"
if [ -n "$JWT" ] && [ "$JWT" = "$REF" ]; then
  bad "JWT_SECRET and JWT_REFRESH_SECRET are identical — a stolen access token would forge refresh tokens"
else
  ok "JWT_SECRET and JWT_REFRESH_SECRET differ"
fi

echo "── the generated values must not be template placeholders ──"
for pair in "JWT_SECRET=$JWT" "OWNER_SEED_PASSWORD=$OWN"; do
  k="${pair%%=*}"; v="${pair#*=}"
  case "$(printf '%s' "$v" | tr '[:upper:]' '[:lower:]')" in
    *change_me*|*changeme*|*change-me*|*openssl*|*generate*)
      bad "$k still reads as a placeholder: $v" ;;
    "") : ;;
    *) ok "$k is a real generated value" ;;
  esac
done

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1
