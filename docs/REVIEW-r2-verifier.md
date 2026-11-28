# Code review — R2 POD storage, `deploy/verify-r2.*` + `deploy/r2-sdk-probe.js`

**Scope:** PRs #657 → #661 (and the fix in this one) — every change made to the
storage verification path while chasing the live 401.
**Reviewer stance:** treat every claim in the diff as unproven until a test or a
measurement supports it. Findings are ranked by consequence.
**Status legend:** ✅ fixed in this series · ⚠️ open, action recommended · ℹ️ accepted risk.

---

## 1. What the review found

| # | Severity | Finding | Status |
|---|---|---|---|
| 1 | **Critical** | The verifier accused a valid credential | ✅ |
| 2 | **Critical** | The probe tested a request the app never sends | ✅ |
| 3 | **High** | A 401 was upgraded from observation to diagnosis | ✅ |
| 4 | **High** | `PROBE_WROTE` cleared before it was read — dead branch | ✅ |
| 5 | **High** | The verdict that matters was hidden by `--quiet` | ✅ |
| 6 | **High** | Probe could hang forever (no timeout, 3 retries) | ✅ |
| 7 | **High** | Probe left objects behind on Ctrl-C | ✅ |
| 8 | **Medium** | Two gates masked each other; neither was tested | ✅ |
| 9 | **Medium** | `got.Body` unguarded — TypeError instead of a result | ✅ |
| 10 | **Medium** | `G_ERR` printed verbatim could break the layout | ✅ |
| 11 | **Medium** | File header documented variants that don't exist | ✅ |
| 12 | **Medium** | Two of my own tests proved nothing | ✅ |
| 13 | **Low** | `CHK` sampled off the live client, not the replica | ✅ |
| 14 | ⚠️ | `usage: --no-write` skips the only join between credential and bucket | ⚠️ |
| 15 | **High** | Account ID was never validated beyond "is set" | ✅ |
| 16 | ℹ️ | `backup-to-r2.sh` builds the global endpoint too | ℹ️ |

---

## 2. The critical findings

### 2.1 The verifier accused a valid credential — twice

The single worst failure mode for a verifier is not missing a defect; it is
**inventing one**. This script did that twice:

1. #657: a missing `x-amz-content-sha256` produced a bare 401, reported as
   *"the token cannot write to this bucket"*.
2. #658/#659: after the header was added it **still** 401'd, and the text
   asserted *"this is about the CREDENTIAL, not about which bucket"*.

Both sentences sent the operator toward rotating a working key. Fixed by
replacing assertion with measurement (section G) and by retracting the claim.

**Lesson encoded in the code:** a diagnostic may report what it *observed*
(`401`, `<Code>Unauthorized`) and may list causes, but it may not assert a cause
it cannot test.

### 2.2 The probe tested a request the application never sends

`curl --aws-sigv4` is not the client `storage.service.ts` uses. Measured
differences, against the pinned `@aws-sdk/client-s3@3.1067.0`:

| header | curl | app SDK (default) |
|---|---|---|
| `x-amz-content-sha256` | **absent** | present, signed |
| `x-amz-sdk-checksum-algorithm: CRC32` | absent | **present, signed** |
| `x-amz-checksum-crc32` | absent | **present, signed** |
| `amz-sdk-invocation-id` / `amz-sdk-request` | absent | present, signed |

Any of these can make R2 refuse a request that is otherwise correct. Section F's
verdict was therefore about a request the deployment never makes. Section G now
runs the real client, and its **replica** is pinned by test against the service's
own three properties (`region`, `endpoint`, `forcePathStyle`).

### 2.3 A 401 was upgraded from observation to diagnosis

Old text: *"A 403 with `<Code>AccessDenied</Code>` is the scope problem; a 401
is not."* This is false in practice — active, well-formed, correctly-scoped
tokens are reported answering 401 to SDK clients, and the thread describing
exactly this deployment was closed unanswered. The text now says what was
observed and defers.

---

## 3. Findings in the test suite itself

**Two tests proved nothing** — the most important finding of the review, because
a green suite is what licensed every change above.

1. `assert_not_contains "$OUT" "rotate"` — the string `rotate` also appears
   legitimately in section F's text (`"the token was deleted or rotated"`), so
   the assertion was matching unrelated output.
2. `grep -q "process.on(sig"` — this is a **presence** check. A mutation that
   replaced `process.on(sig, …)` with `void (0)` **kept the string** and the test
   still passed. Replaced with a check for both the signal list *and* the cleanup
   call, plus `node --check` so a broken probe fails loudly.

**Two gates masked each other.** G is suppressed when section B failed *and* when
the PUT was not an auth failure. Removing either gate alone left the suite green.
Added a case with B green and PUT 403 so the outcome gate is reached on its own,
and asserted each gate's *own* wording.

**A mutation escaped because the guard was one-sided.** Removing the probe's
`JURISDICTION` output line was not caught, because the new tests only covered the
shell half. Both halves are now pinned.

**Honest limits of this suite.** It drives the shell with a stub `curl` and a
stub `docker`; it does not run the probe against real R2. Behaviours verified by
hand instead, and recorded here so nobody assumes coverage that does not exist:

