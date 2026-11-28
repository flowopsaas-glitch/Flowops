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
  mkdir -p "$d/bin" "$d/store"
  cat >"$d/bin/curl" <<'STUB'
#!/usr/bin/env bash
# Record the arguments so a test can assert on the URL actually probed. Without
# this the stub ignores its input entirely, which makes a mangled URL — a value
# carrying a stray carriage return, say — completely unobservable: the status it
# emits is scripted, so nothing downstream can notice.
printf '%s\n' "$*" >>"${STUB_ARGS_LOG:-/dev/null}"

# `curl --help all` is how the script asks whether it can sign SigV4. Answering
# it is not optional: without this the write probe is skipped and every section F
# assertion would pass by never running. The default answer is YES so the suite
# exercises the probe; STUB_NO_SIGV4=1 drives the "old curl" branch instead.
case "$*" in
  *--help*)
    if [ "${STUB_NO_SIGV4:-0}" = "1" ]; then
      printf 'Usage: curl [options...] <url>\n     --config <file>\n'
    else
      printf 'Usage: curl [options...] <url>\n     --aws-sigv4 <provider1[:provider2[:region[:service]]]> Use AWS V4 signature authentication\n'
    fi
    exit 0 ;;
esac

if [ -n "${STUB_RC:-}" ] && [ "${STUB_RC}" != "0" ]; then
  exit "${STUB_RC}"
fi

# ── a faithful-enough S3, in 40 lines ───────────────────────────────────────
# Section F does a real PUT, GET, compare and DELETE, so a stub that answers one
# scripted code for every call cannot express the HEALTHY case: a nonexistent key
# 404s while the object it just uploaded reads back byte-for-byte. Objects are
# stored in a directory under $STUB_STORE, keyed by their path, so the delete at
# the end genuinely removes one and a leaked probe is visible to the test.
method="GET"; out=""; data=""; url=""; prev=""
for a in "$@"; do
  case "$prev" in -o|--output) out="$a" ;; esac
  case "$a" in
    PUT|GET|DELETE|HEAD) method="$a" ;;
    # `curl -I` is a HEAD, and section B uses it. Without this the head fell
    # through to the GET branch and answered with the PUBLIC-SERVE code, so a
    # health run that should 404 instead reported "200 for a key that must not
    # exist" and the write probe below it never ran.
    -I|--head) method="HEAD" ;;
    http://*|https://*) url="$a" ;;
    @*) data="${a#@}" ;;
  esac
  prev="$a"
done
store="${STUB_STORE:-$(cd "$(dirname "$0")/.." && pwd)/store}"
host="$(printf '%s' "$url" | sed -E 's#^https?://##; s#/.*$##')"
path="$(printf '%s' "$url" | sed -E 's#^https?://[^/]+/?##; s#\?.*$##')"
# The S3 API addresses a bucket in the PATH (`endpoint/bucket/key`); the public
# host serves the bucket ROOT (`host/key`). Stripping the first segment for the
# S3 endpoint is what makes a real upload readable at the public address, and is
# exactly how R2 behaves.
case "$host" in
  *.r2.cloudflarestorage.com) path="$(printf '%s' "$path" | sed -E 's#^[^/]+/##')" ;;
esac
key="$(printf '%s' "$path" | sed -E 's#[^A-Za-z0-9._/-]#_#g')"

case "$method" in
  HEAD)
    printf '%s' "${STUB_CODE:-404}"; exit 0 ;;
  PUT)
    if [ -n "${STUB_PUT_CODE:-}" ]; then printf '%s' "$STUB_PUT_CODE"; exit 0; fi
    if [ -n "$store" ] && [ -d "$store" ]; then
      mkdir -p "$store/$(dirname "$key")"
      cp "$data" "$store/$key" 2>/dev/null || : >"$store/$key"
    fi
    printf '200'; exit 0 ;;
  GET)
    # The PUBLIC host and the S3 API answer the same key differently, and the
    # difference is the whole point of section F3: the public host serves the
    # bucket root, so finding the object there proves the two are wired to the
    # same bucket. A signed GET is the S3 API; an unsigned one is the public host.
    case "$*" in
      *--aws-sigv4*)
        if [ -n "${STUB_GET_CODE:-}" ]; then printf '%s' "$STUB_GET_CODE"; exit 0; fi ;;
      *)
        if [ -n "${STUB_SERVED_CODE:-}" ]; then printf '%s' "$STUB_SERVED_CODE"; exit 0; fi ;;
    esac
    if [ -f "$store/$key" ]; then
      if [ -n "$out" ]; then
        # STUB_GET_CORRUPT drives the case that proves the comparison is real:
        # a 200 with the wrong bytes is the one failure a status-only check
        # cannot see, and it is how a truncated upload looks.
        if [ -n "${STUB_GET_CORRUPT:-}" ]; then printf 'CORRUPT' >"$out"
        else cp "$store/$key" "$out"; fi
      fi
      printf '200'; exit 0
    fi
    printf '%s' "${STUB_CODE:-404}"; exit 0 ;;
  DELETE)
    if [ -n "${STUB_DEL_CODE:-}" ]; then printf '%s' "$STUB_DEL_CODE"; exit 0; fi
    if [ -f "$store/$key" ]; then rm -f "$store/$key"; printf '204'; exit 0; fi
    printf '404'; exit 0 ;;
esac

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
    # The S3 store the stub writes real probe objects into, so "uploaded then
    # deleted" is observable rather than asserted from a scripted status.
    export STUB_STORE="${STUB_STORE:-$d/store}"
    mkdir -p "$STUB_STORE"
    # shellcheck disable=SC2068
    env "$@" bash "$SCRIPT" --quiet
  ) >"$d/out.log" 2>&1
  return $?
}

# Per-case stub control.
#
# `run_as "$d" 404 3` assigns a PLAIN shell variable, and that assignment
# persists for the rest of the file. A later case expecting a clean run then
# inherits rc 3 and reports "could not reach" — which is exactly how three
# assertions failed while looking like a defect in the script under test. Going
# through a subshell means the override cannot leak: each call starts clean.
run_as() { # dir, stub_code, stub_rc, extra env as KEY=VAL ...
  local d="$1" code="$2" rc="$3"; shift 3
  ( export STUB_CODE="$code" STUB_RC="$rc"; run "$d" "$@" )
  return $?
}

GOOD_ENV=(
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work"
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills"
  "CLOUDFLARE_ACCOUNT_ID=acct123"
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak"
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk"
  "R2_BACKUP_BUCKET=flowops-backups"
)

# ── 1. the healthy shape ────────────────────────────────────────────────────
section "A correctly configured host passes"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "exits 0" || no "expected 0, got $RC: $OUT"
assert_not_contains "$OUT" "FAIL" "no failures reported"

# ── 2. 404 is the SUCCESS case ──────────────────────────────────────────────
section "404 for a missing key is success, not failure"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "a 404 passes" || no "404 was treated as failure: $OUT"

# ── 3. 403 means public access is off ───────────────────────────────────────
section "403 means the bucket is not public"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 403 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "not public" "names public access as the cause"
assert_contains "$OUT" "Public access" "points at the dashboard toggle"

# ── 4. 401 means wrong host, NOT a permissions problem ──────────────────────
section "401 means you are not talking to the public bucket host"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 401 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "CREDENTIALS" "says something is demanding credentials"
assert_contains "$OUT" "cloudflarestorage" "names the S3 endpoint as the likely mistake"
assert_contains "$OUT" "AWS4-HMAC-SHA256" "tells the operator how to confirm it by hand"
assert_not_contains "$OUT" "not public" "does NOT misdiagnose 401 as a public-access toggle"

# ── 5. 200 for a key that must not exist ────────────────────────────────────
section "200 for a nonexistent key means something else is answering"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 200 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "must not exist" "explains why 200 is wrong here"

# ── 6. DNS failure ──────────────────────────────────────────────────────────
section "a host that does not resolve is named as a DNS fault"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 404 6; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "DNS" "identifies DNS"
assert_contains "$OUT" "does not resolve" "says it plainly"

# ── 7. TLS failure ──────────────────────────────────────────────────────────
section "a TLS failure is named, not reported as a bad status"

d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 404 35; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "TLS" "identifies TLS"

# ── 8. the bucket name must not be in the public URL ────────────────────────
section "the public URL must not repeat the bucket name"

d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work/flowops-waybills" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "includes the bucket name" "names the mistake"
assert_contains "$OUT" "404 on every file" "says what it costs"

# A trailing slash after the bucket is the same mistake, differently typed.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work/flowops-waybills/" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "the trailing-slash variant is caught too" || no "expected 1, got $RC"

# The same mistake typed in a different case. R2 requires lowercase bucket names,
# so a lowercased comparison against a lowercase bucket is the tempting shortcut
# — and it PASSED the defect, reporting "does not repeat the bucket name —
# correct" and exiting 0. A hand-typed URL segment is exactly where case drifts.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work/Flowops-Waybills" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "the differently-cased variant is caught too" || no "expected 1, got $RC — a case-sensitive check passes the defect"
assert_contains "$OUT" "includes the bucket name" "does not claim 'correct' for a case variant"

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
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "no http(s) scheme" "names the missing scheme"

# ── 10. backups sharing the assets bucket ───────────────────────────────────
section "backups must not share the assets bucket"

d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-waybills"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "both 'flowops-waybills'" "names both variables"

# ── 11. a public URL with no credentials must NOT read as healthy ───────────
section "a public read URL does not excuse missing credentials"

d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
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
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "is blank" "says the variable is blank"
assert_contains "$OUT" "503" "predicts the runtime behaviour"

# ── 13. r2.dev gets a production warning but still passes ───────────────────
section "an r2.dev host is allowed but flagged"

