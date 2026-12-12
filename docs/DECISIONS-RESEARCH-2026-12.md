# Decisions: research and design (PR #683)

Status: research and design only. Nothing in this file is deployed. Items marked **build** are code work to do next, in separate commits, each green in CI before the next is pushed. Items marked **you** need you to act, because they touch keys, servers or production data.

## 1. P0-01: rotate the SSH key

**Scope found in git history (names only, no contents):** the only real private key is `ssh-key-2026-07-01.key`. It is in five commits: `beaab862` (2026-08-01), `460679ea`, `c41d76fe`, `71bf6f98`, `9f5c22b6` (all 2026-09-18). The current tree has none. `9cccb34f` adds a guard test whose fixture is a fake key, not a live one. The tree's `sk_test_` and `sk_live_` strings are placeholders (`..._ME_COPY_FROM_PAYSTACK_DASHBOARD`).

**Why rotation, not history rewrite:** a force-push does not reach forks, cached PR views or copies already pulled. Revoking the key is the only real fix. Rewriting history is optional clean-up after that.

**you — checklist, in order:**
1. Identify which host and account `ssh-key-2026-07-01.key` could log into (its `.pub` is in the repository history). Check `authorized_keys` on each host, and the `deploy` user.
2. Generate a new key pair on your own machine. Do not reuse the old key material.
3. Add the new public key to the hosts. Test a login with the new key.
4. Remove the old public key from `authorized_keys` on every host. Confirm the old key is refused.
5. Review logs from 2026-08-01 to today for logins using that key. Record the result.
6. If the key could reach any secret on a host (`.env` files, database passwords, Paystack keys), rotate those too. Paystack: record the old key's fingerprint (step 8), then revoke and reissue in the dashboard, then update the host `.env`.
7. **Recreate the API container so it reads the new Paystack key.** Compose reads `PAYSTACK_SECRET_KEY` from the host `.env` when it creates the `api` container, so editing `.env` alone changes nothing, and a restart keeps the old environment. Use the same three files as `deploy/vps-deploy.sh`, from the project directory on the host:
   - Check the effective production settings first: `docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml config | grep -E 'CORS_ORIGINS|APP_URL|API_PUBLIC_URL|OTEL_EXPORTER_OTLP_ENDPOINT'`. None of them may show `localhost`, and the OTel endpoint must not be empty.
   - Recreate: `docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml up -d --force-recreate api`.
8. **Verify that the running API has the new key, without typing a key into a command.** Typed keys are saved in shell history. Use a hidden prompt on your own machine:
   - Fingerprint the new key: `printf 'New Paystack key: '; stty -echo; read -r NEW; stty echo; echo; printf '%s' "$NEW" | sha256sum; unset NEW` (on macOS, use `shasum -a 256`). This works in bash and zsh; `read -p` does not prompt in zsh.
   - Fingerprint the key inside the container, on the host, with the same three files: `docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml -f docker-compose.otel.yml exec -T api sh -c 'printf %s "$PAYSTACK_SECRET_KEY" | sha256sum'`.
   - The two hashes must match. Then prove the old key is refused. Before you revoke the old key, record its fingerprint with the same hidden prompt (`printf 'Old Paystack key: '; stty -echo; read -r OLD; stty echo; echo; printf '%s' "$OLD" | sha256sum; unset OLD`; on macOS, use `shasum -a 256`) and keep the hash with the rotation notes. After rotating, run this check. Empty input tests nothing, so the script refuses it:
     `printf 'Old Paystack key: '; stty -echo; read -r OLD; stty echo; echo; if [ -z "$OLD" ]; then echo 'empty input: nothing tested'; else printf '%s' "$OLD" | sha256sum; curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $OLD" https://api.paystack.co/balance; fi; unset OLD`
     A 401 counts only when the printed hash equals the hash recorded before revocation. On macOS, replace `sha256sum` with `shasum -a 256` in the command above. Otherwise the test used the wrong key.
