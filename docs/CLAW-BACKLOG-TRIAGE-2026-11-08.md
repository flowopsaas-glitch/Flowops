# CLAW backlog triage — 2026-11-08

**Scope:** the 46 open issues labelled `claw-build-planner,competitive-intel` (#172–#417).
**Question:** how much of this list is work that is not yet built?

**Method:** compared each theme against the backend module inventory (92 modules, 1,290 files
under `backend/src`), then grepped the source for the capability keyword to separate "module
exists" from "feature exists". Line counts and stub markers were checked, so a three-file stub
could not be counted as a shipped capability. **Issue numbers and titles were verified against
the live open-issue list on the day this was written.**

**Answer: most of it already ships.** The list reads like a competitive-intelligence extraction
— features observed in market scans and filed as "build this" — without a step that asks
whether this codebase already has it. Building it as written would re-create modules that
exist, and in several cases work.

**No issue was closed.** That is a product decision; the mapping below is the evidence for it.

---

## Already ships — do not rebuild

| Theme | Issues | What exists today | Evidence |
|---|---|---|---|
| Courier / last-mile suite | #327, #328, #326, #291, #310, #394 | `courier-management`, `@Controller('couriers')` | 842 lines, 0 stub markers |
| Route optimisation / dynamic routing | #292, #332, #390, #306 | `route-optimization`, `smart-routing`, `routing` | 600 lines, live controller |
| Real-time visibility & tracking | #363, #334, #294, #306 | `live-tracking` + `tracking` modules, push channel | 440 lines + `tracking/` |
| Electronic proof of delivery | #416, #364 | `epod`, per-shipment and per-driver capture | 815 lines, 0 stubs |
| Driver app & driver portal | #304 | `driver-portal` module + Playwright "Driver Portal" CI job | module + green CI job |
| Dispatch, substitution, service levels | #401, #296 | `dispatch`, `drivers`, `sla` | three modules, live routes |
| Digital payments | #362 | `digital-payments` + `paystack` | 693 lines, 0 stubs |
| E-commerce connectors | #412 (e-commerce half) | `ecommerce` + `integrations` credential store (Shopify/WooCommerce) | 867 lines, 0 stubs |
| Order / tracking / rate APIs | #411 | `api` public surface + `rate-shopping` | `public-api.controller.ts`, contract audit green |
| Market trends & competitor monitoring | #395, #393, #172, #365, #329 | `market-trends`, `intelligence`, `commercial-analytics` | 1,242 lines in `intelligence` |
| Regional carrier coverage | #398, #391 | `carriers` | 600 lines |
| Self-serve onboarding | #290, #309 | `onboarding` + `booking-portal`, `customer-portal` | 240 lines, no stubs |
| White-label portal | #392 | `whiteLabel` entitlement in `billing/plan-entitlements.ts`; branding in 24 files | grep hits, entitlement-gated |
| Demand forecasting (analytics sense) | #414 | `forecast` in 18 source files; `commercial-analytics` config DTO | grep hits |

## Partially exists — scope the gap, don't rebuild

| Issue | What is there | What is actually missing |
|---|---|---|
| #417 dispatcher edits order driver skills | driver records + RBAC permissions | no per-order skill assignment — a small feature, not a system |
| #402 open API **marketplace** | publishing/consuming APIs works | marketplace (listings, third-party billing) — zero `marketplace` references in code |
| #330 CEP market settings and plans | `billing` plans, `rate-cards` | parcel-market-specific plan presets |
| #403 import management | `afcfta-compliance`, `returns`, `forwarding` | customs **duty calculation** is statutory and sits with the tenant. FlowOps makes no customs-authority filing; any build here must not imply one |

## Genuine gaps

| Issue | Gap | Why it is not next |
|---|---|---|
| #415 vehicle telematics | 1 file mentions telematics; no device or vendor integration | needs a hardware vendor and per-vehicle credentials before code means anything |
| #325 Bob Group smart lockers | 0 references in the codebase | single third-party network; needs a partner agreement first |
| #412 POS terminals | e-commerce connectors exist, POS does not | same vendor gating |
| #397 AI benchmarking | analytics exist; competitor benchmark data does not | a data-acquisition problem — the code is the easy half |
| #413 M&A watchlist | no equivalent | outside the operating model: this is an execution platform, not deal screening |

## Decisions, not tickets

#333 and #296 (pricing strategy), #331 (market expansion assessment), #336 (service expansion),
#307 (delivery-network partnerships). Each needs a business decision or a counterparty; none has
an implementation that could be written today, and filing them as build tickets means they never
leave the backlog.

## Not work at all

**#388 "[CLAW] Test with labels"** — a test artifact from producing the label set. Close it; it
inflates the backlog and will be counted as work by anyone who does not open it.

---

## Recommendation

1. **Close the "already ships" group**, citing this document. Keep one issue per theme open only
   if a *specific* enhancement is still wanted — reopen with that enhancement named.
2. **Re-scope the four partials** to the third column, which is the only part that is buildable.
3. **Park the five gaps** behind vendor/partner prerequisites. A telematics integration with no
   vendor is untestable code.
4. **Re-label the decisions** `decision-needed`, not `claw-build-planner`, so the build queue
   reflects buildable work.
5. **Close #388.**

Of the 46: ~30 describe shipped modules, 5 are decisions, 5 are partner-blocked, 4 are partials,
1 is a test artifact, and 1 (#403) needs care because it touches statutory territory.

None of the remainder outranks the staging cutover in
`docs/PRODUCTION-READINESS-GO-LIVE-RUNBOOK-2026-11-19.md` — which is what stands between this
codebase and paying customers.

---

*Evidence: module inventory under `backend/src`, line counts excluding specs, `grep -ril` over
`backend/src` and `frontend/src`. No issue was closed or edited as part of this triage.*