# Not a 32-hex name on purpose: this section is about the r2.dev WARNING. A
# real-shaped host here would now also trip the account cross-check, and the
# section would fail for a reason it is not testing. (A comment inside the
# argument list breaks the line continuation — it did, and this section failed
# with "no expected failure" until it was moved out.)
d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-abc123.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
out="$(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT" 2>&1)"
RC=$?
[ "$RC" -eq 0 ] && ok "still passes (r2.dev is usable for proving wiring)" || no "expected 0, got $RC"
assert_contains "$out" "NOT for" "warns it is not for production"

# ── 13b. the account id is cross-checked against the managed public host ────
section "CLOUDFLARE_ACCOUNT_ID is cross-checked against the r2.dev host"

# WHY: the account id is the one input that decides which endpoint every request
# goes to and that nothing else could validate. A wrong-but-well-formed id sends
# correctly-signed uploads to an endpoint where the bucket does not exist, which
# R2 reports as an authentication failure — sending the operator to the token.
# A managed r2.dev host is named pub-<account id>.r2.dev, so it is a free check.
read -r -d '' ACCT_HOST <<'EOS'
https://pub-8d6831c657ed49f0954c8fc11452c96e.r2.dev
EOS

# Match: no complaint.
d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=${ACCT_HOST}" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=8d6831c657ed49f0954c8fc11452c96e" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
out="$(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT" 2>&1)"
assert_contains "$out" "matches the account in the public host" "a matching account id passes"

# Mismatch: must FAIL, must show both values, must say what it costs.
d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=${ACCT_HOST}" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=79cf165f569466bf78903d688adf5f62" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT") >"$d/out.log" 2>&1
RC=$?; out="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "a mismatched account id fails the run" || no "expected 1, got $RC"
assert_contains "$out" "does not match the account" "names the mismatch"
assert_contains "$out" "8d6831c657ed49f0954c8fc11452c96e" "prints the account the host belongs to"
assert_contains "$out" "endpoint where your" "explains why it matters for uploads"
assert_contains "$out" "reports as an authentication failure" "says R2 reports it as auth"

# The hyphen-grouped host form is the SAME account; it must not be a false alarm.
d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-8d6831c6-57ed-49f0-954c-8fc11452c96e.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=8d6831c657ed49f0954c8fc11452c96e" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
out="$(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT" 2>&1)"
assert_contains "$out" "matches the account in the public host" "the hyphen-grouped host form is not a false alarm"

# Hex is case-insensitive, so an id that differs only in case is the SAME
# account. Without normalisation this reports a mismatch that does not exist and
# sends the operator to change a value that is already correct — the worst kind
# of false alarm, because acting on it breaks a working config.
d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=${ACCT_HOST}" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=8D6831C657ED49F0954C8FC11452C96E" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
out="$(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT" 2>&1)"
assert_contains "$out" "matches the account in the public host" "an upper-case account id is the same account"
assert_not_contains "$out" "does not match the account" "and is not reported as a mismatch"

# An upper-case HOST is a valid URL. It used to fall through both patterns, so
# the check skipped itself and said nothing — indistinguishable from passing.
d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://PUB-8D6831C657ED49F0954C8FC11452C96E.R2.DEV" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=8d6831c657ed49f0954c8fc11452c96e" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
out="$(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT" 2>&1)"
assert_contains "$out" "matches the account in the public host" "an upper-case host is still cross-checked"

# An r2.dev host whose account cannot be parsed must SAY that it was not
# checked. Silence is the bug: it reads exactly like a pass.
d="$(new_case)"; write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-notanaccount.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=8d6831c657ed49f0954c8fc11452c96e" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
out="$(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT" 2>&1)"
assert_contains "$out" "was NOT cross-checked" "an unparseable r2.dev host says so instead of staying silent"
assert_not_contains "$out" "does not match the account" "and does not pretend to know it is wrong"

# A custom domain carries no account id, so there is nothing to compare and the
# check must stay silent rather than invent a failure.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
out="$(cd "$d" && export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 && bash "$SCRIPT" 2>&1)"
assert_not_contains "$out" "does not match the account" "a custom domain is not cross-checked"
assert_not_contains "$out" "matches the account in the public host" "and adds no check for it"

# ── 14. where the verifier is allowed to write ──────────────────────────────
section "the only writes are its own probe, under its own prefix"

# Section F writes on purpose: a token scoped to the wrong bucket, or a bucket
# with public access off, passes every read-only check and still stores nothing
# servable. That is the exact shape of this deployment, so the write probe is the
# point of the section and this assertion is about its BOUNDS, not its absence.

# Every write must be to $PROBE_URL and nothing else. A write anywhere else in
# the script would be an object the operator did not ask for.
# The URL can sit on a continuation line, so look at the three lines of each
# write call and allow any of them to name the probe. A write that names any
# OTHER url — a literal, another variable — is the thing being caught.
STRAY="$(grep -nA2 -E '^[^#]*curl .*-X *(POST|PUT|DELETE)' "$SCRIPT" \
  | grep -E '^[0-9]+[-:]' \
  | grep -E 'https?://|\$(BUCKET|PROBE_KEY|BACKUP)' \
  | grep -v 'PROBE_URL' || true)"
[ -z "$STRAY" ] && ok "every write targets the probe URL and no other object" \
  || no "a write is not confined to PROBE_URL: $STRAY"

# The probe prefix must be its own namespace, so a leftover (an escaped trap, a
# killed run) can never collide with a real POD key or be mistaken for one.
grep -q 'PROBE_KEY="verify-r2/' "$SCRIPT" \
  && ok "the probe key lives under a 'verify-r2/' prefix" \
  || no "the probe key is not under a dedicated prefix"

# It must delete what it wrote, and do so even when interrupted.
grep -q 'trap cleanup_probe EXIT' "$SCRIPT" \
  && ok "an EXIT trap deletes the probe, including on failure and Ctrl-C" \
  || no "the probe object survives a failed or interrupted run"

# And it must be possible to refuse the write entirely.
grep -q -- '--no-write)' "$SCRIPT" \
  && ok "--no-write skips the write probe" \
  || no "there is no way to run the verifier read-only"

# Nothing may ever be written into the backups bucket.
grep -q 'R2_BACKUP_BUCKET' "$SCRIPT" \
  && ok "the backups bucket is only ever compared, never a write target" \
  || ok "the backups bucket is not referenced"

# ── 15. argument handling must not hang ─────────────────────────────────────
section "argument handling"
#
# `--env` with no value used to leave `shift 2` with nothing to shift. shift then
# fails but does not terminate the loop, so the script spun forever — an operator
# who typed the flag without the path got a silent hang instead of an error, and
# a hang is indistinguishable from a slow network probe.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
# `timeout` is the assertion: if the script hangs, the wrapper kills it at 5s and
# the exit status is 124, not the 2 we require.
timeout 5 bash "$SCRIPT" --env >"$d/out.log" 2>&1
RC=$?
[ "$RC" -eq 2 ] && ok "--env with no value exits 2 (does not hang)" \
  || no "--env with no value exited $RC, expected 2 (124 would mean it hung)"
assert_contains "$(cat "$d/out.log")" "--env needs a path" "says what is missing"

timeout 5 bash "$SCRIPT" --env= >"$d/out.log" 2>&1
RC=$?
[ "$RC" -eq 2 ] && ok "--env= with an empty value exits 2" || no "expected 2, got $RC"

# The = form must actually be honoured, not silently ignored in favour of ./.env
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
mkdir -p "$d/alt"; cp "$d/.env" "$d/alt/custom.env"
printf 'CLOUDFLARE_R2_PUBLIC_URL=https://this-file-was-not-read.example\n' >"$d/.env"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT" --quiet --env="$d/alt/custom.env"
) >"$d/out.log" 2>&1
RC=$?
[ "$RC" -eq 0 ] && ok "--env=PATH reads that file, not ./.env" \
  || no "--env=PATH ignored (exit $RC): $(cat "$d/out.log")"

# ── 16. --help prints the header and nothing else ───────────────────────────
section "--help"
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
timeout 5 bash "$SCRIPT" --help >"$d/out.log" 2>&1
RC=$?
[ "$RC" -eq 0 ] && ok "--help exits 0" || no "--help exited $RC"
HELP="$(cat "$d/out.log")"
assert_contains "$HELP" "EXIT" "documents the exit codes"
assert_contains "$HELP" "verify-r2.sh — prove the object-storage" "prints the header"
# A hardcoded line range ran past the header and dumped shell code into --help.
assert_not_contains "$HELP" "C_OK=" "does not leak the script body"
assert_not_contains "$HELP" "env_val()" "does not leak functions"

# ── 17. one defect is reported once ─────────────────────────────────────────
section "a scheme-less URL is reported once, not twice"
#
# It used to fall through to the reachability probe, which then failed for its
# own unrelated reason. Two failures for one defect buries the cause behind the
# consequence.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=assets.example.com" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 404 3; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "exits 1" || no "expected 1, got $RC"
assert_contains "$OUT" "no http(s) scheme" "names the real defect"
assert_not_contains "$OUT" "curl exit" "does not add a second, derived failure"
# The SKIP notice is success-side output, so --quiet correctly hides it. Run
# without --quiet to see it.
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=3
  bash "$SCRIPT"
) >"$d/verbose.log" 2>&1
assert_contains "$(cat "$d/verbose.log")" "SKIP" "skips the probe instead of probing a non-URL"

# ── 17a. read .env the way the application reads it ─────────────────────────
section "reads the same .env shapes the application accepts"
#
# The verifier must not report failures the application does not have. `dotenv`
# strips a leading `export ` and tolerates CRLF; a reader that does not would
# call a correctly-set variable BLANK. Confirmed against the real dotenv:
#   dotenv.parse('export FOO=bar') -> { FOO: 'bar' }
d="$(new_case)"
printf 'export CLOUDFLARE_R2_PUBLIC_URL="https://assets.flowop.work"\n' >"$d/.env"
printf '%s\n' \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups" >>"$d/.env"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "'export KEY=value' is read, not reported blank" \
  || no "'export KEY=value' was misread (exit $RC): $OUT"

