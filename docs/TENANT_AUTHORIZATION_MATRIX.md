# Tenant Authorization Matrix

Status: Phase 1 artefact. Totals are generated from source; per-route rows are a hand-reviewed reading. Not yet a verified control.

Totals were reproduced at `62593b2` with `node scripts/rbac-inventory.mjs --format json` (no route decorator changed after `69ef9ea`) (static scan; no server, no database): 1001 routes, 814 ROLES, 90 PUBLIC, 68 OWNER_ONLY, 29 ANY_AUTHENTICATED, 0 NONE.

**Limits of this document.** The per-route tables were written by a local script that is not in this repository. The "Own authentication (source)" and "Test status" columns are hand-annotated, so the per-route rows cannot be regenerated from the repository yet. Treat them as a reviewed reading of the source at `7fa81e2`. No production route decorator changed between `7fa81e2` and `69ef9ea`, so the totals still hold.

## What this proves and what it does not

- **Proven by static scan:** every route has one access decision. `RBAC_STRICT=true` rejects undecided routes at runtime.
- **Not proven here:** tenant scope, object ownership, parent-resource ownership, driver assignment, audit, rate limiting, idempotency, error leakage and transaction boundaries. Each needs a DB-backed negative test. The `Object/tenant proof` column reads UNPROVEN on every row until such a test exists.

## Totals

| Decision | Routes |
|---|---|
| ROLES | 814 |
| OWNER_ONLY | 68 |
| ANY_AUTHENTICATED | 29 |
| PUBLIC | 90 |
| NONE | 0 |
| **Total** | **1001** |

Precedence matches the RBAC tool: PUBLIC, then OWNER_ONLY, then ROLES, then ANY_AUTHENTICATED. Two routes carry both `@Roles` and `@AnyAuthenticated` and count as ROLES. Three public routes sit under a class-level `@Roles` and count as PUBLIC.

Decision meanings:
- `ROLES`: `@Roles(...)` restricts the route to the listed tenant roles.
- `OWNER_ONLY`: platform-owner identity, enforced by OwnerAuthGuard.
- `ANY_AUTHENTICATED`: any signed-in tenant role. A deliberate self-service decision that still needs object checks.
- `PUBLIC`: no tenant JWT. The route must carry its own authentication.
- `NONE`: undecided. Must be zero.

## Public routes (no tenant JWT)

| File | Handler | Method | Own authentication (source) | Test status |
|---|---|---|---|---|
| accounting-integrations/accounting-integrations.controller.ts | callback | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| api/public-api.controller.ts | createWaybill | POST | ApiKeyGuard | UNPROVEN |
| api/public-api.controller.ts | listWaybills | GET | ApiKeyGuard | UNPROVEN |
| api/public-api.controller.ts | getWaybill | GET | ApiKeyGuard | UNPROVEN |
| app.controller.ts | health | GET | Public health probe (no data) | UNPROVEN |
| app.controller.ts | driverPortalLogin | POST | Public health probe (no data) | UNPROVEN |
| auth/auth.controller.ts | login | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | register | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | refresh | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | driverPortalLogin | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | driverLogin | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | ownerLogin | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | ownerRefresh | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | verifyEmail | GET | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | forgotPassword | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| auth/auth.controller.ts | resetPassword | POST | Credential or one-time token (login, refresh, reset, verify) | UNPROVEN |
| booking-portal/booking-portal-public.controller.ts | resolveLink | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| booking-portal/booking-portal-public.controller.ts | submitRequest | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| common/health/public-health.controller.ts | check | GET | Public health probe (no data) | UNPROVEN |
| customer-portal/customer-portal.controller.ts | getBranding | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| customer-portal/customer-portal.controller.ts | trackShipments | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| customer-portal/customer-portal.controller.ts | getInvoices | GET | Session header `x-invoice-session`, issued only after a one-time code mailed to the address on file (invoice-access.service.ts) | IMPLEMENTED: unit spec and Redis integration spec; CI not yet run |
| customer-portal/customer-portal.controller.ts | requestInvoiceCode | POST | Generic response whether or not the address is on file; rate-limited per IP and per email | IMPLEMENTED: unit spec and Redis integration spec; CI not yet run |
| customer-portal/customer-portal.controller.ts | verifyInvoiceCode | POST | Single-use code, 5 wrong guesses lock it for 15 min, bound to one tenant and email | IMPLEMENTED: unit spec and Redis integration spec; CI not yet run |
| customer-portal/customer-portal.controller.ts | bookPickup | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| dispatch/dispatch.controller.ts | liveTrack | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| driver-portal/driver-portal.controller.ts | login | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | refresh | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | me | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getModes | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getActiveDuty | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | startDuty | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | endDuty | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getWork | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getTrainBoard | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getDeliveries | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | updateGps | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | uploadPod | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | confirmCollection | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | confirmLinehaulDelivery | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getMessages | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | sendMessage | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | markRead | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | markDelivered | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | driverFollowUp | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | setTyping | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getTyping | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | logCost | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | myCosts | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | gateWindows | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | ackGateWindow | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | listMyJourneys | GET | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | sendJourneyUpdate | POST | DriverAuthGuard (driver token); login and refresh are credential routes | UNPROVEN |
| ecommerce/ecommerce.controller.ts | shopifyWebhook | POST | HMAC via req.rawBody, which is not enabled: always rejects (fail closed, broken) | UNPROVEN |
| ecommerce/ecommerce.controller.ts | woocommerceWebhook | POST | HMAC via req.rawBody, which is not enabled: always rejects (fail closed, broken) | UNPROVEN |
| invoices/public-invoice.controller.ts | viewInvoice | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | getTrackingTimeline | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| observability/metrics.controller.ts | scrape | GET | Network boundary only; proxy must 404 /metrics (UNPROVEN) | UNPROVEN |
| observability/observability.controller.ts | clientError | POST | Network boundary only; proxy must 404 /metrics (UNPROVEN) | UNPROVEN |
| observability/observability.controller.ts | integrityBeacon | GET | Network boundary only; proxy must 404 /metrics (UNPROVEN) | UNPROVEN |
| otp/otp.controller.ts | sendOtp | POST | OTP code | UNPROVEN |
| otp/otp.controller.ts | verifyOtp | POST | OTP code | UNPROVEN |
| otp/otp.controller.ts | sendEmailOtp | POST | OTP code | UNPROVEN |
| otp/otp.controller.ts | verifyEmailOtp | POST | OTP code | UNPROVEN |
| paystack/paystack.controller.ts | handleWebhook | POST | HMAC-SHA512 signature; IP allowlist defaults to Paystack's published addresses and fails closed (PAYSTACK_WEBHOOK_IPS overrides) | IP check PROVEN by unit and HTTP tests; live IPs to confirm |
| public-tools/public-tools.controller.ts | rates | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| public-tools/public-tools.controller.ts | searchHsCodes | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| public-tools/public-tools.controller.ts | estimate | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| push/push.controller.ts | key | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| push/push.controller.ts | subscribe | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| push/push.controller.ts | unsubscribe | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| rail/rail-telemetry.controller.ts | ingest | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| rail/rail-timetable-owner.controller.ts | importSharedTimetable | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| rail/rail-timetable-owner.controller.ts | listSharedTimetables | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | shared | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | sharedAck | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| returns/returns-portal.controller.ts | getOrderForReturnByToken | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| returns/returns-portal.controller.ts | getOrderForReturn | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| returns/returns-portal.controller.ts | initiateReturn | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| returns/returns-portal.controller.ts | getReturnStatus | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| returns/returns-portal.controller.ts | getDropoffLocations | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| returns/returns-portal.controller.ts | getQrData | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| sso/sso.controller.ts | lookup | GET | OIDC: PKCE, single-use state bound to browser, nonce, email_verified | UNPROVEN |
| sso/sso.controller.ts | start | GET | OIDC: PKCE, single-use state bound to browser, nonce, email_verified | UNPROVEN |
| sso/sso.controller.ts | callback | GET | OIDC: PKCE, single-use state bound to browser, nonce, email_verified | UNPROVEN |
| sso/sso.controller.ts | exchange | POST | OIDC: PKCE, single-use state bound to browser, nonce, email_verified | UNPROVEN |
| tracking/tracking.controller.ts | track | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| waybills/waybills.controller.ts | getPublicRating | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| waybills/waybills.controller.ts | submitRating | POST | Token in URL or no authentication: must be confirmed | UNPROVEN |
| waybills/waybills.controller.ts | publicView | GET | Token in URL or no authentication: must be confirmed | UNPROVEN |
| whatsapp/whatsapp.controller.ts | verifyWebhook | GET | Meta verify token (GET handshake) | UNPROVEN |
| whatsapp/whatsapp.controller.ts | handleWebhook | POST | HMAC-SHA256 signature, fails closed | UNPROVEN |