9. Tell me when done. I will then remove the file from the working tree if it is still there, and record the rotation in the evidence matrix.

**Open question:** you wrote "use the same key". I do not know which key that means (the SSH key, the Paystack key, or a deploy key). Please say which, so I do not guess.

## 2. P0-07: Paystack webhook (built)

Done in `f16de33e` (CI green). Source-IP allowlist defaults to Paystack's three published webhook addresses and fails closed. A charge whose amount or currency differs from the payment is never marked paid, on either path (`434306fa`). The webhook logs the mismatch and answers 200. The verify route answers 409. In both cases the payment keeps its current status (SUCCESS, FAILED or PENDING). One exception: a charge whose payment is already SUCCESS is skipped as a duplicate before the amount check, so a mismatched duplicate logs no mismatch error. Remaining items:

- **you:** confirm the live IP list in the Paystack dashboard. Confirm the webhook URL points at the production host.
- **build (later):** the newer `Paystack-Signature` scheme (`t=`, `v1=`, 300-second window). It needs a webhook signing secret, which is a key step. Until you create one, the legacy HMAC still verifies.
- **build (later):** a review queue for amount mismatches. Today the error is logged and the payment keeps its status. A FAILED payment with a mismatch is not in the PENDING list, so the queue must cover every status. A mismatched duplicate on a SUCCESS payment logs nothing today, so the queue must read the charge log directly for that case.

## 3. Staging deploy and production check (you)

Migration `20261207093000` (WMS child-table RLS) must be tested on staging first, then checked read-only on the three WMS tables in production. I have no host or database access, so these are yours. Tell me the results and I will update the matrix.

## 4. Return links: design

**Today.** A waybill's `returnToken` is a random string stored in plain text. `/returns-portal/return/:returnToken` resolves it. Staff issue the link through `POST /dispatch/return-link/:waybillId`. Migration `20261210090000` adds the column and deliberately does not backfill it. Links printed before that date stop working until reissued. Before `9716c570` the return token and the live-tracking token were the same value, and tracking numbers were sent by SMS, so those links could not be kept safely.

**Recommended (the 'better' version):**
- Store only `SHA-256(token)`. A database read then yields no working link. Support engineers cannot replay tokens.
- Use 32 random bytes, base64url. Issuing a new token invalidates the old one for that waybill.
- Expire tokens: 30 days after issue, or 7 days after delivery, whichever is first.
- Single use per return request. Once the return is booked, the token cannot start another.
- Keep the page's `Referrer-Policy: no-referrer` and strip the token from the address bar after the first load.
- Old links: keep the no-backfill decision. Replace the manual reissue with a self-service step: the customer's tracking page offers "Request a return link", which sends a fresh link to the **registered** contact through the one-time-code flow in section 5. No staff action is needed, and no old token is revived.
- Add the missing public page `/returns-portal/return/:token` (CodeRabbit major finding on `59c17219`).

**you:** approve the no-backfill decision with the self-service reissue above.

## 5. Invoice list: one-time code (design)

**Today.** `GET` on the customer portal's invoice list needs only an exact client email. Anyone who knows that address can read invoice numbers, status, subtotal, tax, total and dates (the matrix now says so).

**Recommended design:**
- The request is `POST` with the email. The response is identical whether or not the email is on file: same wording, same status, and the same work done (a code is generated and hashed either way), so timing does not reveal the answer.
- If the email is on file for that tenant, a 6-digit code is sent **to that registered address**, not to the address typed. A reply from the mailbox proves control of it.
- The code is random (CSPRNG), hashed at rest (HMAC with a server key), valid 10 minutes, single use, and bound to one tenant and one email.
- Five wrong guesses kill the code. The failure count is kept against the email, so requesting a new code does not reset it.
- Rate limits: 5 code requests per email per 15 minutes; 20 per IP per hour; the same generic response when the limit is hit.
- On success, a short session (15 minutes) scoped to that tenant and email, sent in a header, never in a URL.
- Send mail through the platform's own notification path. Do **not** send customer codes from a staff mailbox (the Gmail connector in this session must not be used for it).