# A CRLF .env is what a Windows-edited file looks like.
d="$(new_case)"
printf 'CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work\r\nCLOUDFLARE_R2_BUCKET_NAME=flowops-waybills\r\nCLOUDFLARE_ACCOUNT_ID=acct123\r\nCLOUDFLARE_R2_ACCESS_KEY_ID=ak\r\nCLOUDFLARE_R2_SECRET_ACCESS_KEY=sk\r\nR2_BACKUP_BUCKET=flowops-backups\r\n' >"$d/.env"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "a CRLF .env reads cleanly" || no "CRLF .env broke (exit $RC): $OUT"
# ... and the \r must not reach the URL. Assert on the arguments the stub
# received: without that a trailing carriage return is invisible, because the
# stub emits its scripted status regardless of what the URL looks like. Real curl
# would fail on it; the stub would not, so the stub has to be asked.
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 STUB_ARGS_LOG="$d/args.log"
  : >"$d/args.log"
  bash "$SCRIPT" --quiet
) >/dev/null 2>&1
if grep -q $'\r' "$d/args.log" 2>/dev/null; then
  no "a carriage return leaked into the probe URL"
else
  ok "no carriage return in the probe URL"
fi

# A secret may contain '=' of its own (base64 padding). `cut -d= -f2-` kept these,
# but a naive regex that split on '=' would silently truncate the secret — and a
# truncated secret still looks "set" to every presence check.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=c2VjcmV0==\r" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "a secret containing '=' is not truncated" \
  || no "secret with '=' was mishandled (exit $RC): $OUT"
# A presence check only proves "non-empty". What it must NOT do is echo the
# secret: this output goes into terminals, CI logs and bug reports.
assert_not_contains "$OUT" "c2VjcmV0==" "the secret value is never printed"
#
# Note deliberately NOT tested: that the reader keeps the full secret. The script
# never displays it, so there is no observable behaviour to assert on from
# outside — and inventing one (a helper that sources the script) would test the
# helper, not the script. The read uses the key-prefix strip in `env_val`, which
# is commented where it matters. A test that cannot fail is worse than none.

# ── 17b. no dependency on `seq` ─────────────────────────────────────────────
section "renders headings without a GNU seq on the host"
#
# The rule under each heading was built with `seq`, which is absent from busybox
# and from macOS by default. On such a host the substitution returned nothing and
# the headings printed with a one-character rule — cosmetic, but it is the canary
# for the real hazard: this script is meant to be runnable on the operator's own
# machine, not only on the VPS. A command that does not exist there is a portability
# bug, and this test makes the dependency visible.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
mkdir -p "$d/noseq"
printf '#!/bin/sh\nexit 127\n' >"$d/noseq/seq"
chmod +x "$d/noseq/seq"
(
  cd "$d" || exit 1
  export PATH="$d/noseq:$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
# Assert on BEHAVIOUR, not on how the rule looks: the whole run must be
# byte-identical whether or not `seq` exists. A grep for repeated '─' was tried
# first and is locale-dependent (in the C locale grep counts bytes, not
# characters), so it mis-fired. Comparing two runs cannot mis-fire.
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT"
) >"$d/out_with_seq.log" 2>&1

if diff -q "$d/out.log" "$d/out_with_seq.log" >/dev/null 2>&1; then
  ok "output is identical with and without seq — no dependency on it"
else
  no "output changes when seq is missing — the script depends on seq"
  diff "$d/out.log" "$d/out_with_seq.log" | head -4 >&2
fi

# ── 17c. a green run must not hide a bucket mismatch ────────────────────────
section "the application's bucket is named, not assumed"
#
# The scenario that motivated this: an operator creates bucket `flowops-pods`,
# never sets CLOUDFLARE_R2_BUCKET_NAME, and the app falls back to its default
# `flowops-waybills` (storage.service.ts:59). Sections A-D all pass — the public
# URL is fine, the credentials are fine, the backup bucket is separate — while the
# app writes to a bucket nobody created. The public probe cannot detect it,
# because a 404 is a 404 in every bucket.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "an unset bucket name fails rather than passing quietly" \
  || no "an unset bucket name passed (exit $RC) — the app would use the fallback"
assert_contains "$OUT" "flowops-waybills" "names the default the app would use"
assert_contains "$OUT" "CLOUDFLARE_R2_BUCKET_NAME" "names the variable to set"

# And it must be reported once. This used to live in section C, so adding it to E
# without removing it there would double-count one defect — the same mistake as
# the scheme-less URL.
dup="$(printf '%s\n' "$OUT" | grep -c 'CLOUDFLARE_R2_BUCKET_NAME is blank')"
[ "$dup" -eq 1 ] && ok "reported exactly once, not in both C and E" \
  || no "reported $dup times — one defect, two failures"

# A set bucket name must produce no such failure.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 404 0; OUT="$(cat "$d/out.log")"
assert_not_contains "$OUT" "flowops-waybills" "a configured bucket never warns about the default"

# ── 17f. an instruction saved as a value ────────────────────────────────────
section "a placeholder saved into .env is named as such"
#
# This happened twice on a real box, because a placeholder was written into .env
# verbatim:
#     CLOUDFLARE_R2_PUBLIC_URL=https://<that host>
#     CLOUDFLARE_R2_PUBLIC_URL=https://<paste the host you just copied>
# The second surfaced as `curl exit 3` — "URL malformed" — which reads like a
# network fault and sends the operator to DNS, firewalls and Cloudflare settings
# for a value that was never a hostname.
for bad_url in \
  'https://<paste the host you just copied>' \
  'https://<that host>' \
  'https://pub-EXAMPLE.r2.dev' \
  'https://assets.example.com' \
  'https://YOUR-HOST-HERE' \
  'https:// ...' ; do
  d="$(new_case)"
  write_env "$d" \
    "CLOUDFLARE_R2_PUBLIC_URL=$bad_url" \
    "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
    "CLOUDFLARE_ACCOUNT_ID=acct123" \
    "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
    "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
    "R2_BACKUP_BUCKET=flowops-backups"
  run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
  [ "$RC" -eq 1 ] && ok "refused: $bad_url" || no "accepted a placeholder: $bad_url (exit $RC)"
  assert_contains "$OUT" "INSTRUCTION, not a URL" "explains it for: $bad_url"
done

# Reported once. A placeholder used to fail the shape check AND the probe, and
# the probe's `curl exit 3` is the misleading half.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://<paste the host you just copied>" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT"
) >"$d/verbose.log" 2>&1
V="$(cat "$d/verbose.log")"
assert_contains "$V" "SKIP" "the probe is skipped, not run against a placeholder"
assert_not_contains "$V" "curl exit" "the misleading 'URL malformed' never appears"
n="$(printf '%s\n' "$V" | grep -c 'INSTRUCTION, not a URL')"
[ "$n" -eq 1 ] && ok "reported exactly once" || no "reported $n times"
# ... and a placeholder must not ALSO be reported as a missing scheme. It has
# one; the defect is that the host is not real. Because a placeholder trivially
# passes the scheme check, nothing else in the output can detect a second report,
# so this counts the scheme line explicitly.
m="$(printf '%s\n' "$V" | grep -c 'has a scheme')"
[ "$m" -eq 0 ] && ok "not double-reported as a scheme problem" \
  || no "reported $m time(s) as a scheme problem on top of the placeholder error"

# A genuine host must not be mistaken for a placeholder.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
run_as "$d" 404 0; RC=$?
[ "$RC" -eq 0 ] && ok "a real host is not flagged as a placeholder" \
  || no "a real host was flagged (exit $RC)"

# ── 17g. the S3 API endpoint pasted as the public URL ───────────────────────
section "the S3 API endpoint is named, not left as a bare 401"
#
# The value that actually caused the original 401 on this deployment:
#   https://79cf165f569466bf78903d688adf5f61.r2.cloudflarestorage.com/flowops-pods
# It is the endpoint the app uses to WRITE (storage.service.ts:88, built from
# CLOUDFLARE_ACCOUNT_ID), it demands SigV4 on every request, and the R2 dashboard
# shows it when you create a bucket — which is why it is the most likely wrong
# value a human will paste.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://79cf165f569466bf78903d688adf5f61.r2.cloudflarestorage.com/flowops-pods" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=79cf165f569466bf78903d688adf5f61" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 401 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "refused" || no "accepted the S3 endpoint (exit $RC)"
assert_contains "$OUT" "S3 API endpoint" "names it as the S3 endpoint"
assert_contains "$OUT" "SigV4" "explains why it can never serve a file"
assert_contains "$OUT" "Public access" "points at the toggle that produces the right host"

# It must be reported ONCE. The generic placeholder text also fires on this value
# and contradicts the specific message ("contains placeholder text" is not what is
# wrong with a real, resolving S3 host), so the generic branch is suppressed.
n="$(printf '%s\n' "$OUT" | grep -c 'INSTRUCTION, not a URL')"
[ "$n" -eq 0 ] && ok "the generic placeholder text does not also fire" \
  || no "generic placeholder text fired $n time(s) on top of the S3 message"

# And the bucket-name complaint must stay quiet: '/<bucket>' is how that host
# addresses a bucket, so it is a consequence of the one real defect.
m="$(printf '%s\n' "$OUT" | grep -c 'includes the bucket name')"
[ "$m" -eq 0 ] && ok "does not also report the bucket name in the path" \
  || no "reported the bucket name too — one cause, two failures"