## ANY_AUTHENTICATED routes (review: each needs object checks)

| File | Handler | Method |
|---|---|---|
| auth/auth.controller.ts | me | GET |
| auth/auth.controller.ts | logout | POST |
| auth/auth.controller.ts | resendVerification | POST |
| cod/cod.controller.ts | geofence | POST |
| companies/companies.controller.ts | getMyCompany | GET |
| companies/companies.controller.ts | getOnboardingStatus | GET |
| companies/companies.controller.ts | markOnboardingComplete | POST |
| companies/companies.controller.ts | findOne | GET |
| dashboard/dashboard.controller.ts | getMetrics | GET |
| dashboard/dashboard.controller.ts | getKpis | GET |
| dashboard/dashboard.controller.ts | getTrends | GET |
| dashboard/dashboard.controller.ts | getLiveEtas | GET |
| dashboard/dashboard.controller.ts | getForwardingMetrics | GET |
| dashboard/dashboard.controller.ts | getActivities | GET |
| dashboard/dashboard.controller.ts | getOperationsSummary | GET |
| dashboard/dashboard.controller.ts | getExceptionSla | GET |
| dashboard/dashboard.controller.ts | syncDashboard | GET |
| dashboard/dashboard.controller.ts | syncRecords | GET |
| dashboard/dashboard.controller.ts | suggestDriver | GET |
| notifications/notifications.controller.ts | findAll | GET |
| notifications/notifications.controller.ts | markRead | PATCH |
| notifications/notifications.controller.ts | markAllRead | POST |
| notifications/notifications.controller.ts | getPreferences | GET |
| notifications/notifications.controller.ts | updatePreferences | PATCH |
| support/support.controller.ts | ask | POST |
| support/support.controller.ts | suggestions | GET |
| support/support.controller.ts | createTicket | POST |
| support/support.controller.ts | listTickets | GET |
| support/support.controller.ts | updateTicket | PATCH |

## Full route inventory