**Caveat (research):** NIST SP 800-63B-4 says email must not be used for out-of-band authentication. Its exemption covers address validation, not gating financial data. A code emailed to gate invoice access is therefore weaker than the standard requires for authentication. Stronger options, in order: (a) a per-invoice secret link issued by the tenant and sent to the registered contact; (b) a real customer login with a password or passkey. I recommend the code now (it closes the open hole), and (a) or (b) as the next step.

**Build (status, 2026-11-08):** built, with one deliberate change from the plan above.
- **State is in Redis, not a new table.** `OtpService` already keeps hashed codes in Redis with TTL and atomic verification, so the invoice codes follow that pattern. Codes and sessions are short-lived, so they need no migration, and no unreleased migration is added. The "one new table" in the plan is therefore not done. Revisit it only if codes must survive a Redis flush.
- Endpoints: `POST /portal/:companyId/invoice-access/request-code` and `POST /portal/:companyId/invoice-access/verify`. `GET /portal/:companyId/invoices` now requires the `x-invoice-session` header. The `?email=` query no longer opens the list. Nothing in the frontend still sends it.
- Code: HMAC-hashed, CSPRNG, 10 minutes, single use. Sends go to the address on file, through `EmailService`, and never through a staff mailbox.
- Attempts: 5 wrong guesses lock the code for the 15-minute window. The counter is keyed to tenant and email, and a resend does not reset it.
- Resends: a live code is kept. While it is valid, a new request sends nothing and the code still works, so a third party cannot cut off a customer who is about to type it. Each request still counts toward the window limit. A code whose mail fails to send is kept until it expires, decided 2026-11-08. A new request while it is live sends nothing, so a customer whose mail failed waits up to ten minutes for a fresh code. The rate limits can make that wait longer: after five requests in the 15-minute window, the next one is refused until the window ends, even if the code has already expired. Keeping it removes the difference between a registered address and an unknown one, which the release had created. A guess with no live code counts and reads the same as a wrong one, so a reply never shows whether a code was sent.
- Requests: 5 per tenant and email per 15 minutes, and 20 per IP per hour. Over the limit, the response is the same and nothing is sent.
- Enumeration: the response, the database read and the Redis writes are identical whether or not the address is on file. The mail is sent in the background, so latency does not leak the answer.
- Session: 15 minutes, random 256-bit, stored as a SHA-256 hash, bound to one tenant and one email, sent in a header.
- Tests: `src/customer-portal/invoice-access.service.spec.ts` (21), `customer-portal.controller.spec.ts` (11), `CustomerPortal.test.tsx` (8). `test/integration/invoice-access.redis.spec.ts` runs the real Lua against Redis in CI's backend job. It is skipped without `REDIS_HOST`, so it was not run locally.
- Known gap: the in-memory Redis double does not execute the Lua. The integration spec is the only proof that the scripts are right. Until CI shows it green, treat the Lua as unproven.
- Caveat stands: NIST SP 800-63B-4 advises against email for out-of-band authentication. This control is a stopgap. Option (a) is the next step: the per-invoice link already exists (`publicToken`, a `randomUUID()` in the URL, with no expiry). It has the same URL-exposure weakness, so it needs a decision of its own before it can be presented as stronger.
- Still open: whether to add expiry and rotation to `publicToken`, and whether to keep the code flow after (a) lands.

**you:** confirm the code design now, and whether to plan (a) or (b) next.

## 6. Other decisions

- **Warehouse and driver assignment:** built in `03a7e6e0`. Only dispatch, the tenant owner (`COMPANY_ADMIN`) and `ADMIN` may send a parcel out again with a driver. Warehouse and managers are refused. Warehouse can still acknowledge an exception. **you:** confirm that `ADMIN` belongs in the list and that managers should lose this power.
- **QR base path, AI chaos simulation (P0-06), P0-05 "AdminController", offline outbox scope, map freshness thresholds:** still open. Your answer did not cover them.
