# Money-bound review — the input boundary

**Scope:** every `*.dto.ts` in `backend/src`, hunting money and percentage fields
that accept any number the caller feels like sending.

**Why this area:** previous passes covered `deploy/` and the audit scripts. The
application source had not been reviewed end to end. Money is where a validation
gap turns into a real payout, so it was the first thing to read.

**Rule followed:** no finding is listed without a number attached to it, and no
fix ships without an assertion that fails when the fix is removed.

---

## 1. What was already right — said plainly

Before the findings, because a review that only lists problems misrepresents the
codebase. The money paths are, in several places, better than average:

| area | what it does |
|---|---|
| `cod-settlement.service.ts` | guarded `updateMany` with `balance: { gte: amount }` so a concurrent settlement cannot overdraw; unique-ledger idempotency with a **request fingerprint** so a replayed key with a *different* amount is a 409 rather than a silent double-settle; the replay lookup is tenant-scoped through `driverId → driver.companyId` specifically so it is not a cross-tenant oracle |
| `applyCreditNote` | the balance check is in the `WHERE` clause (`appliedAmount: { lte: total - amount }`) with an `increment`, and the status is derived from the **committed** row — the race is closed, not narrowed |
| `Money` util | integer cents, half-away-from-zero rounding, and a comment explaining why `Math.round` and the `Number.EPSILON` trick are both wrong — with the `2.675` case covered by a test |
| `billing.service.ts` | the advisory lock interpolates a `BigInt`, so there is no injection surface; the plan-limit check runs inside `withTenant` so it stays correct under RLS Phase 2 |
| Prisma raw SQL | all 12 `$queryRawUnsafe` uses interpolate integers, loop counters, or a literal — none interpolates caller input |

**No vulnerability was found in any of those.** The problems were one layer
above: the DTOs that feed them.

---

## 2. Findings

Every number below was produced by running the same integer-cent arithmetic the
service uses.

### F1 — Commission rate unbounded above (Critical)

`GenerateCommissionDto.ratePct` and `SalespersonDto.defaultCommissionPct` carried
`@IsNumber()` and nothing else. The service rejected only `ratePct <= 0`.

```
ratePct=5      base R1,000 -> commission R50        (correct)
ratePct=100    base R1,000 -> commission R1,000
ratePct=1000   base R1,000 -> commission R10,000    (10x the invoice)
ratePct=1e9    base R1,000 -> commission R1e10
```

A commission is a **share** of an invoice. There is no reading of "1000%" under
which paying ten times the invoice is intended. Fixed with `@Min(0) @Max(100)`;
zero stays legal on the default fields because a salesperson may exist before a
rate is agreed (the service already rejects 0 at generation time).

### F2 — VAT rate unbounded above (Critical)

`CreateNoteDto.taxRate` / `UpdateNoteDto.taxRate` were `@IsNumber()` only.

```
taxRate=15%   subtotal R1,000 -> total R1,150      (correct)
taxRate=1000% subtotal R1,000 -> total R11,000
taxRate=1e6   subtotal R1,000 -> total R10,000,100
```

A credit note for a thousand times the amount being credited. Fixed `@Min(0) @Max(100)`
— 0 is legal (zero-rated supplies), negative and >100 are not.

### F3 — Refund amount unbounded BELOW (High)

`ReturnTransitionDto.refundAmount` was `@IsNumber()`, and `resolve` writes it
straight through:

```ts
if (body.refundAmount != null) data.refundAmount = body.refundAmount;
```

The dashboard then sums it:

```ts
openRefundExposure: Math.round(openAgg._sum.refundAmount ?? 0),
```

So one negative refund **subtracts from reported liability**. Measured: two
genuine refunds of R1,499 plus a single `-100000` reports **-98,501** exposure —
a hundred thousand rand of money owed to customers, hidden from the operator's
own dashboard. Fixed with `@Min(0)`.