| File | Handler | Method | Decision | Class-level @Roles | Object/tenant proof |
|---|---|---|---|---|---|
| accounting-integrations/accounting-integrations.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | reconcile | GET | ROLES | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | logs | GET | ROLES | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | callback | GET | PUBLIC | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | connectPastel | POST | ROLES | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | pastelExport | GET | ROLES | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | authorize | GET | ROLES | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | syncInvoice | POST | ROLES | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | syncCreditNote | POST | ROLES | yes | UNPROVEN |
| accounting-integrations/accounting-integrations.controller.ts | disconnect | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | listCredit | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | getCredit | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | createCredit | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | updateCredit | PATCH | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | issueCredit | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | applyCredit | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | voidCredit | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | listDebit | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | getDebit | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | createDebit | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | updateDebit | PATCH | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | issueDebit | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | settleDebit | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | voidDebit | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | statement | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | ageAnalysis | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | aiAssist | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | listSalespeople | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | createSalesperson | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | updateSalesperson | PATCH | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | listCommissions | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | commissionSummary | GET | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | generateCommissions | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | approveCommission | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | payCommission | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | voidCommission | POST | ROLES | yes | UNPROVEN |
| accounting/accounting.controller.ts | export | GET | ROLES | yes | UNPROVEN |
| afcfta-compliance/afcfta-compliance.controller.ts | getOverview | GET | ROLES | yes | UNPROVEN |
| afcfta-compliance/afcfta-compliance.controller.ts | listCompliance | GET | ROLES | yes | UNPROVEN |
| afcfta-compliance/afcfta-compliance.controller.ts | getCompliance | GET | ROLES | yes | UNPROVEN |
| afcfta-compliance/afcfta-compliance.controller.ts | createCompliance | POST | ROLES | yes | UNPROVEN |
| afcfta-compliance/afcfta-compliance.controller.ts | verifyCompliance | PATCH | ROLES | yes | UNPROVEN |
| afcfta-compliance/afcfta-compliance.controller.ts | listOutages | GET | ROLES | yes | UNPROVEN |
| afcfta-compliance/afcfta-compliance.controller.ts | logOutage | POST | ROLES | yes | UNPROVEN |
| afcfta-compliance/afcfta-compliance.controller.ts | resolveOutage | PATCH | ROLES | yes | UNPROVEN |
| ai/ai-chat.controller.ts | tenantInstruction | POST | ROLES | no | UNPROVEN |
| ai/ai-diagnostics.controller.ts | getSystemHealth | GET | ROLES | no | UNPROVEN |
| ai/ai-diagnostics.controller.ts | systemCheck | GET | ROLES | no | UNPROVEN |
| ai/ai-diagnostics.controller.ts | simulateChaos | PATCH | ROLES | no | UNPROVEN |
| ai/ai-events.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| ai/ai-events.controller.ts | stats | GET | ROLES | yes | UNPROVEN |
| ai/ai-events.controller.ts | askCopilot | POST | ROLES | yes | UNPROVEN |
| ai/ai-events.controller.ts | verifyPod | POST | ROLES | yes | UNPROVEN |
| ai/ai-events.controller.ts | repairBilling | POST | ROLES | yes | UNPROVEN |
| ai/ai-events.controller.ts | learn | POST | ROLES | yes | UNPROVEN |
| ai/ai-events.controller.ts | resolve | POST | ROLES | yes | UNPROVEN |
| ai/ai-events.controller.ts | dismiss | POST | ROLES | yes | UNPROVEN |
| ai/ai-ops.controller.ts | getOverview | GET | ROLES | yes | UNPROVEN |
| ai/ai-ops.controller.ts | askCopilot | POST | ROLES | yes | UNPROVEN |
| ai/ai.controller.ts | adminInstruction | POST | ROLES | no | UNPROVEN |
| ai/ai.controller.ts | repairRoute | POST | ROLES | no | UNPROVEN |
| ai/ai.controller.ts | getWhatsAppThreads | GET | ROLES | no | UNPROVEN |
| ai/ai.controller.ts | sendWhatsApp | POST | ROLES | no | UNPROVEN |
| ai/ai.controller.ts | forceUpgrade | PATCH | ROLES | no | UNPROVEN |
| ai/competitive-intelligence.controller.ts | runSweep | POST | ROLES | yes | UNPROVEN |
| ai/competitive-intelligence.controller.ts | getLatest | GET | ROLES | yes | UNPROVEN |
| ai/competitive-intelligence.controller.ts | getInsights | GET | ROLES | yes | UNPROVEN |
| ai/competitive-intelligence.controller.ts | getActions | GET | ROLES | yes | UNPROVEN |
| ai/competitive-intelligence.controller.ts | setActionStatus | PATCH | ROLES | yes | UNPROVEN |
| api/api-keys.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| api/api-keys.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| api/api-keys.controller.ts | revoke | DELETE | ROLES | yes | UNPROVEN |
| api/public-api.controller.ts | createWaybill | POST | PUBLIC | no | UNPROVEN |
| api/public-api.controller.ts | listWaybills | GET | PUBLIC | no | UNPROVEN |
| api/public-api.controller.ts | getWaybill | GET | PUBLIC | no | UNPROVEN |
| app.controller.ts | health | GET | PUBLIC | no | UNPROVEN |
| app.controller.ts | driverPortalLogin | POST | PUBLIC | no | UNPROVEN |
| audit/audit.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| audit/audit.controller.ts | summary | GET | ROLES | yes | UNPROVEN |
| audit/audit.controller.ts | history | GET | ROLES | yes | UNPROVEN |
| auth/auth.controller.ts | login | POST | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | register | POST | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | me | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| auth/auth.controller.ts | refresh | POST | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | logout | POST | ANY_AUTHENTICATED | no | UNPROVEN |
| auth/auth.controller.ts | driverPortalLogin | POST | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | driverLogin | POST | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | ownerLogin | POST | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | ownerRefresh | POST | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | verifyEmail | GET | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | resendVerification | POST | ANY_AUTHENTICATED | no | UNPROVEN |
| auth/auth.controller.ts | forgotPassword | POST | PUBLIC | no | UNPROVEN |
| auth/auth.controller.ts | resetPassword | POST | PUBLIC | no | UNPROVEN |
| autopilot/autopilot.controller.ts | getConfig | GET | ROLES | yes | UNPROVEN |
| autopilot/autopilot.controller.ts | setConfig | PUT | ROLES | yes | UNPROVEN |
| autopilot/autopilot.controller.ts | signals | GET | ROLES | yes | UNPROVEN |
| autopilot/autopilot.controller.ts | run | POST | ROLES | yes | UNPROVEN |
| autopilot/autopilot.controller.ts | log | GET | ROLES | yes | UNPROVEN |
| billing/billing.controller.ts | entitlements | GET | ROLES | yes | UNPROVEN |
| billing/billing.controller.ts | createUpgradeRequest | POST | ROLES | yes | UNPROVEN |
| billing/billing.controller.ts | myUpgradeRequests | GET | ROLES | yes | UNPROVEN |
| booking-portal/booking-portal-public.controller.ts | resolveLink | GET | PUBLIC | no | UNPROVEN |
| booking-portal/booking-portal-public.controller.ts | submitRequest | POST | PUBLIC | no | UNPROVEN |
| booking-portal/booking-portal.controller.ts | listLinks | GET | ROLES | yes | UNPROVEN |
| booking-portal/booking-portal.controller.ts | createLink | POST | ROLES | yes | UNPROVEN |
| booking-portal/booking-portal.controller.ts | updateLink | PATCH | ROLES | yes | UNPROVEN |
| booking-portal/booking-portal.controller.ts | revokeLink | POST | ROLES | yes | UNPROVEN |
| booking-portal/booking-portal.controller.ts | listRequests | GET | ROLES | yes | UNPROVEN |
| booking-portal/booking-portal.controller.ts | getRequest | GET | ROLES | yes | UNPROVEN |
| booking-portal/booking-portal.controller.ts | transitionRequest | POST | ROLES | yes | UNPROVEN |
| branches/branches.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| branches/branches.controller.ts | snapshot | GET | ROLES | yes | UNPROVEN |
| branches/branches.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| branches/branches.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| carbon/carbon.controller.ts | getReport | GET | ROLES | yes | UNPROVEN |
| carbon/carbon.controller.ts | getWaybillCarbon | GET | ROLES | yes | UNPROVEN |
| carbon/carbon.controller.ts | estimate | GET | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | metrics | GET | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | laneAnalysis | GET | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | addRate | POST | ROLES | yes | UNPROVEN |
| carriers/carriers.controller.ts | removeRate | DELETE | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | summary | GET | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | addNote | POST | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | addEvidence | POST | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | assess | POST | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | approve | POST | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | reject | POST | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | withdraw | POST | ROLES | yes | UNPROVEN |
| claims/claims.controller.ts | settle | POST | ROLES | yes | UNPROVEN |
| clients/clients.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| clients/clients.controller.ts | overview | GET | ROLES | yes | UNPROVEN |
| clients/clients.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| clients/clients.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| clients/clients.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| clients/clients.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| cod/cod.controller.ts | getSummary | GET | ROLES | no | UNPROVEN |
| cod/cod.controller.ts | getOutstanding | GET | ROLES | no | UNPROVEN |
| cod/cod.controller.ts | recordCollection | POST | ROLES | no | UNPROVEN |
| cod/cod.controller.ts | settle | POST | ROLES | no | UNPROVEN |
| cod/cod.controller.ts | geofence | POST | ANY_AUTHENTICATED | no | UNPROVEN |
| cod/cod.controller.ts | listWallets | GET | ROLES | no | UNPROVEN |
| cod/cod.controller.ts | getWallet | GET | ROLES | no | UNPROVEN |
| cod/cod.controller.ts | getGuardianReport | GET | ROLES | no | UNPROVEN |
| cod/cod.controller.ts | triggerAlert | POST | ROLES | no | UNPROVEN |
| collections/collections.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | insights | GET | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | cancel | DELETE | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | confirmCollected | POST | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | autoSuggest | GET | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | assignDriver | POST | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | releaseDriver | POST | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | workflow | GET | ROLES | yes | UNPROVEN |
| collections/collections.controller.ts | findByCompany | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getConfig | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | updateConfig | PATCH | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getProfitability | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getClientMatrix | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getLanes | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getQuoteFunnel | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getRateCards | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getForecast | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getIntelligence | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getAiInsights | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | recomputeTripTruth | POST | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getTruckPack | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | listTripTruth | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | listTripExceptions | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | updateTripException | PATCH | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getTripTruth | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | getFullReport | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | materialiseSnapshots | POST | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | materialiseCurrentSnapshots | POST | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | listSnapshotPeriods | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | listLaneSnapshots | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | listClientSnapshots | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | generateForecast | POST | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | scoreForecasts | POST | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | listForecasts | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | observedRevenue | GET | ROLES | yes | UNPROVEN |
| commercial-analytics/commercial-analytics.controller.ts | forecastPipeline | GET | ROLES | yes | UNPROVEN |
| common/compliance/driver-compliance.controller.ts | fleet | GET | ROLES | yes | UNPROVEN |
| common/compliance/driver-compliance.controller.ts | one | GET | ROLES | yes | UNPROVEN |
| common/compliance/driver-compliance.controller.ts | evidence | PATCH | ROLES | yes | UNPROVEN |
| common/compliance/driver-compliance.controller.ts | hold | PATCH | ROLES | yes | UNPROVEN |
| common/health/public-health.controller.ts | check | GET | PUBLIC | no | UNPROVEN |
| companies/companies.controller.ts | getMyCompany | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| companies/companies.controller.ts | updateMyCompany | PATCH | ROLES | no | UNPROVEN |
| companies/companies.controller.ts | uploadLogo | POST | ROLES | no | UNPROVEN |
| companies/companies.controller.ts | updateSla | PATCH | ROLES | no | UNPROVEN |
| companies/companies.controller.ts | addAdmin | POST | ROLES | no | UNPROVEN |
| companies/companies.controller.ts | getOnboardingStatus | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| companies/companies.controller.ts | markOnboardingComplete | POST | ANY_AUTHENTICATED | no | UNPROVEN |
| companies/companies.controller.ts | findOne | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| companies/companies.controller.ts | update | PATCH | ROLES | no | UNPROVEN |
| copilot/copilot.controller.ts | ask | POST | ROLES | yes | UNPROVEN |
| copilot/copilot.controller.ts | suggestions | GET | ROLES | yes | UNPROVEN |
| courier-management/courier-management.controller.ts | createOrder | POST | ROLES | yes | UNPROVEN |
| courier-management/courier-management.controller.ts | listOrders | GET | ROLES | yes | UNPROVEN |
| courier-management/courier-management.controller.ts | stats | GET | ROLES | yes | UNPROVEN |
| courier-management/courier-management.controller.ts | updateOrder | PATCH | ROLES | yes | UNPROVEN |
| courier-management/courier-management.controller.ts | orchestrate | POST | ROLES | yes | UNPROVEN |
| courier-management/courier-management.controller.ts | applyPlan | POST | ROLES | yes | UNPROVEN |
| customer-portal/customer-portal.controller.ts | getBranding | GET | PUBLIC | no | UNPROVEN |
| customer-portal/customer-portal.controller.ts | trackShipments | GET | PUBLIC | no | UNPROVEN |
| customer-portal/customer-portal.controller.ts | getInvoices | GET | PUBLIC, session header required | yes | IMPLEMENTED: unit spec and Redis integration spec; CI not yet run |
| customer-portal/customer-portal.controller.ts | requestInvoiceCode | POST | PUBLIC, generic response | yes | IMPLEMENTED: unit spec and Redis integration spec; CI not yet run |
| customer-portal/customer-portal.controller.ts | verifyInvoiceCode | POST | PUBLIC, one-time code | yes | IMPLEMENTED: unit spec and Redis integration spec; CI not yet run |
| customer-portal/customer-portal.controller.ts | bookPickup | POST | PUBLIC | no | UNPROVEN |
| dashboard/dashboard.controller.ts | getMetrics | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | getKpis | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | getTrends | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | getLiveEtas | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | getForwardingMetrics | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | getActivities | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | getOperationsSummary | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | getExceptionSla | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | syncDashboard | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | syncRecords | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| dashboard/dashboard.controller.ts | bulkSync | POST | ROLES | no | UNPROVEN |
| dashboard/dashboard.controller.ts | syncOne | POST | ROLES | no | UNPROVEN |
| dashboard/dashboard.controller.ts | suggestDriver | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| delivery-notes/delivery-notes.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| delivery-notes/delivery-notes.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| delivery-notes/delivery-notes.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| delivery-notes/delivery-notes.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| delivery-notes/delivery-notes.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| delivery-notes/delivery-notes.controller.ts | resolve | POST | ROLES | yes | UNPROVEN |
| delivery-notes/delivery-notes.controller.ts | getByWaybill | GET | ROLES | yes | UNPROVEN |
| digital-payments/digital-payments.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| digital-payments/digital-payments.controller.ts | confirm | POST | ROLES | yes | UNPROVEN |
| digital-payments/digital-payments.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| digital-payments/digital-payments.controller.ts | getStats | GET | ROLES | yes | UNPROVEN |
| digital-payments/digital-payments.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| digital-payments/digital-payments.controller.ts | findByWaybill | GET | ROLES | yes | UNPROVEN |
| digital-payments/digital-payments.controller.ts | fail | POST | ROLES | yes | UNPROVEN |
| digital-payments/digital-payments.controller.ts | refund | POST | ROLES | yes | UNPROVEN |
| disbursements/disbursements.controller.ts | metrics | GET | ROLES | yes | UNPROVEN |
| disbursements/disbursements.controller.ts | recoveryCockpit | GET | ROLES | yes | UNPROVEN |
| disbursements/disbursements.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| disbursements/disbursements.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| disbursements/disbursements.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| disbursements/disbursements.controller.ts | recover | POST | ROLES | yes | UNPROVEN |
| disbursements/disbursements.controller.ts | setStatus | PATCH | ROLES | yes | UNPROVEN |
| disbursements/disbursements.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| dispatch/dispatch.controller.ts | getFleetDuty | GET | ROLES | no | UNPROVEN |
| dispatch/dispatch.controller.ts | forceEndDuty | POST | ROLES | no | UNPROVEN |
| dispatch/dispatch.controller.ts | autoAssign | POST | ROLES | no | UNPROVEN |
| dispatch/dispatch.controller.ts | batchAssign | POST | ROLES | no | UNPROVEN |
| dispatch/dispatch.controller.ts | suggest | GET | ROLES | no | UNPROVEN |
| dispatch/dispatch.controller.ts | liveTrack | GET | PUBLIC | no | UNPROVEN |
| dispatch/dispatch.controller.ts | generateLiveLink | POST | ROLES | no | UNPROVEN |
| dock/dock.controller.ts | listSlots | GET | ROLES | yes | UNPROVEN |
| dock/dock.controller.ts | createSlot | POST | ROLES | yes | UNPROVEN |
| dock/dock.controller.ts | updateSlot | PATCH | ROLES | yes | UNPROVEN |
| dock/dock.controller.ts | listAppointments | GET | ROLES | yes | UNPROVEN |
| dock/dock.controller.ts | getAppointment | GET | ROLES | yes | UNPROVEN |
| dock/dock.controller.ts | createAppointment | POST | ROLES | yes | UNPROVEN |
| dock/dock.controller.ts | reschedule | PATCH | ROLES | yes | UNPROVEN |
| dock/dock.controller.ts | transition | PATCH | ROLES | yes | UNPROVEN |
| dock/dock.controller.ts | availability | GET | ROLES | yes | UNPROVEN |
| driver-portal/driver-portal.controller.ts | login | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | refresh | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | me | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getModes | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getActiveDuty | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | startDuty | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | endDuty | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getWork | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getTrainBoard | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getDeliveries | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | updateGps | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | uploadPod | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | confirmCollection | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | confirmLinehaulDelivery | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getMessages | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | sendMessage | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | markRead | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | markDelivered | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | driverFollowUp | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | setTyping | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getTyping | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | logCost | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | myCosts | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | gateWindows | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | ackGateWindow | POST | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getConversations | GET | ROLES | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | getDriverThread | GET | ROLES | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | dispatchSend | POST | ROLES | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | dispatchMarkDelivered | POST | ROLES | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | dispatchMarkRead | POST | ROLES | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | dispatchFollowUp | POST | ROLES | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | listMyJourneys | GET | PUBLIC | no | UNPROVEN |
| driver-portal/driver-portal.controller.ts | sendJourneyUpdate | POST | PUBLIC | no | UNPROVEN |
| driver-safety/border-dwell.controller.ts | ingest | POST | ROLES | no | UNPROVEN |
| driver-safety/border-dwell.controller.ts | list | GET | ROLES | no | UNPROVEN |
| driver-safety/driver-safety.controller.ts | getZones | GET | ROLES | no | UNPROVEN |
| driver-safety/driver-safety.controller.ts | createZone | POST | ROLES | no | UNPROVEN |
| driver-safety/driver-safety.controller.ts | updateZone | PATCH | ROLES | no | UNPROVEN |
| driver-safety/driver-safety.controller.ts | deleteZone | DELETE | ROLES | no | UNPROVEN |
| driver-safety/driver-safety.controller.ts | seedZones | POST | ROLES | no | UNPROVEN |
| driver-safety/driver-safety.controller.ts | reportDangerZone | POST | ROLES | no | UNPROVEN |
| driver-safety/driver-safety.controller.ts | getAlerts | GET | ROLES | no | UNPROVEN |
| driver-safety/driver-safety.controller.ts | checkPosition | POST | ROLES | no | UNPROVEN |
| driver-safety/safety-incident.controller.ts | report | POST | ROLES | no | UNPROVEN |
| driver-safety/safety-incident.controller.ts | list | GET | ROLES | no | UNPROVEN |
| driver-safety/safety-incident.controller.ts | decide | PATCH | ROLES | no | UNPROVEN |
| driver-safety/trip-document.controller.ts | list | GET | ROLES | no | UNPROVEN |
| driver-safety/trip-document.controller.ts | create | POST | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | createTrip | POST | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | getTrips | GET | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | getTrip | GET | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | deriveBorderLegs | POST | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | createDeclaredLeg | POST | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | createReferenceLeg | POST | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | updateTripStatus | PATCH | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | setHsOrigin | POST | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | setDutyEstimate | POST | ROLES | no | UNPROVEN |
| driver-safety/trip-leg.controller.ts | setDutyActual | POST | ROLES | no | UNPROVEN |
| drivers/drivers.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | getFieldOps | GET | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | fleetDashboard | GET | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | getLeaderboard | GET | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | updateLocation | PATCH | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | getServiceHistory | GET | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | logService | POST | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | updateOdometer | PATCH | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | setPin | PATCH | ROLES | yes | UNPROVEN |
| drivers/drivers.controller.ts | resetPin | PATCH | ROLES | yes | UNPROVEN |
| ecommerce/ecommerce.controller.ts | shopifyWebhook | POST | PUBLIC | no | UNPROVEN |
| ecommerce/ecommerce.controller.ts | woocommerceWebhook | POST | PUBLIC | no | UNPROVEN |
| email-hub/email-hub.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | stats | GET | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | seedDemo | POST | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | send | POST | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | ingest | POST | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | getOne | GET | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | markRead | PATCH | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | resolve | PATCH | ROLES | yes | UNPROVEN |
| email-hub/email-hub.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| epod/epod.controller.ts | capture | POST | ROLES | yes | UNPROVEN |
| epod/epod.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| epod/epod.controller.ts | getStats | GET | ROLES | yes | UNPROVEN |
| epod/epod.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| epod/epod.controller.ts | findByWaybill | GET | ROLES | yes | UNPROVEN |
| epod/epod.controller.ts | verify | POST | ROLES | yes | UNPROVEN |
| epod/epod.controller.ts | resolveDispute | POST | ROLES | yes | UNPROVEN |
| epod/epod.controller.ts | dispute | POST | ROLES | yes | UNPROVEN |
| esg/esg.controller.ts | getReport | GET | ROLES | yes | UNPROVEN |
| esg/esg.controller.ts | getTrends | GET | ROLES | yes | UNPROVEN |
| esg/esg.controller.ts | refresh | POST | ROLES | yes | UNPROVEN |
| fleet-intelligence/fleet-intelligence.controller.ts | getDashboard | GET | ROLES | yes | UNPROVEN |
| fleet-intelligence/fleet-intelligence.controller.ts | getZones | GET | ROLES | yes | UNPROVEN |
| fleet-intelligence/fleet-intelligence.controller.ts | getDrivers | GET | ROLES | yes | UNPROVEN |
| fleet-intelligence/fleet-intelligence.controller.ts | getIdle | GET | ROLES | yes | UNPROVEN |
| fleet-intelligence/fleet-intelligence.controller.ts | getForecast | GET | ROLES | yes | UNPROVEN |
| fleet-intelligence/fleet-intelligence.controller.ts | getBranches | GET | ROLES | yes | UNPROVEN |
| fleet-intelligence/fleet-intelligence.controller.ts | getRebalance | GET | ROLES | yes | UNPROVEN |
| fleet-maintenance/fleet-maintenance.controller.ts | getHealth | GET | ROLES | yes | UNPROVEN |
| fleet-maintenance/fleet-maintenance.controller.ts | getHistory | GET | ROLES | yes | UNPROVEN |
| fleet-maintenance/fleet-maintenance.controller.ts | logService | POST | ROLES | yes | UNPROVEN |
| fleet-maintenance/fleet-maintenance.controller.ts | deleteService | DELETE | ROLES | yes | UNPROVEN |
| fleet-maintenance/fleet-maintenance.controller.ts | updateOdometer | PATCH | ROLES | yes | UNPROVEN |
| fleet-maintenance/fleet-maintenance.controller.ts | getPredictions | GET | ROLES | yes | UNPROVEN |
| fleet-maintenance/fleet-maintenance.controller.ts | getAiAdvice | GET | ROLES | yes | UNPROVEN |
| fleet-maintenance/fleet-maintenance.controller.ts | getCosts | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | overview | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | cancel | DELETE | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | milestone | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | addContainer | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | removeContainer | DELETE | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | addCargo | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | removeCargo | DELETE | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | updateCargo | PATCH | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | customsEstimate | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | dutySuggest | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | getDeclaration | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | buildDeclaration | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | submitDeclaration | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | declarationStatus | PATCH | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | declarationMessages | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | getEdiCredential | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | upsertEdiCredential | PUT | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | verifyEdi | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | setDemurrage | PATCH | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | getDemurrage | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | trackVessel | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | portCongestion | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | markMaster | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | getConsolidation | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | attachableHouses | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | attachHouse | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | detachHouse | DELETE | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | documentPdf | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | addCharge | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | removeCharge | DELETE | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | totals | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | invoice | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | addDocument | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | removeDocument | DELETE | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | createDelivery | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | hsClassify | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | risk | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | extract | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | trackFlight | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | airportCongestion | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | airportCongestionByCode | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | airVsOcean | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | awbData | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | customsPreClearance | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | uldTracking | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | validateUld | POST | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | uldSpecs | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | sadcBorderPosts | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | sadcBorderPost | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | sadcCorridors | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | sadcCorridorByCode | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | sadcCorridorDocs | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | sadcCompare | GET | ROLES | yes | UNPROVEN |
| forwarding/forwarding.controller.ts | walvisVsDurban | GET | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | listEvents | GET | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | createEvent | POST | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | getEvent | GET | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | updateEvent | PATCH | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | discover | GET | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | addContributor | POST | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | lodgeSecurity | POST | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | releaseCargo | POST | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | recordAward | POST | ROLES | yes | UNPROVEN |
| general-average/general-average.controller.ts | settle | POST | ROLES | yes | UNPROVEN |
| geocoding/geocoding.controller.ts | geocode | POST | ROLES | yes | UNPROVEN |
| geocoding/geocoding.controller.ts | smartResolve | POST | ROLES | yes | UNPROVEN |
| geocoding/geocoding.controller.ts | normalize | POST | ROLES | yes | UNPROVEN |
| geocoding/geocoding.controller.ts | backfillCollections | POST | ROLES | yes | UNPROVEN |
| geocoding/geocoding.controller.ts | backfillWaybills | POST | ROLES | yes | UNPROVEN |
| integrations/integration-credential.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| integrations/integration-credential.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| integrations/integration-credential.controller.ts | upsert | PUT | ROLES | yes | UNPROVEN |
| integrations/integration-credential.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| intelligence/intelligence.controller.ts | predict | POST | ROLES | yes | UNPROVEN |
| intelligence/intelligence.controller.ts | predictManifest | POST | ROLES | yes | UNPROVEN |
| intelligence/intelligence.controller.ts | addressIntel | GET | ROLES | yes | UNPROVEN |
| intelligence/intelligence.controller.ts | driverZoneScore | GET | ROLES | yes | UNPROVEN |
| intelligence/intelligence.controller.ts | bestDrivers | GET | ROLES | yes | UNPROVEN |
| intelligence/intelligence.controller.ts | timeWindows | GET | ROLES | yes | UNPROVEN |
| intelligence/intelligence.controller.ts | heatmap | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getSupervisorView | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getMetrics | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | triggerAutoInvoice | POST | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getArAging | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getRevenueTrend | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | sendReminder | POST | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getClientMetrics | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getUnbilledWaybills | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getBillingCoverage | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getBillingHolds | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getProofBoard | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getShareLink | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | printHtml | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | initiatePay | POST | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | markPaid | POST | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getPendingPayment | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | findDrafts | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | findDraft | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | getDraftAssist | GET | ROLES | yes | UNPROVEN |
| invoices/invoices.controller.ts | finalizeDraft | POST | ROLES | yes | UNPROVEN |
| invoices/public-invoice.controller.ts | viewInvoice | GET | PUBLIC | no | UNPROVEN |
| journeys/journeys.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| journeys/journeys.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| journeys/journeys.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| journeys/journeys.controller.ts | addStage | POST | ROLES | yes | UNPROVEN |
| journeys/journeys.controller.ts | assign | POST | ROLES | yes | UNPROVEN |
| journeys/journeys.controller.ts | setStatus | PATCH | ROLES | yes | UNPROVEN |
| journeys/journeys.controller.ts | updates | GET | ROLES | yes | UNPROVEN |
| journeys/journeys.controller.ts | acknowledge | POST | ROLES | yes | UNPROVEN |
| journeys/journeys.controller.ts | resolve | POST | ROLES | yes | UNPROVEN |
| live-tracking/live-tracking.controller.ts | startSession | POST | ROLES | yes | UNPROVEN |
| live-tracking/live-tracking.controller.ts | getActiveSessions | GET | ROLES | yes | UNPROVEN |
| live-tracking/live-tracking.controller.ts | getHistory | GET | ROLES | yes | UNPROVEN |
| live-tracking/live-tracking.controller.ts | getSession | GET | ROLES | yes | UNPROVEN |
| live-tracking/live-tracking.controller.ts | getDriverSession | GET | ROLES | yes | UNPROVEN |
| live-tracking/live-tracking.controller.ts | updateLocation | POST | ROLES | yes | UNPROVEN |
| live-tracking/live-tracking.controller.ts | stopCompleted | POST | ROLES | yes | UNPROVEN |
| live-tracking/live-tracking.controller.ts | endSession | POST | ROLES | yes | UNPROVEN |
| logistics-analytics/logistics-analytics.controller.ts | getAnalytics | GET | ROLES | yes | UNPROVEN |
| logistics-analytics/logistics-analytics.controller.ts | getTrends | GET | ROLES | yes | UNPROVEN |
| logistics-analytics/logistics-analytics.controller.ts | refresh | POST | ROLES | yes | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | captureProofOfCollection | POST | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | recordFailedAttempt | POST | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | acknowledgeException | POST | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | getAddressBook | GET | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | createAddress | POST | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | updateAddress | PATCH | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | deleteAddress | DELETE | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | getTrackingTimeline | GET | PUBLIC | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | recordScanEvent | POST | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | hubIntake | POST | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | pendingHubReceive | GET | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | receiveAtHub | POST | ROLES | no | UNPROVEN |
| logistics-ops/logistics-ops.controller.ts | hubArrived | POST | ROLES | no | UNPROVEN |
| maintenance/maintenance.controller.ts | summary | GET | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | listAssets | GET | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | createAsset | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | getAsset | GET | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | updateAsset | PATCH | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | recordMeter | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | assetHistory | GET | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | listFaultCodes | GET | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | createFaultCode | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | listJobs | GET | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | createJob | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | getJob | GET | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | startJob | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | completeJob | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | signOff | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | cancelJob | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | recordCommercial | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | addCost | POST | ROLES | yes | UNPROVEN |
| maintenance/maintenance.controller.ts | addNote | POST | ROLES | yes | UNPROVEN |
| manifests/load-scan.controller.ts | getLoadScan | GET | ROLES | yes | UNPROVEN |
| manifests/load-scan.controller.ts | verifyScan | POST | ROLES | yes | UNPROVEN |
| manifests/load-scan.controller.ts | completeLoad | POST | ROLES | yes | UNPROVEN |
| manifests/manifests.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| manifests/manifests.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| manifests/manifests.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| manifests/manifests.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| manifests/manifests.controller.ts | receive | POST | ROLES | yes | UNPROVEN |
| manifests/manifests.controller.ts | createLinehaul | POST | ROLES | yes | UNPROVEN |
| manifests/manifests.controller.ts | getInboundManifests | GET | ROLES | yes | UNPROVEN |
| market-trends/market-trends.controller.ts | getTrends | GET | ROLES | yes | UNPROVEN |
| market-trends/market-trends.controller.ts | getInsight | POST | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | getOverview | GET | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | listTargets | GET | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | listWaterwayTerminals | GET | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | createWaterwayTerminal | POST | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | updateWaterwayDepth | PATCH | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | listFuelIndices | GET | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | recordFuelIndex | POST | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | listFxRates | GET | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | recordFxRate | POST | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | syncLiveFxRates | POST | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | listStandbySlots | GET | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | createStandbySlot | POST | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | updateStandbySlotStatus | PATCH | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | listSwitches | GET | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | simulateSwitch | POST | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | executeSwitch | POST | ROLES | yes | UNPROVEN |
| multimodal/multimodal.controller.ts | rollbackSwitch | POST | ROLES | yes | UNPROVEN |
| notifications/notifications.controller.ts | findAll | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| notifications/notifications.controller.ts | markRead | PATCH | ANY_AUTHENTICATED | no | UNPROVEN |
| notifications/notifications.controller.ts | markAllRead | POST | ANY_AUTHENTICATED | no | UNPROVEN |
| notifications/notifications.controller.ts | getPreferences | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| notifications/notifications.controller.ts | updatePreferences | PATCH | ANY_AUTHENTICATED | no | UNPROVEN |
| observability/metrics.controller.ts | scrape | GET | PUBLIC | no | UNPROVEN |
| observability/observability.controller.ts | clientError | POST | PUBLIC | no | UNPROVEN |
| observability/observability.controller.ts | integrityBeacon | GET | PUBLIC | no | UNPROVEN |
| okr/okr.controller.ts | list | GET | OWNER_ONLY | no | UNPROVEN |
| okr/okr.controller.ts | get | GET | OWNER_ONLY | no | UNPROVEN |
| okr/okr.controller.ts | createObjective | POST | OWNER_ONLY | no | UNPROVEN |
| okr/okr.controller.ts | updateObjective | PATCH | OWNER_ONLY | no | UNPROVEN |
| okr/okr.controller.ts | deleteObjective | DELETE | OWNER_ONLY | no | UNPROVEN |
| okr/okr.controller.ts | addKeyResult | POST | OWNER_ONLY | no | UNPROVEN |
| okr/okr.controller.ts | updateKeyResult | PATCH | OWNER_ONLY | no | UNPROVEN |
| okr/okr.controller.ts | deleteKeyResult | DELETE | OWNER_ONLY | no | UNPROVEN |
| order-flow/order-flow.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| order-flow/order-flow.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| order-flow/order-flow.controller.ts | getOne | GET | ROLES | yes | UNPROVEN |
| order-flow/order-flow.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| order-flow/order-flow.controller.ts | activate | POST | ROLES | yes | UNPROVEN |
| order-flow/order-flow.controller.ts | deactivate | POST | ROLES | yes | UNPROVEN |
| order-flow/order-flow.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| order-flow/order-flow.controller.ts | ingest | POST | ROLES | yes | UNPROVEN |
| order-flow/order-flow.controller.ts | logs | GET | ROLES | yes | UNPROVEN |
| otp/otp.controller.ts | sendOtp | POST | PUBLIC | no | UNPROVEN |
| otp/otp.controller.ts | verifyOtp | POST | PUBLIC | no | UNPROVEN |
| otp/otp.controller.ts | sendEmailOtp | POST | PUBLIC | no | UNPROVEN |
| otp/otp.controller.ts | verifyEmailOtp | POST | PUBLIC | no | UNPROVEN |
| owner/owner.controller.ts | listTenants | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | tenantPresence | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | listTenantsCommercial | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getTenant | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | tenantAnalytics | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | draftTenant | POST | OWNER_ONLY | no | PARTIAL: write path unit-tested (`owner.draft-tenant.spec.ts`: explicit field mapping, smuggled fields dropped, duplicate email 409). Input validated (`owner.draft-tenant.dto.spec.ts`: plan must be a billing plan, country ISO 3166-1, currency ISO 4217 operating code). Route-level test added (`owner.draft-tenant.route.spec.ts`: HTTP request through the production ValidationPipe and global prefix; unauthenticated refused before the service; invalid plan/country/currency refused before the service; smuggled fields stripped). Not proven here: the real OwnerAuthGuard JWT path. The route test stubs it, and asserts the @OwnerOnly metadata instead. |
| owner/owner.controller.ts | tenantAction | PATCH | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | impersonate | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | exitImpersonation | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | listTenantUsers | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | createTenantUser | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | activateTenant | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | deleteTenant | DELETE | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | resetUserPassword | PATCH | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | viewMode | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | platformMetrics | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | platformAnalytics | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | mrrMovement | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | liveOps | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | captureMrrSnapshot | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getAlerts | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | listAlerts | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | runAlerts | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | runTrialCheck | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | resolveAlert | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | intelLatest | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | intelInsights | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | intelSweep | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | intelActions | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | intelActionStatus | PATCH | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | intelBuildPlan | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | intelCreateIssue | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | intelSuggestUpgrades | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | integrationHealth | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | observatoryStats | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | observatoryErrors | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | observatoryResolve | PATCH | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | observatoryRetriage | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getAudit | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getPlans | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getFeatureCatalog | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getAddonCatalog | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | buildQuote | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | updatePlan | PATCH | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | updateSubscription | PATCH | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getApprovalRequests | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | approveRequest | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getUpgradeRequests | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | approveUpgradeRequest | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | declineUpgradeRequest | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | rejectRequest | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | tenantCommercialSummary | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | addCommercialNote | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | updateCommercialStatus | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | updateSubscriptionOverride | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | createTenantQuote | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | createTenantInvoice | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | getApprovalRequests | GET | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | approveRequest | POST | OWNER_ONLY | no | UNPROVEN |
| owner/owner.controller.ts | rejectRequest | POST | OWNER_ONLY | no | UNPROVEN |
| paystack/paystack.controller.ts | initializePayment | POST | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | verifyPayment | GET | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | getPayments | GET | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | listPlans | GET | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | createPlan | POST | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | checkout | POST | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | verifySubscription | GET | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | subscribe | POST | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | getSubscription | GET | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | cancelSubscription | POST | ROLES | no | UNPROVEN |
| paystack/paystack.controller.ts | handleWebhook | POST | PUBLIC | no | UNPROVEN |
| port-intel/port-intel.controller.ts | congestion | GET | ROLES | no | UNPROVEN |
| port-intel/port-intel.controller.ts | ports | GET | ROLES | no | UNPROVEN |
| port-intel/port-intel.controller.ts | budget | GET | ROLES | no | UNPROVEN |
| process-control/process-control.controller.ts | getProcessBook | GET | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | getEnabled | GET | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | listDefinitions | GET | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | createDefinition | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | getDefinition | GET | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | createVersion | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | updateVersionSteps | PATCH | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | transitionVersion | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | listInstances | GET | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | startInstance | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | getInstance | GET | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | completeStep | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | recordOutcome | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | listIncidents | GET | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | raiseIncident | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | resolveIncident | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | proposeSolution | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | resolveSolution | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | proposeChange | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | reviewChange | POST | ROLES | yes | UNPROVEN |
| process-control/process-control.controller.ts | listAudit | GET | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | getEnabled | GET | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | listProducts | GET | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | createProduct | POST | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | getProduct | GET | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | updateProduct | PATCH | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | submitProduct | POST | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | approveProduct | POST | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | listVariants | GET | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | createVariant | POST | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | updateVariant | PATCH | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | approveVariant | POST | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | allocateSku | POST | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | addAlias | POST | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | removeAlias | PUT | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | resolveAlias | GET | ROLES | yes | UNPROVEN |
| product-master/product-master.controller.ts | listAudit | GET | ROLES | yes | UNPROVEN |
| public-tools/public-tools.controller.ts | rates | GET | PUBLIC | no | UNPROVEN |
| public-tools/public-tools.controller.ts | searchHsCodes | GET | PUBLIC | no | UNPROVEN |
| public-tools/public-tools.controller.ts | estimate | POST | PUBLIC | no | UNPROVEN |
| push/push.controller.ts | key | GET | PUBLIC | no | UNPROVEN |
| push/push.controller.ts | subscribe | POST | PUBLIC | no | UNPROVEN |
| push/push.controller.ts | unsubscribe | POST | PUBLIC | no | UNPROVEN |
| quotes/quotes.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| quotes/quotes.controller.ts | metrics | GET | ROLES | yes | UNPROVEN |
| quotes/quotes.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| quotes/quotes.controller.ts | accept | PATCH | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | codes | GET | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | windows | GET | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | preview | POST | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | acknowledge | POST | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | propose | POST | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | accept | POST | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | confirm | POST | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | allocate | POST | ROLES | yes | UNPROVEN |
| rail/rail-change.controller.ts | close | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | overview | GET | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | listReports | GET | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | getReport | GET | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | createReport | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | updateReport | PATCH | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | issueReport | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | signOff | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | runEscalation | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | logDeviation | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | updateDeviation | PATCH | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | reviewDeviation | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | resolveDeviation | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | lodgeDispute | POST | ROLES | yes | UNPROVEN |
| rail/rail-handshake.controller.ts | removeDeviation | DELETE | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | issue | POST | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | amend | POST | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | depart | POST | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | arrive | POST | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | close | POST | ROLES | yes | UNPROVEN |
| rail/rail-manifest.controller.ts | cancel | POST | ROLES | yes | UNPROVEN |
| rail/rail-occurrence.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-occurrence.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| rail/rail-occurrence.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| rail/rail-occurrence.controller.ts | notify | POST | ROLES | yes | UNPROVEN |
| rail/rail-occurrence.controller.ts | investigate | POST | ROLES | yes | UNPROVEN |
| rail/rail-occurrence.controller.ts | preliminary | POST | ROLES | yes | UNPROVEN |
| rail/rail-occurrence.controller.ts | close | POST | ROLES | yes | UNPROVEN |
| rail/rail-optimizer.controller.ts | run | POST | ROLES | yes | UNPROVEN |
| rail/rail-optimizer.controller.ts | apply | POST | ROLES | yes | UNPROVEN |
| rail/rail-possession.controller.ts | conflicts | GET | ROLES | yes | UNPROVEN |
| rail/rail-possession.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-possession.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| rail/rail-possession.controller.ts | cancel | POST | ROLES | yes | UNPROVEN |
| rail/rail-possession.controller.ts | complete | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | corridors | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | yards | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | referenceStatus | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | contacts | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | selfScreeningQuestions | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | envelopeCheck | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | overview | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | listCapacity | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | capacityPreview | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | upsertCapacity | PUT | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | deleteCapacity | DELETE | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | compliance | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | createDoc | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | verifyDoc | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | revokeDoc | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | readiness | GET | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | selfScreening | PUT | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | submit | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | assess | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | conflict | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | resolveConflict | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | allocate | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | reject | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | expire | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | operated | POST | ROLES | yes | UNPROVEN |
| rail/rail-slot.controller.ts | link | POST | ROLES | yes | UNPROVEN |
| rail/rail-tariff.controller.ts | status | GET | ROLES | yes | UNPROVEN |
| rail/rail-tariff.controller.ts | ancillary | GET | ROLES | yes | UNPROVEN |
| rail/rail-tariff.controller.ts | preview | POST | ROLES | yes | UNPROVEN |
| rail/rail-tariff.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-tariff.controller.ts | calculate | POST | ROLES | yes | UNPROVEN |
| rail/rail-tariff.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| rail/rail-tariff.controller.ts | invoiceDraft | POST | ROLES | yes | UNPROVEN |
| rail/rail-telemetry.controller.ts | ingest | POST | PUBLIC | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | ingestBulk | POST | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | listDevices | GET | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | createDevice | POST | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | points | GET | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | summary | GET | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | updateDevice | PATCH | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | rotateToken | POST | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | listAlerts | GET | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | acknowledge | POST | ROLES | no | UNPROVEN |
| rail/rail-telemetry.controller.ts | resolve | POST | ROLES | no | UNPROVEN |
| rail/rail-timetable-owner.controller.ts | importSharedTimetable | POST | PUBLIC | no | UNPROVEN |
| rail/rail-timetable-owner.controller.ts | listSharedTimetables | GET | PUBLIC | no | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | shared | GET | PUBLIC | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | sharedAck | POST | PUBLIC | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | summary | GET | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | book | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | assignDriver | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | arrive | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | startLoading | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | complete | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | noShow | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | cancel | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | reschedule | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | share | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | revokeShare | DELETE | ROLES | yes | UNPROVEN |
| rail/rail-truck-appointments.controller.ts | replanDay | POST | ROLES | yes | UNPROVEN |
| rail/rail-truck-window-changes.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-truck-window-changes.controller.ts | board | GET | ROLES | yes | UNPROVEN |
| rail/rail-truck-window-changes.controller.ts | kpis | GET | ROLES | yes | UNPROVEN |
| rail/rail-truck-window-changes.controller.ts | gatePolicies | GET | ROLES | yes | UNPROVEN |
| rail/rail-truck-window-changes.controller.ts | upsertGatePolicy | PUT | ROLES | yes | UNPROVEN |
| rail/rail-truck-window-changes.controller.ts | history | GET | ROLES | yes | UNPROVEN |
| rail/rail-truck-window-changes.controller.ts | one | GET | ROLES | yes | UNPROVEN |
| rail/rail-truck-window-changes.controller.ts | ack | POST | ROLES | yes | UNPROVEN |
| rail/rail-weighbridge.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail-weighbridge.controller.ts | record | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | overview | GET | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | get | GET | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | dangerousGoods | GET | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | advance | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | cancel | DELETE | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | addWagon | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | removeWagon | DELETE | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | addLeg | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | handoffReadiness | GET | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | approveHandoffReadiness | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | advanceLeg | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | listHandoffs | GET | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | getHandoff | GET | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | createHandoff | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | addHandoffEvidence | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | verifyHandoffEvidence | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | evaluateHandoff | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | completeHandoff | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | importTimetable | POST | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | listTimetableImports | GET | ROLES | yes | UNPROVEN |
| rail/rail.controller.ts | listTimetableRows | GET | ROLES | yes | UNPROVEN |
| rate-cards/rate-cards.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| rate-cards/rate-cards.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| rate-cards/rate-cards.controller.ts | calculate | POST | ROLES | yes | UNPROVEN |
| rate-cards/rate-cards.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| rate-cards/rate-cards.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| rate-shopping/rate-shopping.controller.ts | compare | POST | ROLES | yes | UNPROVEN |
| rate-shopping/rate-shopping.controller.ts | carriers | GET | ROLES | yes | UNPROVEN |
| returns/returns-portal.controller.ts | getOrderForReturnByToken | GET | PUBLIC | no | UNPROVEN |
| returns/returns-portal.controller.ts | getOrderForReturn | GET | PUBLIC | no | UNPROVEN |
| returns/returns-portal.controller.ts | initiateReturn | POST | PUBLIC | no | UNPROVEN |
| returns/returns-portal.controller.ts | getReturnStatus | GET | PUBLIC | no | UNPROVEN |
| returns/returns-portal.controller.ts | getDropoffLocations | GET | PUBLIC | no | UNPROVEN |
| returns/returns-portal.controller.ts | getQrData | GET | PUBLIC | no | UNPROVEN |
| returns/returns.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| returns/returns.controller.ts | stats | GET | ROLES | yes | UNPROVEN |
| returns/returns.controller.ts | insights | GET | ROLES | yes | UNPROVEN |
| returns/returns.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| returns/returns.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| returns/returns.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| returns/returns.controller.ts | transition | POST | ROLES | yes | UNPROVEN |
| returns/returns.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| route-optimization/route-optimization.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| route-optimization/route-optimization.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| route-optimization/route-optimization.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| route-optimization/route-optimization.controller.ts | getInsights | GET | ROLES | yes | UNPROVEN |
| routing/routing.controller.ts | optimize | POST | ROLES | yes | UNPROVEN |
| routing/routing.controller.ts | optimizeCollections | POST | ROLES | yes | UNPROVEN |
| routing/routing.controller.ts | optimizeDeliveries | POST | ROLES | yes | UNPROVEN |
| shipments/shipments.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| shipments/shipments.controller.ts | findLive | GET | ROLES | yes | UNPROVEN |
| shipments/shipments.controller.ts | health | GET | ROLES | yes | UNPROVEN |
| shipments/shipments.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| shipments/shipments.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| shipments/shipments.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| shipments/shipments.controller.ts | getRisk | GET | ROLES | yes | UNPROVEN |
| shipments/shipments.controller.ts | recalculateRisk | POST | ROLES | yes | UNPROVEN |
| smart-routing/smart-routing.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| smart-routing/smart-routing.controller.ts | findAll | GET | ROLES | yes | UNPROVEN |
| smart-routing/smart-routing.controller.ts | findOne | GET | ROLES | yes | UNPROVEN |
| smart-routing/smart-routing.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| smart-routing/smart-routing.controller.ts | activate | POST | ROLES | yes | UNPROVEN |
| smart-routing/smart-routing.controller.ts | complete | POST | ROLES | yes | UNPROVEN |
| smart-routing/smart-routing.controller.ts | cancel | POST | ROLES | yes | UNPROVEN |
| smart-routing/smart-routing.controller.ts | getSchedule | GET | ROLES | yes | UNPROVEN |
| sso/sso.controller.ts | getConfig | GET | ROLES | no | UNPROVEN |
| sso/sso.controller.ts | setConfig | PUT | ROLES | no | UNPROVEN |
| sso/sso.controller.ts | lookup | GET | PUBLIC | no | UNPROVEN |
| sso/sso.controller.ts | start | GET | PUBLIC | no | UNPROVEN |
| sso/sso.controller.ts | callback | GET | PUBLIC | no | UNPROVEN |
| sso/sso.controller.ts | exchange | POST | PUBLIC | no | UNPROVEN |
| support/support.controller.ts | ask | POST | ANY_AUTHENTICATED | no | UNPROVEN |
| support/support.controller.ts | suggestions | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| support/support.controller.ts | createTicket | POST | ANY_AUTHENTICATED | no | UNPROVEN |
| support/support.controller.ts | listTickets | GET | ANY_AUTHENTICATED | no | UNPROVEN |
| support/support.controller.ts | updateTicket | PATCH | ANY_AUTHENTICATED | no | UNPROVEN |
| tracking/tracking.controller.ts | track | GET | PUBLIC | no | UNPROVEN |
| trip-costs/trip-costs.controller.ts | list | GET | ROLES | no | UNPROVEN |
| trip-costs/trip-costs.controller.ts | summary | GET | ROLES | no | UNPROVEN |
| trip-costs/trip-costs.controller.ts | create | POST | ROLES | no | UNPROVEN |
| trip-costs/trip-costs.controller.ts | remove | DELETE | ROLES | no | UNPROVEN |
| users/users.controller.ts | findByCompany | GET | ROLES | no | UNPROVEN |
| users/users.controller.ts | create | POST | ROLES | no | UNPROVEN |
| users/users.controller.ts | findOne | GET | ROLES | no | UNPROVEN |
| users/users.controller.ts | update | PATCH | ROLES | no | UNPROVEN |
| users/users.controller.ts | remove | DELETE | ROLES | no | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getDashboard | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getKpis | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getAiInsights | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | listWarehouses | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | createWarehouse | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getWarehouse | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | createZone | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | createBin | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | bulkCreateBins | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getInventory | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getInventorySummary | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | adjustStock | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | transferStock | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | suggestPutAway | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getReplenishment | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | createReceipt | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | receiveGoods | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | createPickOrder | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | assignPicker | PATCH | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | confirmPick | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | createCycleCount | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | submitCount | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | approveCount | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getMovements | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | createCrossDock | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | createWave | POST | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | getSlotting | GET | ROLES | yes | UNPROVEN |
| warehouse-management/warehouse.controller.ts | verifyScan | POST | ROLES | yes | UNPROVEN |
| waybills/waybills.controller.ts | printLabels | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | printLabel | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | findAll | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | findMyDeliveries | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | findRecent | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | deliveryQuality | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | create | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | batchScan | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | bulkImport | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | findOne | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | update | PATCH | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | assignDriver | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | requestRating | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | getPublicRating | GET | PUBLIC | no | UNPROVEN |
| waybills/waybills.controller.ts | submitRating | POST | PUBLIC | no | UNPROVEN |
| waybills/waybills.controller.ts | notifyCustomerEta | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | deliver | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | getReceipt | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | getAssist | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | publicView | GET | PUBLIC | no | UNPROVEN |
| waybills/waybills.controller.ts | getInbox | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | getInboxStats | GET | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | uploadInbox | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | commitInbox | POST | ROLES | no | UNPROVEN |
| waybills/waybills.controller.ts | deleteInbox | DELETE | ROLES | no | UNPROVEN |
| webhooks/webhooks.controller.ts | list | GET | ROLES | yes | UNPROVEN |
| webhooks/webhooks.controller.ts | create | POST | ROLES | yes | UNPROVEN |
| webhooks/webhooks.controller.ts | update | PATCH | ROLES | yes | UNPROVEN |
| webhooks/webhooks.controller.ts | remove | DELETE | ROLES | yes | UNPROVEN |
| webhooks/webhooks.controller.ts | deliveries | GET | ROLES | yes | UNPROVEN |
| whatsapp/whatsapp.controller.ts | getThreads | GET | ROLES | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | getSettings | GET | ROLES | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | compose | POST | ROLES | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | getMessages | GET | ROLES | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | sendMessage | POST | ROLES | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | templates | GET | ROLES | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | sendTemplate | POST | ROLES | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | registerNumber | POST | ROLES | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | verifyWebhook | GET | PUBLIC | no | UNPROVEN |
| whatsapp/whatsapp.controller.ts | handleWebhook | POST | PUBLIC | no | UNPROVEN |