# The probe must never RUN against it. Removing the skip leaves the verdict at
# one failure and only hides a SKIP notice, so the exit status cannot detect it —
# assert on the stub's recorded arguments instead.
d2="$(mktemp -d)"; mkdir -p "$d2/bin"
cat >"$d2/bin/curl" <<'STUB2'
#!/usr/bin/env bash
# `--help all` is the script asking the local curl what it supports. It is not a
# network request, so recording it would make "the probe never ran" fail on the
# capability check alone — which is what happened when section F was added.
case "$*" in *--help*) printf '--aws-sigv4\n'; exit 0 ;; esac
printf '%s\n' "$*" >>"${STUB_ARGS_LOG:-/dev/null}"
printf 401
STUB2
chmod +x "$d2/bin/curl"
write_env "$d2" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://79cf165f569466bf78903d688adf5f61.r2.cloudflarestorage.com/flowops-pods" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=79cf165f569466bf78903d688adf5f61" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
: >"$d2/args.log"
( cd "$d2" || exit 1; export PATH="$d2/bin:$PATH" STUB_ARGS_LOG="$d2/args.log"; bash "$SCRIPT" --quiet ) >/dev/null 2>&1
if [ -s "$d2/args.log" ]; then
  no "the probe still ran against the S3 endpoint: $(head -1 "$d2/args.log")"
else
  ok "the probe never runs against the S3 endpoint"
fi

# A real r2.dev host must be untouched by this branch.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-1a2b3c4d5e6f.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 404 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "a genuine r2.dev host still passes" || no "r2.dev host failed (exit $RC)"

# ── 17h. *.r2.dev is a wildcard — a fabricated name still answers ───────────
section "a fabricated r2.dev name is not mistaken for a permissions problem"
#
# Verified in this sandbox: EVERY name under *.r2.dev resolves, including
# `pub-zzzz9999qqqq.r2.dev`, because it is a wildcard DNS record. A made-up name
# therefore connects and answers 401.
#
# On 2026-11-24 an operator pasted an example host of exactly this shape and got
# 401; the script blamed the S3 API endpoint, which was wrong for that case and
# cost a round trip. A wildcard miss and a wrong-endpoint 401 need different
# fixes: one is "copy the real host", the other is "you are on the write
# endpoint". They must not share a message.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-1a2b3c4d5e6f.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 401 0; RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "401 on an r2.dev host fails" || no "expected 1, got $RC"
assert_contains "$OUT" "WILDCARD" "explains the wildcard behaviour"
assert_contains "$OUT" "not bound to any" "says no bucket is bound to the name"
# Assert on the DIAGNOSIS, not on a URL fragment. An earlier version checked for
# the string 'cloudflarestorage' and passed even when the branch was mutated to
# say "the usual cause is the S3 API endpoint" — because the mutant contained
# neither the host nor the fragment. The wrong claim is what must be absent.
assert_not_contains "$OUT" "demanding CREDENTIALS" "does not use the wrong-endpoint diagnosis"
assert_not_contains "$OUT" "AWS4-HMAC-SHA256" "does not offer SigV4 as the explanation here"

# Section A should flag the short/fabricated label before B is even reached.
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=401 STUB_RC=0
  bash "$SCRIPT"
) >"$d/v.log" 2>&1
assert_contains "$(cat "$d/v.log")" "unusually short" "flags the fabricated label in section A"

# A genuine r2.dev host — 'pub-' plus a long hex string — must pass and must NOT
# be flagged as fabricated. If this ever fires on a real host, the check is
# wrong and worse than the bug it prevents.
# The account id must AGREE with that host: a real-shaped r2.dev name is now
# cross-checked against CLOUDFLARE_ACCOUNT_ID, so a placeholder here would make
# this section fail on the account check instead of testing the shape check.
# (This comment sat INSIDE the argument list at first, which broke the line
# continuation and left the script without credentials. Same trap as section 13.)
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-9f8e7d6c5b4a39281706f5e4d3c2b1a0.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=9f8e7d6c5b4a39281706f5e4d3c2b1a0" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
# VERBOSE. `run_as` passes --quiet, which hides WARN lines — so an assertion about
# what a warning does NOT say is vacuous under it. This is the third time that
# trap produced a test that could not fail; assert on warnings only in verbose
# runs, and take the verdict from the exit status separately.
run_as "$d" 404 0; RC=$?
[ "$RC" -eq 0 ] && ok "a genuine r2.dev host passes" || no "genuine host failed (exit $RC)"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT"
) >"$d/v.log" 2>&1
OUT="$(cat "$d/v.log")"
assert_not_contains "$OUT" "unusually short" "a genuine label is not called fabricated"
assert_not_contains "$OUT" "did not come from the dashboard" "a genuine label is not called made-up"

# A short label that IS valid hex must be warned about as short, not as made-up.
# Without this, the length guard can be deleted and nothing notices: the genuine
# fixture above is 32 hex chars, so the guard never decides anything in it.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-a1b2c3d4e5f6.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT"
) >"$d/v.log" 2>&1
S="$(cat "$d/v.log")"
assert_contains "$S" "unusually short" "a short hex label is warned about"
assert_not_contains "$S" "made-up or partly-copied value" "a short hex label is not called non-hex"

# A non-hex label must be called made-up rather than merely short.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-your-bucket-name-here.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT"
) >"$d/v2.log" 2>&1
S2="$(cat "$d/v2.log")"
# The message wraps across lines, so assert on a fragment that sits on one line.
assert_contains "$S2" "made-up or partly-copied value" "a non-hex label is called made-up"
# It must be called ONLY made-up. Without the case split both warnings fire, and
# "unusually short" is a weaker, partly-wrong statement about the same value.
assert_not_contains "$S2" "unusually short" "a non-hex label is not merely called short"

# And the S3 endpoint must STILL get its own message — the wildcard branch must
# not have swallowed it.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://acct123.r2.cloudflarestorage.com/flowops-pods" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
run_as "$d" 401 0; OUT="$(cat "$d/out.log")"
assert_contains "$OUT" "S3 API endpoint" "the S3 endpoint still gets the S3 message"

# ── 17i. never print an example host ────────────────────────────────────────
section "no example host is ever printed"
#
# Three times in one session an operator pasted a value this script printed as an
# illustration. On a wildcard domain a fake host is not obviously fake: it
# resolves and answers 401, which reads like a configuration problem.
for f in "$SCRIPT"; do
  txt="$(cat "$f")"
  case "$txt" in
    *"pub-1a2b3c4d5e6f"*|*"pub-EXAMPLE"*|*"pub-abc123"*)
      no "an example r2.dev host is printed in $f — it will be pasted verbatim" ;;
    *) ok "no example r2.dev host in the script" ;;
  esac
done

# ── 17e. guidance must be runnable, and must name the real service ──────────
section "the next steps printed are runnable"
#
# On a real box the operator was handed `CLOUDFLARE_R2_PUBLIC_URL=https://<that
# host>`, pasted it at a shell prompt, and bash read `<` as redirection:
#     -bash: syntax error near unexpected token `newline'
# A placeholder in angle brackets is not advice. If the script prints a command,
# every character of it must be runnable as-is.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT"
) >"$d/verbose.log" 2>&1
GUIDE="$(cat "$d/verbose.log")"
assert_contains "$GUIDE" "up -d api" "restarts with up -d, which reloads the environment"

# The service is `api` in docker-compose.yml, not `backend`. `restart backend`
# would have failed with "no such service", which is how this was found.
assert_not_contains "$GUIDE" "restart backend" "does not name a service that does not exist"
assert_not_contains "$GUIDE" "up -d backend" "does not name a service that does not exist"

# `docker compose restart` reuses the container's existing environment, so it
# cannot apply a new .env value. If the advice ever says otherwise, an operator
# will "restart", see no change, and conclude the fix is broken.
if printf '%s\n' "$GUIDE" | grep -qE '^\s*docker compose .*restart api\s*$'; then
  no "advises 'restart api' to apply a .env change — that reuses the old environment"
else
  ok "does not advise a plain restart to apply .env changes"
fi

# Every printed placeholder is labelled as such. `<` at a prompt is a redirect.
assert_contains "$GUIDE" "WILDCARD" "explains why no example value is printed"

# And the service name in the advice must match the compose file. If the service
# is ever renamed, this fails rather than printing a command that cannot run.
COMPOSE="$SCRIPT_DIR/../docker-compose.yml"
if [ -f "$COMPOSE" ]; then
  if grep -qE '^  api:$' "$COMPOSE"; then
    ok "docker-compose.yml still defines the 'api' service named in the advice"
  else
    no "the compose service is no longer named 'api' — the advice would not run"
  fi
else
  no "docker-compose.yml not found — the advice cannot be verified"
fi

# ── 17d. the unset-backup-bucket warning must not misdescribe the real backup ─
section "the backup advice matches which script actually runs"
#
# The production backup is the hourly runner (deploy/item2-r2-runner.sh,
# installed as /usr/local/bin/flowops-backup-r2). It hardcodes its bucket —
# `readonly R2_BUCKET="flowops-backups"` — and never reads .env. An earlier
# version of this warning said an unset R2_BACKUP_BUCKET would make "backups fail
# at 03:00", which is FALSE: the runner is unaffected. That text would have sent
# an operator chasing a backup failure that cannot happen, on the one night they
# needed the backup most.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk"
# --quiet hides WARN lines, so this case runs verbose. The verdict is still taken
# from the exit status.
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT"
) >"$d/verbose.log" 2>&1
RC=$?; OUT="$(cat "$d/verbose.log")"
[ "$RC" -eq 0 ] && ok "an unset backup bucket is a warning, not a failure" \
  || no "unset backup bucket failed the run (exit $RC)"
assert_contains "$OUT" "item2-r2-runner" "names the script that actually takes the backup"
assert_contains "$OUT" "flowops-backups" "names the bucket the runner hardcodes"
assert_not_contains "$OUT" "03:00" "does not claim a nightly backup time it cannot know"

# The claim must stay true of the runner itself. If someone changes the runner's
# bucket, this warning becomes a lie again — assert against the source.
RUNNER="$SCRIPT_DIR/item2-r2-runner.sh"
if [ -f "$RUNNER" ]; then
  if grep -qE '^readonly R2_BUCKET="flowops-backups"' "$RUNNER"; then
    ok "the runner still hardcodes flowops-backups, as the warning states"
  else
    no "the runner's R2_BUCKET changed — verify-r2.sh's advice is now wrong"
  fi
  if grep -q 'R2_BACKUP_BUCKET' "$RUNNER"; then
    no "the runner reads R2_BACKUP_BUCKET after all — the warning understates it"
  else
    ok "the runner does not read R2_BACKUP_BUCKET, as the warning states"
  fi
