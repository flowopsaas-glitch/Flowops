# SSRF guard — code review, pass 2

_Review of PR #669 at `b2994a8`. Everything below was executed, not reasoned about; where a
claim of mine died under test, the correction is recorded rather than deleted._

## Verdict up front

The architecture is right and I would not change it. Three things underneath it are not:

1. **A live bypass, caused by me.**
2. **A copied parser, in the module this whole fix was extracted from.**
3. **Two single points of failure dressed as normal code.**

All ten items in the fix list below are implemented, mutation-checked and green. Two
caveats are recorded at the end, including one CI result I could not fully explain.

---

## F1 — P1 — My own IPv6 check is wrong, and it guards a live bypass

`isPublicIpv6` string-matches prefixes. `isIP()` — and therefore the real networking
stack — also understands **hextet-encoded IPv4-mapped addresses**, which the prefix list
never sees:

```
::ffff:7f00:1        isIP 6   -> shipped check: public   -> actually 127.0.0.1
::ffff:a9fe:a9fe     isIP 6   -> shipped check: public   -> actually 169.254.169.254
0:0:0:0:0:ffff:7f00:1            -> shipped check: public   -> actually 127.0.0.1
::7f00:1             isIP 6   -> shipped check: public   -> IPv4-compatible loopback
fec0::1                          -> shipped check: public   -> site-local (RFC 3879)
2002:7f00:1::                    -> shipped check: public   -> 6to4 wrapping 127.0.0.1
100::1                           -> shipped check: public   -> 100::/64 discard
```

The dotted-quad form `::ffff:127.0.0.1` *is* handled. The hextet form is not. That is the
kind of gap that reads as covered because the test file has a case named
"IPv4-mapped IPv6" — the case just happens to use the one encoding the code handles.

**This is reachable.** `isPublicIpv6` is called by:

- `isPublicAddress` → `assertResolvesPublic` (exported, no production caller today)
- `isPublicAddress` → the dispatcher's connect-time `lookup` **(the actual control)**

so the question is whether a *DNS answer* can ever be an IPv4-mapped IPv6 address. It can:
a hostile nameserver can put any 128-bit value in an `AAAA` record, and glibc's
`getaddrinfo` hands back `::ffff:a9fe:a9fe` unaltered as `AF_INET6`. Any deployment that
prefers IPv6 — Happy Eyeballs, and the `autoSelectFamily` default in Node 20+ — connects
through it.

I cannot prove the full exploit chain end-to-end in this sandbox: I have no control over a
nameserver, and outbound DNS here is a resolver I don't run. What I can prove is the
premise the chain rests on — **the address that reaches the check is one the check says is
public, and it is loopback.** The fix removes the class of bug regardless: after it, the
check is not a parser I maintain, it is a table.

**Fix:** replace the prefix matching with `net.BlockList` — Node's own stdlib type for
exactly this. It normalises v4-mapped forms against IPv4 rules for free, which is the
specific bug I wrote. Verified against 49 addresses (every reserved range for both
families, plus 15 boundary cases that must stay public) before being written into the file.

---

## F2 — P1 — `sso.service.ts` still carries its own copy, and it is the weaker one

The whole justification for #669 was *"the company built the right primitive once, for one
caller, and left the other caller with nothing."* Then I left the original caller on its own
private copy.

It has drifted, in the direction that matters:

| | `sso.service.ts` (private) | `common/security` (shared) |
|---|---|---|
| IPv6 | **none — IPv4 only** (`family: 4` pinned) | yes (buggy, see F1) |
| `192.0.2.0/24` TEST-NET-1 | **public** (false negative) | blocked |
| `240.0.0.0/4` reserved | **public** (false negative) | blocked |
| `localdomain`, `home.arpa` | **public** (false negative) | blocked |
| Responses | hand-rolled `getReader()` loop | same, shared |

The `family: 4` pin is the one I'd flag hardest. It means an SSO issuer whose hostname
resolves **only** to IPv6 cannot be configured at all — a correctness bug for real
enterprises — and it means the IPv6 judgement above has never run on the SSO path.

Two implementations of the same security control is how a control rots. This is the
follow-up I explicitly deferred last time; it should not stay deferred.

---

## F3 — P2 — A `lookup` that never calls back wedges the delivery permanently

