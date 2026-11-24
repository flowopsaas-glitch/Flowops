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
# WHAT IT WILL NOT DO
# -------------------
# No writes, no uploads, no deletes. It cannot prove the token has write access
# — `backup-to-r2.sh --check` already does a write/read/delete probe and is the
# right tool for that. This script only reads, so it is safe to run against
# production at any time, including while a delivery is in progress.
#
# USAGE
#   ./deploy/verify-r2.sh            # uses ./.env
#   ./deploy/verify-r2.sh --env /path/to/.env
#   ./deploy/verify-r2.sh --quiet    # failures only
#   ./deploy/verify-r2.sh --strict   # treat warnings as failures (use in CI)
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
        bad "HTTP 403. The host resolves but the bucket is not public — or the object does not
  exist and this bucket hides that behind a denial.
  R2 -> ${BUCKET:-<bucket>} -> Settings -> Public access -> enable a custom domain
  or the r2.dev subdomain. Public access is OFF by default." ;;
      401)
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
        bad "HTTP 200 for a key that must not exist. The host is answering for everything —
  probably an HTML error page or a proxy in front of the bucket, not R2 itself.
  A file link built from this base would 'load' garbage." ;;
      *)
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

# ── verdict ─────────────────────────────────────────────────────────────────
printf '\n'
if [ "$FAILED" -eq 0 ] && { [ "$STRICT" -eq 0 ] || [ "$WARNED" -eq 0 ]; }; then
  printf '%sverify-r2: %d checks passed.%s\n' "$C_OK" "$CHECKS" "$C_OFF"
  [ "$WARNED" -eq 0 ] || printf '  (%d warning(s); run with --strict to fail on these)\n' "$WARNED"
  printf 'This proves the READ path. It cannot prove the token may WRITE —\n'
  printf 'run ./deploy/backup-to-r2.sh --check for the write/read/delete probe.\n'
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