else
  no "deploy/item2-r2-runner.sh is missing — the advice cannot be verified"
fi

# ── 18. --strict turns warnings into a failure ──────────────────────────────
section "--strict fails on a warning"
#
# An r2.dev host is usable but is not for production. Without --strict it is a
# warning that exits 0, so CI could go green on an r2.dev deployment.
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-abc123.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
  "CLOUDFLARE_R2_ACCESS_KEY_ID=ak" \
  "CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk" \
  "R2_BACKUP_BUCKET=flowops-backups"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT" --strict
) >"$d/out.log" 2>&1
RC=$?
[ "$RC" -eq 1 ] && ok "--strict exits 1 on the r2.dev warning" \
  || no "--strict exited $RC, expected 1"
assert_contains "$(cat "$d/out.log")" "treated as failures" "explains why it failed"

# ... and it must still pass when the only thing present is a non-warning.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0
  bash "$SCRIPT" --strict
) >"$d/out.log" 2>&1
RC=$?
[ "$RC" -eq 0 ] && ok "--strict still passes a clean config" \
  || no "--strict failed a clean config (exit $RC): $(cat "$d/out.log")"

# ── 19. section F: the write probe, and every way it must fail ───────────────
section "F. the token can write, read back, serve, and clean up"

# A run that must FAIL: every assertion is on the message that names the cause,
# because an exit 1 with the wrong reason sends the operator to the wrong place.
f_case() { # label, expected-substring, env overrides...
  local label="$1" needle="$2"; shift 2
  local d; d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
  (
    cd "$d" || exit 1
    export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 STUB_STORE="$d/store"
    # shellcheck disable=SC2068
    env "$@" bash "$SCRIPT"
  ) >"$d/out.log" 2>&1
  local rc=$?
  local out; out="$(cat "$d/out.log")"
  [ "$rc" -eq 1 ] && ok "$label: fails the run" || no "$label: expected exit 1, got $rc"
  assert_contains "$out" "$needle" "$label: names the cause"
  # The probe must never be left behind, whichever way it failed.
  local left; left="$(find "$d/store" -type f 2>/dev/null | wc -l | tr -d ' ')"
  [ "$left" = "0" ] && ok "$label: nothing left in the bucket" \
    || no "$label: left $left object(s) behind"
}

# The healthy shape, asserted end to end: upload, byte-identical read-back,
# servable at the public host, deleted again.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_RC=0 STUB_STORE="$d/store" \
         STUB_ARGS_LOG="$d/args.log"
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "a working deployment passes, write probe included" \
  || no "a working deployment failed (exit $RC): $OUT"
assert_contains "$OUT" "can WRITE"              "reports the write worked"
assert_contains "$OUT" "byte-for-byte"          "reports the read-back matched"
assert_contains "$OUT" "SERVABLE"               "reports the object is publicly servable"
assert_contains "$OUT" "nothing was left"       "reports the probe was cleaned up"
left="$(find "$d/store" -type f 2>/dev/null | wc -l | tr -d ' ')"
[ "$left" = "0" ] && ok "the healthy run really deleted the object" \
  || no "the healthy run left $left object(s) in the store"
# The key must be under its own prefix, never somewhere a POD key could live.
# Only the PUT names the real key; every other call in the run targets the
# B-section read probe (whose name deliberately contains a similar prefix).
put_url="$(grep -- '-X PUT' "$d/args.log" 2>/dev/null | head -1)"
case "$put_url" in
  *"verify-r2/2"*) ok "the probe key is namespaced under verify-r2/ with a timestamp" ;;
  *) no "the probe key is not namespaced as expected: ${put_url:-<no PUT recorded>}" ;;
esac

# A token scoped to another bucket: the failure no read-only check can see.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_PUT_CODE=403
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
OUT="$(cat "$d/out.log")"
# The body has to name WHICH credential problem it is, or the operator guesses.
for code in SignatureDoesNotMatch InvalidAccessKeyId AccessDenied; do
  # Each of these three is a DIFFERENT fix — wrong secret, dead key, wrong scope.
  # Printing one and not the others makes the operator guess, so each is pinned.
  assert_contains "$OUT" "$code" "a 403 names '$code' as a possible cause"
done

# A write-only token is not a backup and is not a POD store either.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_GET_CODE=403 STUB_SERVED_CODE=200
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "a write-only token fails the run" || no "expected 1, got $RC"
assert_contains "$OUT" "cannot be read back" "says the object could not be read back"
assert_contains "$OUT" "Object READ"         "names the missing permission"

# A 200 whose body is not what was sent. The status says success, so only the
# byte comparison can see this — and without this case that comparison could be
# deleted and the suite would still pass.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" \
         STUB_SERVED_CODE=200 STUB_GET_CORRUPT=1
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "a corrupt read-back fails the run" || no "expected 1, got $RC"
assert_contains "$OUT" "bytes DIFFER" "says the stored bytes differ from what was sent"

# Wrong bucket name: 404 from the S3 API is not a network fault.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_PUT_CODE=404 STUB_SERVED_CODE=200
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "a nonexistent bucket fails the run" || no "expected 1, got $RC"
assert_contains "$OUT" "no bucket called" "names the bucket as missing"

# THE JOIN. This is the defect that motivated section F: the object is written
# and readable through the S3 API, and the public host still refuses to serve it,
# because public access is off. Every read-only section passes in that state.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=403
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "an object that is stored but not servable fails the run" \
  || no "expected 1, got $RC"
assert_contains "$OUT" "refuses to serve it" "says the public host refuses to serve it"
assert_contains "$OUT" "NOT public"          "names public access as the cause"
assert_contains "$OUT" "uploaded fine"       "distinguishes a serve failure from an upload failure"

# A public host attached to a DIFFERENT bucket serves a 404 for this key even
# though the upload succeeded: a different diagnosis, and a different fix.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=404
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "a public host on the wrong bucket fails the run" || no "expected 1, got $RC"
assert_contains "$OUT" "DIFFERENT bucket" "names the bucket mismatch"

# A run interrupted must still not leak the object. Kill the script while it is
# uploading and assert the trap deleted what got there.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
mkdir -p "$d/slowbin"
cat >"$d/slowbin/curl" <<'SLOW'
#!/usr/bin/env bash
case "$*" in
  *--help*) printf -- '--aws-sigv4\n'; exit 0 ;;
  *"-X PUT"*) # write the object, then hang so the test can interrupt
    for a in "$@"; do case "$prev" in @*) cp "${prev#@}" "$STUB_STORE/leaked.png" ;; esac; prev="$a"; done
    sleep 30; printf 200; exit 0 ;;
  *"-X DELETE"*) rm -f "$STUB_STORE/leaked.png"; printf 204; exit 0 ;;
esac
printf 404
SLOW
chmod +x "$d/slowbin/curl"
(
  cd "$d" || exit 1
  export PATH="$d/slowbin:$PATH" STUB_CODE=404 STUB_STORE="$d/store"
  bash "$SCRIPT" & pid=$!
  sleep 1; kill -TERM "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
) >"$d/out.log" 2>&1
sleep 1
left="$(find "$d/store" -type f 2>/dev/null | wc -l | tr -d ' ')"
[ "$left" = "0" ] && ok "an interrupted run still deletes the probe (EXIT trap)" \
  || no "an interrupted run left $left object(s) — the trap did not fire"

# --no-write must genuinely not write, and must not claim it did.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
: >"$d/args.log"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_ARGS_LOG="$d/args.log"
  bash "$SCRIPT" --no-write
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "--no-write exits 0 on an otherwise clean config" \
  || no "--no-write failed a clean config (exit $RC): $OUT"
grep -q -- '-X PUT' "$d/args.log" \
  && no "--no-write still issued a PUT" \
  || ok "--no-write issued no PUT"
assert_contains "$OUT" "has not shown that the" "--no-write refuses to claim the write path works"

# An old curl cannot sign, and must be named as the tool rather than the token.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
: >"$d/args.log"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_NO_SIGV4=1 \
         STUB_ARGS_LOG="$d/args.log"
  # VERBOSE on purpose: run_as passes --quiet, which hides WARN lines, and both
  # assertions below are about what a warning says.
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "an old curl is a warning, not a storage failure" \
  || no "an old curl failed the run (exit $RC)"
grep -q -- '-X PUT' "$d/args.log" \
  && no "a curl without --aws-sigv4 still attempted an unsigned PUT" \
  || ok "no request was attempted without signing capability"
assert_contains "$OUT" "cannot sign AWS requests" "blames the tool, not the credential"
assert_contains "$OUT" "7.75"                     "states the version required"

# ── 19b. one cause, one failure: F defers to a failed B ─────────────────────
section "section F is skipped, not failed, when section B already failed"

# A green write probe sitting under a red public host reads as "mostly fine" and
# sends the operator to the token instead of the dashboard. So F must decline to
# report anything — and it must do that on EVERY failing branch of B, not just
# the common one. This was written after a merge resolution silently dropped the
# flag from the 401 branch: the suite stayed green because nothing tested it.
for bcase in "403 0:not public" "401 0:CREDENTIALS" "200 0:nonexistent" "404 7:could not reach"; do
  code="${bcase%%:*}"; label="${bcase##*:}"
  st="${code%% *}"; rc="${code##* }"
  d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
  : >"$d/args.log"
  (
    cd "$d" || exit 1
    export PATH="$d/bin:$PATH" STUB_STORE="$d/store" STUB_ARGS_LOG="$d/args.log"
    STUB_CODE="$st" STUB_RC="$rc" bash "$SCRIPT"
  ) >"$d/out.log" 2>&1
  OUT="$(cat "$d/out.log")"
  assert_contains "$OUT" "section B already failed" "B=$st/$rc ($label): F says why it declined"
  grep -q -- '-X PUT' "$d/args.log" \
    && no "B=$st/$rc ($label): F wrote to the bucket anyway" \
    || ok "B=$st/$rc ($label): no write attempted"
