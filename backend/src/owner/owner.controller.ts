import {
  Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, Req, Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags, ApiBearerAuth } from '@nestjs/swagger';
import { OwnerService } from './owner.service';
import { AlertingService } from '../alerting/alerting.service';
import { CompetitiveIntelligenceService } from '../ai/competitive-intelligence.service';
import { AiDevOpsService } from '../ai/ai-devops.service';
import { IntegrationSentinelService } from '../ai/integration-sentinel.service';
import { ObservabilityService } from '../observability/observability.service';
import { OwnerAuthGuard } from '../common/guards/owner-auth.guard';
import { CurrentUser } from '../common/decorators/user.decorator';
import { OwnerOnly } from '../common/decorators/owner-only.decorator';
import {
  clearTenantAccessCookie,
  cookieEnvironment,
  cookiesEnabled,
  OWNER_REFRESH_COOKIE,
  resolveCookieMode,
  setSessionCookies,
} from '../auth/cookies/auth-cookie.policy';
import {
  CreateTenantAdminDto,
  CreateTenantInvoiceDto,
  CreateTenantQuoteDto,
  DraftTenantDto,
  UpdateSubscriptionOverrideDto,
} from './dto/owner.dto';

/**
 * All owner routes require the platform-owner JWT.
 *
 * @OwnerOnly() (not @Public()) is what makes the global tenant JwtAuthGuard
 * stand down — OwnerAuthGuard then fails closed unless this metadata is present,
 * so an owner endpoint can never become anonymous by accident.
 */
@ApiTags('Owner (Platform Admin)')
@ApiBearerAuth()
@Controller('owner')
@UseGuards(OwnerAuthGuard)
@OwnerOnly()
export class OwnerController {
  constructor(
    private readonly svc: OwnerService,
    private readonly alerting: AlertingService,
    private readonly intel: CompetitiveIntelligenceService,
    private readonly devops: AiDevOpsService,
    private readonly sentinel: IntegrationSentinelService,
    private readonly observatory: ObservabilityService,
    private readonly config: ConfigService,
  ) {}

  private env() {
    return cookieEnvironment(this.config.get<string>('NODE_ENV'));
  }

  private cookieModeOn() {
    return cookiesEnabled(resolveCookieMode(this.config.get<string>('AUTH_COOKIE_MODE')));
  }

  @Get('tenants')
  listTenants(@Query() q: any) {
    return this.svc.listTenants(q);
  }

  // NOTE: must be declared BEFORE 'tenants/:id' so the literal 'presence'
  // segment isn't captured as an :id param.
  @Get('tenants/presence')
  tenantPresence() {
    return this.svc.getTenantPresence();
  }

  // A different path shape from 'tenants/:id' (this is /owner/tenants-commercial,
  // that is /owner/tenants/<id>), so unlike 'tenants/presence' above there is no
  // capture ambiguity here — it just reads better next to the other list routes.
  @Get('tenants-commercial')
  listTenantsCommercial() {
    return this.svc.listTenantCommercial();
  }

  @Get('tenants/:id')
  getTenant(@Param('id') id: string) {
    return this.svc.getTenant(id);
  }

  @Get('tenants/:id/analytics')
  tenantAnalytics(@Param('id') id: string) {
    return this.svc.tenantAnalytics(id);
  }

  @Post('tenants/draft')
  draftTenant(@Body() body: DraftTenantDto) {
    return this.svc.draftTenant(body);
  }

  @Patch('tenants/:id/action')
  tenantAction(
    @Param('id') id: string,
    @Body() body: { action: 'approve' | 'reject' | 'suspend'; reason?: string },
    @CurrentUser() owner: any,
  ) {
    return this.svc.tenantAction(id, body.action, { reason: body.reason }, owner);
  }

