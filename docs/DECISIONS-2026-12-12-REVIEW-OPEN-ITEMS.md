# Decisions: open review items (2026-12-12)

Status: decided on research, implemented where noted. Each decision names the research it rests on and what is still open.

## 1. Revoke retry: exclude from automatic retry, or add an operation key?

**Decision: exclude revoke from automatic retry. Do not add an operation key now.** Implemented in `6e188451`.

Why:
- The harm we fix is a silent replay. The transport retried a POST after a 503, and each replay rotated the return link again, which invalidated the replacement that had just been emailed.
- An operation key (Stripe's `Idempotency-Key`) matters when the client retries without a person in the loop. Stripe's guidance is to reuse one key with the same parameters for those automatic retries, and to mint a new key for a new attempt. Revoke has no automatic retry now. A staff member who presses it again starts a new attempt and sees the new link in the response.
- An operation key would add a server-side store (24-hour replay cache) and change the API contract for every POST that wants it. That cost is not justified for a manual, staff-only action.

Research: [Stripe, Idempotent requests](https://docs.stripe.com/api/idempotent_requests) (keys replay the first saved response for 24 hours; use one key per attempt); [Stripe, Advanced error handling](https://docs.stripe.com/error-low-level) (retry with the same key only when the outcome is unknown and in the same automatic loop).

Still open: after a failed revoke, the control should re-read availability instead of leaving the staff member to guess. Tracked as a follow-up in the return-link UI.

## 2. #19 send half: should live-link SMS or WhatsApp be sent, or keep the 400?

**Decision: keep the 400 for `sendSms` and `sendWhatsApp`.** Nothing in the repo sends a live-tracking link by any channel. `generateLink` returns the URL with `sent:false` and does no send, so enabling the flags would only mean adding a provider.

Why not build SMS now:
- No SMS provider is configured in the repo.
- WhatsApp business-initiated messages need an approved utility template and recipient opt-in. The return link already waits on that gate.
- South Africa: POPIA section 69 requires consent for direct marketing by SMS or email, unless the recipient is a customer whose details came from a sale. A delivery notification is not marketing, so it is likely outside section 69. That classification needs a legal sign-off before any SMS goes out, and it must not be assumed.

Research: [POPIA s69](https://popia.co.za/section-69-direct-marketing-by-means-of-unsolicited-electronic-communications/) (consent or customer exception for electronic direct marketing; each message must give sender identity and a way to opt out); [Polity, Information Regulator guidance note, Dec 2024](https://www.polity.org.za/article/new-guidance-issued-on-direct-marketing-in-south-africa-2024-12-10); Onfleet sends live tracking links by SMS as a standard notification ([Onfleet](https://onfleet.com/visibility-and-tracking)), with carrier spam filtering a known issue ([TechRadar review](https://www.techradar.com/reviews/onfleet)).

Path to build later, in order: (a) legal sign-off on the notification class; (b) a provider with delivery receipts; (c) an opt-out keyword and a stored consent record; (d) WhatsApp only after the utility template is approved. Until then, the staff copy-the-URL path stays. The customer instruction for the return link must not point at a channel that does not send.

## 3. Paystack `verifyPayment` (#46, threads 124–126): state machine

**Decision: a plan charge is settled only by the activation path.** Implemented in `6a2e2950`.

The bug: the invoice verify route marked any successful charge `SUCCESS`. For a plan charge that skipped activation. Every later path then saw `SUCCESS` and did nothing: the webhook returns early on `SUCCESS`, and the plan callback's conditional claim matches no row. The plan was never applied.

### State machine (Payment)

| From | To | Only by | Invariant |
|---|---|---|---|
| PENDING | SUCCESS | `settle` (webhook, invoice verify, plan callback) after amount and currency match | Plan charge: the company activation commits in the same transaction |
| PENDING | FAILED | plan callback with a non-success status | Never downgrades SUCCESS |
| SUCCESS | — | nothing | Terminal |

Idempotency: every transition is a conditional `updateMany` (`status != SUCCESS`). A repeat call moves no row and activates nothing. `paidAt` is written only by the write that moved the row.

Invoice side: `PAID` only by settlement, never over `CANCELLED`, and `paidAt` is not rewritten on an already `PAID` invoice.

### Known gap, not auto-repaired

Payments marked `SUCCESS` by the old invoice route before `6a2e2950` may have no plan applied. They are not repaired automatically. Replaying an old payment could move a company that has since changed plan. Operators should list them with Paystack's verify endpoint, compare each plan charge with `company.plan`, and fix them by hand.

### Not built: `activatedAt` on Payment

A nullable `activatedAt` column would make "paid but not applied" visible in SQL, and it would let the repair above be a query, not a judgement. It is a schema change to billing, so it needs an explicit go-ahead first. Recommendation: add it.

Research: [Paystack, verify and webhook guidance via Hookdeck](https://hookdeck.com/webhooks/paystack/guide-duplicates-retries-timeouts) (verify the amount before giving value; dedupe on the reference; acknowledge webhooks fast and do the work after); [Paystack callback vs webhook](https://elvisonunwa.com/no-code-tools/paystack-callback-vs-webhook-payment-verification) (a callback URL does not prove payment; fulfilment must be idempotent because callback, verify and webhook can all see the same transaction).

Open for later: the 300-second timestamp check on webhooks (Paystack's signature covers the body only, so a replay still verifies). Tracked as a follow-up; the webhook is currently protected by the source-address allowlist and the signature.

## 4. P0-01 secret: rotation

See `docs/P0-01-SSH-KEY-ROTATION-RUNBOOK.md`. Rotation is the decision; history rewrite is not authorised.
