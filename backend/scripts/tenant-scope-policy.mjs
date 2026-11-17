/**
 * Tenant-scope policy — the reviewed decisions behind the scanner.
 *
 * The scanner reports database operations with no `companyId` in their `where`
 * clause. Most of those are not bugs. This file is where each one is either
 * explained or left to fail the build, and every entry carries the reason it
 * exists, because an allowlist without reasons is just a way of hiding things.
 *
 * Two rules keep it honest:
 *   1. A file may be listed only if it is genuinely cross-tenant by design —
 *      platform-owner surfaces, or code that runs before a tenant is known.
 *   2. An entry that no longer matches anything is a dead entry, and `--check`
 *      fails on it. Allowlists rot; this makes the rot visible instead of
 *      accumulating silent exemptions.
 */

/**
 * Files that operate across tenants deliberately.
 *
 * `reason` is required and is printed by the scanner, so a reviewer can argue
 * with the decision rather than with a bare exception.
 */
/**
 * Whether a transaction-client receiver in `methodText` can only have come
 * from `withTenant`.
 *
 * Both scanners answer the same question — is this call running on a
 * connection that carries `app.company_id`? — and they must answer it the same
 * way, or the coverage number and the audit report contradict each other on
 * the same line of code. So the rule lives here, once, and neither scanner
 * keeps its own copy of it.
 *
 * The claim it qualifies is "a Prisma.TransactionClient parameter can only
 * have been obtained from withTenant". True in this codebase, with three
 * holes:
 *
 *  - `$transaction` hands out a transaction client with NO app.company_id.
 *  - `const db = tx ?? this.prisma` is typed a transaction client and on one
 *    of its two branches is the bare one.
 *  - `find(this.prisma)` passes the bare one as an argument.
 *
 * The last two are the same trap in two spellings, and both are in the tree:
 * rail-network#rungs passes this.prisma on its no-tenant branch, which is the
 * branch its policy entry exists to describe.
 */