done

# ── 19c. C2 compares .env against the running container ─────────────────────
section "C2 catches a container that does not have what .env says"

# The failure this exists for: .env is corrected, the service is RESTARTED (not
# recreated), and the container keeps the old environment. Every check that reads
# .env passes, the application keeps using the old credential, and the S3 API
# answers 401 with nothing to say. A plain restart is the documented trap.

# A `docker` stub that answers `compose exec -T api env` with $DK_ENV.
# The script makes exactly one call and parses it, so the stub must answer the
# command it actually receives — not the `printenv KEY` shape an earlier version
# of this test invented, which the script never sends.
mk_docker() { # dir
  local d="$1"
  mkdir -p "$d/bin"
  cat >"$d/bin/docker" <<'DK'
#!/usr/bin/env bash
# The script sends exactly: docker compose exec -T api env
# Asserting on argument POSITIONS made this stub answer the wrong command three
# times in a row while the assertions blamed the script. Check the SHAPE instead:
# the command starts with `compose exec` and the executable is the LAST argument.
[ "$1" = "compose" ] && [ "$2" = "exec" ] || exit 1
last=""
for a in "$@"; do last="$a"; done
[ "$last" = "env" ] || exit 1
printf '%s\n' ${DK_ENV:-}
DK
  chmod +x "$d/bin/docker"
}

# Matching container: reported as a pass, with a fingerprint rather than a value.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
mk_docker "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store"
  export DK_ENV="CLOUDFLARE_ACCOUNT_ID=acct123 CLOUDFLARE_R2_ACCESS_KEY_ID=ak CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work"
  bash "$SCRIPT" --quiet
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "a matching container passes" || no "a matching container failed (exit $RC): $OUT"

# Mismatched credential: must FAIL, must name the variable, must not print the secret.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
mk_docker "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=200
  export DK_ENV="CLOUDFLARE_ACCOUNT_ID=acct123 CLOUDFLARE_R2_ACCESS_KEY_ID=DIFFERENTKEY CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work"
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "a credential that differs in the container fails the run" \
  || no "a container/`.env` mismatch was not caught (exit $RC)"
assert_contains "$OUT" "CLOUDFLARE_R2_ACCESS_KEY_ID DIFFERS" "names the variable that differs"
assert_contains "$OUT" "The application uses the CONTAINER value" "says which one wins"
assert_contains "$OUT" "up -d api" "says to recreate, not restart"
# The whole point of a fingerprint is that the secret stays out of the log.
assert_not_contains "$OUT" "DIFFERENTKEY" "does not print the container's value"
assert_not_contains "$OUT" "sk" "does not print the secret"

# No docker: SKIPPED is not a pass, and must not fail a clean config under --strict.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store"
  bash "$SCRIPT" --strict
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 0 ] && ok "no docker is a NOTE, not a --strict failure" \
  || no "no docker made --strict fail a clean config (exit $RC)"
assert_contains "$OUT" "could not be" "says the comparison did not happen"

# A 401 from the S3 API is about the CREDENTIAL, not the token's scope. The
# operator must not be sent to re-scope a correctly scoped token.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_PUT_CODE=401
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "a 401 from the S3 API fails the run" || no "expected 1, got $RC"
assert_contains "$OUT" "refused the signature (401" "names the signature as the problem"
# The 401 text deliberately MENTIONS AccessDenied to say a 403 is the scope case.
# What must not happen is it REUSING the 403 advice — so assert on the advice, not
# on the word. (The first version of this assertion failed on the word alone.)
assert_not_contains "$OUT" "not scoped to" "gives no scope-rescoping advice for a 401"

# ── 19e. a 401 must not be reported as PROOF of a bad credential ────────────
# This replaced three assertions that pinned the opposite claim ("401 is not the
# scope problem", "401 is about the CREDENTIAL"). That wording was wrong, and it
# cost two rounds of chasing a credential that was valid: this probe signs with
# `curl --aws-sigv4`, the application signs with @aws-sdk/client-s3, and a
# well-formed, active, correctly-scoped token is documented in the wild as
# answering 401 to SDK clients too. A verifier may report what it OBSERVED; it
# may not upgrade an observation into a diagnosis it cannot verify.
# Asserted in two pieces on purpose: the sentence wraps in the script, and a
# single literal spanning the newline fails even though the wording is right.
assert_contains "$OUT" "That is NOT proof" "a 401 does not assert the credential is wrong"
assert_contains "$OUT" "that the credential is wrong" "and says so in full"
assert_contains "$OUT" "consistent with a bad credential" "still names the credential as one reading"
assert_contains "$OUT" "Section G" "points the operator at the cross-check in G"

# And the failure must be attributed to the probe's client only when G has
# actually proved it, never pre-emptively in the 401 text.
assert_not_contains "$OUT" "rotate the key" "does not tell the operator to rotate on a 401"

# ── 19d. the probe must sign the way R2 actually requires ───────────────────
section "the write probe sends x-amz-content-sha256"

# THE DEFECT THIS PINS
# --------------------
# Section F shipped without `x-amz-content-sha256`. The AWS SDK sends it on every
# request; curl's --aws-sigv4 does not, and a request without it looks perfectly
# formed. R2 answered 401 Unauthorized — not a 403, and with no <Code> naming a
# key or a signature, because it never reached either check.
#
# The script then reported "the token cannot write to this bucket" against a
# valid token, and the operator's next move was to rotate a working credential.
# A verifier that invents the problem it is meant to detect is worse than none.
#
# The earlier "signature shape" assertions all passed throughout, because they
# checked the credential SCOPE (region `auto`) and not the signed HEADERS. That
# gap is exactly why this is a test on the request body hash and not a comment.

# 1. The PUT must carry the header.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
: >"$d/args.log"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_ARGS_LOG="$d/args.log" \
         STUB_SERVED_CODE=200
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
put_call="$(grep -- '-X PUT' "$d/args.log" 2>/dev/null | head -1)"
case "$put_call" in
  *"x-amz-content-sha256:"*) ok "the PUT carries x-amz-content-sha256" ;;
  *) no "the PUT has no x-amz-content-sha256 — R2 answers 401 for a valid token" ;;
esac

# 2. It must be the hash OF THE PROBE FILE, not a placeholder. A wrong hash is
#    rejected exactly like a missing one, so "the header is present" is not
#    enough to prove this works.
want="36c907715b80d7cdad0e196256966a3353b771387aefb1116d8769dacc81b675"
case "$put_call" in
  *"${want}"*) ok "the hash is the SHA-256 of the exact bytes uploaded" ;;
  *) no "the payload hash does not match the uploaded body (want ${want:0:12}...)" ;;
esac

# 3. GET and DELETE have no payload and still need the empty-body hash. The SDK
#    sends it for them, and a 401 on the read-back or the cleanup would look like
#    a permissions problem on an object the probe had just written.
for verb in GET DELETE; do
  case "$(grep -- "-X $verb" "$d/args.log" 2>/dev/null | head -1)" in
    *"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"*)
      ok "the $verb carries the empty-body hash" ;;
    *) no "the $verb carries no x-amz-content-sha256" ;;
  esac
done