  /**
   * Start viewing a tenant as that tenant's admin.
   *
   * In cookie mode the switch happens entirely server-side:
   *   - the owner's own access token is parked in an HttpOnly backup cookie;
   *   - the response replaces `flowops_at` with the tenant token, so the browser
   *     starts acting as the tenant on its very next request;
   *   - the owner token is NOT returned in the body.
   *
   * That last point is the reason this endpoint had to change at all. The old
   * flow returned the tenant token and the client wrote it into local storage.
   * Keeping the owner token in a JS-readable backup for the duration of the
   * session would leave a more privileged credential exposed than the one the
   * migration removes — so the backup lives in the cookie and the browser never
   * sees either token.
   *
   * With cookies off, the response is byte-identical to before: the tenant token
   * in the body, the client's existing backup logic untouched.
   */
  @Post('impersonate/:tenantId')
  async impersonate(
    @Param('tenantId') tenantId: string,
    @CurrentUser() owner: any,
    @Req() req: any,
    @Res({ passthrough: true }) res: any,
  ) {
    const result = await this.svc.impersonate(tenantId, owner);
    if (!this.cookieModeOn()) return result;

    // No backup is taken. The owner's `flowops_owner_at` and `flowops_owner_rt`
    // cookies are deliberately left in place — they ARE the restore state, and
    // the exit endpoint reads the refresh one. Parking a third copy was the
    // earlier design; see the note on `clearTenantAccessCookie` for why it was
    // removed (it duplicated a credential, could not be revoked, and could not be
    // verified without a real browser).
    //
    // Drop the owner's tenant-facing cookies so nothing stale is presented
    // alongside the impersonation token, then install the tenant session.
    clearTenantAccessCookie(res, this.env());
    setSessionCookies(
      res,
      this.env(),
      { accessToken: result.access_token },
      { accessMs: 15 * 60_000, refreshMs: 7 * 24 * 60 * 60_000 },
    );

    return {
      ...result,
      // The tenant token must not be readable by JavaScript either — the cookie
      // now carries it, and returning it would hand back the hole we just closed.
      access_token: undefined,
      impersonation: {
        active: true,
        tenant: result.tenant,
        expiresInMinutes: result.expiresInMinutes,
      },
    };
  }

  /**
   * Stop impersonating and return to the owner's own session.
   *
   * The backup cookie is *revalidated*, not trusted: `restoreOwnerSession`
   * verifies the owner still exists and is still active before minting a fresh
   * token. A stolen or replayed backup cookie therefore cannot become a session
   * on its own — it only lets the server shorten the trip back.
   *
   * A fresh token is issued rather than reusing the parked one: the parked token
   * may be minutes from expiry, and handing back a nearly-dead credential at the
   * end of an impersonation is a logout disguised as a restore.
   */
  @Post('exit-impersonation')
  async exitImpersonation(@Req() req: any, @Res({ passthrough: true }) res: any) {
    if (!this.cookieModeOn()) {
      return { restored: false, reason: 'cookies_disabled' };
    }

    // The restore credential is the owner's REFRESH token, which already travelled
    // to this origin and is revocable. The access cookie is accepted as a fallback
    // only when it is an owner token, so a tenant session can never drive exit.
    const ownerRefresh = req?.cookies?.[OWNER_REFRESH_COOKIE];
    const session = await this.svc.restoreOwnerSession(ownerRefresh);

    // Clear the tenant session that impersonation installed.
    clearTenantAccessCookie(res, this.env());
    setSessionCookies(
      res,
      this.env(),
      { accessToken: session.access_token, refreshToken: session.refresh_token },
      { accessMs: 15 * 60_000, refreshMs: 7 * 24 * 60 * 60_000 },
    );

    return {
      restored: true,
      user: session.user,
      // Token stays in the cookie; the client only needs to know it worked.
    };
  }

  @Get('tenants/:id/users')
  listTenantUsers(@Param('id') id: string) {
    return this.svc.listTenantUsers(id);
  }

  @Post('tenants/:id/users')
  createTenantUser(@Param('id') id: string, @Body() body: CreateTenantAdminDto, @CurrentUser() owner: any) {
    return this.svc.createTenantAdmin(id, body, owner);
  }

  @Post('tenants/:id/activate')
  activateTenant(@Param('id') id: string, @CurrentUser() owner: any) {
    return this.svc.activateTenant(id, owner);
  }

  @Delete('tenants/:id')
  deleteTenant(@Param('id') id: string, @CurrentUser() owner: any) {
    return this.svc.deleteTenant(id, owner);
  }

  @Patch('users/:userId/password')
  resetUserPassword(@Param('userId') userId: string, @Body() body: { password: string }, @CurrentUser() owner: any) {
    return this.svc.resetTenantUserPassword(userId, body.password, owner);
  }

  @Get('view-mode/:id')
  viewMode(@Param('id') id: string) {
    return this.svc.viewModeContext(id);
  }

  @Get('platform-metrics')
  platformMetrics() {
    return this.svc.platformMetrics();
  }

  @Get('analytics')
  platformAnalytics() {
    return this.svc.platformAnalytics();
  }

  @Get('mrr-movement')
  mrrMovement() {
    return this.svc.mrrMovement();
  }

  @Get('ops/live')
  liveOps() {
    return this.svc.liveOps();
  }

