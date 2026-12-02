# P1-2 — Server-side request forgery via tenant-supplied webhook URLs

**Date:** 2026-12-02 · **Basis:** current `main` (`e40dcca`), source read, not the audit document.
**Verdict:** confirmed. Unmitigated. Reachable by any authenticated tenant admin.

---

## The finding

`backend/src/webhooks/webhooks.controller.ts:24`

```ts
@Post()
create(@CurrentUser() u: any, @Body() body: { url: string; events?: string[] }) {
  return this.svc.create(u.companyId, body);
}
```

`body` is a **plain TypeScript type, not a DTO class**. The global `ValidationPipe`
uses `whitelist: true` and `transform: true`, but a bare interface has no runtime
metadata, so **nothing is validated** — no `@IsUrl`, no scheme check, no length cap.

The value is persisted verbatim (`webhooks.service.ts:45`) and later handed to
`fetch()` at two delivery sites:

```ts
const res = await fetch(ep.url, { method: 'POST', ... });      // :106  dispatch
res = await fetch(endpoint.url, { method: 'POST', ... });      // :289  retry
```

There is no scheme restriction, no hostname check, and no private-address guard
anywhere on that path. `fetch` also follows redirects by default.

## What an attacker actually gets

A tenant admin creates one webhook and waits for any subscribed event:

| URL registered | Result |
|---|---|
| `http://169.254.169.254/latest/meta-data/iam/security-credentials/` | **Cloud instance credentials.** AWS/GCP/Azure metadata is reachable from the API container. This is the classic SSRF-to-full-compromise chain. |
| `http://127.0.0.1:6379/` | Redis. Unauthenticated commands via a crafted path can reach `CONFIG SET`. |
| `http://postgres:5432/` | Internal service discovery; the compose service name resolves inside the network. |
| `http://10.0.0.5/admin` | Any internal HTTP service, including the API's own admin surface. |
| `http://metadata.google.internal/computeMetadata/v1/` | GCP, if `Metadata-Flavor` were echoed — it is not, but the attempt is free. |

The response body is already persisted to `WebhookDelivery.responseBody`
(truncated to 1000 chars) and shown in the tenant's Integrations page. **The SSRF
is not blind** — the attacker reads the reply through the product UI.

## Why the existing defence does not cover it

The SSO module has a genuinely strong SSRF defence: `assertPublicHostname` plus
`isPublicIpv4` plus, critically, an undici `Agent` with a **custom `lookup`** that
validates the resolved address *at socket-connect time*, and `redirect: 'manual'`.
That closes DNS rebinding, which a check-then-fetch cannot.

It is also **private to `SsoService`**. `webhooks` is a separate module and imports
none of it. The company built the right defence once and did not reuse it.

That is the actual defect: not a missing check, but a security primitive with one
caller.

## Why "just validate the URL" is not enough

Three separate bypasses, each of which defeats a naive fix:

1. **Check-then-fetch is a race.** Resolve the hostname, approve it, then
   `fetch()` — and the attacker's DNS now returns `169.254.169.254`. The check and
   the connection disagree. Only pinning the resolved address at connect time
   closes this.
2. **Redirects.** `fetch` follows up to 20 by default. Register an allowed public
   host, have it 302 to `http://169.254.169.254/`, and a validated URL becomes an
   internal request. Requires `redirect: 'manual'`.
3. **IP-literal and numeric encodings.** `http://2130706433/` is `127.0.0.1`.
   `http://0x7f.0.0.1/`, `http://[::ffff:127.0.0.1]/`. A hostname-shaped check
   misses all of them.

## The fix

Extract the SSO primitive into `common/security/outbound-url.util.ts` and use it
from both callers:

- `assertSafeOutboundUrl(url)` — https only, no credentials in the URL, no
  explicit port other than 443, hostname must be a public DNS name (not an IP
  literal), and every resolved address must be publicly routable.
- `createOutboundDispatcher()` — the undici `Agent` with the validating `lookup`,
  so the check happens against the address actually connected to.
- `safeOutboundFetch()` — `redirect: 'manual'`, a response-size ceiling, and a
  timeout, so a hostile endpoint cannot stream unbounded data or hang a worker.

Then:

- `webhooks.create` validates on write and rejects with a 400 naming the reason.
- Both delivery sites use `safeOutboundFetch`, and treat a rejected URL as a
  delivery failure rather than an exception that escapes. **Endpoints registered
  before this fix must be re-validated at delivery**, or the fix only protects
  new registrations — the existing rows are the live hazard.
- The controller gets a real DTO class so the global pipe validates it.

## Scope check

I grepped every other `fetch(`/`axios.post` with a non-constant URL:

- `accounting-integrations` (Sage/Xero): hardcoded provider hosts.
- `ai/competitive-intelligence`, `ai/integration-sentinel`, `ai/ai.service`:
  hardcoded endpoints, or a URL built from a constant base.
- `alerting.service.ts:433`: config-supplied.

**Webhooks is the only tenant-controlled outbound URL in the codebase.** That is
why it is worth fixing properly rather than patching one call site.

## Test plan

Unit, no network:

- every private/reserved range rejected: `127.0.0.1`, `10.0.0.1`, `172.16.0.1`,
  `192.168.1.1`, `169.254.169.254`, `100.64.0.1`, `0.0.0.0`, `224.0.0.1`,
  `::1`, `fc00::1`, `fe80::1`, `::ffff:127.0.0.1`
- obfuscated forms rejected: decimal `2130706433`, hex, octal, `[::ffff:...]`
- non-https rejected: `http:`, `file:`, `ftp:`, `gopher:`
- credentials in URL, non-443 port, `localhost`, `.internal`, `.local` rejected
- a hostname resolving to a mix of public and private is rejected (not "any public")
- redirect is not followed

Integration, with `fetch` stubbed:

- registering a private-IP webhook returns 400 and writes no row
- an endpoint already in the database pointing at a private IP fails at delivery
  and is recorded as FAILED, not thrown