export function callerTxIsTenantBound(receiver, methodText) {
  if (/\$transaction\s*\(/.test(methodText)) return false;
  if (new RegExp(`\\b${receiver}\\s*(?::[^=;\\n]*)?=[^;\\n]*\\bthis\\.prisma\\b`).test(methodText)) return false;
  if (/\(\s*this\.prisma\s*[,)]/.test(methodText)) return false;
  return true;
}

export const PLATFORM_SCOPE = [
  {
    file: 'src/owner/owner.service.ts',
    reason:
      'Platform owner. The whole module exists to act across tenants; scoping it to one company would remove its purpose.',
  },
  {
    file: 'src/okr/okr.service.ts',
    reason:
      "Platform-owner OKRs, not tenant data. The controller is @Controller('owner/okrs') behind OwnerAuthGuard and @OwnerOnly(); a tenant JWT cannot reach these routes, and the Objective/KeyResult models carry no companyId by design.",
  },
  {
    file: 'src/auth/auth.service.ts',
    reason:
      'Identity is resolved here, so there is no tenant yet. Login, token verification and password reset look up by email or token before any company is known.',
  },
  {
    file: 'src/webhooks/webhooks.service.ts',
    reason:
      'Deliveries are dispatched by the platform and keyed by endpoint. A webhook carries no tenant JWT, so the endpoint record is the scope.',
  },
  {
    file: 'src/paystack/paystack.service.ts',
    reason:
      'Payment callbacks arrive with a reference and no tenant context; the payment row is found by reference and carries its own companyId.',
  },
  {
    file: 'src/waybills/waybill-public.service.ts',
    reason:
      'Public rating and proof-of-delivery pages. A customer opens these from a link with no session and no JWT, so there is no tenant in scope until the row is found by its unguessable ratingToken — the same shape as a Paystack callback arriving with a reference. Only the token lookups are unscoped; once a row is read its companyId is known and every later query runs through withTenant, including the rating write. Split out of waybills.service.ts so the exception is this file and nothing else.',
  },
  {
    file: 'src/alerting/alerting.service.ts',
    reason:
      'platformAlert is platform-level, and the sweeps that deactivate companies iterate companies rather than being scoped to one.',
  },
  {
    file: 'src/ai/platform-protection.service.ts',
    reason: 'Platform-wide credential sweeps (expired refresh-token cleanup).',
  },
  {
    file: 'src/observability/observability.service.ts',
    reason:
      'Platform-wide error tracking, not tenant data. ErrorEvent.companyId is nullable and documented in the schema as an "optional tenant/user association" — a captured error may carry one, but the table is read and triaged as one platform-wide feed. Its two HTTP entry points (client-error ingest and the clone-tripwire beacon) are @Public() by design and carry no tenant; list/get/setResolved back the owner console. Scoping this to a company would make the ingest unable to record anything that happens before a tenant is known.',
  },
  {
    file: 'src/ai/integration-sentinel.service.ts',
    reason: 'Monitors integration health across every tenant by design.',
  },
  {
    file: 'src/common/guards/api-health-monitor.service.ts',
    reason:
      'Health probes sample one arbitrary row (take: 1) to check the database is reachable; there is no tenant in a health check.',
  },
];

/**
 * Fields that identify a row before any tenant is known.
 *
 * A lookup by these is how a tenant gets discovered, so the absence of
 * companyId is the point rather than the defect.
 */
export const IDENTITY_FIELDS = [
  'email',
  'emailLower',
  'normalizedEmail',
  'verifyToken',
  'resetToken',
  'ratingToken',
  'reference',
  'token',
  'phone',
  'apiKey',
  'shareToken',
  /**
   * A telemetry device looks ITSELF up by the hash of its ingest token
   * (X-Device-Token) before any tenant is known: `RailDevice.companyId` is a
   * column on the row this read returns, so there is nothing to set a context
   * to until it does. Possession of the token is the entitlement, and every
   * write that follows goes through `ingestPoints`, which is scoped to the
   * companyId this read produced.
   */
  'tokenHash',
  /**
   * The waybill's tracking token — the capability behind both the public
   * tracking page and the return portal.
   *
   * It is looked up globally, before a tenant is known, because the token is
   * the only thing an unauthentified recipient has; `Waybill.companyId` is a
   * column on the row the read returns, so there is nothing to set a context
   * to until it does. Possession of the token is the entitlement, and every
   * read and write that follows is scoped to the companyId this produced.
   *
   * Added so the two scanners agree. The isolation audit recognised the shape
   * already and called it `identity`; the coverage scanner did not, and
   * reported it `bare` — the same operation explained by one and flagged by
   * the other, which is worse than either answer alone.
   */
  'liveTrackingToken',
];

/**
 * Models with no `companyId` column at all, so no tenant can be scoped to them.
 *
 * This is a structural fact about the schema, not a judgement call: a row in
 * one of these tables cannot belong to a tenant, so wrapping the query in a
 * tenant context would assert something untrue. Listing them here is what
 * keeps them from showing up as unexplained findings.
 *
 * Deliberately named for the reason rather than for a category. The previous
 * name, HOUSEKEEPING_MODELS, described three of them (session tokens) and
 * mis-described the rest — an audit log is not housekeeping, it is
 * platform-wide on purpose.
 */
export const PLATFORM_MODELS = [
  // Session and credential storage: exists to be looked up by token.
  'refreshToken',
  'driverRefreshToken',
  'ownerRefreshToken',
  // Platform-wide audit trail. actorType records who acted; there is no tenant
  // to attribute it to, because the actor is often the platform owner.
  'auditLog',
  // Per-user preferences, keyed by userId @unique. There is no companyId on
  // the row — the user carries the tenant, not the preference.
  'notificationPreference',
];

/**
 * Why the three rail reference tables are NOT in PLATFORM_MODELS.
 *
 * They used to be, on the stated grounds that they are "industry-wide tables
 * seeded once, not per tenant" — true at the time, and true of their
 * companyId, which is absent. But each of them carries a `networkId`, and
 * `RailNetwork` carries a companyId, so a row in one of these tables does
 * belong to a tenant: indirectly, through its network.
 *
 * Listing the MODEL here excused every query on it, including reads that
 * crossed tenants — which is what four separate private `corridors()` helpers
 * were doing, returning every operator's corridors and axle-load limits to
 * every operator. The exemption that made that invisible outlived the fact it
 * was written about.
 *
 * The three genuinely unscoped queries left on these tables are the
 * "is the table seeded at all?" probes, and those are exempted by METHOD below
 * rather than by model, so the excuse cannot spread.
 */

/**
 * Individual methods reviewed and accepted, keyed `file#method`.
 *
 * This is the escape hatch, so it is the part most likely to be abused. The
 * rules: the reason must say why the caller can only ever pass a tenant-owned
 * id, and the entry dies (failing --check) the moment the method stops
 * producing findings.
 */
  const SWEEP_REASON =
    'Scheduled sweep across all tenants. NOTE: it does NOT iterate companies — it reads every due ' +
    'row in ONE cross-tenant query and then acts row by row, attributing each audit entry to that ' +
    "row's own companyId. That works only because app_tenant_guard admits a NULL app.company_id " +
    '("companyId" = app_tenant() OR (app_tenant() IS NULL AND NOT rls_strict)); it stops working ' +
    'the moment Phase 2 sets rls_strict. Making it Phase 2 safe means splitting it into one ' +
    'platform-privileged query for the distinct companyIds followed by a per-tenant withTenant for ' +
    'the reads and writes. Not done here: all three sweeps share this shape and it is one ' +
    'platform-wide change, not three service-local ones.';

export const METHOD_SCOPE = [
  // ── Cross-tenant cron sweeps ──────────────────────────────────────────────
  // These two read across every tenant on purpose: one vessel congestion feed
  // and one airport congestion feed serve the whole platform, and a scheduled
  // job has no tenant to scope by — there is no request and no JWT. Only the
  // sweep read is exempt. Every write it performs re-enters the tenant of the
  // row being updated (see withTenant(file.companyId, …) at each update), so
  // the exemption covers the read that has no tenant, not the writes that do.
  {
    file: 'src/forwarding/vessel-tracking.service.ts',
    method: 'monitorInTransitVessels',
    reason:
      'Scheduled congestion sweep across all ocean files. No tenant exists to scope by; the reads are the sweep.',
  },
  {
    file: 'src/forwarding/air-cargo-intelligence.service.ts',
    method: 'monitorInTransitFlights',
    reason:
      'Scheduled congestion sweep across all air files. No tenant exists to scope by; the reads are the sweep.',
  },
  {
    file: 'src/ai/competitive-intelligence.service.ts',
    method: 'weeklyIntelligenceSweep',
    reason:
      'Scheduled competitive-intelligence sweep. Enumerates active companies and then works per tenant; the enumeration is the job.',
  },
  {
    file: 'src/ai/competitive-intelligence.service.ts',
    method: 'runSweepForPlatform',
    reason:
      'Platform-wide intelligence sweep behind the owner surface. Enumerates active companies, then works per tenant.',
  },
  {
    file: 'src/ai/competitive-intelligence.service.ts',
    method: 'getActionItemsAny',
    reason:
      'Owner console. Aggregates action items across every company by design — intel is persisted per company, so the owner view has to read across them. Reached only through the owner surface; a tenant JWT cannot call it.',
  },
  {
    file: 'src/ai/competitive-intelligence.service.ts',
    method: 'setActionStatusAny',
    reason:
      'Owner console. Applies one decision to the sibling copies of an item across every company, so the aggregated owner view stays consistent. Reached only through the owner surface.',
  },
  {
    file: 'src/ai/competitive-intelligence.service.ts',
    method: 'getLatestReportAny',
    reason:
      'Owner console. Reads the newest intelligence report across companies rather than for one tenant.',
  },
  {
    file: 'src/ai/competitive-intelligence.service.ts',
    method: 'getInsightsAny',
    reason:
      'Owner console. Aggregates intelligence insights across companies for the platform view.',
  },
  {
    file: 'src/ai/ai-autonomy.service.ts',
    method: 'auditEmailLogistics',
    reason:
      'Scheduled sweep (@Cron 0 */4 * * *). It enumerates unresolved EmailHubItems across companies because a cron has no tenant; every write it performs then re-enters the owning tenant — promoteToWaybill opens withTenant(item.companyId) for the waybill create and the hub update. The exemption covers only the enumeration read.',
  },
  {
    file: 'src/integrations/integration-credential.service.ts',
    method: 'resolveCompanyByRef',
    reason:
      'Resolves the owning company FROM an inbound webhook routing key — the tenant is the answer, not an input, so there is nothing to filter on. Same shape as a Paystack callback arriving with a reference: the method returns companyId and every later query in the caller runs scoped to it. It selects companyId and nothing else.',
  },
  {
    file: 'src/integrations/integration-credential.service.ts',
    method: 'anyConfigured',
    reason:
      'Asks whether ANY tenant has configured a provider, so the answer is platform-wide by definition and there is no single company to scope by. Used only to gate the legacy single-tenant fallback in whatsapp.service.ts handleInboundMessage, which must stay reachable when the credential store is empty. It counts rows and discloses none. NOTE: this entry only became possible once the scanner learned to see `count` — before that it was unreportable, which is why the reason used to live in a code comment instead.',
  },
  {
    file: 'src/integrations/integration-credential.service.ts',
    method: 'findWhatsAppByVerifyToken',
    reason:
      "Meta's webhook verification handshake arrives as a GET carrying a verify token and no session — the tenant is what the lookup returns, not something it can filter on. It scans every tenant's stored token and compares them; the only caller (whatsapp.service.ts verifyWebhook) uses the result as the companyId for everything that follows. NOTE: the comparison is a plain ===, not a constant-time compare, though the safeEqual helper exists two files away. A timing side channel on a token this short is not the practical risk; the scan itself is the design.",
  },
  {
    file: 'src/sso/sso.service.ts',
    method: 'lookupByEmail',
    reason:
      'Public SSO login discovery. The tenant is derived from the email domain because the user has not authenticated yet — there is no session and no company to scope by. It selects companyId alone and returns only a start URL; no tenant row is disclosed.',
  },
  {
    file: 'src/ai/ai.watchdog.ts',
    method: 'handleAutomaticHealing',
    reason:
      'Platform health probe (@Cron EVERY_HOUR). It counts active companies and probes database connectivity across the platform, which is the whole point — there is no single tenant to scope by. It writes nothing tenant-owned. NOTE: this file is not a *.service.ts, so tenant-scope-audit does not scan it; tenant-context-coverage does, and this entry is live there. Do not delete it as "dead".',
  },
  {
    file: 'src/ai/competitive-intelligence.service.ts',
    method: 'generateBuildPlan',
    reason:
      'Owner console. Looks the item up by id alone because intel is stored per company and the owner view is cross-tenant. Reachable only from owner.controller.ts, which is @UseGuards(OwnerAuthGuard) + @OwnerOnly() — a tenant JWT cannot reach it, so the missing companyId is not an IDOR.',
  },
  {
    file: 'src/ai/competitive-intelligence.service.ts',
    method: 'createGithubIssue',
    reason:
      'Owner console, same shape and same guard as generateBuildPlan: reachable only from owner.controller.ts behind OwnerAuthGuard + @OwnerOnly().',
  },
  {
    file: 'src/autopilot/autopilot.service.ts',
    method: 'scheduledSweep',
    reason:
      'Scheduled autopilot sweep over every company that has autopilot enabled. Enumerates companies, then acts per tenant.',
  },
  {
    file: 'src/cod/cod-guardian.service.ts',
    method: 'dailyCashPositionAlert',
    reason:
      'Scheduled cash-position report. Enumerates active companies, then computes each tenant’s position in its own context.',
  },
  {
    file: 'src/esg/esg.service.ts',
    method: 'computeAll',
    reason: 'Scheduled ESG sweep. Enumerates active companies, then computes per tenant.',
  },
  {
    file: 'src/fleet-intelligence/fleet-intelligence.service.ts',
    method: 'dailySweep',
    reason: 'Scheduled fleet analysis. Enumerates companies, then calls generateReport(companyId) per tenant.',
  },
  {
    file: 'src/fleet-maintenance/fleet-maintenance.service.ts',
    method: 'dailyMaintenanceSweep',
    reason: 'Scheduled predictive-maintenance sweep. Enumerates active companies, then works per tenant.',
  },
  {
    file: 'src/invoices/invoices.service.ts',
    method: 'autoGenerateMonthlyInvoices',
    reason:
      'Monthly invoicing cron. Enumerates active companies, then generates each tenant’s invoices in its own context.',
  },
  {
    file: 'src/rail/rail-handshake.service.ts',
    method: 'scheduledEscalationSweep',
    reason:
      'Hourly escalation sweep over every operator’s active handshake reports. A report escalates on elapsed time, so the sweep cannot be scoped to one tenant without missing the others.',
  },
  {
    file: 'src/intelligence/predictive-delivery.service.ts',
    method: 'rebuildIntelligence',
    reason: 'Scheduled zone-statistics rebuild. Enumerates active companies, then rebuilds per tenant.',
  },
  {
    file: 'src/ai/ai-devops.service.ts',
    method: 'suggestPlatformUpgrades',
    reason:
      'Owner-facing platform upgrade suggestions. Reads every active company when no companyId is supplied, and only that company when one is — the platform view is the point of the method.',
  },

  // ── Shared reference data ─────────────────────────────────────────────────
  // These tables hold the rail network itself — corridors, yards, escalation
  // ladders — which is the same for every operator on the platform. There is
  // no companyId to filter on, and adding one would mean storing the same
  // corridor once per tenant and letting them drift apart.
  {
    // `rungs`, not `ladderFor`: the read moved into a private helper so both
    // ladderFor and the rung lookups share one boundary, and the policy entry
    // has to name the method that actually issues the query.
    file: 'src/rail/rail-network.service.ts',
    method: 'rungs',
    reason:
      'Rail escalation ladders are keyed by network, not by tenant, and rail_escalation_rungs has no companyId ' +
      'column — there is nothing to put in the where clause. Visibility is inherited from the parent network instead ' +
      '(the rung policy is an EXISTS against rail_networks), so the boundary has to be the connection: the method ' +
      'takes companyId and opens withTenant around the read, and that branch is counted contextualised, not by this ' +
      'entry. Without the context a tenant-owned network\'s rungs are invisible and the caller degrades silently to ' +
      'the built-in Transnet ladder — a tenant\'s escalation clock running on Transnet\'s thresholds. Only the ' +
      'no-tenant branch is exempt, and it can reach nothing but rows whose network is shared.',
  },
  {
    file: 'src/rail/rail-network.service.ts',
    method: 'defaultNetwork',
    reason:
      'Resolves the network assumed when a report names none. With a tenant it opens withTenant(companyId) and both ' +
      'reads are counted contextualised, not by this exemption. Only the no-tenant branch is exempt: it filters ' +
      '`companyId: null`, so it can return nothing but the shared platform presets, and there is no tenant to open a ' +
      'context for — `withTenant("")` refuses to run rather than isolate nothing. Phase 2 safe: ' +
      'app_tenant_guard_shared admits NULL-companyId rows with no context set, so the presets stay reachable.',
  },
  {
    file: 'src/rail/rail-network.service.ts',
    method: 'roleLabel',
    reason:
      'Resolves a role label for one network. With a tenant it opens withTenant(companyId) and the read is counted ' +
      'contextualised, not by this exemption. Only the no-tenant branch is exempt, and it is the same shape and the ' +
      'same argument as rungs and defaultNetwork above: it filters `companyId: null`, so it can return nothing but the ' +
      'shared platform presets, and there is no tenant to open a context for. The consequence of the presets being ' +
      'unreachable is a fallback to the built-in Transnet labels, which is a degradation the caller can see, not a ' +
      'silent wrong answer about another tenant.',
  },
  {
    file: 'src/rail/rail-slot.service.ts',
    method: 'yards',
    reason:
      'Private. Reads the shared rail-yard catalogue, falling back to YARD_CATALOG when the table is empty. rail_yard_specs is the one rail reference table with neither a companyId nor a networkId, so it really is shared.',
  },
  {
    file: 'src/rail/rail-change.service.ts',
    method: 'codes',
    reason:
      'Counts the whole table to ask whether it is seeded at all — the ONLY condition under which the CANCELLATION_CODE_CATALOG fallback is served. It must not be network-scoped: the question is about the table, not about this tenant. The read above it IS scoped, and the fallback fires only when the scoped read is empty AND this count is zero, so a tenant on another network gets [] rather than the full annexure.',
  },
  {
    file: 'src/rail/rail-tariff.service.ts',
    method: 'corridors',
    reason:
      'Counts the whole table to ask whether it is seeded at all, for the same reason as rail-change#codes: the CORRIDOR_CATALOG fallback must not fire merely because this tenant has no corridors on their network. The read it guards is network-scoped via RailNetworkService.scopeFor.',
  },
  {
    file: 'src/rail/rail-slot.service.ts',
    method: 'corridors',
    reason:
      'Same seeded-table probe as rail-tariff#corridors. The callback into CORRIDOR_CATALOG is a bootstrap for an empty table, not a substitute for scoping: without this count, one operator seeding any corridor would hand every other operator the whole catalog, gauge and axle-load limits included.',
  },
  {
    file: 'src/rail/rail-tariff.service.ts',
    method: 'ancillaryRows',
    reason:
      'Same seeded-table probe as rail-tariff#corridors, for the Annexure 40 catalogue. Unscoped on purpose, and the scoped read it guards is what decides what the tenant actually sees.',
  },

  // ── Resolving a tenant before one is known ────────────────────────────────
  {
    file: 'src/ecommerce/ecommerce.service.ts',
    method: 'resolveCompanyByShop',
    reason:
      'A Shopify webhook arrives with a shop domain and no tenant context. The company must be found by that domain — the same shape as a Paystack callback arriving with a reference.',
  },
  {
    file: 'src/ecommerce/ecommerce.service.ts',
    method: 'resolveCompanyBySource',
    reason:
      'A WooCommerce webhook arrives with a source string and no tenant context. The company must be found by that source.',
  },
  {
    file: 'src/audit/audit.service.ts',
    method: 'list',
    reason:
      'AuditLog has no companyId column — it is the platform-wide immutable trail of owner actions (approve, suspend, plan change, impersonate). Its only caller is owner.service.ts, behind the owner surface; a tenant JWT cannot reach it. The tenant-facing trail is AuditTrailService, which is scoped.',
  },

  // ── Resolving a tenant before one is known ────────────────────────────────
  {
    file: 'src/driver-portal/driver-portal.service.ts',
    method: 'tenantFor',
    reason:
      'A driver-portal request carries a driver token, not a company token, so the company is not known until the driver row has been read — the same shape as a login looking a user up by email before any tenant exists. This is the single place that happens; every query after it runs in the tenant it returns. Resolving from the row rather than from a companyId in the JWT also keeps the boundary right if a driver is ever moved between companies.',
  },

  // ── Driver portal: the tenant is the DRIVER, not a company ────────────────
  // Every one of these is reached as `req.driver.id` from the driver JWT, so
  // the scope is the driver. companyId would be the wrong key here.
  {
    file: 'src/driver-portal/driver-portal.service.ts',
    method: 'updateGps',
    reason: 'Driver portal. The controller passes req.driver.id from the driver JWT; a driver writes their own GPS.',
  },
  {
    file: 'src/driver-portal/driver-portal.service.ts',
    method: 'getModes',
    reason: 'Driver portal, keyed by req.driver.id. Reads the calling driver’s own record and duty.',
  },
  {
    file: 'src/driver-portal/driver-portal.service.ts',
    method: 'getActiveDuty',
    reason: 'Driver portal, keyed by req.driver.id. Reads the calling driver’s own duty.',
  },
  {
    file: 'src/driver-portal/driver-portal.service.ts',
    method: 'getWorkForDuty',
    reason: 'Driver portal, keyed by req.driver.id. Reads the calling driver’s own duty.',
  },
  {
    file: 'src/driver-portal/driver-portal.service.ts',
    method: 'markRead',
    reason:
      'Driver portal. Called only as markRead(req.driver.id), so both the driver lookup and the bulk update are confined to the calling driver. Guarded by the caller, not by companyId.',
  },

  // ── Private continuations of an already-scoped operation ─────────────────
  // These never receive a tenant because their caller already did the scoped
  // read and is handing them a row it owns.
  {
    file: 'src/fleet-maintenance/fleet-maintenance.service.ts',
    method: 'logService',
    reason:
      'Writes keyed by uniqueWhere built from the tenant-scoped logService(companyId, dto) input; the vehicle/driver were resolved in this method.',
  },
  {
    file: 'src/fleet-maintenance/fleet-maintenance.service.ts',
    method: 'predictForDriver',
    reason: 'Private. Called from the tenant-scoped prediction sweep with a driver already resolved inside the company.',
  },
  {
    file: 'src/fleet-maintenance/fleet-maintenance.service.ts',
    method: 'predictNextService',
    reason: 'Private continuation of logService(companyId, dto) — the service row was created in that scoped call.',
  },
  {
    file: 'src/fleet-maintenance/fleet-maintenance.service.ts',
    method: 'updateDriverNextService',
    reason: 'Private continuation of logService(companyId, dto) — the driver was resolved in that scoped call.',
  },
  {
    file: 'src/rail/rail.service.ts',
    method: 'gatherHandoffEvidence',
    reason: 'Private evidence gatherer; the handoff was resolved with companyId by its caller.',
  },
  {
    file: 'src/rail/rail.service.ts',
    method: 'findHandoffApproval',
    reason:
      'Reads AuditLog, which has no companyId column — it is the platform-wide immutable trail, so there is no tenant column to filter on. The key is targetId = legId, and every caller resolves that leg with companyId before asking for its approvals. The boundary is enforced one call up, not here.',
  },

  // ── Platform sweeps: cross-tenant, and NOT Phase 2 safe ──────────────────
  //
  // The reason is shared (SWEEP_REASON, declared above this array) because the
  // three sweeps share a shape. It used to read "it iterates companies", which
  // was never true of any of them — a justification that misdescribes the code
  // is worse than none, because the next reader trusts it and moves on.
  {
    file: 'src/rail/rail-slot.service.ts',
    method: 'runMobilisationSweep',
    reason: SWEEP_REASON,
  },
  {
    file: 'src/rail/rail-slot.service.ts',
    method: 'runComplianceExpirySweep',
    reason: SWEEP_REASON,
  },
  {
    file: 'src/rail/rail-possession.service.ts',
    method: 'runStatusSweep',
    reason: SWEEP_REASON,
  },

  // ── Public / unauthenticated surfaces: the identifier IS the secret ──────
  {
    file: 'src/logistics-ops/logistics-ops.service.ts',
    method: 'getTrackingTimeline',
    reason:
      'Public tracking. Unauthenticated by design, keyed by tracking number, and selects only journey fields — the absence of companyId is deliberate and documented on the method.',
  },
  {
    file: 'src/whatsapp/whatsapp.service.ts',
    method: 'handleInboundMessage',
    reason:
      'Legacy single-tenant fallback only, gated on !creds.anyConfigured(\'whatsapp\'). In any multi-tenant install the company is resolved from the phone_number_id instead and this branch never runs.',
  },
  {
    file: 'src/push/push.service.ts',
    method: 'wakeDriver',
    reason: 'Prunes dead push subscriptions by endpoint while iterating the driver’s own subscriptions.',
  },

  // ── Self-service on own record ───────────────────────────────────────────
  {
    file: 'src/notifications/notifications.service.ts',
    method: 'getPreferences',
    reason: 'Reads the calling user’s own preferences. NotificationPreference is keyed by a unique userId and holds no companyId.',
  },
  {
    file: 'src/companies/companies.service.ts',
    method: 'update',
    reason:
      'Ownership is enforced in the controller: it rejects id !== user.companyId and passes user.companyId, never the URL id. Verified against companies.controller.ts.',
  },

  // ── Token-gated public surfaces ─────────────────────────────────────────
  {
    file: 'src/dispatch/live-tracking-link.service.ts',
    method: 'getTrackingData',
    reason:
      'Unauthenticated by design: this is the recipient-facing tracking page. The unguessable liveTrackingToken IS the authorisation, and no companyId exists until that row has been read — the same shape as a login looking a user up before a tenant is known. Everything the method reads AFTER the token resolves is scoped: the stops-ahead count runs in withTenant(waybill.companyId) and carries an explicit companyId it did not have before, so only the token lookup itself is bare.',
  },
  {
    file: 'src/invoices/public-invoice.controller.ts',
    method: 'viewInvoice',
    reason:
      'Unauthenticated by design: this is the client-facing invoice page. The unguessable publicToken IS the authorisation — closing the earlier IDOR where any invoice was viewable by id alone — and no companyId exists until that row has been read, the same shape as a login looking a user up before a tenant is known. The company branding read immediately after it is scoped to withTenant(inv.companyId), so only this one lookup is bare.',
  },

  // ── Consumer returns portal ──────────────────────────────────────────────
  // The portal is @Public() end to end: a customer arrives from a QR code on a
  // label with no login and no tenant. Three reads in it cannot be scoped,
  // because in each the companyId is only known once the row is in hand. They
  // are listed individually rather than exempting the whole controller,
  // because the rest of the controller IS scoped and the distinction matters:
  //   - getDropoffLocations  scoped — the companyId is in the URL
  //   - initiateReturn       the waybill lookup is bare, the duplicate check
  //                          and the INSERT are scoped to waybill.companyId
  //   - getOrderForReturn    the waybill lookup is bare, the existing-return
  //                          read is scoped to waybill.companyId
  // A bare exemption here also means "runs under flowops_platform": under
  // strict RLS an unscoped read returns nothing, so these are not merely
  // unscoped by choice, they would 404 without the permissive role.
  {
    file: 'src/returns/returns-portal.controller.ts',
    method: 'resolveWaybillByTracking',
    reason:
      'Unauthenticated by design: this is the QR-code entry point to the returns portal, and no companyId exists until the waybill has been read. The lookup cannot be scoped, so the protection is the ambiguity guard instead of a tenant filter: tracking numbers are only @@unique([trackingNumber, companyId]) and are allocated per company from a count, so the same number recurs across tenants routinely. The method deliberately reads take: 2 and REFUSES when the number matches more than one company, rather than returning an arbitrary tenant\'s recipient name, phone and address. Note this makes the number a weaker authorisation than liveTrackingToken or publicToken: it is sequential and printed on the label, and the portal is not throttled. Keying the portal on Waybill.liveTrackingToken (already @unique) plus a @Throttle is the durable fix and is called out for a follow-up; this entry is the safe behaviour until then.',
  },
  {
    file: 'src/returns/returns-portal.controller.ts',
    method: 'initiateReturn',
    reason:
      'Unauthenticated by design: a customer submits a return from a QR code with no session. The waybill is looked up by id because no companyId is known yet; the id is a cuid, so it is the authorisation here in the same way a public token is. Everything that follows that read is scoped — the duplicate check and the INSERT now share withTenant(waybill.companyId), which also closes a check-then-insert race that let a double-submit create two open returns for one waybill, and is required for the write to pass the policy\'s WITH CHECK at all. Only the resolving lookup is bare.',
  },
  {
    file: 'src/api/api-key.guard.ts',
    method: 'canActivate',
    reason:
      'Unauthenticated by design: this is the credential check for the public API. The presented key is hashed and matched, and no companyId exists until that row is read — the same shape as auth.service.ts resolving a user at login, and unscopeable for the same reason. The write that follows IS scoped: the last-used stamp runs in withTenant(key.companyId), so only the resolving lookup is bare. Worth knowing the tenant-context scanner cannot see that write at all (a chained `.update(` on its own line is invisible to it), which is why this file has a test asserting the scope rather than relying on the scan.',
  },
  {
    file: 'src/returns/returns-portal.controller.ts',
    method: 'getReturnStatus',
    reason:
      'Unauthenticated by design: this is the customer\'s return-tracking page, reached from a link in their confirmation message. The return id is a cuid and IS the authorisation — there is no companyId to filter on before the row is read. The method performs no further database reads after it (the waybill tracking number and company branding come from the include), so there is nothing downstream left to scope.',
  },

  // ── Platform-owned rows: no tenant exists to scope by ───────────────────
  // Shared rail timetables are published by the owner surface for every
  // entitled tenant to read, and they carry companyId NULL. There is no tenant
  // for these two methods to be scoped to — the owner console has no company in
  // the request — and inventing one is worse than omitting it: naming a tenant
  // hides NULL rows from the shared policy, so the row would be invisible to
  // the very query writing it.
  //
  // LIMITATION, STATED: persistImport serves BOTH paths. Its tenant callers do
  // open a withTenant, through runInScope; only the owner call runs unscoped. A
  // per-method exemption is the finest grain this list offers, so it cannot
  // express that split — which means the ratchet is blind here and would not
  // catch a future removal of the tenant path's context. That guarantee is
  // carried by rail-timetable.service.spec.ts instead, which asserts the tenant
  // path opens exactly one context and that another tenant's import is
  // invisible. Do not treat this exemption as "reviewed, no context needed".
  {
    file: 'src/rail/rail-timetable.service.ts',
    method: 'persistImport',
    reason:
      'Writes either a tenant import (scoped, via runInScope -> withTenant) or a shared platform import (companyId NULL, no tenant exists). Static classification cannot distinguish the two call paths, so the tenant path is pinned by tests rather than by this list.',
  },
  {
    file: 'src/rail/rail-timetable.service.ts',
    method: 'listSharedImports',
    reason:
      'Owner console, behind OwnerAuthGuard: lists the platform\'s shared timetables, which are exactly the rows with companyId NULL. There is no tenant in the request to scope by, and the shared policy exposes these rows with no context set — including once Phase 2 turns rls_strict on.',
  },
];