  @Post('mrr-snapshot')
  captureMrrSnapshot() {
    return this.svc.captureMrrSnapshot();
  }

  @Get('ai-alerts')
  getAlerts() {
    return this.svc.getPlatformAlerts();
  }

  @Get('alerts')
  listAlerts(@Query() q: any) {
    return this.alerting.list(q?.includeResolved === 'true' || q?.includeResolved === true);
  }

  @Post('alerts/run')
  runAlerts() {
    return this.alerting.evaluate();
  }

  @Post('trials/check')
  runTrialCheck() {
    return this.alerting.processTrials();
  }

  @Post('alerts/:id/resolve')
  resolveAlert(@Param('id') id: string) {
    return this.alerting.resolve(id);
  }

  // ── Competitive Intelligence (platform-wide, owner-scoped) ────────────────
  @Get('intel/latest')
  intelLatest() {
    return this.intel.getLatestReportAny();
  }

  @Get('intel/insights')
  intelInsights(@Query('limit') limit?: string) {
    return this.intel.getInsightsAny(Number(limit) || 20);
  }

  @Post('intel/sweep')
  intelSweep() {
    return this.intel.runSweepForPlatform();
  }

  /** Open competitive-intel action items (set ?all=1 to include actioned). */
  @Get('intel/actions')
  intelActions(@Query('all') all?: string) {
    return this.intel.getActionItemsAny(all === '1');
  }

  /** Mark an action item open|resolved|dismissed (applies across all companies). */
  @Patch('intel/actions/:id')
  intelActionStatus(@Param('id') id: string, @Body() body: { status: string }) {
    return this.intel.setActionStatusAny(id, body?.status);
  }

  /** CLAW Build Planner — turn an action item into a grounded, buildable spec + agent prompt. */
  @Post('intel/actions/:id/build-plan')
  intelBuildPlan(@Param('id') id: string, @Body() body: { force?: boolean }) {
    return this.intel.generateBuildPlan(id, body?.force === true);
  }

  /** Stage 3 — open a real GitHub Issue in the FlowOps repo from the build plan. */
  @Post('intel/actions/:id/create-issue')
  intelCreateIssue(@Param('id') id: string) {
    return this.intel.createGithubIssue(id);
  }

  /** Run CLAW market-gap ideation → queue upgrade suggestions into Action items. */
  @Post('intel/suggest-upgrades')
  intelSuggestUpgrades() {
    return this.devops.suggestPlatformUpgrades();
  }

  /** CLAW Integration Sentinel — ping every external service; flag breakage into Action items. */
  @Get('health/integrations')
  integrationHealth() {
    return this.sentinel.runAndPersist();
  }

  // ── CLAW Observatory (self-hosted error intelligence) ─────────────────────
  @Get('observatory/stats')
  observatoryStats() {
    return this.observatory.stats();
  }

  @Get('observatory/errors')
  observatoryErrors(@Query('resolved') resolved?: string, @Query('source') source?: string, @Query('limit') limit?: string) {
    const r = resolved === 'true' ? true : resolved === 'false' ? false : undefined;
    return this.observatory.list({ resolved: r, source, limit: limit ? parseInt(limit, 10) : 100 });
  }

  @Patch('observatory/errors/:id/resolve')
  observatoryResolve(@Param('id') id: string, @Body() body: { resolved?: boolean }) {
    return this.observatory.setResolved(id, body?.resolved !== false);
  }

  @Post('observatory/errors/:id/retriage')
  observatoryRetriage(@Param('id') id: string) {
    return this.observatory.retriage(id);
  }

  @Get('audit')
  getAudit(@Query() q: any) {
    return this.svc.getAuditLog(q);
  }

  @Get('plans')
  getPlans() {
    return this.svc.getPlans();
  }

  @Get('feature-catalog')
  getFeatureCatalog() {
    return this.svc.getFeatureCatalog();
  }

  // ── Quote Machine ─────────────────────────────────────────────────────────
  @Get('addon-catalog')
  getAddonCatalog() {
    return this.svc.getAddonCatalog();
  }

  @Post('quote')
  buildQuote(
    @Body()
    body: {
      plan?: string;
      addons?: string[];
      customPriceZar?: number | null;
      companyName?: string | null;
      billingInterval?: 'month' | 'year';
    },
  ) {
    return this.svc.buildQuote(body);
  }

  @Patch('plans')
  updatePlan(@Body() body: { tenantId: string; plan: string }, @CurrentUser() owner: any) {
    return this.svc.updateTenantPlan(body.tenantId, body.plan, owner);
  }

