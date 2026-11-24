#!/usr/bin/env bash
# verify-r2.test.sh — prove verify-r2.sh can actually tell the four outcomes apart.
#
# The whole value of verify-r2.sh is that it distinguishes "bucket is public and
# routing is right" (404 for a missing key) from "bucket exists but public access
# is off" (403) from "you are talking to something that wants credentials" (401)
# from "DNS never happened" (curl exit 6).
#
# A verifier that reports PASS for everything is worse than no verifier, so each
# branch is driven here with a curl stub that returns a chosen status. No network
# is touched.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="$SCRIPT_DIR/verify-r2.sh"

PASS=0; FAIL=0
ok()  { PASS=$((PASS + 1)); printf '  PASS  %s\n' "$*"; }
no()  { FAIL=$((FAIL + 1)); printf '  FAIL  %s\n' "$*"; }
section() { printf '\n%s\n' "$*"; }
assert_contains() { # haystack needle label
  case "$1" in *"$2"*) ok "$3" ;; *) no "$3 (missing: '$2')" ;; esac
}
assert_not_contains() {
  case "$1" in *"$2"*) no "$3 (unexpectedly present: '$2')" ;; *) ok "$3" ;; esac
}

command -v bash >/dev/null || { echo "bash is required"; exit 1; }

# ── sandbox: a stub `curl` that replays a scripted status ───────────────────
#
# verify-r2.sh calls `curl -sS -o /dev/null -w '%{http_code}' -I URL`. The stub
# prints the status configured in $STUB_CODE and exits with $STUB_RC, which is
# exactly the two things the real script branches on.
new_case() {
  local d
  d="$(mktemp -d)"
  mkdir -p "$d/bin"
  cat >"$d/bin/curl" <<'STUB'
#!/usr/bin/env bash
# Emit the scripted status code, or fail transport the way curl does.
if [ -n "${STUB_RC:-}" ] && [ "${STUB_RC}" != "0" ]; then
  exit "${STUB_RC}"
fi
printf '%s' "${STUB_CODE:-404}"
exit 0
STUB
  chmod +x "$d/bin/curl"
  printf '%s' "$d"
}

write_env() { # dir, then KEY=VALUE lines
  local d="$1"; shift
  : >"$d/.env"
  local line
  for line in "$@"; do printf '%s\n' "$line" >>"$d/.env"; done
}

# Runs the verifier with a stubbed curl. Output goes to a file and the exit
# status is returned DIRECTLY — an earlier version captured output with
# `$(run ...)` and read $?, which reports the status of the trailing printf
# (always 0), so every "exits 1" assertion silently passed on a correct script
# and told the operator nothing. Read the status, then read the file.
run() { # dir, extra env as KEY=VAL ...
  local d="$1"; shift
  (
    cd "$d" || exit 1
    export PATH="$d/bin:$PATH"
    export STUB_CODE="${STUB_CODE:-404}"
    export STUB_RC="${STUB_RC:-0}"
    # shellcheck disable=SC2068
    env "$@" bash "$SCRIPT" --quiet
  ) >"$d/out.log" 2>&1
  return $?
}

GOOD_ENV=(
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.example.com"
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills"
  "CLOUDFLARE_ACCOUNT_ID=acct123"
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak"
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk"
  "R2_BACKUP_BUCKET=flowops-backups"
)

# ── 1. the healthy shape ────────────────────────────────────────────────────
section "A correctly configured host passes"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
STUB_CODE=404; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "exits 0" || no "expected 0, got $RC: $OUT"
assert_not_contains "$OUT" "FAIL" "no failures reported"

# ── 2. 404 is the SUCCESS case ──────────────────────────────────────────────
section "404 for a missing key is success, not failure"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
STUB_CODE=404; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "a 404 passes" || no "404 was treated as failure: $OUT"

# ── 3. 403 means public access is off ───────────────────────────────────────
section "403 means the bucket is not public"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
STUB_CODE=403; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "not public" "names public access as the cause"
assert_contains "$OUT" "Public access" "points at the dashboard toggle"

