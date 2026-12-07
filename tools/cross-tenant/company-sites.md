# `companies` table: direct call-site classification

Scope: every direct `prisma.company` / `tx.company` / `this.prisma.company` call in `backend/src` (non-spec). Platform-client calls (`this.platform.company`) are excluded: they already run on `flowops_platform`, which has `app.rls_strict=off`, and are not affected by a tenant policy on `companies`.

Method: TypeScript AST (`typescript` from `backend/node_modules`). For each call, walk ancestors and look for an enclosing `withTenant(...)` or `$transaction(...)` callback. Receiver text decides the client (`this.prisma` / `prisma` = app role, `tx` = transaction, `this.platform` = platform role).

## Totals

- Direct calls: 49 (41 on the app client, 8 on a transaction client).
- App client, lexically outside any `withTenant` callback: **41**. There is no AsyncLocalStorage or per-request context in `PrismaService`, so these run with `app.company_id` unset. Under `app.rls_strict=on` they would read zero rows once a `companies` policy is enforced.
- Transaction client: 5 inside `withTenant`; 1 caller-supplied `tx` (`multimodal.resolveCargoInsideTx`, reached only from `evaluateInsideTx` at lines 930 and 943, which run inside `withTenant`); 2 inside `this.platform.$transaction` in `owner.service.ts` (platform role, not tenant).

Groups for the 41 app-client sites:

- **PLATFORM** (10): cross-tenant sweeps or lookups. No single tenant is in scope. Move the company read to `PlatformPrismaService`. Any per-company work that follows must run under `withTenant(co.id)`.
- **PUBLIC** (2): unauthenticated routes keyed by a company id in the URL. The tenant is the id itself, so wrap in `withTenant(id)`. The existing existence behaviour does not change.
- **TENANT** (29): authenticated tenant code where `companyId` comes from the session, or from the tenant's own connection record (SSO). Wrap in `withTenant(companyId)`. Controllers that take an `:id` param already check `id === user.companyId` (companies controller lines 106–125).

Under a `companies` policy of `id = app_tenant()`, `withTenant(companyId)` reads and writes the row of that tenant. That matches the existing guard pattern and needs no change to the policy shape.

## Per-site table (app client, lexically outside `withTenant`)