- probe against a local S3 stand-in: `PUT=200 → GET=200 → ROUNDTRIP=identical → DEL=204`
- probe against a 401 stand-in: `PUT=401 / CODE=Unauthorized`
- probe against a stand-in that answers on one jurisdiction endpoint only:
  `J_eu=200 → JURISDICTION=eu`
- blackholed endpoint: bounded, previously 76 s now 25 s
- signature correctness: curl's SigV4 recomputed independently — exact match

---

## 4. Open findings (⚠️ — recommendation, not defect)

### 4.1 `--no-write` skips the only check that joins credential to bucket

With `--no-write`, sections A–E all pass on a deployment where uploads fail. The
script says so, and does not print the "storage is ready" line. **Accepted** — but
an operator who only ever runs `--no-write` never learns the write path is broken.
*Recommendation:* make `--strict` refuse `--no-write`. Not done here because it
changes CI behaviour and deserves its own PR.

### 4.2 The account ID was never validated — now it is (raised to High, fixed)

`CLOUDFLARE_ACCOUNT_ID` was checked for non-emptiness and compared `.env` vs
container, and nothing more. It is the **one input that decides which endpoint
every request goes to**, and a wrong-but-well-formed value builds a perfectly
valid endpoint where the bucket does not exist. R2 then refuses a correctly
signed request and reports an authentication failure — so the operator goes
looking at the token, which is exactly the mistake this whole series is about.

It can be cross-checked for free: a managed r2.dev host is named
`pub-<account id>.r2.dev`, because that bucket is served from that account. No
request, no secret, no guess. Section C now compares the two and fails loudly on
a mismatch, showing both values.

Both r2.dev spellings exist in the wild (`pub-<32 hex>` and the hyphen-grouped
`pub-8-4-4-4-12`), so both are normalised before comparison — otherwise a real
host would produce a false accusation, which is the defect this review is
supposed to prevent. A custom domain carries no account id, so the check stays
silent there rather than inventing one.

**This is the leading remaining suspect for the live 401:** if the two values
disagree, the deployment has been signing correctly for the wrong endpoint the
whole time, and no token rotation would ever have fixed it.

### 4.3 `backup-to-r2.sh` builds the global endpoint too

`deploy/backup-to-r2.sh:154` constructs `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`
with no jurisdiction. If the assets bucket turns out to be jurisdictional, the
**backups** are broken for the same reason and nothing tests it. ℹ️ Tracked, not
changed here: it is a separate credential and a separate bucket, and changing it
on a hypothesis would be exactly the guess this review is about.

---

## 5. What is now true, and how we know

| claim | evidence |
|---|---|
| curl's signature is mathematically correct | independent recomputation, exact match |
| the app's real request differs from curl's | header capture, 3 SDK versions |
| the replica matches the service | pinned in `verify-r2.test.sh` (3 properties + no overrides) |
| a 401 is not proof of a bad credential | text retracted; G measures instead |
| jurisdiction buckets answer only on their endpoint | Cloudflare data-location docs; probe added |
| the probe cannot hang | bounded; 76 s → 25 s measured |
| the probe cleans up | recorded keys + SIGINT/SIGTERM handler |
| the account id agrees with the account the host belongs to | section C cross-check; 4 mutations, all caught |
| the suite actually tests the guards | 8 mutations across the series, all caught after two were fixed |

**Assertions: 189 at the start of this series → 270.**

---

## 6. Residual risk, stated plainly

The 401 is **not yet explained by evidence from the deployment itself**. Section G
now produces the evidence that will explain it, on the next run. If G reports a
jurisdiction, the fix is a hostname in two files. If G reports a checksum win, it
is one option in `storage.service.ts`. If G reports `LIST 200 / PUT 401`, the
credential is proven good and the fault is in the upload request — at which point
the next step is capturing one failing request's headers, not another script.

This review deliberately stops short of claiming which of those it is.

---

## 7. Review of the cross-check itself

The account cross-check was reviewed before merge and had three ways to mislead,
all silent, all now fixed:

1. **It could cry wolf.** Hex is case-insensitive and the comparison was not, so
   an id pasted as `8D68…` against a host naming `8d68…` reported a mismatch that
   does not exist. That is worse than no check: acting on it changes a value that
   was already correct.
2. **It could skip itself.** `^[a-z]*://` does not match `HTTPS://`, which is a
   valid URL, so the pattern fell through and the check vanished without output.
3. **It could stay silent.** Any r2.dev host whose account could not be parsed
   produced nothing at all. "We did not check" and "we checked and it passed" must
   never look the same, so this now prints a `NOTE` saying the account was **not**
   cross-checked.

Writing the tests for those fixes exposed a worse problem, in the tests:

> **Three of the four new assertions were passing on stale data.** The last
> `write_env` line in each case ended with a trailing backslash, so the following
> `out="$(…)"` was consumed as a seventh argument, written into `.env`, and `$out`
> kept the *previous* case's value.

The tests were green because they were reading the wrong run. That is the same
false-PASS failure mode this whole review is about — reproduced in the tests meant
to catch it. It was found only by instrumenting a failing assertion and noticing
that the captured output described a different fixture, which is worth recording
as a technique: **when a test fails for an unexpected reason, print the input it
actually consumed.** The debug line proved the fixture was not the one written.

Each of the three fixes is mutation-tested (removing the account lowercasing, the
host lowercasing, or the note each fails the suite). Assertions 265 → **270**.
