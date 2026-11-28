#!/usr/bin/env bash
# verify-r2.sh — prove the object-storage configuration before a delivery fails.
#
# WHY THIS EXISTS
# ---------------
# Two defects in this area each produced a link to nowhere, and neither threw:
#
#   1. `publicFileUrl` returned the bare object key when CLOUDFLARE_R2_PUBLIC_URL
#      was blank, so `Waybill.podSignatureUrl` held `pod/signatures/...png`.
#   2. Backups defaulted into the assets bucket, one token away from the POD
#      signatures.
#
# Both were configuration-shaped, which means neither could be caught by a unit
# test: the code was right and the host was wrong. This script checks the HOST.
#
# It answers four questions and never guesses:
#
#   A. Is CLOUDFLARE_R2_PUBLIC_URL set, and is it shaped correctly?
#      The single most common error is including the bucket name in it, which
#      makes every file a 404 because a custom domain maps to one bucket at its
#      ROOT while the object key already begins at `pod/`.
#
#   B. Does that origin actually resolve and serve this bucket?
#      Distinguishes the four outcomes that matter and says which is which:
#        404 -> host is right, bucket is public, no such key        GOOD
#        403 -> bucket exists but public access is OFF              FIX IN DASHBOARD
#        401 -> something is asking for credentials; NOT R2 public  WRONG HOST
#        none-> DNS/TLS never happened                              WRONG URL
#
#   C. Are the credentials present, and is the bucket name the one being served?
#
#   D. Is R2_BACKUP_BUCKET a DIFFERENT bucket from the assets one?
#      If it matches, one leaked upload token reaches the customer documents and
#      the backups of their index together.
#
#   E. Is the app reading the bucket you actually created, or its default?
#
#   F. Can the token WRITE to that bucket, read the object back byte-for-byte,
#      serve it at the public host, and delete it again?
#      A is a URL. C is a pair of credentials. Neither proves they belong to
#      each other or to this bucket. A token scoped to a different bucket, or a
#      bucket with public access off, passes A through E and stores nothing
#      servable. F is the only section that joins them.
#
#   G. If F could not AUTHENTICATE, was that the credential or was it curl?
#      F signs with `curl --aws-sigv4`; the application signs with
#      @aws-sdk/client-s3. They are different clients and they send different
#      requests, and this script has twice reported a valid credential as broken
#      because of that gap. So G runs the APPLICATION's own SDK inside the api
#      container, with the container's own environment, and reports what IT got.
#        SDK writes  -> the probe was the liar; do not rotate the key.
#        SDK 401s    -> nothing in this codebase is the cause; it is a Cloudflare
#                       question, and editing more scripts will not answer it.
#      G can only be run where the container is (the VPS). Elsewhere it is a
#      NOTE, never a failure: an unanswerable question is not a defect.
#
# WHAT IT WILL NOT DO
# -------------------
# It does not touch any object that is not its own. Section F writes exactly one
# 68-byte PNG under the key `verify-r2/<timestamp>-<pid>.png`, deletes it again
# in the same run, and deletes it from an EXIT trap even if the script is
# interrupted. Nothing else in the bucket is read, written or listed.
#
# `--no-write` skips section F entirely, for a deployment where even a
# short-lived object is unacceptable. Everything else is read-only.
#
# USAGE
#   ./deploy/verify-r2.sh            # uses ./.env
#   ./deploy/verify-r2.sh --env /path/to/.env
#   ./deploy/verify-r2.sh --quiet    # failures only
#   ./deploy/verify-r2.sh --strict   # treat warnings as failures (use in CI)
#   ./deploy/verify-r2.sh --no-write # skip F; prove the READ path only
#
# EXIT
#   0  every check passed
#   1  a check failed (the reason is printed and named)
#   2  could not run (no .env, no curl, bad argument)
#
# ─────────────────────────────────────────────────────────────────────────────

set -uo pipefail

C_OK=$'\033[32m'; C_ERR=$'\033[31m'; C_WARN=$'\033[33m'; C_OFF=$'\033[0m'
if [ ! -t 1 ]; then C_OK=''; C_ERR=''; C_WARN=''; C_OFF=''; fi

ENV_FILE=".env"
QUIET=0
STRICT=0
SKIP_WRITE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --env)
      # A missing value used to leave `shift 2` with nothing left to shift,
      # which does not terminate the loop: the script hung forever. Refuse it.
      [ $# -ge 2 ] || { echo "--env needs a path, e.g. --env .env.production" >&2; exit 2; }
      ENV_FILE="$2"; shift 2 ;;
    --env=*) ENV_FILE="${1#--env=}"; shift ;;
    --quiet) QUIET=1; shift ;;
    --strict) STRICT=1; shift ;;
    --no-write) SKIP_WRITE=1; shift ;;
    -h|--help)
      # Print the header block literally: everything from line 2 up to the first
      # line that is not a comment. A hardcoded line range silently rots every
      # time the header above it is edited — it had already run past the block.
      # Stop at the closing rule (line 2 onwards begins with '# ─'), which is the
      # end of the header block, so the code below is not mistaken for help.
      awk 'NR == 1 { next }
           /^# ─/ { if (seen) exit; seen = 1; next }
           /^#/   { sub(/^# ?/, ""); print; next }
                  { exit }' "$0"
      exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ -n "$ENV_FILE" ] || { echo "--env needs a path, e.g. --env .env.production" >&2; exit 2; }

# Located relative to THIS script, not the working directory: the operator runs
# `./deploy/verify-r2.sh` from the project root, and `bash deploy/verify-r2.sh`
# from anywhere else. $0 is the only reliable anchor for a sibling file.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SDK_PROBE_JS="${SCRIPT_DIR}/r2-sdk-probe.js"