  @Patch('subscription')
  updateSubscription(
    @Body() body: { tenantId: string; plan?: string; featureOverrides?: Record<string, boolean>; priceOverrideZar?: number | null },
    @CurrentUser() owner: any,
  ) {
    return this.svc.updateTenantSubscription(body.tenantId, body, owner);
  }

  @Get('approval-requests')
  getApprovalRequests(@Query() q: any) {
    return this.svc.getApprovalRequests(q);
  }

  @Post('approval-requests/:id/approve')
  approveRequest(@Param('id') id: string, @CurrentUser() owner: any) {
    return this.svc.approveRequest(id, owner);
  }

  // ── Plan upgrade requests (in-app, owner-approved) ────────────────────────
  @Get('plan-upgrade-requests')
  getUpgradeRequests(@Query() q: any) {
    return this.svc.getUpgradeRequests(q);
  }

  @Post('plan-upgrade-requests/:id/approve')
  approveUpgradeRequest(@Param('id') id: string, @CurrentUser() owner: any) {
    return this.svc.approveUpgradeRequest(id, owner);
  }

  @Post('plan-upgrade-requests/:id/decline')
  declineUpgradeRequest(@Param('id') id: string, @Body() body: { reason?: string }, @CurrentUser() owner: any) {
    return this.svc.declineUpgradeRequest(id, body?.reason, owner);
  }

  @Post('approval-requests/:id/reject')
  rejectRequest(@Param('id') id: string, @Body() body: { reason?: string }, @CurrentUser() owner: any) {
    return this.svc.rejectRequest(id, body?.reason, owner);
  }

  // ── Commercial ─────────────────────────────────────────────────────────
  //
  // Where each tenant STANDS commercially: status with a mandatory reason,
  // notes about the relationship, subscription overrides, and owner-raised
  // quotes and invoices. Owner-only; there is deliberately no tenant-scoped
  // read path to commercial notes.

  @Get('tenants/:id/commercial-summary')
  tenantCommercialSummary(@Param('id') id: string) {
    return this.svc.getTenantCommercialSummary(id);
  }

  @Post('tenants/:id/commercial-notes')
  addCommercialNote(
    @Param('id') id: string,
    @Body() body: { note?: string; tags?: unknown },
    @CurrentUser() owner: any,
  ) {
    return this.svc.addCommercialNote(id, body, owner);
  }

  @Post('tenants/:id/status')
  updateCommercialStatus(
    @Param('id') id: string,
    @Body() body: { status?: string; reason?: string },
    @CurrentUser() owner: any,
  ) {
    return this.svc.updateCommercialStatus(id, body, owner);
  }

  @Post('tenants/:id/subscription-override')
  updateSubscriptionOverride(@Param('id') id: string, @Body() body: UpdateSubscriptionOverrideDto, @CurrentUser() owner: any) {
    return this.svc.updateSubscriptionOverride(id, body, owner);
  }

  @Post('tenants/:id/quotes')
  createTenantQuote(@Param('id') id: string, @Body() body: CreateTenantQuoteDto, @CurrentUser() owner: any) {
    return this.svc.createTenantQuote(id, body, owner);
  }

  @Post('tenants/:id/invoices')
  createTenantInvoice(@Param('id') id: string, @Body() body: CreateTenantInvoiceDto, @CurrentUser() owner: any) {
    return this.svc.createTenantInvoice(id, body, owner);
  }
}

/**
 * Admin approval requests.
 *
 * These were reachable by ANY authenticated tenant user (the controller had no
 * guard and the global tenant guard only checks that a JWT exists), so a
 * finance user in one tenant could approve/reject another tenant's requests.
 * Approval is an owner decision: mark the controller owner-only and run the
 * owner guard, exactly like /owner/approval-requests.
 */
@ApiTags('Admin')
@ApiBearerAuth()
@Controller('admin')
@UseGuards(OwnerAuthGuard)
@OwnerOnly()
export class AdminController {
  constructor(private readonly svc: OwnerService) {}

  @Get('approval-requests')
  getApprovalRequests(@Query() q: any) {
    return this.svc.getApprovalRequests(q);
  }

  @Post('approval-requests/:id/approve')
  approveRequest(@Param('id') id: string, @CurrentUser() owner: any) {
    return this.svc.approveRequest(id, owner);
  }

  @Post('approval-requests/:id/reject')
  rejectRequest(@Param('id') id: string, @Body() body: { reason?: string }, @CurrentUser() owner: any) {
    return this.svc.rejectRequest(id, body?.reason, owner);
  }
}