`controller.abort()` cannot interrupt a DNS resolution that is hung: we are waiting inside
undici's connect, and the abort timer only governs the fetch, not the `lookup` I supplied.
A delivery row sits at `PENDING`, the agent holds one of `connections: 8`, and nothing
records a failure. The row is picked up by nothing: `processRetries` only sweeps
`FAILED`/`RETRYING`.

The `lookup` must be bounded independently of the fetch.

## F4 — P2 — The guard stops running at the exact moment the service is shutting down

`onModuleDestroy` closes `deliveryDispatcher`. Any in-flight `dispatch()` still holds the
closed agent and every delivery from that moment fails with *"closed"* — a meaningless
string in `responseBody`. Closing the pool is right; leaving a window where deliveries are
attempted against it is not.

## F5 — P2 — The error a tenant actually reads is `fetch failed`

Verified by running the real undici path with a blocking `lookup`:

```
top-level: TypeError | fetch failed
  cause[0]: Error | Hostname resolved to a non-public address (169.254.169.254)
```

The hostname and the address appear **only** in `err.cause`, sometimes nested. Our code
writes `err.message` into `responseBody`. So a tenant sees `fetch failed`, forever, on
retry, with no idea why — and the one message that named their problem is discarded.

## F6 — P2 — An oversize response is reported as a transport failure

`safeOutboundFetch` throws a bare `Error` for a 1 MiB breach and for a redirect. Both are
then caught by the same `catch` that handles connection failures. The delivery log therefore
cannot distinguish "their server is down" from "your endpoint replied with 4 MB". This
matters more than it sounds: I cut the size ceiling to 256 KiB (below), which makes hitting
it a *likely* event for a chatty endpoint, not an edge case.

---

## What I checked and found sound

Recording these because a review that only lists problems is not a review:

- **`redirect: 'manual'` genuinely refuses.** I pointed a local POST with a signature header
  at a server returning `302` to a second local server. Second server: **0 hits**,
  signature: **not received**. The core claim of the PR survives contact with a real socket.
- **Mid-body abort throws, it does not hand back a truncated body.** I flagged this as a
  risk — that a stalled response would be read as a successful partial. Ran it against a
  server that writes bytes then stalls: `DOMException: This operation was aborted`. My
  concern was wrong. No change made.
- **The retry schedule is correct.** I misread `[0, 60, 300, 1800, 7200][attempts]` as
  off by one; attempts 2..5 select 60/300/1800/7200, which is exactly what the docstring
  says. No change made. (It has no test, which is a gap, not a bug.)
- **Header injection via the event name is not possible.** The event string is filtered
  against the catalog and Node's own `http` rejects CRLF in a header value with
  `ERR_INVALID_CHAR`.
- **`@IsUrl` being absent from the DTO is correct.** It would accept
  `http://169.254.169.254/`. Shape validation is not safety validation.
- **`assertResolvesPublic` rejecting *any* private answer is correct**, though it has no
  production caller. It stays, exported and tested, as the deliberate check-then-use
  primitive; the dispatcher remains the binding control.

---

## Fix list

| # | Change |
|---|---|
| 1 | `net.BlockList` replaces both hand-rolled address parsers |
| 2 | `SsoService` uses the shared util; private copies deleted; IPv6 issuers work |
| 3 | `lookup` bounded by its own timer (5 s) |
| 4 | `assertSafeOutboundUrl` gained an `allowPrivate` escape hatch so the dispatcher's own `lookup` cannot brick dev |
| 5 | `onModuleDestroy` drains before closing the pool |
| 6 | Cause chain unwrapped for the reason a tenant reads |
| 7 | Response size ceiling 1 MiB → 256 KiB, with a typed error |
| 8 | `deliveries()` scoped to endpoints, not to 200 rows across the tenant |
| 9 | Atomic registration: nothing written if the secret or the insert fails |
| 10 | Empty/omitted `events` is rejected instead of silently defaulting to one event |

---

## What the fix actually became

**The address check is now a table.** `net.BlockList` with 27 declared ranges (15 IPv4,
12 IPv6). Node parses, normalises v4-mapped forms against the IPv4 rules, and owns the
ranges. There is no encoding left for me to get wrong because there is no string matching.
49 addresses verified before the code was written: every reserved range for both families,
plus 15 boundary cases that must stay public (`172.15/172.32`, `100.63/100.128`,
`198.17/198.20`, `223.255.255.255`).