| # | Site | Method | Group | Action |
|---|------|--------|-------|--------|
| 1 | `ai/ai-devops.service.ts:62` | suggestPlatformUpgrades | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 2 | `autopilot/autopilot.service.ts:86` | getConfig | TENANT | withTenant(companyId) |
| 3 | `autopilot/autopilot.service.ts:110` | setConfig | TENANT | withTenant(companyId) |
| 4 | `autopilot/autopilot.service.ts:119` | detectSignals | TENANT | withTenant(companyId) |
| 5 | `autopilot/autopilot.service.ts:278` | run | TENANT | withTenant(companyId) |
| 6 | `autopilot/autopilot.service.ts:484` | scheduledSweep | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 7 | `billing/billing.service.ts:70` | getEntitlements | TENANT | withTenant(companyId) |
| 8 | `billing/billing.service.ts:154` | hasFeature | TENANT | withTenant(companyId) |
| 9 | `billing/billing.service.ts:181` | assertCanCreate | TENANT | withTenant(companyId) |
| 10 | `billing/billing.service.ts:294` | createUpgradeRequest | TENANT | withTenant(companyId) |
| 11 | `cod/cod-guardian.service.ts:100` | dailyCashPositionAlert | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 12 | `cod/cod-guardian.service.ts:124` | generateCashPosition | TENANT | withTenant(companyId) |
| 13 | `collections/collections.service.ts:202` | create | TENANT | withTenant(companyId) |
| 14 | `collections/collections.service.ts:295` | update | TENANT | withTenant(companyId) |
| 15 | `companies/companies.service.ts:52` | getMyCompany | TENANT | withTenant(companyId) |
| 16 | `companies/companies.service.ts:84` | updateMyCompany | TENANT | withTenant(companyId) |
| 17 | `companies/companies.service.ts:118` | uploadLogo | TENANT | withTenant(companyId) |
| 18 | `companies/companies.service.ts:126` | updateSla | TENANT | withTenant(companyId) |
| 19 | `companies/companies.service.ts:161` | findOne | TENANT | withTenant(companyId) |
| 20 | `companies/companies.service.ts:178` | update | TENANT | withTenant(companyId) |
| 21 | `companies/companies.service.ts:294` | markOnboardingComplete | TENANT | withTenant(companyId) |
| 22 | `companies/companies.service.ts:302` | markOnboardingComplete | TENANT | withTenant(companyId) |
| 23 | `customer-portal/customer-portal.controller.ts:37` | getBranding | PUBLIC | withTenant(id) using the URL id |
| 24 | `customer-portal/customer-portal.controller.ts:176` | bookPickup | PUBLIC | withTenant(id) using the URL id |
| 25 | `driver-safety/driver-safety.service.ts:437` | seedDefaultZones | TENANT | withTenant(companyId) |
| 26 | `ecommerce/ecommerce.service.ts:37` | resolveCompanyByShop | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 27 | `ecommerce/ecommerce.service.ts:54` | resolveCompanyBySource | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 28 | `esg/esg.service.ts:35` | computeAll | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 29 | `fleet-intelligence/fleet-intelligence.service.ts:38` | dailySweep | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 30 | `fleet-maintenance/fleet-maintenance.service.ts:45` | dailyMaintenanceSweep | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 31 | `geocoding/geocoding.controller.ts:22` | companyCountry | TENANT | withTenant(companyId) |
| 32 | `invoices/invoices.service.ts:329` | generateInvoiceHtml | TENANT | withTenant(companyId) |
| 33 | `invoices/invoices.service.ts:938` | autoGenerateMonthlyInvoices | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 34 | `invoices/invoices.service.ts:968` | autoGenerateForCompany | TENANT | withTenant(companyId) |
| 35 | `market-trends/market-trends.service.ts:54` | getMarketTrends | TENANT | withTenant(companyId) |
| 36 | `market-trends/market-trends.service.ts:88` | getInsight | TENANT | withTenant(companyId) |
| 37 | `rail/rail-truck-gate.shared.ts:36` | readGateCutoffHours | TENANT | withTenant at caller rail-truck-appointments.service.ts:295, pass tx into readGateCutoffHours |
| 38 | `sla/sla-alerts.service.ts:49` | evaluate | PLATFORM | Move to PlatformPrismaService; wrap per-company follow-ups in withTenant(co.id) |
| 39 | `sso/sso.service.ts:630` | resolveUser | TENANT | withTenant(companyId) |
| 40 | `support/support.service.ts:228` | planName | TENANT | withTenant(companyId) |
| 41 | `whatsapp/whatsapp.service.ts:145` | getSettings | TENANT | withTenant(companyId) |

## Transaction-client sites (already tenant-bound or platform)

| Site | Context | Note |
|------|---------|------|
| `companies/companies.service.ts:241` | withTenant | Tenant-bound; no change |
| `forwarding/forwarding-pdf.service.ts:43` | withTenant | Tenant-bound; no change |
| `invoices/public-invoice.controller.ts:44` | withTenant | Tenant-bound; no change |
| `multimodal/multimodal.service.ts:847` | withTenant | Tenant-bound; no change |
| `multimodal/multimodal.service.ts:1613` | NONE | Caller-supplied tx; tenant-bound via callers at multimodal.service.ts:930/943 |
| `owner/owner.service.ts:1356` | $transaction | Platform client transaction (owner.service); not tenant data |
| `owner/owner.service.ts:1482` | $transaction | Platform client transaction (owner.service); not tenant data |
| `waybills/waybills.service.ts:738` | withTenant | Tenant-bound; no change |

## Scanner coverage gap

`scripts/tenant-context-coverage.mjs` reports 0 findings for the `company` model. Its scope is tenant-owned models, and `companies` is the tenant root, so the scanner cannot flag a `companies` read without context. The AST pass above covers it. It is now enforced by `scripts/company-context-guard.mjs`, which runs as part of `release:safety:test`. It fails on any bare app-client `company` access outside a tenant callback. A planted regression was confirmed to fail it.
