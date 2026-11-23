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

echo "── the template must not publish a real person's address ──"
# deploy/.env.production.example shipped OWNER_SEED_EMAIL=flowopsaas@gmail.com —
# a real personal mailbox, in a public repo, named as the platform owner. That
# tells every reader which account holds highest privilege AND which domain to
# try, on a domain the operator does not control.
TEMPLATE_FILE="$REPO_ROOT/deploy/.env.production.example"
if grep -qE '^OWNER_SEED_EMAIL=flowopsaas@gmail\.com' "$TEMPLATE_FILE"; then
  bad "the template still ships a real personal owner address"
else
  ok "no real personal owner address in the template"
fi
if grep -qE '^OWNER_SEED_EMAIL=\s*$' "$TEMPLATE_FILE"; then
  ok "the template ships OWNER_SEED_EMAIL blank (nothing to leak)"
else
  bad "the template sets an owner address — it must ship blank so nothing is published"
fi
# And the value must never be a gmail address: this repo's operators use their
# own domain, and a gmail one is a person, not a role.
if grep -qE '^OWNER_SEED_EMAIL=.*@gmail\.com' "$TEMPLATE_FILE"; then
  bad "a gmail address appears as the owner seed — that is a person, not a role"
else
  ok "no gmail address as the owner seed"
fi

echo "── compose must not silently re-default the owner email ──"
# `:-` treats EMPTY as unset, so a deliberately blank OWNER_SEED_EMAIL would
# reach the container as the default and seed a platform-owner account at an
# address nobody chose. `-` substitutes only when the key is absent entirely.
COMPOSE="$REPO_ROOT/docker-compose.yml"
if grep -qE '^\s*OWNER_SEED_EMAIL: \$\{OWNER_SEED_EMAIL:-' "$COMPOSE"; then
  bad "docker-compose.yml uses :- for OWNER_SEED_EMAIL — a blank value becomes the default and seeds a phantom owner"
else
  ok "compose does not re-default a blank OWNER_SEED_EMAIL"
fi
if grep -qE '^\s*OWNER_SEED_EMAIL: \$\{OWNER_SEED_EMAIL-' "$COMPOSE"; then
  ok "compose passes a blank OWNER_SEED_EMAIL through as blank"
else
  bad "compose has no \${OWNER_SEED_EMAIL-} interpolation — a blank value would not reach the process"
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

# The verification gate that follows the if/fi is extracted too: it is what
# decides between "setup complete" and refusing to lie.
GATE="$TMPROOT/work/gate.sh"
{
  printf '#!/usr/bin/env bash\nset -euo pipefail\n'
  # A stub err() with a stable prefix. Built with awk, not `sed s///`, because
  # the replacement text itself contains the pattern and sed re-substituted it
  # into nonsense (it produced `>err() { ... }2;`).
  awk '/^err\(\)/ { print "err() { printf \"ERR:%s\\n\" \"$*\" >&2; exit 1; }"; exit }' "$SCRIPT"
  # %% escapes the format specifier: an unescaped %s here is consumed by THIS
  # printf, so the generated stubs printed "LOG:" and "WARN:" with the message
  # dropped — and every assertion looking for a warning failed for a reason that
  # had nothing to do with the warning.
  printf 'log()  { printf "LOG:%%s\\n" "$*"; }\n'
  printf 'warn() { printf "WARN:%%s\\n" "$*"; }\n'
  # Two `fi`s: the error gate's, then the owner-email warning's. Stopping at the
  # first one silently dropped the warning and made its test look like a
  # feature gap rather than an extraction bug. Run until the second.
  awk '/^ENV_PROBLEMS=""/{f=1} f{print} f && /^fi$/{c++; if(c==2) exit}' "$SCRIPT"
} > "$GATE"
chmod +x "$GATE"
if ! grep -q "ENV_PROBLEMS" "$GATE"; then
  echo "FATAL: could not extract the .env verification gate from $SCRIPT" >&2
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