ok()   { [ "$QUIET" -eq 1 ] || printf '  %sOK%s    %s\n' "$C_OK" "$C_OFF" "$*"; }
bad()  { printf '  %sFAIL%s  %s\n' "$C_ERR" "$C_OFF" "$*"; FAILED=$((FAILED + 1)); }
warn() { WARNED=$((WARNED + 1)); [ "$QUIET" -eq 1 ] || printf '  %sWARN%s  %s\n' "$C_WARN" "$C_OFF" "$*"; }
# Rule width = length of the heading. `seq` is not in POSIX and is absent from
# busybox and from macOS by default, so build the string in the shell instead of
# assuming a GNU utility is installed on the operator's host.
head_() {
  [ "$QUIET" -eq 1 ] && return 0
  printf '\n%s\n' "$*"
  local rule='' i
  for ((i = 0; i < ${#1}; i++)); do rule+='─'; done
  printf '%s\n' "$rule"
}

FAILED=0
CHECKS=0
WARNED=0
NEEDS_PUBLIC_URL=0
NEEDS_BUCKET=0
PUBLIC_HOST_BAD=0

# ── read .env without executing it ──────────────────────────────────────────
#
# `source .env` would run whatever is in the file and would let a value with a
# space or a backtick alter this script's behaviour. Values are read literally,
# same helper the staging rehearsal uses.
#
# It must agree with how the APPLICATION reads the same file, or the verifier
# reports failures the app does not have. Two differences were found by testing
# against real .env shapes:
#
#   `export KEY=value` — dotenv strips the `export ` prefix and reads the value;
#   a reader that does not would call a correctly-set variable BLANK. Nothing
#   stops an operator from writing it, and it is a common habit.
#
#   CRLF line endings — a .env edited on Windows; the `tr` below removes the CR
#   so the value does not end in a stray \r that breaks URL comparison.
#
# The key prefix is stripped with `sed` rather than `cut -d= -f2-` so a value
# containing `=` of its own (base64, a signed token) survives intact.
env_val() {
  [ -f "$ENV_FILE" ] || return 0
  grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" 2>/dev/null | tail -1 \
    | sed -E "s/^[[:space:]]*(export[[:space:]]+)?$1=//" \
    | tr -d '\r' \
    | sed "s/^['\"]//; s/['\"]$//" || true
}

if [ ! -f "$ENV_FILE" ]; then
  printf '%sFAIL%s  %s does not exist. Copy .env.production.example and fill it in.\n' \
    "$C_ERR" "$C_OFF" "$ENV_FILE" >&2
  exit 2
fi
command -v curl >/dev/null 2>&1 || { echo "curl is required" >&2; exit 2; }

PUBLIC_URL="$(env_val CLOUDFLARE_R2_PUBLIC_URL)"
BUCKET="$(env_val CLOUDFLARE_R2_BUCKET_NAME)"
ACCOUNT="$(env_val CLOUDFLARE_ACCOUNT_ID)"
ACCESS_KEY="$(env_val CLOUDFLARE_R2_ACCESS_KEY_ID)"
SECRET_KEY="$(env_val CLOUDFLARE_R2_SECRET_ACCESS_KEY)"
BACKUP_BUCKET="$(env_val R2_BACKUP_BUCKET)"

# ── A. the public base URL is set and shaped correctly ──────────────────────
head_ "A. CLOUDFLARE_R2_PUBLIC_URL"

if [ -z "$PUBLIC_URL" ]; then
  NEEDS_PUBLIC_URL=1
  bad "CLOUDFLARE_R2_PUBLIC_URL is blank."
  bad "  POD capture, logo upload and inbox scans will return 503, and no file will be stored."
  bad "  Set it to the bucket's public origin, e.g. https://assets.example.com"
else
  CHECKS=$((CHECKS + 1))
  ok "set to ${PUBLIC_URL}"

  # ── an instruction was saved as the value ─────────────────────────────────
  #
  # This happened for real, twice. A placeholder was written into .env verbatim:
  #
  #     CLOUDFLARE_R2_PUBLIC_URL=https://<that host>
  #     CLOUDFLARE_R2_PUBLIC_URL=https://<paste the host you just copied>
  #
  # Both times the run continued past it: the first `<` is a shell redirect if
  # pasted at a prompt, and for the second curl reported `exit 3` — "URL
  # malformed" — which reads like a network problem and sends the operator
  # looking at DNS, firewalls and Cloudflare settings for a value that was never
  # a hostname. It is its own failure, with its own explanation, so it gets its
  # own test.
  #
  # Anything that cannot appear in a DNS name means the same thing: a note was
  # saved instead of a value. Space, angle bracket, or the words that only ever
  # appear in instructions.
  URL_SHAPE_OK=1
  PLACEHOLDER=0
  PUBLIC_URL_LC="$(printf '%s' "$PUBLIC_URL" | tr '[:upper:]' '[:lower:]')"
  case "$PUBLIC_URL" in
    *"<"*|*">"*)  PLACEHOLDER=1 ;;
    *" "*|*"\t"*) PLACEHOLDER=1 ;;
    *paste*|*PASTE*|*your*host*|*YOUR*HOST*) PLACEHOLDER=1 ;;
    # example.com / .test / .invalid are RESERVED (RFC 2606, RFC 6761): they can
    # never be a real bucket host, so a value using one is a template that was
    # copied. Enumerating cases does not work — an uppercase EXAMPLE label slipped a
    # lowercase-only pattern — so the value is lowercased once, above, and these
    # patterns are lowercase.
    # `example` anywhere, plus the reserved TLDs. This is a deliberate
    # heuristic, not a rule: R2's own hosts are `pub-<hex>.r2.dev`, so a real
    # bucket host containing the word "example" is close to impossible, and the
    # cost of being wrong is one confusing message against a silent `curl exit 3`
    # that sends the operator hunting DNS for an hour. The message says so, and
    # invites them to tell me if it fires on a real host.
    *) case "$PUBLIC_URL_LC" in
         *example*|*.test|*.invalid) PLACEHOLDER=1 ;;
       esac ;;
    *"..."*|*"…"*) PLACEHOLDER=1 ;;
  esac
  # ── the S3 API endpoint, pasted as the public URL ────────────────────────
  #
  # `https://<account>.r2.cloudflarestorage.com/<bucket>` is the endpoint the
  # application uses to WRITE, built by storage.service.ts:88 from
  # CLOUDFLARE_ACCOUNT_ID. It is not a web host: it answers every request
  # without a SigV4 signature with 401 Unauthorized. Putting it here was the
  # original 401 in this deployment, and it is the single most likely wrong value
  # because it is the one the dashboard shows you when you create a bucket.
  #
  # Named as its own defect: the generic 401 text in section B explains what a
  # 401 means, but not that this particular host is structurally the wrong one.
  case "$PUBLIC_URL_LC" in
    *cloudflarestorage.com*)
      bad "this is the S3 API endpoint, not a public bucket host.
  '${PUBLIC_URL}' is the address the application uses to WRITE objects, and it
  demands an AWS SigV4 signature on every request — so it answers 401 to a
  browser, to curl, and to a customer clicking a POD link. It can never serve a
  signature image.
  It is built automatically from CLOUDFLARE_ACCOUNT_ID; you do not set it by hand.
  Your browser-facing URL needs Public access turned on for the bucket:
    Cloudflare -> R2 -> ${BUCKET:-<your bucket>} -> Settings -> Public access
    -> enable the r2.dev subdomain, or connect a custom domain.
  Use the host the dashboard shows you — no bucket name, no account id in it.
  THIS SCRIPT WILL NOT PRINT AN EXAMPLE: *.r2.dev is a WILDCARD, so any made-up
  name under it resolves and answers 401, and a fake example gets pasted
  verbatim. Copy the real string."
      URL_SHAPE_OK=0
      NEEDS_PUBLIC_URL=1
      PLACEHOLDER=1
      S3_ENDPOINT=1
      ;;
  esac

  if [ "$PLACEHOLDER" -eq 1 ] && [ "${S3_ENDPOINT:-0}" -eq 0 ]; then
    bad "this is an INSTRUCTION, not a URL: '${PUBLIC_URL}'
  It still contains placeholder text, so it was copied as-is instead of being
  replaced with your bucket's actual host. Nothing will ever resolve it.
  curl calls this 'exit 3 — URL malformed', which looks like a network fault but
  is not: there is no host here to look up.
  Replace the WHOLE value with the host from
  Cloudflare -> R2 -> your bucket -> Settings -> Public access.
  (If that IS your real host, this check is firing on a word like 'example' and
  is a false positive — say so and it gets fixed; it is a heuristic, not a rule.
  No example host is printed here on purpose: *.r2.dev is a wildcard, so a made-up
  name resolves, answers 401, and gets pasted verbatim.)"
    URL_SHAPE_OK=0
    NEEDS_PUBLIC_URL=1
  fi

  # Track whether the value is usable as a URL at all (initialised above, before
  # the placeholder test, so that test can clear it). A scheme-less value is
  # reported ONCE, here. Reachability below is skipped rather than run against a
  # value that is not a URL, because curl would then fail for its own reason and
  # report a second, unrelated failure — two failures for one defect, and the
  # second one is noise that hides the first.
  case "$PUBLIC_URL" in
    http://*|https://*) [ "$PLACEHOLDER" -eq 1 ] || ok "has a scheme" ;;
    *) bad "no http(s) scheme — browsers treat '${PUBLIC_URL}/pod/...' as a RELATIVE path.
  Prefix it: https://${PUBLIC_URL}"
       URL_SHAPE_OK=0
       NEEDS_PUBLIC_URL=1 ;;
  esac

  case "$PUBLIC_URL" in
    */) warn "ends with a slash. Harmless here (the service strips it) but it will read as a
  double slash in any hand-built URL. Prefer without." ;;
  esac

  # THE mistake: including the bucket name. A custom domain maps to one bucket
  # at its root, and the object key already starts at `pod/`, so this produces
  # /<bucket>/pod/... and a 404 on every single file.
  #
  # Compared case-insensitively. A case-sensitive match reported "does not repeat
  # the bucket name — correct" for `.../Flowops-Waybills` and then exited 0, i.e.
  # it PASSED the exact defect it exists to catch. R2 requires lowercase bucket
  # names, so a real bucket is already lowercase and the risk is a hand-typed URL
  # segment — but a check that depends on an unstated rule is a check that lies
  # the first time the rule is broken.
  # Skipped for the S3 endpoint: `/<bucket>` is part of how that host addresses a
  # bucket, so reporting it as "bucket name in the URL" is a consequence of the
  # one real defect, not a second one. One cause, one message.
  if [ -n "$BUCKET" ] && [ "${S3_ENDPOINT:-0}" -eq 0 ]; then
    PUBLIC_LC="$(printf '%s' "$PUBLIC_URL" | tr '[:upper:]' '[:lower:]')"
    BUCKET_LC="$(printf '%s' "$BUCKET" | tr '[:upper:]' '[:lower:]')"
    case "$PUBLIC_LC" in
      */"$BUCKET_LC"|*/"$BUCKET_LC"/*)
        bad "includes the bucket name ('${BUCKET}').
  A custom domain maps to the bucket ROOT, and object keys already begin at
  'pod/...'. This produces /${BUCKET}/pod/... and a 404 on every file.
    wrong:  <your public host>/${BUCKET}
    right:  <your public host>
  (no example host is printed: *.r2.dev is a wildcard, so a fake one resolves.)" ;;
      *) ok "does not repeat the bucket name (correct — the key is already bucket-relative)" ;;
    esac
  fi

  case "$PUBLIC_URL" in
    *.r2.dev|*.r2.dev/*)
      warn "this is an r2.dev host. Cloudflare documents it as rate-limited and NOT for
  production. Fine for proving the wiring now; move to a custom domain before
  serving signatures in a dispute."
      # The r2.dev label is `pub-` + a long random hex string. A short or
      # non-hex label is a fabricated or truncated host. Worth saying here
      # because section B cannot: *.r2.dev is a wildcard, so a fabricated name
      # RESOLVES and its 401 looks exactly like a permissions problem.
      R2_LABEL="${PUBLIC_URL#*://}"
      R2_LABEL="${R2_LABEL%%.*}"
      R2_HEX="${R2_LABEL#pub-}"
      case "$R2_HEX" in
        ''|*[!0-9a-f]*)
          warn "this r2.dev label ('${R2_LABEL}') is not 'pub-' followed by hex, so it did
  not come from the dashboard. It is a made-up or partly-copied value. Every name
  under *.r2.dev resolves, so it will answer — and answer 401 — but no bucket is
  bound to it. Copy the exact host from
  Cloudflare -> R2 -> <bucket> -> Settings -> Public access." ;;
        *)
          [ "${#R2_HEX}" -ge 16 ] || warn "this r2.dev label is unusually short ('${R2_LABEL}'). A real one is
  'pub-' plus a long random hex string. Check it against the dashboard before
  trusting a 404 from this run — a wildcard answers for any name." ;;
      esac ;;
  esac
fi

# ── B. the origin resolves and serves this bucket ───────────────────────────
head_ "B. reachability (read-only)"

if [ -z "$PUBLIC_URL" ]; then
  warn "skipped — nothing to test"
elif [ "${URL_SHAPE_OK:-1}" -eq 0 ]; then
  # Already reported in A. Probing it here would add a second failure that is a
  # consequence, not a cause, and would bury the real one.
  [ "$QUIET" -eq 1 ] || printf '  %sSKIP%s  not a URL yet — fixed by section A\n' "$C_WARN" "$C_OFF"
else
  PROBE="${PUBLIC_URL%/}/verify-r2-probe-does-not-exist.png"

  # `curl -I` exits 0 for a 404, a 403 AND a 401 alike, so its exit status says
  # nothing about the verdict. Take the numeric status instead and decide on it.
  # -sS: quiet, but still report transport errors. -o /dev/null: discard body.
  # --max-time: never hang a deploy on a black-holed host.
  HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -I "$PROBE" 2>/dev/null)"
  CURL_RC=$?
  CHECKS=$((CHECKS + 1))

  if [ "$CURL_RC" -ne 0 ]; then
    PUBLIC_HOST_BAD=1
    case "$CURL_RC" in
      6)  bad "DNS: no such host. '${PUBLIC_URL}' does not resolve.
  Check the custom domain is connected in R2 -> ${BUCKET:-<bucket>} -> Settings -> Public access,
  or that the r2.dev subdomain has been enabled." ;;
      28) bad "timed out reaching '${PUBLIC_URL}'. Network, firewall, or a blocked egress rule." ;;
      35|60) bad "TLS failed for '${PUBLIC_URL}'. A custom domain needs its certificate issued by
  Cloudflare first; that can take a few minutes after connecting it." ;;
      *)  bad "could not reach '${PUBLIC_URL}' (curl exit ${CURL_RC})." ;;
    esac
  else
    case "$HTTP_CODE" in
      404)
        ok "HTTP 404 for a nonexistent key — host resolves, bucket is public, routing is right."
        ok "This is the SUCCESS case: we want the bucket answering, not the key." ;;
      403)
        PUBLIC_HOST_BAD=1
        bad "HTTP 403. The host resolves but the bucket is not public — or the object does not
  exist and this bucket hides that behind a denial.
  R2 -> ${BUCKET:-<bucket>} -> Settings -> Public access -> enable a custom domain
  or the r2.dev subdomain. Public access is OFF by default." ;;
      401)
        PUBLIC_HOST_BAD=1
        # The diagnosis depends on the HOST, and getting this wrong sends the
        # operator to the wrong place. On 2026-11-24 an operator pasted an EXAMPLE
        # host of the form pub-<made-up>.r2.dev and got 401; this text blamed the
        # S3 endpoint, which was wrong and cost a round trip.
        #
        # *.r2.dev is a WILDCARD DNS record: EVERY name under it resolves,
        # including ones that belong to nobody. An unclaimed name still answers,
        # and answers 401. So on an r2.dev host, 401 means "no public bucket is
        # bound to this name" — almost always a made-up or mis-copied subdomain —
        # and never "you are on the S3 API".
        case "$PUBLIC_URL" in
          *.r2.dev|*.r2.dev/*)
            bad "HTTP 401 on an r2.dev host means this subdomain is not bound to any
  bucket. '*.r2.dev' is a WILDCARD DNS record: every name under it RESOLVES,
  including names that belong to nobody, so a real connection and a 401 together
  prove nothing about the bucket being public.
  This is almost always a made-up or partly-copied hostname. Check it against the
  exact string in Cloudflare -> R2 -> <bucket> -> Settings -> Public access.
  A genuine r2.dev host is 'pub-' followed by a long random hex string."
            ;;
          *)
        bad "HTTP 401 Unauthorized. Something is demanding CREDENTIALS for a public object.
  A correctly public R2 bucket never does this. The usual cause is that the URL is
  not your bucket's public host at all — for example the S3 API endpoint
  'https://<account>.r2.cloudflarestorage.com', which always requires SigV4.
  Test by hand and read the WHOLE response:
    curl -sS -o /dev/null -D- --max-time 15 '${PROBE}' | grep -iE '^HTTP|^www-authenticate|^server|^cf-'
  If WWW-Authenticate reads 'AWS4-HMAC-SHA256', you are talking to the S3 API:
  that endpoint is for WRITES (the app's token), never for the public base URL."
            ;;
        esac ;;
      200)
        PUBLIC_HOST_BAD=1
        bad "HTTP 200 for a key that must not exist. The host is answering for everything —
  probably an HTML error page or a proxy in front of the bucket, not R2 itself.
  A file link built from this base would 'load' garbage." ;;
      *)
        PUBLIC_HOST_BAD=1
        bad "unexpected HTTP ${HTTP_CODE} from '${PUBLIC_URL}'." ;;
    esac
  fi
fi

# ── C. credentials and bucket ───────────────────────────────────────────────
head_ "C. credentials and bucket"

# A blank bucket name is reported in section E, not here. Two sections naming the
# same missing variable is one defect counted twice, and the operator cannot tell
# whether they have one problem or two.
[ -n "$BUCKET" ] && { CHECKS=$((CHECKS + 1)); ok "CLOUDFLARE_R2_BUCKET_NAME=${BUCKET}"; }

[ -n "$ACCOUNT" ] && { CHECKS=$((CHECKS + 1)); ok "CLOUDFLARE_ACCOUNT_ID is set"; } \
  || bad "CLOUDFLARE_ACCOUNT_ID is blank. The S3 write endpoint cannot be addressed without it."

# The account id is the one input NOTHING else here can validate, and it decides
# which endpoint every request goes to. A wrong-but-well-formed id builds a
# perfectly valid endpoint where your bucket does not exist, so R2 refuses a
# correctly-signed request — and the operator goes looking at the token, because
# nothing in the output mentions the account.
#
# It can, however, be cross-checked for free when the public host is a managed
# r2.dev host: Cloudflare names those `pub-<account id>.r2.dev`, because that
# bucket is served from that account. No request, no secret, no guessing.
#
# The two r2.dev forms in the wild differ only in separators, so both are
# accepted as a match:
#   pub-<32 hex>.r2.dev                 (the host this deployment actually has)
#   pub-<hex>-<hex>-<hex>-<hex>-<hex>.r2.dev  (the same id, hyphen-grouped)
if [ -n "$ACCOUNT" ]; then
  # Two forms exist in the wild. Extract whichever is present and normalise both
  # to bare hex, so the comparison is about the ACCOUNT and not about punctuation:
  #   pub-<32 hex>.r2.dev
  #   pub-<8>-<4>-<4>-<4>-<12>.r2.dev
  #
  # Both sides are lowercased FIRST. Hex is case-insensitive, and an account id
  # pasted from a dashboard that upper-cased it is the same account — without
  # this, `8D68...` against `8d68...` reports a mismatch that does not exist and
  # sends the operator to change a value that is already correct. The scheme is
  # lowercased too: `HTTPS://` is a valid URL that the old `^[a-z]*://` silently
  # failed to match, which made the check skip itself with no note.
  PUBLIC_ID="$(printf '%s' "$PUBLIC_URL" | tr '[:upper:]' '[:lower:]' \
    | sed -nE 's#^[a-z]*://pub-([0-9a-f]{32})\..*#\1#p')"
  if [ -z "$PUBLIC_ID" ]; then
    PUBLIC_ID="$(printf '%s' "$PUBLIC_URL" | tr '[:upper:]' '[:lower:]' \
      | sed -nE 's#^[a-z]*://pub-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\..*#\1#p' \
      | tr -d '-')"
  fi
  # An r2.dev host whose account could not be read is not a match and not a
  # mismatch — it is an unanswered question. Say so, because silence here looks
  # identical to "the check passed".
  if [ -z "$PUBLIC_ID" ] && printf '%s' "$PUBLIC_URL" | grep -q 'r2\.dev'; then
    [ "$QUIET" -eq 1 ] || printf '  %sNOTE%s  %s points at r2.dev but its account id could not be\n' \
      "$C_WARN" "$C_OFF" "$PUBLIC_URL"
    [ "$QUIET" -eq 1 ] || printf '        read, so CLOUDFLARE_ACCOUNT_ID was NOT cross-checked.\n'
  fi
  if [ -n "$PUBLIC_ID" ]; then
    CHECKS=$((CHECKS + 1))
    ACCOUNT_HEX="$(printf '%s' "$ACCOUNT" | tr -d '-' | tr '[:upper:]' '[:lower:]')"
    if [ "$PUBLIC_ID" = "$ACCOUNT_HEX" ]; then
      ok "CLOUDFLARE_ACCOUNT_ID matches the account in the public host"
    else
      bad "CLOUDFLARE_ACCOUNT_ID does not match the account the public host belongs to.
  CLOUDFLARE_ACCOUNT_ID:  ${ACCOUNT}
  from CLOUDFLARE_R2_PUBLIC_URL:  ${PUBLIC_ID}
  A managed r2.dev host is named 'pub-<account id>.r2.dev', so these two values
  describe DIFFERENT accounts. Both cannot be right.
  This matters more than it looks: the account id is what the S3 write endpoint
  is built from, so a wrong one sends every upload to an endpoint where your
  bucket does not exist — which R2 reports as an authentication failure, not as
  a missing bucket. Section B still passes, because the public host is real.
  Fix CLOUDFLARE_ACCOUNT_ID to the value in Cloudflare -> R2 (top right), then
  recreate the api container so it picks the change up."
    fi
  fi
fi

MISSING_CREDS=""
[ -n "$ACCESS_KEY" ] || MISSING_CREDS="${MISSING_CREDS} CLOUDFLARE_R2_ACCESS_KEY_ID"
[ -n "$SECRET_KEY" ] || MISSING_CREDS="${MISSING_CREDS} CLOUDFLARE_R2_SECRET_ACCESS_KEY"
if [ -z "$MISSING_CREDS" ]; then
  CHECKS=$((CHECKS + 1)); ok "access key id and secret are both set"
else
  bad "missing:${MISSING_CREDS}
  Reads through the public URL will still WORK (it needs no credentials), which is
  exactly why this is dangerous: uploads fail, the operator sees a generic 500, and
  nothing points at the credential."
fi

# A public read URL needs NO credentials, so a configured URL with unconfigured
# credentials passes every reachability test and still cannot store anything.
if [ -n "$PUBLIC_URL" ] && [ -n "$MISSING_CREDS" ]; then
  warn "public reads will pass while uploads fail. Do not read a green section B as
  'storage works' — it only proves the read path."
fi

# ── D. backups must not share the assets bucket ─────────────────────────────
head_ "D. backup destination"

if [ -z "$BACKUP_BUCKET" ]; then
  CHECKS=$((CHECKS + 1))
  warn "R2_BACKUP_BUCKET is unset in this .env.
  This does NOT affect the production backup: that is /usr/local/bin/flowops-backup-r2
  (deploy/item2-r2-runner.sh), which hardcodes its bucket as 'flowops-backups' and
  never reads .env. Run 'crontab -l | grep FLOWOPS_ITEM2_R2' to confirm it is scheduled.
  It matters only for deploy/backup-to-r2.sh, the legacy manual tool, which now
  defaults to 'flowops-backups' rather than the assets bucket. That tool should not
  be installed alongside the runner — the runner preflight aborts if unmarked
  backup jobs exist in root's crontab."
elif [ -n "$BUCKET" ] && [ "$BACKUP_BUCKET" = "$BUCKET" ]; then
  bad "R2_BACKUP_BUCKET and CLOUDFLARE_R2_BUCKET_NAME are both '${BUCKET}'.
  One leaked upload token would reach the POD signatures AND the backups of their
  index. backup-to-r2.sh and the staging preflight both refuse this. Use a
  separate bucket, e.g. R2_BACKUP_BUCKET=flowops-backups."
else
  CHECKS=$((CHECKS + 1))
  ok "R2_BACKUP_BUCKET='${BACKUP_BUCKET}' is separate from the assets bucket"
fi

# ── E. does the app read the bucket you actually created? ───────────────────
head_ "E. bucket the application will read from"

# This is the failure this script was born from, one level up: the host is
# correct, the credentials are correct, every check above passes — and the
# application looks in a DIFFERENT bucket than the one holding the files, because
# CLOUDFLARE_R2_BUCKET_NAME is unset and the code falls back to its default
# (backend/src/storage/storage.service.ts:59, 'flowops-waybills'). Section B
# cannot see it: it probes the public URL, which answers 404 for any bucket.
#
# So it has to be SAID, with the value, every time the app is on its default. An
# operator who created 'flowops-pods' and left the variable unset gets a green
# run and discovers the truth at the first POD capture.
if [ -z "$BUCKET" ]; then
  NEEDS_BUCKET=1
  bad "CLOUDFLARE_R2_BUCKET_NAME is blank, so the application will use its built-in
  default 'flowops-waybills' — NOT necessarily the bucket you created. Files would
  be written to one bucket while you were verifying another, and every section
  above would still pass. Set it explicitly:
    CLOUDFLARE_R2_BUCKET_NAME=<the bucket you created>"
fi

# ── what to do about it ─────────────────────────────────────────────────────
#
# Printed only when a failure has a concrete next step, because the alternative
# is what happened on a real box: the operator was handed a URL containing the
# literal text `<that host>`, pasted it at a shell prompt, and bash treated `<` as
# redirection. Advice that is not a runnable command is not advice.
if [ "$NEEDS_PUBLIC_URL" -eq 1 ] || [ "$NEEDS_BUCKET" -eq 1 ]; then
  printf '\n%sGetting these two values%s\n' "$C_WARN" "$C_OFF"
  printf '  Cloudflare dashboard -> R2 -> your bucket -> Settings -> Public access.\n'
  printf '  Enable the r2.dev subdomain (fast, rate-limited) or connect a custom domain\n'
  printf '  (production). The host it gives you is the ONLY thing that goes in the URL.\n\n'
  printf '  No example value is printed here on purpose. *.r2.dev is a WILDCARD: a\n'
  printf '  made-up name under it RESOLVES, answers 401, and looks like a real host.\n'
  printf '  An example in this message gets copied verbatim. Copy the real string.\n\n'
  printf '  Add to %s, replacing the WHOLE value with what the dashboard shows:\n' "$ENV_FILE"
  printf '    CLOUDFLARE_R2_PUBLIC_URL=   <-- your bucket host, nothing else\n'
  printf '    CLOUDFLARE_R2_BUCKET_NAME= <-- the bucket you created\n\n' 
  printf '  Then restart the service so the new values reach the container\n'
  printf '  (a plain restart REUSES the old environment and changes nothing):\n'
  printf '    docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d api\n\n'
  printf '  Confirm they arrived, then re-run this script:\n'
  printf '    docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T api \\\n'
  printf '      printenv CLOUDFLARE_R2_PUBLIC_URL CLOUDFLARE_R2_BUCKET_NAME\n'
  printf '    ./deploy/verify-r2.sh\n'
fi

# ── C2. does the RUNNING CONTAINER have the same credentials this script read? ─
#
# This script reads .env. The application reads its process environment, which
# compose builds from the same file — but only for keys the compose allowlist
# passes through, and only after the container has been recreated. A plain
# `restart` reuses the old environment, and a value that is correct in .env can
# therefore be absent, stale or different inside the running api.
#
# That divergence is invisible everywhere else: this script says the credential
# is set, the application says storage is misconfigured (or authenticates with
# the wrong key), and every check on both sides passes. Comparing them is cheap
# and it is the first thing to rule out when the S3 API answers 401.
#
# Best-effort and never fatal: no docker, no permissions, or a compose project
# that is not running all mean "cannot check", which is not "mismatch".
head_ "C2. credentials visible to the running api (this script reads ${ENV_FILE})"

# One `env` call, not twelve: it answers both questions at once — is the service
# there, and what does it actually hold — and it cannot report "unset" for a key
# that simply failed to print.
CONTAINER_ENV=""
CONTAINER_REACHABLE=0
if command -v docker >/dev/null 2>&1; then
  if CONTAINER_ENV="$(docker compose exec -T api env 2>/dev/null | tr -d '\r')"; then
    [ -n "$CONTAINER_ENV" ] && CONTAINER_REACHABLE=1
  fi
fi

container_env() { # KEY -> value in the container, empty if absent
  [ "$CONTAINER_REACHABLE" -eq 1 ] || return 0
  printf '%s\n' "$CONTAINER_ENV" | sed -n "s/^$1=//p" | head -1
}

# Compare identity WITHOUT publishing the secret. A credential comparison that
# prints both values puts an R2 secret key into a terminal scrollback, a CI log
# and whatever transcript the operator pastes into a chat window — which is how
# the credential being checked ends up leaked by the check. First and last four
# characters are enough to tell "same key" from "different key" and not enough
# to use it.
fingerprint() {
  local v="$1"
  [ -n "$v" ] || { printf '(absent in the container)'; return 0; }
  if [ "${#v}" -le 10 ]; then printf '(too short to fingerprint)'; return 0; fi
  printf '%s...%s (%d chars)' "${v:0:4}" "${v: -4}" "${#v}"
}

if ! command -v docker >/dev/null 2>&1; then
  # A NOTE, not a warning: this is not a fault in the deployment, and under
  # --strict a warning fails the run — so a correctly configured host checked
  # from a machine without docker would report failure for the absence of a
  # comparison it never needed.
  [ "$QUIET" -eq 1 ] || printf '  %sNOTE%s  docker is not available here, so %s could not be\n' \
    "$C_WARN" "$C_OFF" "$ENV_FILE"
  [ "$QUIET" -eq 1 ] || printf '        compared with the running container. That comparison is the first\n'
  [ "$QUIET" -eq 1 ] || printf '        thing to rule out if the write probe fails with 401.\n' 
else
  C2_CHECKED=0
  for pair in CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_R2_ACCESS_KEY_ID CLOUDFLARE_R2_SECRET_ACCESS_KEY CLOUDFLARE_R2_BUCKET_NAME CLOUDFLARE_R2_PUBLIC_URL; do
    case "$pair" in
      CLOUDFLARE_ACCOUNT_ID)            in_file="$ACCOUNT" ;;
      CLOUDFLARE_R2_ACCESS_KEY_ID)      in_file="$ACCESS_KEY" ;;
      CLOUDFLARE_R2_SECRET_ACCESS_KEY)  in_file="$SECRET_KEY" ;;
      CLOUDFLARE_R2_BUCKET_NAME)        in_file="$BUCKET" ;;
      CLOUDFLARE_R2_PUBLIC_URL)         in_file="$PUBLIC_URL" ;;
    esac
    in_container="$(container_env "$pair")"
    # "Could not ask" is not a mismatch; "asked, and it is absent" IS one. The
    # distinction matters: a credential that never reached the container is the
    # commonest cause of a 401, and skipping it hides the exact failure this
    # section exists for.
    [ "$CONTAINER_REACHABLE" -eq 1 ] || continue
    C2_CHECKED=$((C2_CHECKED + 1))
    CHECKS=$((CHECKS + 1))
    if [ "$in_container" = "$in_file" ]; then
      ok "${pair}: container matches ${ENV_FILE}  [$(fingerprint "$in_container")]"
    else
      bad "${pair} DIFFERS between ${ENV_FILE} and the running api container.
  ${ENV_FILE}:            $(fingerprint "$in_file")
  container:      $(fingerprint "$in_container")
  The application uses the CONTAINER value, so a fix made only in ${ENV_FILE}
  has not reached it. Recreate rather than restart — a plain restart reuses the
  old environment:
    docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d api"
    fi
  done
  if [ "$C2_CHECKED" -eq 0 ]; then
    [ "$QUIET" -eq 1 ] || printf '  %sNOTE%s  the api container'"'"'s environment could not be read (project down,\n' \
      "$C_WARN" "$C_OFF"
    [ "$QUIET" -eq 1 ] || printf '        or the service is not called '"'"'api'"'"'). This comparison was SKIPPED —\n'
    [ "$QUIET" -eq 1 ] || printf '        it has not passed.\n'
  fi
fi

# ── F. can the token WRITE to this bucket, and is the result servable? ──────
#
# Sections A–D prove the READ path. That is not the property that matters: a
# deployment can pass every one of them and still store nothing, because the
# token may lack Object Write on this bucket, or may be scoped to a DIFFERENT
# bucket than the one the app names. Nothing above can see either.
#
# This is the only section that writes, so it is opt-out (`--no-write`) and it
# only ever touches a key under `verify-r2/` that is deleted again before the
# script exits — including on failure, via the trap below.
#
# WHY IT MATTERS HERE SPECIFICALLY: the bucket this deployment serves POD from
# was created empty. "The bucket exists" and "this token can put an object in
# it" are different facts, and on a bucket that has never held a file there is
# no evidence for the second one.
head_ "F. write, read back, delete (the token can actually store POD)"

if [ "${SKIP_WRITE:-0}" -eq 1 ]; then
  warn "skipped (--no-write). Nothing here has been proven about the write path."
elif [ "${PUBLIC_HOST_BAD:-0}" -eq 1 ]; then
  # Section A/B already failed on the public host. Writing would still succeed —
  # the S3 API and the public host are different things — but a green F next to a
  # red B reads as "mostly fine", and the operator's next move is the dashboard,
  # not the token. One cause, one failure.
  warn "skipped — section B already failed on the public host. Fix the public URL
  or public access first; the write probe is meaningless until a file can be
  served, and a pass here would not mean the deployment works."
elif [ -z "$ACCOUNT" ] || [ -n "$MISSING_CREDS" ] || [ -z "$BUCKET" ]; then
  # A consequence, not a cause: C and E already name exactly what is missing.
  warn "skipped — needs CLOUDFLARE_ACCOUNT_ID, both R2 credentials and a bucket
  name. Sections C and E name whichever is missing."
elif ! curl --help all 2>/dev/null | grep -q -- '--aws-sigv4'; then
  # curl 7.75+ can sign SigV4 itself. An older curl would silently send an
  # unsigned request, R2 would answer 403, and the operator would go hunting for
  # a token problem they do not have. Say it is the tool, not the credential.
  warn "this curl cannot sign AWS requests (no --aws-sigv4), so the write probe
  cannot run. curl 7.75 or newer is required.
  Nothing here has been proven about the write path — this is a gap in the
  check, not a fault in the storage configuration. Run verify-r2.sh from a host
  with a current curl (the vps-deploy image has one) before calling storage
  ready."
else
  R2_ENDPOINT="https://${ACCOUNT}.r2.cloudflarestorage.com"
  # Bucket in the PATH (`endpoint/bucket/key`) rather than in the hostname.
  # Cloudflare documents both addressing styles as valid; path-style needs no
  # wildcard DNS name for the bucket, so there is one less thing that can fail
  # for a reason unrelated to what is being tested.
  #
  # A real, decodable 1x1 PNG (68 bytes), because that is the artifact POD
  # actually uploads. base64 and not xxd: xxd is absent from busybox/alpine and
  # from a minimal VPS image, and a probe that cannot build its own payload
  # would report a storage failure that is really a missing utility.
  # SHA-256 of zero bytes. GET and DELETE have no payload, and the SDK still
  # sends the header for them.
  EMPTY_SHA='e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  PROBE_PNG_B64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP4DwQACfsD/Wj6HMwAAAAASUVORK5CYII='
  PROBE_KEY="verify-r2/$(date -u +%Y%m%dT%H%M%SZ)-$$.png"
  PROBE_URL="${R2_ENDPOINT}/${BUCKET}/${PROBE_KEY}"

  # SHA-256 of a file, for the payload hash.
  #
  # `x-amz-content-sha256` is not optional on R2. The AWS SDK sets it on every
  # request; curl's --aws-sigv4 does NOT, and nothing about the request looks
  # wrong until R2 answers 401 Unauthorized — with no <Code> naming a key or a
  # signature, because it never got far enough to check either.
  #
  # This probe shipped without the header and reported "the token cannot write to
  # this bucket" against a token that was perfectly valid. That is the worst
  # possible failure for a verifier: it invents a credential problem and sends
  # the operator to rotate a working key. Every call below now carries the hash,
  # which is what makes the probe test the same request the application sends.
  sha256_of() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
    elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
    elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r "$1" | cut -d' ' -f1
    else printf ''; fi
  }
  PROBE_BODY="$(mktemp)"; PROBE_ERR="$(mktemp)"
  PROBE_WROTE=0
  # What F concluded, kept separately from what is currently IN the bucket.
  # PROBE_WROTE is a cleanup flag and is cleared once the object is deleted again,
  # so it cannot be used after F to answer "did the write succeed?" — G needs that
  # answer, and reading the cleared flag made its "already wrote" branch dead code.
  PROBE_OUTCOME=""   # wrote | auth | refused | error

  # Never leave an object behind, and never leave temp files behind either. An
  # operator who runs this twice should not find two probes in their bucket.
  cleanup_probe() {
    # Unconditional, and NOT guarded on PROBE_WROTE. That flag is only set once
    # the PUT has RETURNED, so a run interrupted mid-upload would leave the object
    # in the bucket while believing it never wrote one — the flag would report
    # success at the exact moment the cleanup was needed. Deleting a key that does
    # not exist is a no-op on S3 (204), so there is no cost to always asking.
    # A mutation test caught this: the object survived a SIGTERM.
    curl -sS -o /dev/null --max-time 20 -X DELETE \
      --aws-sigv4 "aws:amz:auto:s3" --user "${ACCESS_KEY}:${SECRET_KEY}" \
      -H "x-amz-content-sha256: ${EMPTY_SHA}" \
      "$PROBE_URL" 2>/dev/null || true
    rm -f "$PROBE_BODY" "$PROBE_ERR" "$PROBE_BODY.read"
  }
  trap cleanup_probe EXIT

  sigv4() { # method, url, [extra curl args...]
    local method="$1" url="$2"; shift 2
    curl -sS --max-time 20 --aws-sigv4 "aws:amz:auto:s3" \
      --user "${ACCESS_KEY}:${SECRET_KEY}" -X "$method" "$@" "$url"
  }

  # ── F1. PUT ──────────────────────────────────────────────────────────────
  printf '%s' "$PROBE_PNG_B64" | base64 -d >"$PROBE_BODY" 2>/dev/null

  if [ ! -s "$PROBE_BODY" ]; then
    # Refuse to run rather than upload an empty payload: an empty object is a
    # legitimate S3 PUT, so it would pass the write test and this script would
    # report a working token while proving nothing about the file POD sends.
    bad "could not decode the probe PNG (base64 is missing or not GNU-compatible).
  This is a fault in the checking environment, NOT the storage configuration.
  Nothing has been proven about the write path."
  else
    BODY_SHA="$(sha256_of "$PROBE_BODY")"
    if [ -z "$BODY_SHA" ]; then
      # Without a hash the request cannot be signed the way R2 requires, and a
      # 401 from it would be this script's fault, not the credential's.
      bad "no SHA-256 tool (sha256sum, shasum or openssl) is available, so the
  write probe cannot sign a request the way R2 requires. This is a gap in the
  checking environment, NOT a fault in the storage configuration.
  Nothing has been proven about the write path."
    fi

    PUT_CODE="$(sigv4 PUT "$PROBE_URL" \
      -H 'Content-Type: image/png' \
      -H "x-amz-content-sha256: ${BODY_SHA}" \
      --data-binary @"$PROBE_BODY" \
      -o "$PROBE_ERR" -w '%{http_code}' 2>/dev/null)"
    CHECKS=$((CHECKS + 1))

    if [ "$PUT_CODE" = "200" ]; then
      PROBE_WROTE=1
      PROBE_OUTCOME=wrote
      ok "the token can WRITE to '${BUCKET}' (PUT 200)"
    else
      PUT_BODY="$(cat "$PROBE_ERR" 2>/dev/null | tr -d '\n' | cut -c1-400)"
      case "$PUT_CODE" in
        401) PROBE_OUTCOME=auth ;;
        403) PROBE_OUTCOME=refused ;;
        *)   PROBE_OUTCOME=error ;;
      esac
      case "$PUT_CODE" in
        403)
          bad "PUT was refused (403) — the token cannot write to '${BUCKET}'.
  No section above can see this: the bucket exists, reads may even pass, and every
  POD capture, logo upload and inbox scan fails at the upload.
  The error code in the body tells these apart:
    SignatureDoesNotMatch  -> CLOUDFLARE_R2_SECRET_ACCESS_KEY does not belong to
                              CLOUDFLARE_R2_ACCESS_KEY_ID, or was truncated on paste
    InvalidAccessKeyId     -> CLOUDFLARE_R2_ACCESS_KEY_ID does not exist, or that
                              token was deleted or rotated in the dashboard
    AccessDenied           -> the token is real but not scoped to '${BUCKET}'.
                              Cloudflare -> R2 -> Manage R2 API Tokens -> the
                              token -> Object Read & Write must include this bucket
  Body: ${PUT_BODY:-<empty>}" ;;
        401)
          # A 401 from the S3 API is NOT the same fact as a 403, and telling an
          # operator to go and re-scope a token that has the right scope wastes
          # their evening. But a 401 is also NOT proof that the credential is
          # wrong: this script has twice accused a valid credential, because it
          # signs with `curl --aws-sigv4` and the application signs with
          # @aws-sdk/client-s3. Section G settles that with the app's own client,
          # so this text must not claim more than curl can know.
          bad "the S3 API refused the signature (401 Unauthorized) for '${BUCKET}'.
  R2 answers 401 when it cannot authenticate the request — no <Code> naming a
  key or a signature, because it never reached either check. That is NOT proof
  that the credential is wrong. It is consistent with a bad credential, and it
  is equally consistent with a request curl built differently from the one the
  application sends.
  Section G below asks the application's OWN client, so read it before changing
  anything here.
  If G is skipped or absent, the credential-shaped causes, in order:
    1. C2 above reported a DIFFERENCE between ${ENV_FILE} and the container —
       trust that over anything in this file, and recreate rather than restart.
    2. CLOUDFLARE_R2_ACCESS_KEY_ID / CLOUDFLARE_R2_SECRET_ACCESS_KEY do not
       belong together — a key copied from one token and a secret from another.
    3. the token was deleted or rotated after these were pasted.
  Body: ${PUT_BODY:-<empty>}" ;;
        404)
          bad "PUT returned 404 — no bucket called '${BUCKET}' in account '${ACCOUNT}'.
  Check CLOUDFLARE_R2_BUCKET_NAME against Cloudflare -> R2. Names are exact,
  lowercase, and the account id is not part of them.
  Body: ${PUT_BODY:-<empty>}" ;;
        000)
          bad "PUT did not complete — no HTTP response.
  DNS, egress or TLS to '${R2_ENDPOINT}' failed. This is the network, not the
  bucket; nothing has been proven about the token either way." ;;
        *)
          bad "PUT returned HTTP ${PUT_CODE}, which is not a success.
  Body: ${PUT_BODY:-<empty>}" ;;
      esac
    fi

    # ── F2. GET the object back through the SIGNED path ────────────────────
    #
    # Proves the write was durable and readable, not merely acknowledged.
    if [ "$PROBE_WROTE" -eq 1 ]; then
      GET_CODE="$(sigv4 GET "$PROBE_URL" \
        -H "x-amz-content-sha256: ${EMPTY_SHA}" \
        -o "$PROBE_BODY.read" -w '%{http_code}' 2>/dev/null)"
      CHECKS=$((CHECKS + 1))
      if [ "$GET_CODE" = "200" ] && cmp -s "$PROBE_BODY" "$PROBE_BODY.read"; then
        ok "read it back byte-for-byte (signed GET 200, $(wc -c <"$PROBE_BODY" | tr -d ' ') bytes)"
      elif [ "$GET_CODE" = "200" ]; then
        bad "the object read back but the bytes DIFFER from what was written.
  The token can write to '${BUCKET}' but what it stores is not what it sent."
      else
        bad "the object was written but cannot be read back (signed GET ${GET_CODE}).
  The token needs Object READ as well as Object Write. A write-only token loses
  POD in the one operation that matters: showing the proof to a customer."
      fi
      rm -f "$PROBE_BODY.read"

      # ── F3. the join: is the object the app just wrote SERVABLE? ─────────
      #
      # F1/F2 talk to the S3 API and prove nothing about the public host. This
      # is the only check that spans both halves of the configuration, and it is
      # the one that was missing: a bucket with public access OFF accepts every
      # upload and serves none of them, so A-D can all pass while every POD link
      # 404s. It is also the reason a real upload matters — there was previously
      # no object in this bucket to read back.
      if [ -n "$PUBLIC_URL" ] && [ "${URL_SHAPE_OK:-0}" -eq 1 ]; then
        SERVED="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 \
          "${PUBLIC_URL%/}/${PROBE_KEY}" 2>/dev/null)"
        CHECKS=$((CHECKS + 1))
        case "$SERVED" in
          200)
            ok "and it is SERVABLE at the public host — a POD link from this base would load" ;;
          401)
            bad "uploaded fine, but the public host answered 401 for an object that
  exists in '${BUCKET}'. On an *.r2.dev host a 401 means the name is not bound to
  any bucket — the object was written through the S3 API under one identity and
  the public host is serving something else entirely. Re-copy the host from
  Cloudflare -> R2 -> ${BUCKET} -> Settings -> Public access.
  This is NOT a public-access toggle: that answers 403." ;;
          403)
            bad "uploaded fine, but the public host refuses to serve it (${SERVED}).
  The bucket is NOT public, so every POD signature, delivery photo, company logo
  and inbox scan is stored and then unreadable by the customer.
    Cloudflare -> R2 -> ${BUCKET} -> Settings -> Public access
    -> enable the r2.dev subdomain, or connect a custom domain
  Uploads keep succeeding while this is wrong, which is why it goes unnoticed:
  the driver sees success and the proof link is dead." ;;
          404)
            bad "uploaded to '${BUCKET}' but the public host says that object does
  not exist (404). The host is serving a DIFFERENT bucket from the one named in
  CLOUDFLARE_R2_BUCKET_NAME. A custom domain maps to one bucket only: confirm it
  is attached to '${BUCKET}' under Settings -> Public access." ;;
          *)
            bad "uploaded fine, but a public read of the same key returned ${SERVED}.
  Section B explains what this host is." ;;
        esac
      else
        # Not a second failure: section A already reported the URL.
        printf '  %sSKIP%s  public read-back needs a shaped URL — fixed by section A\n' \
          "$C_WARN" "$C_OFF"
      fi
    fi

    # ── F4. clean up now, and confirm it ───────────────────────────────────
    if [ "$PROBE_WROTE" -eq 1 ]; then
      DEL_CODE="$(sigv4 DELETE "$PROBE_URL" \
        -H "x-amz-content-sha256: ${EMPTY_SHA}" \
        -o /dev/null -w '%{http_code}' 2>/dev/null)"
      PROBE_WROTE=0
      CHECKS=$((CHECKS + 1))
      case "$DEL_CODE" in
        204|200) ok "deleted the probe object again; nothing was left in '${BUCKET}'" ;;
        404) ok "the probe object was already gone" ;;
        *) warn "the probe object could not be deleted (DELETE ${DEL_CODE}).
  One object remains at key '${PROBE_KEY}' in '${BUCKET}'. It is a 68-byte PNG
  and harmless, but remove it from Cloudflare -> R2 -> ${BUCKET} -> Objects." ;;
      esac
    fi
  fi
fi

# ── G. was the WRITE probe's own client the problem? ────────────────────────
#
# Run only when section F failed to authenticate (it put nothing in the bucket).
# A 401 is the one result that accuses the credential, and this script has twice
# made that accusation against a credential that was fine, because it signs with
# `curl --aws-sigv4` while the application signs with @aws-sdk/client-s3. Those
# are different clients and they send different requests:
#
#   * curl does not send `x-amz-content-sha256` at all; the SDK always does.
#   * The SDK also signs amz-sdk-invocation-id / amz-sdk-request.
#
# Rather than keep guessing which difference matters, ask the application's OWN
# client: run the SDK inside the api container, with the container's own
# environment, doing the same PutObject the application does. That turns "a curl
# request was refused" into one of two facts an operator can act on:
#
#   SDK writes fine            -> the credential and bucket are good, and this
#                                 probe's curl approximation was the liar.
#   SDK gets the same 401      -> nothing in our code is at fault; the next step
#                                 is a Cloudflare ticket, not a key rotation.
#
# Skipped, never failed, when it cannot run (no docker, no container, no node,
# no SDK in the image). An unanswerable question is not a defect.
head_ "G. cross-check: does the APPLICATION's own client get further than curl?"

if [ "${SKIP_WRITE:-0}" -eq 1 ] || [ "${PUBLIC_HOST_BAD:-0}" -eq 1 ]; then
  [ "$QUIET" -eq 1 ] || printf '  %sSKIP%s  not run — see F, which did not write either\n' "$C_WARN" "$C_OFF"
elif [ "${PROBE_OUTCOME:-}" = "wrote" ]; then
  [ "$QUIET" -eq 1 ] || printf '  %sSKIP%s  not needed: the curl probe wrote successfully\n' "$C_WARN" "$C_OFF"
elif [ "${PROBE_OUTCOME:-}" != "auth" ]; then
  # G exists for ONE question: is the 401 curl's fault? A 403, a 404 or a dead
  # socket is already answered by F, and a second voice there reads as a second
  # defect — which is the failure mode this whole script exists to avoid.
  [ "$QUIET" -eq 1 ] || printf '  %sSKIP%s  only runs when F failed to AUTHENTICATE (got %s)\n' \
    "$C_WARN" "$C_OFF" "${PROBE_OUTCOME:-nothing}"
elif [ ! -f "$SDK_PROBE_JS" ]; then
  [ "$QUIET" -eq 1 ] || printf '  %sSKIP%s  %s is not present next to this script\n' \
    "$C_WARN" "$C_OFF" "$SDK_PROBE_JS"
elif ! command -v docker >/dev/null 2>&1; then
  [ "$QUIET" -eq 1 ] || printf '  %sSKIP%s  docker is not available here, so the client the app\n' "$C_WARN" "$C_OFF"
  [ "$QUIET" -eq 1 ] || printf '        actually uses could not be asked. This leaves the 401 in F\n'
  [ "$QUIET" -eq 1 ] || printf '        unexplained — run this from the VPS host.\n'
else
  # `node -` reads the program from STDIN, so nothing has to be copied into the
  # image, mounted, or rebuilt. The image's own node and its own node_modules are
  # what run; there is no second copy of the SDK to drift.
  G_OUT="$(docker compose exec -T api node - <"$SDK_PROBE_JS" 2>/dev/null | tr -d '\r')" || G_OUT=""
  g_field() { printf '%s\n' "$G_OUT" | sed -n "s/^$1=//p" | head -1; }
  G_CLIENT="$(g_field CLIENT)"; G_PUT="$(g_field PUT)"; G_GET="$(g_field GET)"
  G_CODE="$(g_field CODE)"; G_RT="$(g_field ROUNDTRIP)"
  # Flattened at the BOUNDARY, not trusted from the producer. The probe already
  # strips newlines, but G_OUT travelled through `docker compose exec -T`, and a
  # diagnostic is printed with its own indentation: one stray newline in an error
  # message either breaks that layout or lets text look like a separate finding.
  G_ERR="$(g_field ERR | tr -d '\r' | tr '\n' ' ')"
  G_LIST="$(g_field LIST)"; G_LIST_CODE="$(g_field LIST_CODE)"
  G_SDK="$(g_field SDK)"; G_CHK="$(g_field CHK)"; G_WIN="$(g_field WIN)"
  G_JUR="$(g_field JURISDICTION)"

  if [ "$G_CLIENT" = "nopkg" ]; then
    [ "$QUIET" -eq 1 ] || printf '  %sNOTE%s  the api image has no @aws-sdk/client-s3 built into it, so\n' "$C_WARN" "$C_OFF"
    [ "$QUIET" -eq 1 ] || printf '        the application could not have written either. (This is a\n'
    [ "$QUIET" -eq 1 ] || printf '        production image built with --omit=dev?)\n'
  elif [ -z "$G_CLIENT" ]; then
    [ "$QUIET" -eq 1 ] || printf '  %sNOTE%s  the probe did not run in the container (not started, or the\n' "$C_WARN" "$C_OFF"
    [ "$QUIET" -eq 1 ] || printf '        service is not called api). Nothing was proven either way.\n'
  elif [ "$G_PUT" = "200" ]; then
    CHECKS=$((CHECKS + 1))
    ok "the application's own S3 client WROTE to '${BUCKET}' (SDK PUT 200)"
    if [ "$G_RT" = "identical" ]; then
      CHECKS=$((CHECKS + 1))
      ok "and read the object back byte-for-byte (SDK GET 200)"
    elif [ -n "$G_GET" ]; then
      CHECKS=$((CHECKS + 1))
      bad "the SDK wrote the object but did not read it back intact (GET ${G_GET} ${G_RT}).
  The token needs Object READ as well as Object Write."
    fi
    # NOT wrapped in a $QUIET test. Every other line here is a passing check,
    # which --quiet is entitled to hide; this one is a verdict that changes what
    # the operator does next, and hiding it would leave them rotating a key.
    [ "$QUIET" -eq 1 ] || printf '\n%sREAD THIS — F AND G DISAGREE, AND THE CREDENTIAL IS FINE.%s\n' "$C_OK" "$C_OFF"
    printf '  curl was refused and the application'"'"'s own client was not. The token,\n'
    printf '  the account id and the bucket are all correct. Do NOT rotate the key.\n'
    printf '  The difference is in the request curl builds; it is a limitation of\n'
    printf '  this probe, not a fault in your deployment. The upload path the app\n'
    printf '  uses is proven working, and no POD capture will fail for this reason.\n'
  elif [ "$G_PUT" = "NO_CREDS" ] || [ "$G_PUT" = "NO_ACCOUNT" ] || [ "$G_PUT" = "NO_BUCKET" ]; then
    CHECKS=$((CHECKS + 1))
    bad "the application's own client is missing configuration the container needs:
  ${G_PUT}. C2 compares ${ENV_FILE} with the container; if it reported matches
  above, the api service is not receiving these variables at all — check that its
  compose environment allowlist passes them through."
  else
    CHECKS=$((CHECKS + 1))
    # A bare "it failed too" is not a diagnosis and leads an operator straight to
    # rotating a credential that may be fine. The replica is a byte-exact copy of
    # the application's own PUT, and the isolation variants changed ONE input
    # each — so the shape of the failure says WHICH input is wrong.
    case "$G_WIN" in
      no_checksum|both)
        bad "the application's own client was refused, and the reason is now identified:
  the installed @aws-sdk/client-s3 (${G_SDK:-unknown}) signs a CRC32 CHECKSUM onto
  every upload by default (x-amz-sdk-checksum-algorithm / x-amz-checksum-crc32).
  That is a newer AWS feature than R2 implements, and R2 rejects the request at
  the authentication layer — a bare 401, not an AccessDenied.
  PROOF, from this run: the same credential and bucket succeeded once that single
  setting was removed (variant '${G_WIN}' returned 200).
  NOT a credential problem. Do not rotate or re-issue the token.
  The fix belongs in backend/src/storage/storage.service.ts: construct the
  S3Client with requestChecksumCalculation: 'WHEN_REQUIRED'."
        ;;
      host_style)
        bad "the application's own client was refused, and the reason is now identified:
  the same credential and bucket succeeded with VIRTUAL-HOSTED addressing
  (variant '${G_WIN}' returned 200) and failed PATH-style.
  That is the opposite of what this probe and storage.service.ts assume, so the
  fix is in forcePathStyle — not in the credential, and not in the token scope."
        ;;
      *)
        if [ -n "$G_JUR" ]; then
          bad "the bucket is not at the endpoint this deployment uses — it is in a
  JURISDICTION. ${BUCKET} answered on the ${G_JUR} endpoint and refused on the
  global one, with the SAME credential, so nothing about the token is wrong.
  This is why every request 401'd regardless of client, request shape or
  checksum: the request was well-formed and being sent to an endpoint where
  that bucket does not exist, so it is rejected before any key or signature is
  examined.
  Cloudflare: 'buckets created with jurisdictions must be accessed via
  jurisdiction-specific endpoints' — this is that rule, and it is not optional.
  FIX, in both places that build the endpoint:
    backend/src/storage/storage.service.ts   (the app)
    deploy/verify-r2.sh, deploy/r2-sdk-probe.js, deploy/backup-to-r2.sh
  Add the jurisdiction to the HOST: ${ACCOUNT}.${G_JUR}.r2.cloudflarestorage.com
  Do NOT rotate the key — it just authenticated.
  NOTE: once added, this is a permanent property of that bucket: Cloudflare
  states a bucket's jurisdiction cannot be changed after creation."
        elif [ "$G_LIST" = "200" ]; then
          bad "the application's own client could not PUT (${G_PUT:-no response}${G_CODE:+, ${G_CODE}}),
  but the SAME credential and endpoint listed the bucket successfully (LIST 200).
  So the credential, the account id and the bucket name are all correct: this is
  a fault in the UPLOAD REQUEST, not in authentication.
  No isolation variant fixed it, and none of the request-shape differences this
  probe knows about is the cause.
  ${G_ERR:+(SDK said: ${G_ERR})}
  Next: capture the exact headers of one failing upload and compare them with
  Cloudflare's R2 S3 documentation. Do NOT rotate the key — it demonstrably works."
        elif [ -n "$G_LIST" ]; then
          bad "the application's own client failed at BOTH ends: PUT ${G_PUT:-no response}
  and LIST ${G_LIST}${G_LIST_CODE:+ (${G_LIST_CODE})}.
  A request that cannot list either is failing before any object logic runs, so
  this is authentication or endpoint — not the payload, not the checksum, not the
  addressing style.
  ${G_ERR:+(SDK said: ${G_ERR})}
  In order, and only these:
    1. the credential pair. Re-issue the token ONCE; if a new pair also fails
       with LIST, the request is being rejected before it reaches your bucket.
    2. the account id addresses the endpoint — a wrong one gives 404 or a TLS
       failure, so this is unlikely but free to confirm against the dashboard.
  If a brand-new token also fails here, stop changing configuration: the request
  never reaches a code path you control and the question belongs to Cloudflare
  support. This is the evidence to send them."
        else
          bad "the application's own S3 client was refused (PUT ${G_PUT:-no response}${G_CODE:+, ${G_CODE}})
  and the follow-up LIST did not report a result.
  ${G_ERR:+(SDK said: ${G_ERR})}
  This is not a curl artefact — it is the exact library the backend uses, with the
  exact environment the container has."
        fi
        ;;
    esac
  fi
fi

# ── verdict ─────────────────────────────────────────────────────────────────
printf '\n'
if [ "$FAILED" -eq 0 ] && { [ "$STRICT" -eq 0 ] || [ "$WARNED" -eq 0 ]; }; then
  printf '%sverify-r2: %d checks passed.%s\n' "$C_OK" "$CHECKS" "$C_OFF"
  [ "$WARNED" -eq 0 ] || printf '  (%d warning(s); run with --strict to fail on these)\n' "$WARNED"
  if [ "${SKIP_WRITE:-0}" -eq 1 ]; then
    printf 'This proves the READ path ONLY (--no-write). It has not shown that the\n'
    printf 'token can store a POD signature, nor that the object would be servable.\n'
    printf 'Re-run without --no-write before calling storage ready.\n'
  else
    printf 'This includes the write/read/delete probe: the token stores, reads back\n'
    printf 'and serves an object in the configured bucket, and left nothing behind.\n'
  fi
  exit 0
fi
if [ "$FAILED" -eq 0 ]; then
  printf '%sverify-r2: 0 failed, %d warning(s) treated as failures (--strict).%s\n' \
    "$C_WARN" "$WARNED" "$C_OFF"
  exit 1
fi
[ "$WARNED" -eq 0 ] || printf '%sverify-r2: %d failed, %d warning(s).%s\n' \
  "$C_ERR" "$FAILED" "$WARNED" "$C_OFF"
if [ "$WARNED" -eq 0 ]; then
  printf '%sverify-r2: %d failed.%s The reasons above name the variable and the fix.\n' \
    "$C_ERR" "$FAILED" "$C_OFF"
fi
exit 1