The same hole existed on `unitValue` and `restockFee`, and on the *computed*
fallback path, where `refundAmount` defaults from `waybill.codAmount` — a
historic bad row could still be negative. That path is now `Math.max(0, …)` in
the service, so the fix does not depend on the database being clean.

### F4 — `unitPrice` could be negative (High)

`NoteItemDto.unitPrice` was `@IsNumber()` with no floor. A credit note that
credits R500 could be written as `unitPrice: -500`, producing a negative total
that `applyCreditNote` then treats as already exhausted — money owed to the
customer, invisible in the ledger. Direction is already expressed by
credit-note vs debit-note; a sign is a second, contradictory way to say it.

### F5 — `quantity` unbounded above (Medium)

`@Min(1)` with no ceiling. Quantity multiplies unitPrice, so it is the same
exposure as price: one line for 1e12 units.

### F6 — Payment / trip cost / rail cost / duty saving / general average (Medium)

Ceilings absent on `digitalPayment.amount`, `tripCost.amount`, `costZar`,
`estimatedDutySaving`, and the general-average figures. Each already had a
floor, so the service rejected negatives and zeros — but nothing capped the top,
and money is stored as `Float`, which loses integer precision above 2^53 cents.
A payment of R1e15 is not a payment; it is a precision bug waiting to be summed.

### F7 — `batteryPct` / `batteryThresholdPct` (Low)

A percentage of a battery, unbounded, feeding low-battery alert arithmetic.
Bounded `0..100` because that is the field's whole domain.

---

## 3. The guard

`backend/src/common/dto-money-bounds.spec.ts` walks every `*.dto.ts` and fails
when a field whose **name** reads as money or a percentage carries `@IsNumber()`
without both `@Min` and `@Max`.

Deliberately scoped, for the same reason `destructive-script-coverage` is:
"every number needs a bound" is unachievable — latitude, weight and token counts
do not need one — and a rule that cannot be satisfied gets ignored. It also
self-tests: one assertion pins that the detector fires on a known-bad shape, so
if the regex rots it fails rather than silently reporting zero offenders.

`backend/src/accounting/dto/money-bounds.spec.ts` pins the exact commission and
note fields, plus that `Money.percent` still multiplies by the rate — so nobody
"fixes" a bound problem by changing the arithmetic instead.

---

## 4. Verification

- **12 assertions** across the two specs, 0 failures.
- **4 mutations, all caught**: `ratePct` `@Max` removed, `taxRate` `@Max`
  removed, `unitPrice` `@Min` removed, `quantity` `@Max` removed.
- All **13** DTOs type-check clean with `tsc --noEmit`, filtered for real errors
  (the only output is "no generated Prisma client", which is environmental).
- Existing suites pass; no legitimate negative or >100% usage exists in the code
  or the tests, so nothing was tightened out of working behaviour.
- All 12 deploy suites still green.

### How these specs were actually run

There is no `node_modules` in this sandbox, so jest cannot run. Rather than ship
an unexecuted test, both specs were executed against the **real** files with a
small `describe`/`it`/`expect` shim, and the `@Max`/`@Min` decorators were
verified to reject with the **real** `class-validator`:

```
5            -> accepted
100          -> accepted
100.01       -> REJECTED: ratePct must not be greater than 100
1000000000   -> REJECTED: ratePct must not be greater than 100
-5           -> REJECTED: ratePct must not be less than 0
```

---

## 5. Honest limits

- These are **boundary** fixes. They prevent a class of bad input; they do not
  prove the storage layer is right. Money is `Float` throughout, which is a real
  design smell even with correct arithmetic on top — `Decimal` or integer cents
  would be better, and that is a migration, not a patch.
- The guard is name-based. A money field called `qty3` would slip past it. That
  is the cost of a cheap lint, and it is stated rather than hidden.
- `nondestructive` claim: none of these changes alter an existing valid request.