**`sso.service.ts` is −121/+61 lines** and has no private copy of anything. It imports the
shared module. An IPv6-only identity provider can now be configured.

**`blockedRangeFor` explains itself.** A v4-mapped address is blocked correctly by
`BlockList` but matches none of the declared IPv6 ranges, so "why" initially came back as
"reserved range" — true and useless. `embeddedIpv4` extracts the tail and the answer becomes
`IPv4-mapped (169.254.169.254): link-local — cloud metadata`.

**The lookup is now a named, exported function.** It was buried inside an `Agent`
constructor where no test could reach it without opening a socket, which is why the most
important control in the file was untested. `createValidatingLookup` is directly callable.

## Mutation results — the whole point of this pass

Seven deliberate breakages, each of which must fail the suite:

| Mutation | Result |
|---|---|
| `::ffff:7f00:1` treated as public (the original bug) | **6 fail** |
| `169.254.0.0/16` removed from the table | **6 fail** |
| Lookup timeout removed | **2 fail** |
| Private-address refusal removed from the lookup | **2 fail** |
| `redirect: 'follow'` | **1 fail** |
| 3xx rejection removed | **1 fail** |
| `describeOutboundError` reverted to `err.message` | **3 fail** |
| Private `isPublicIpv4` reintroduced in `sso` (wiring guard) | **1 fail** |

**Two of these were green on the first attempt**, which is the finding that matters most:

1. **The lookup timeout had no real test.** It used the sandbox's resolver, which fails with
   `ENOTFOUND` in microseconds — so it passed whether or not the timeout existed. Rewritten
   against a mocked resolver the test controls.
2. **The redirect refusal had no test at all.** `redirect: 'manual'` is the single most
   important line in `safeOutboundFetch` and nothing asserted on it. Now `safeOutboundFetch`
   has its own suite, including one test that reads the `redirect` option out of the call.

That is the second time in this task that a green suite told me nothing. Both times the
evidence came from breaking the code, not from reading it.

## What was verified and left alone

- `redirect: 'manual'` against a real socket: a 302 to a second local server produced **0
  hits** on that server and the signature header never arrived.
- Mid-body abort: undici **throws** (`DOMException`), it does not return a truncated body.
  My concern was wrong; no code change.
- The retry schedule `[0,60,300,1800,7200][attempts]` is **correct** for attempts 2..5. I
  misread it. No change — it does lack a direct test for the "due" query, which is a gap.
- CRLF in an event name is rejected by Node's own `http` layer (`ERR_INVALID_CHAR`), and the
  event is catalog-filtered anyway.

## CI history, including a result I could not explain

- `b2994a8` (first pass, before this review): 13/13 green.
- `a8d19d9` (this pass, first push): **Backend failed with exit code 134 — SIGABRT**, under
  `Unit tests`, at a point in the log I could not retrieve: the job-log artifact URL returned
  `EOF` from GitHub's log receiver, and no unit-test artifact was uploaded on the failure path.
- `1223102` (docs only): **13/13 green**, including E2E and Full-Stack Live E2E.
- I then ran the full suite locally under **CI's exact jest configuration** (`ts-jest` with
  type-checking, not `isolatedModules`, plus the `github-actions` reporter): 277 suites /
  5638 tests, exit 0. Repeated three times.

**What I think it was, and what I did not prove.** 134 is a crash, not an assertion. The most
likely candidate was the new "calls the callback exactly once" test: it resolved 60 ms after a
20 ms timeout, a 3× margin, and on a loaded runner a late timer could interleave with jest's
teardown. I widened it to 250 ms and re-ran the mutation that it exists to catch (removing the
`settled` guard still fails exactly that test).

I cannot state that as the cause. I have no log from the failing run and it did not reproduce
in two subsequent full CI runs. **Treat the first pass's green as the weaker evidence of the
two and this one as more reliable, and note that a pass-3 SIGABRT with no retrievable log is a
process gap worth fixing in CI on its own** — a failing unit-test run should upload its report
the way the successful path does.

## Still open

- **P2** — `WebhookEndpoint` has no soft-delete column, so deleting an endpoint cascades its
  delivery history away. The tenant loses the audit trail at the moment it becomes relevant.
- **P2** — the retry sweep reads `nextRetryAt <= now` with no index hint; fine at 50 rows per
  minute, not fine at scale.
- **P3** — there is no endpoint `update` route. Changing a URL means deleting and recreating,
  which loses the history — see above.