# ── 4. 401 means wrong host, NOT a permissions problem ──────────────────────
section "401 means you are not talking to the public bucket host"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
STUB_CODE=401; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "CREDENTIALS" "says something is demanding credentials"
assert_contains "$OUT" "cloudflarestorage" "names the S3 endpoint as the likely mistake"
assert_contains "$OUT" "AWS4-HMAC-SHA256" "tells the operator how to confirm it by hand"
assert_not_contains "$OUT" "not public" "does NOT misdiagnose 401 as a public-access toggle"

# ── 5. 200 for a key that must not exist ────────────────────────────────────
section "200 for a nonexistent key means something else is answering"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
STUB_CODE=200; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "must not exist" "explains why 200 is wrong here"

# ── 6. DNS failure ──────────────────────────────────────────────────────────
section "a host that does not resolve is named as a DNS fault"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
STUB_RC=6; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "DNS" "identifies DNS"
assert_contains "$OUT" "does not resolve" "says it plainly"

# ── 7. TLS failure ──────────────────────────────────────────────────────────
section "a TLS failure is named, not reported as a bad status"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
STUB_RC=35; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "TLS" "identifies TLS"

# ── 8. the bucket name must not be in the public URL ────────────────────────
section "the public URL must not repeat the bucket name"

d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.example.com/flowops-waybills" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
STUB_CODE=404; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "includes the bucket name" "names the mistake"
assert_contains "$OUT" "404 on every file" "says what it costs"

# A trailing slash after the bucket is the same mistake, differently typed.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.example.com/flowops-waybills/" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
STUB_CODE=404; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "the trailing-slash variant is caught too" || no "expected 1, got $RC"

# ── 9. a scheme-less value ──────────────────────────────────────────────────
section "a public URL with no scheme is refused"

d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=assets.example.com" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
STUB_CODE=404; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "no http(s) scheme" "names the missing scheme"

# ── 10. backups sharing the assets bucket ───────────────────────────────────
section "backups must not share the assets bucket"

d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.example.com" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-waybills"
STUB_CODE=404; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "both 'flowops-waybills'" "names both variables"

# ── 11. a public URL with no credentials must NOT read as healthy ───────────
section "a public read URL does not excuse missing credentials"

d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.example.com" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "R2_BACKUP_BUCKET=flowops-backups"
STUB_CODE=404; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1 — reads would pass, uploads would not" || no "expected 1, got $RC"
assert_contains "$OUT" "CLOUDFLARE_R2_ACCESS_KEY_ID" "names the missing credential"

# ── 12. blank public URL is a hard failure ──────────────────────────────────
section "a blank public URL fails loudly"

d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
STUB_CODE=404; run "$d"; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "is blank" "says the variable is blank"
assert_contains "$OUT" "503" "predicts the runtime behaviour"

# ── 13. r2.dev gets a production warning but still passes ───────────────────
section "an r2.dev host is allowed but flagged"

d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-abc123.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
STUB_CODE=404
out="$(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT" 2>&1)"
RC=$?
[ "$RC" -eq 0 ] && ok "still passes (r2.dev is usable for proving wiring)" || no "expected 0, got $RC"
assert_contains "$out" "NOT for" "warns it is not for production"

# ── 14. the script never writes ─────────────────────────────────────────────
section "the verifier is read-only"

grep -qE '^[^#]*curl .*-X *(POST|PUT|DELETE)' "$SCRIPT" \
  && no "verify-r2.sh issues a write request" \
  || ok "no write verb in any curl call"
grep -q "storage.upload\|aws s3 cp\|rclone copy" "$SCRIPT" \
  && no "verify-r2.sh uploads something" \
  || ok "no upload path"
grep -qE '\-\-upload-file|PutObject' "$SCRIPT" \
  && no "verify-r2.sh can write an object" \
  || ok "no PutObject"

printf '\n─────────────────────────────────────────────\n'
printf 'verify-r2: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