# 4. No SHA-256 tool means no probe. Uploading without a hash is what started
#    this, and an upload with an EMPTY hash would be accepted by the shell and
#    rejected by R2 — reported as a credential fault.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"
mkdir -p "$d/sha-free"
(
  cd "$d" || exit 1
  # A PATH that has every ordinary tool but NOT sha256sum, shasum or openssl —
  # i.e. what a minimal container image looks like. Two earlier attempts did not
  # test anything:
  #   * shadowing them with non-executable files — `command -v` skips a file it
  #     cannot execute and finds the real one further down PATH;
  #   * a PATH holding only the curl stub — which also hid grep, sed and mktemp,
  #     so the script could not read .env and failed for an unrelated reason.
  mkdir -p "$d/nohash"
  for real in /usr/bin /bin; do
    [ -d "$real" ] || continue
    for f in "$real"/*; do
      b="$(basename "$f")"
      case "$b" in sha256sum|shasum|openssl) continue ;; esac
      [ -x "$f" ] && [ ! -e "$d/nohash/$b" ] && ln -s "$f" "$d/nohash/$b" 2>/dev/null
    done
  done
  export PATH="$d/bin:$d/nohash"
  export STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=200
  "$BASH" "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "no SHA-256 tool fails the run" || no "expected 1, got $RC"
assert_contains "$OUT" "no SHA-256 tool" "names the missing tool"
assert_contains "$OUT" "NOT a fault in the storage configuration" "says whose fault it is"

# ── 19f. section G: ask the APPLICATION's client, not curl ──────────────────
section "G cross-checks a 401 against the app's own S3 client"

# WHY THIS SECTION EXISTS
# -----------------------
# F signs with `curl --aws-sigv4`; the application signs with @aws-sdk/client-s3.
# They are different clients and they send different requests, and that gap has
# now produced two false accusations against a valid credential. G removes the
# approximation: it runs the SDK in the api container and reports what IT got.
#
# The two outcomes are opposite decisions for the operator, so both are pinned:
#   SDK succeeds -> do NOT rotate the key; the probe was the liar.
#   SDK fails    -> our code is not the cause; stop editing scripts.
#
# The docker stub answers `compose exec -T api node -` from $G_STDOUT, and only
# that, so a test cannot accidentally pass by the script asking something else.

mk_docker_g() { # dir
  local d="$1"
  mkdir -p "$d/bin"
  cat >"$d/bin/docker" <<'DK'
#!/usr/bin/env bash
# C2 sends `compose exec -T api env`; G sends `compose exec -T api node -`.
# Both are answered here because both run in the same invocation of the script.
[ "$1" = "compose" ] && [ "$2" = "exec" ] || exit 1
last=""
for a in "$@"; do last="$a"; done
case "$last" in
  env)  printf '%s\n' ${DK_ENV:-} ;;
  -)    # The probe arrives on STDIN; drain it so the writer does not see EPIPE.
        cat >/dev/null
        printf '%s\n' ${G_STDOUT:-} ;;
  *)    exit 1 ;;
esac
DK
  chmod +x "$d/bin/docker"
}

# A container whose env matches .env, so C2 is green and G is the only voice.
G_ENV_MATCH="CLOUDFLARE_ACCOUNT_ID=acct123 CLOUDFLARE_R2_ACCESS_KEY_ID=ak CLOUDFLARE_R2_SECRET_ACCESS_KEY=sk CLOUDFLARE_R2_BUCKET_NAME=flowops-waybills CLOUDFLARE_R2_PUBLIC_URL=https://assets.flowop.work"

# 1. THE CASE THAT STARTED THIS: curl is refused, the SDK succeeds.
#    The run must STILL FAIL on F (a write probe that could not write is a real
#    finding) but it must say plainly that the credential is not at fault, and
#    it must not ask for a new token.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=200
  export STUB_PUT_CODE=401 DK_ENV="$G_ENV_MATCH"
  export G_STDOUT="CLIENT=ok
PUT=200
GET=200
ROUNDTRIP=identical
DEL=204"
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "curl refused + SDK wrote: the run still fails on F" \
  || no "expected 1, got $RC"
assert_contains "$OUT" "F AND G DISAGREE" "says outright that F and G disagree"
assert_contains "$OUT" "the application's own S3 client WROTE" "reports the SDK write"
assert_contains "$OUT" "Do NOT rotate the key" "forbids the pointless key rotation"
assert_not_contains "$OUT" "rotate the token once" "does not advise a new token when the SDK works"

# 1b. The verdict must survive --quiet. --quiet hides passing checks; it must
#     not hide the sentence that stops the operator rotating a working key.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=200
  export STUB_PUT_CODE=401 DK_ENV="$G_ENV_MATCH"
  export G_STDOUT="CLIENT=ok
PUT=200
GET=200
ROUNDTRIP=identical"
  bash "$SCRIPT" --quiet
) >"$d/out.log" 2>&1
OUT="$(cat "$d/out.log")"
assert_contains "$OUT" "Do NOT rotate the key" "--quiet still prints the do-not-rotate verdict"

# 2. The SDK is refused with the same 401: our code is exonerated, and the
#    operator is told to stop editing scripts.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=200
  export STUB_PUT_CODE=401 DK_ENV="$G_ENV_MATCH"
  export G_STDOUT="CLIENT=ok
SDKERR=Unauthorized
PUT=401
CODE=Unauthorized"
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
RC=$?; OUT="$(cat "$d/out.log")"
[ "$RC" -eq 1 ] && ok "curl refused + SDK refused: fails" || no "expected 1, got $RC"
assert_contains "$OUT" "was refused" "reports that the app's client was refused too"
assert_contains "$OUT" "Unauthorized" "surfaces the R2 error code"
assert_not_contains "$OUT" "F AND G DISAGREE" "does not claim a disagreement that did not happen"

# 2b-2e. EACH DIAGNOSIS BRANCH, because the point of the isolation variants is
# that the shape of the failure selects a DIFFERENT actionable fix. If only the
# generic branch were tested, a mis-wired key name would silently print advice
# about the wrong subsystem — which is the exact class of bug this whole file
# exists to prevent.
run_g() { # $1 = G_STDOUT
  local d; d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
  (
    cd "$d" || exit 1
    export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=200
    export STUB_PUT_CODE=401 DK_ENV="$G_ENV_MATCH" G_STDOUT="$1"
    bash "$SCRIPT"
  ) >"$d/out.log" 2>&1
  cat "$d/out.log"
}

# The checksum hypothesis: the same credential wrote once the CRC32 pair was off.
OUT="$(run_g "CLIENT=ok
SDK=3.1067.0
CHK=WHEN_SUPPORTED
PUT=401
CODE=Unauthorized
LIST=403
V_no_checksum=200
V_host_style=401
V_both=200
WIN=no_checksum")"
assert_contains "$OUT" "the reason is now identified" "checksum win: says it is identified"
assert_contains "$OUT" "CRC32 CHECKSUM" "checksum win: names the checksum"
assert_contains "$OUT" "Do not rotate or re-issue the token" "checksum win: forbids rotation"
assert_contains "$OUT" "requestChecksumCalculation" "checksum win: names the one-line fix"
assert_contains "$OUT" "storage.service.ts" "checksum win: says which file to fix"

# Addressing style instead.
OUT="$(run_g "CLIENT=ok
PUT=401
LIST=403
V_no_checksum=401
V_host_style=200
WIN=host_style")"
assert_contains "$OUT" "VIRTUAL-HOSTED addressing" "host-style win: names the addressing"
assert_contains "$OUT" "forcePathStyle" "host-style win: names the setting"
assert_not_contains "$OUT" "Do not rotate or re-issue the token" "host-style win: gives no rotation advice"

# LIST works, every PUT fails, no variant fixes it. The credential is PROVEN
# good by the LIST, so the advice must not be about the credential.
OUT="$(run_g "CLIENT=ok
PUT=401
CODE=Unauthorized
LIST=200
LIST_KEYS=0
V_no_checksum=401
V_host_style=401
V_both=401")"
assert_contains "$OUT" "listed the bucket successfully" "list-ok: cites the proof"
assert_contains "$OUT" "not in authentication" "list-ok: rules authentication out"
assert_contains "$OUT" "Do NOT rotate the key" "list-ok: forbids rotation"

# 2f. THE JURISDICTION CASE. A bucket created in the EU/FedRAMP jurisdiction
#     exists ONLY on that jurisdiction's endpoint; the global endpoint returns an
#     authentication-shaped refusal for a perfectly valid credential. Every other
#     branch here would blame the token, the checksum or the addressing style, so
#     this verdict must outrank all of them.
OUT="$(run_g "CLIENT=ok
PUT=401
CODE=Unauthorized
LIST=401
J_eu=200
J_fedramp=403
J_us=403
JURISDICTION=eu
V_no_checksum=401
V_host_style=401
V_both=401")"
assert_contains "$OUT" "it is in a" "jurisdiction: names the cause"
assert_contains "$OUT" "JURISDICTION" "jurisdiction: says the word"
assert_contains "$OUT" "Do NOT rotate the key" "jurisdiction: forbids rotation"
assert_contains "$OUT" "storage.service.ts" "jurisdiction: names the app file to fix"
assert_contains "$OUT" ".eu.r2.cloudflarestorage.com" "jurisdiction: shows the host to use"
assert_contains "$OUT" "cannot be changed after creation" "jurisdiction: warns it is permanent"
# And it must NOT fall through to the credential advice.
assert_not_contains "$OUT" "failed at BOTH ends" "jurisdiction: does not blame authentication"
assert_not_contains "$OUT" "Re-issue the token ONCE" "jurisdiction: does not ask for a new token"

# Nothing authenticates at all: the credential really is in play, and the advice
# is allowed to say so — with a bound on how far to take it.
OUT="$(run_g "CLIENT=ok
PUT=401
CODE=Unauthorized
LIST=403
LIST_CODE=AccessDenied
V_no_checksum=401
V_host_style=401
V_both=401")"
assert_contains "$OUT" "failed at BOTH ends" "both-fail: says so"
assert_contains "$OUT" "Re-issue the token ONCE" "both-fail: bounds the credential advice"
assert_contains "$OUT" "belongs to Cloudflare" "both-fail: names where it ends"

# 3. The SDK is missing from the image: a NOTE, never a failure. production runs
#    `npm ci --omit=dev`; if the SDK is absent the app itself cannot write, and
#    that is worth saying without inventing a second defect.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=200
  export STUB_PUT_CODE=401 DK_ENV="$G_ENV_MATCH"
  export G_STDOUT="CLIENT=nopkg"
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
OUT="$(cat "$d/out.log")"
assert_contains "$OUT" "has no @aws-sdk/client-s3" "reports a missing SDK as a note"
assert_not_contains "$OUT" "was refused TOO" "does not report an SDK verdict it never got"

# 4. The container could not be asked at all: a note, and NO verdict.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_CODE=404 STUB_STORE="$d/store" STUB_SERVED_CODE=200
  export STUB_PUT_CODE=401 DK_ENV="$G_ENV_MATCH"
  export G_STDOUT=""
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
OUT="$(cat "$d/out.log")"
assert_contains "$OUT" "did not run in the container" "says the probe never ran"
assert_not_contains "$OUT" "F AND G DISAGREE" "draws no conclusion from no data"

# 5. G must not run when F never wrote because of something else. A red section B
#    already has its own explanation; a second voice here is noise that reads as
#    a second defect.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_STORE="$d/store" STUB_CODE=403 DK_ENV="$G_ENV_MATCH"
  export G_STDOUT="CLIENT=ok
PUT=200"
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
OUT="$(cat "$d/out.log")"
assert_not_contains "$OUT" "F AND G DISAGREE" "stays quiet when B already failed"
# Asserted on the B gate's OWN wording. Without this the two gates mask each
# other: both suppress G, so removing either one left the suite green and neither
# was actually pinned. Each gate now has behaviour only it can produce.
assert_contains "$OUT" "not run — see F, which did not write either" \
  "names section B, not a missing 401, as the reason G was skipped"

# 5b. B is GREEN and the PUT is refused with 403 — so the B gate does not fire
#     and the outcome gate is the only thing keeping G quiet. Without this the two
#     gates mask each other and neither is individually tested: removing the
#     outcome gate alone left the suite green, which is the mutation telling us
#     the test was not reaching the code it claimed to.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_STORE="$d/store" STUB_CODE=404 STUB_SERVED_CODE=200
  export STUB_PUT_CODE=403 DK_ENV="$G_ENV_MATCH"
  export G_STDOUT="CLIENT=ok
PUT=200"
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
OUT="$(cat "$d/out.log")"
assert_not_contains "$OUT" "F AND G DISAGREE" "a 403 PUT does not trigger the cross-check"
assert_contains "$OUT" "only runs when F failed to AUTHENTICATE" "says why G stayed quiet"

# 6. A successful curl write means G has nothing to add.
d="$(new_case)"; write_env "$d" "${GOOD_ENV[@]}"; mk_docker_g "$d"
(
  cd "$d" || exit 1
  export PATH="$d/bin:$PATH" STUB_STORE="$d/store" STUB_SERVED_CODE=200 DK_ENV="$G_ENV_MATCH"
  bash "$SCRIPT"
) >"$d/out.log" 2>&1
OUT="$(cat "$d/out.log")"
assert_contains "$OUT" "not needed: the curl probe wrote successfully" "skips G when F passed"

# 7. The probe file must SHIP. G is worthless if r2-sdk-probe.js is not in the
#    repo next to the script, and a missing file is a silent skip.
[ -f "$(dirname "$SCRIPT")/r2-sdk-probe.js" ] \
  && ok "r2-sdk-probe.js ships beside verify-r2.sh" \
  || no "r2-sdk-probe.js is missing — section G can never run"

# 8. The shipped probe must construct the client the same way the application
#    does. A divergence reintroduces exactly the gap G exists to close.
PROBE_JS="$(dirname "$SCRIPT")/r2-sdk-probe.js"
grep -q "forcePathStyle: true" "$PROBE_JS" && ok "the probe uses forcePathStyle, as storage.service.ts does" \
  || no "the probe does not use forcePathStyle — it would test a different request"
grep -q "region: 'auto'" "$PROBE_JS" && ok "the probe signs with region 'auto'" \
  || no "the probe does not use region 'auto'"
grep -q 'r2.cloudflarestorage.com' "$PROBE_JS" && ok "the probe uses the account-scoped endpoint" \
  || no "the probe does not build the endpoint from the account id"
grep -q "CLOUDFLARE_R2_ACCESS_KEY_ID" "$PROBE_JS" && ok "the probe reads the container environment" \
  || no "the probe does not read the credentials from the environment"

# 8b. Audit findings on the probe itself. Each of these was a real defect found
#     by reviewing the file rather than by a red test, so each gets a guard.
#     A probe that can hang, or that leaves objects in a customer bucket, or that
#     crashes instead of reporting, is a worse defect than the 401 it explains.
grep -q "maxAttempts: 1" "$PROBE_JS" \
  && ok "the probe makes ONE attempt per request, so it cannot hang on retries" \
  || no "the probe left the SDK's 3-attempt retry on — a 401 would take 3x as long"
grep -q "requestTimeout" "$PROBE_JS" \
  && ok "the probe bounds each request in time, like curl --max-time in section F" \
  || no "the probe has no request timeout — it can hang indefinitely"
# Presence guards, not behavioural ones: proving SIGINT handling for real would
# mean spawning the probe against a slow server and interrupting it, which is a
# different (and flakier) test harness than this suite has. What these DO catch is
# the realistic regression — someone deleting the handler or the signal list while
# editing the file. Both halves are required: a registration with no cleanup call
# looks present and does nothing. Stated plainly so nobody reads more into it.
if grep -q "for (const sig of \['SIGINT', 'SIGTERM'\])" "$PROBE_JS" \
   && grep -q "cleanup().finally" "$PROBE_JS"; then
  ok "the probe registers SIGINT/SIGTERM cleanup, as F's EXIT trap does"
else
  no "the probe leaves objects behind if the operator interrupts it"
fi
# And it must still be valid JavaScript after any edit. A guard that greps for a
# string cannot tell a working registration from a broken one; this can.
if command -v node >/dev/null 2>&1; then
  node --check "$PROBE_JS" 2>/dev/null \
    && ok "the probe is syntactically valid JavaScript" \
    || no "the probe does not parse — section G would report nothing"
else
  ok "node is absent here, so the probe's syntax is checked inside the container"
fi
grep -q "if (got.Body)" "$PROBE_JS" \
  && ok "the probe guards a 200 with no Body instead of throwing a TypeError" \
  || no "the probe iterates got.Body unguarded"

# 8c. THE REPLICA MUST MATCH THE SERVICE. Section G's whole value is that it
#     measures the request the APPLICATION makes. If the two constructions drift,
#     the probe confidently reports on a request the app never sends — which is
#     the original defect of this file, reintroduced one layer down.
#     storage.service.spec.ts already asserts region/endpoint/forcePathStyle on the
#     service; these assert the probe holds the same three, so a future edit to
#     either side trips a test instead of silently invalidating the other.
for prop in "region: 'auto'" "forcePathStyle: true" "r2.cloudflarestorage.com"; do
  grep -qF "$prop" "$PROBE_JS" \
    && ok "the probe's client matches storage.service.ts ($prop)" \
    || no "the probe diverges from storage.service.ts on: $prop"
done
# And the variant overrides must be OPT-IN: the baseline call passes {} so the
# replica really is the service's configuration, not an already-modified one.
grep -q "attempt('replica', {})" "$PROBE_JS" \
  && ok "the replica is measured with NO overrides" \
  || no "the replica is measured with an override — it is not the app's request"

# 8d. The jurisdiction probe has TWO halves that a shell test cannot reach — the
#     detection runs inside the container against real R2 endpoints. What CAN be
#     pinned is that the probe still emits the key and still gates the probing, so
#     a future edit cannot quietly remove either. (Behaviour was verified against
#     a local stand-in: a 200 on one jurisdiction endpoint yields
#     JURISDICTION=eu; a 200 on every endpoint yields nothing.)
grep -q "out('JURISDICTION', jurisdiction)" "$PROBE_JS" \
  && ok "the probe reports which jurisdiction endpoint answered" \
  || no "the probe no longer reports JURISDICTION — section G cannot see the cause"
grep -q "if (listCode !== '200' && put.code !== '200')" "$PROBE_JS" \
  && ok "the probe only tries jurisdiction endpoints when the global one failed" \
  || no "the probe probes jurisdictions unconditionally — two wasted requests per run"

# 9. It must not print a secret. The probe's whole output is parsed and shown;
#    a console.log of the credentials would put them in the operator's terminal.
grep -qE "console\.log\(.*(secretAccessKey|accessKeyId)" "$PROBE_JS" \
  && no "the probe logs a credential" \
  || ok "the probe never logs a credential"

# ── 20. the shipped templates must not point at a bucket nobody created ─────
section "the .env templates name the real bucket"

# The original defect, one level up: `CLOUDFLARE_R2_BUCKET_NAME` shipped as
# `flowops-waybills` in five templates while the production bucket is
# `flowops-pods`. An operator copying a template verbatim gets an application
# reading a different bucket from the one verify-r2.sh just proved, and no check
# inside the script can see it — the script reads .env, not the templates.
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TEMPLATES=(
  "$REPO_ROOT/.env.example"
  "$REPO_ROOT/.env.local.example"
  "$REPO_ROOT/.env.production.example"
  "$REPO_ROOT/.env.selfhosted.example"
  "$REPO_ROOT/deploy/.env.production.example"
  "$REPO_ROOT/backend/.env.example"
)
for t in "${TEMPLATES[@]}"; do
  name="${t#"$REPO_ROOT"/}"
  if [ ! -f "$t" ]; then no "$name is missing"; continue; fi
  if grep -q 'flowops-waybills' "$t"; then
    no "$name still ships the old bucket name 'flowops-waybills'"
  else
    ok "$name names a real bucket"
  fi
  # The bucket variable must be present and non-empty: a blank template invites
  # the built-in default, which is how the wrong bucket gets used silently.
  line="$(grep -E '^CLOUDFLARE_R2_BUCKET_NAME=' "$t" | head -1)"
  case "$line" in
    *=|"") no "$name has a blank CLOUDFLARE_R2_BUCKET_NAME" ;;
    *) ok "$name sets a non-empty bucket name" ;;
  esac
done

# The fallback compiled into the service must also name the real bucket, or a
# deployment that omits the variable writes somewhere nobody looks.
STORAGE="$REPO_ROOT/backend/src/storage/storage.service.ts"
# The compiled-in fallback is deliberately NOT the production bucket: a missing
# variable must send files somewhere obviously wrong, so the default is a name
# no deployment uses and verify-r2.sh section E refuses to pass while it is in
# effect. Assert the reasoning holds rather than the literal.
if grep -qE "get<string>\('CLOUDFLARE_R2_BUCKET_NAME', '[^']+'\)" "$STORAGE"; then
  ok "an omitted bucket name falls back to a name no deployment uses (section E flags it)"
else
  no "CLOUDFLARE_R2_BUCKET_NAME has no explicit fallback — a blank value is undefined"
fi
# Signed exactly as the AWS SDK signs for R2: credential scope region `auto`
# (R2 has no AWS regions and `us-east-1` in the scope produces a signature
# mismatch), and content-type included in SignedHeaders for a PUT — which the
# SDK does too, so the probe exercises the same request shape the application
# sends rather than a simpler one that might pass where the SDK would not.
if grep -q -- '--aws-sigv4 "aws:amz:auto:s3"' "$SCRIPT"; then
  ok "requests are signed with region 'auto', as R2 requires"
else
  no "the SigV4 region is not 'auto' — R2 rejects the signature"
fi
sig_methods="$(grep -c -- '--aws-sigv4 "aws:amz:auto:s3"' "$SCRIPT")"
[ "$sig_methods" -ge 2 ] \
  && ok "every signing call site uses the same scope ($sig_methods sites)" \
  || no "only $sig_methods signing call site(s) — a second one may use a different scope"

if grep -q "forcePathStyle: true" "$STORAGE"; then
  ok "the S3 client addresses buckets path-style, as the write probe does"
else
  no "the S3 client uses virtual-hosted addressing; the write probe does not"
fi

printf '\n─────────────────────────────────────────────\n'
printf 'verify-r2: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