echo "── the verification gate must refuse a bad .env and accept a good one ──"
# The gate runs against whatever .env the operator ends up with, so test it
# directly: a passing Step 7 is not the same as a usable install.
run_gate() {
  ( cd "$WORK" && ./gate.sh 2>&1 | sed 's/\x1b\[[0-9;]*m//g' )
}
# 1. The real Step 7 output must PASS the gate.
out="$(run_gate || true)"
if grep -q "ERR:" <<<"$out"; then
  bad "the gate rejected the installer's own output: $(head -2 <<<"$out" | tr '\n' ' ')"
else
  ok "the gate accepts the .env the installer just produced"
fi

# 2. A surviving placeholder must be REFUSED (the sed-drift failure).
cp "$WORK/.env" "$WORK/.env.good"
sed -i 's|^JWT_SECRET=.*|JWT_SECRET=CHANGE_ME_RUN_openssl_rand_hex_32|' "$WORK/.env"
out="$(run_gate || true)"
if grep -q "ERR:" <<<"$out" && grep -q "JWT_SECRET" <<<"$out"; then
  ok "the gate refuses a placeholder JWT_SECRET"
else
  bad "the gate accepted a placeholder JWT_SECRET — it would print 'setup complete' anyway"
fi

# 3. Identical JWT secrets must be REFUSED.
cp "$WORK/.env.good" "$WORK/.env"
same="$(grep '^JWT_SECRET=' "$WORK/.env" | cut -d= -f2-)"
sed -i "s|^JWT_REFRESH_SECRET=.*|JWT_REFRESH_SECRET=${same}|" "$WORK/.env"
out="$(run_gate || true)"
if grep -q "same value" <<<"$out"; then
  ok "the gate refuses identical JWT secrets"
else
  bad "the gate accepted identical JWT secrets"
fi

# 4. An empty secret must be REFUSED.
cp "$WORK/.env.good" "$WORK/.env"
sed -i 's|^OWNER_SEED_PASSWORD=.*|OWNER_SEED_PASSWORD=|' "$WORK/.env"
out="$(run_gate || true)"
if grep -q "OWNER_SEED_PASSWORD is empty" <<<"$out"; then
  ok "the gate refuses an empty OWNER_SEED_PASSWORD"
else
  bad "the gate accepted an empty OWNER_SEED_PASSWORD"
fi

echo "── a blank owner email must WARN, not silently do nothing ──"
cp "$WORK/.env.good" "$WORK/.env"
sed -i 's|^OWNER_SEED_EMAIL=.*|OWNER_SEED_EMAIL=|' "$WORK/.env"
out="$(run_gate || true)"
if grep -q "WARN:.*NO PLATFORM-OWNER" <<<"$out"; then
  ok "a blank OWNER_SEED_EMAIL is announced"
else
  bad "a blank OWNER_SEED_EMAIL installs silently — nobody learns the owner account was skipped"
fi

# And with an address set, the warning must be absent (or it becomes noise).
cp "$WORK/.env.good" "$WORK/.env"
sed -i 's|^OWNER_SEED_EMAIL=.*|OWNER_SEED_EMAIL=ops@example.test|' "$WORK/.env"
out="$(run_gate || true)"
if grep -q "NO PLATFORM-OWNER" <<<"$out"; then
  bad "the owner warning fires even when OWNER_SEED_EMAIL is set"
else
  ok "no owner warning when OWNER_SEED_EMAIL is set"
fi

echo "── the installer must be pipeable: the documented install is curl | bash ──"
# Under a pipe, `read` consumes the SCRIPT, not the keyboard. If Step 7 ever
# grows an interactive prompt, `curl | bash` silently stops installing.
if grep -qE '^[[:space:]]*read (-[a-z]+ )?[A-Za-z_]' "$SCRIPT"; then
  bad "setup-vps.sh reads from stdin — under 'curl | bash' that eats the script"
else
  ok "no interactive prompt (safe under curl | bash)"
fi
# Prove it end-to-end: piping the extracted Step 7 must still produce a .env.
rm -f "$WORK/.env"
( cd "$WORK" && cat step7.sh | bash >/dev/null 2>&1 ) || true
if [ -f "$WORK/.env" ]; then
  ok "Step 7 works when PIPED (curl | bash path)"
else
  bad "Step 7 produced no .env when piped — the documented install path is broken"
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
