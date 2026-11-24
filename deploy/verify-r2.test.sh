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
# Record the arguments so a test can assert on the URL actually probed. Without
# this the stub ignores its input entirely, which makes a mangled URL — a value
# carrying a stray carriage return, say — completely unobservable: the status it
# emits is scripted, so nothing downstream can notice.
printf '%s\n' "$*" >>"${STUB_ARGS_LOG:-/dev/null}"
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
d="$(new_case)"
write_env "$d" \
  "CLOUDFLARE_R2_PUBLIC_URL=https://pub-9f8e7d6c5b4a39281706f5e4d3c2b1a0.r2.dev" \
  "CLOUDFLARE_R2_BUCKET_NAME=flowops-pods" \
  "CLOUDFLARE_ACCOUNT_ID=acct123" \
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

printf '\n─────────────────────────────────────────────\n'
printf 'verify-r2: %d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
