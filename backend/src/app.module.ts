import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { RedisModule } from './redis/redis.module';
import { ObservabilityModule } from './observability/observability.module';
import { MetricsModule } from './observability/metrics.module';
import { TracingModule } from './observability/tracing.module';
import { CronLockModule } from './common/cron-lock/cron-lock.module';
import { ScheduleModule } from '@nestjs/schedule';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { LoggerModule } from 'nestjs-pino';
import { buildLoggerParams } from './observability/logging';
import { ThrottlerModule } from '@nestjs/throttler';
import { APP_GUARD } from '@nestjs/core';
import { CsrfGuard } from './auth/cookies/csrf.guard';
import { AppController } from './app.controller';
import { PublicHealthController } from './common/health/public-health.controller';
import { PrismaModule } from './prisma/prisma.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { ThrottlerProxyGuard } from './common/guards/throttler-proxy.guard';
import { ApiShieldGuard } from './common/guards/api-shield.guard';
import { HealthSentinelService } from './common/guards/health-sentinel.service';
import { ApiHealthMonitorService } from './common/guards/api-health-monitor.service';

// Feature modules
import { AuthModule } from './auth/auth.module';
import { CompaniesModule } from './companies/companies.module';
import { UsersModule } from './users/users.module';
import { DriversModule } from './drivers/drivers.module';
import { BranchesModule } from './branches/branches.module';
import { WaybillsModule } from './waybills/waybills.module';
import { CollectionsModule } from './collections/collections.module';
import { TripCostsModule } from './trip-costs/trip-costs.module';
import { ClientsModule }     from './clients/clients.module';
import { ShipmentsModule } from './shipments/shipments.module';
import { ManifestsModule } from './manifests/manifests.module';
import { InvoicesModule } from './invoices/invoices.module';
import { RateCardsModule } from './rate-cards/rate-cards.module';
import { QuotesModule } from './quotes/quotes.module';
import { NotificationsModule } from './notifications/notifications.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { WhatsAppModule } from './whatsapp/whatsapp.module';
import { PaystackModule } from './paystack/paystack.module';
import { AiModule } from './ai/ai.module';
import { OwnerModule } from './owner/owner.module';
import { StorageModule } from './storage/storage.module';
import { ComplianceModule } from './common/compliance/compliance.module';
import { KpiModule } from './common/kpi/kpi.module';
import { GatewayModule } from './gateway/gateway.module';
import { PublicToolsModule } from './public-tools/public-tools.module';
import { EmailModule } from './email/email.module';
import { CodModule } from './cod/cod.module';
import { GeocodingModule } from './geocoding/geocoding.module';
import { RoutingModule } from './routing/routing.module';
import { EcommerceModule } from './ecommerce/ecommerce.module';
import { RateShoppingModule } from './rate-shopping/rate-shopping.module';
import { IntegrationsModule } from './integrations/integrations.module';
import { TrackingModule } from './tracking/tracking.module';
import { WebhooksModule } from './webhooks/webhooks.module';
import { ApiModule } from './api/api.module';
import { AuditModule } from './audit/audit.module';
import { ClaimsModule } from './claims/claims.module';
import { MaintenanceModule } from './maintenance/maintenance.module';
import { DriverPortalModule } from './driver-portal/driver-portal.module';
import { JourneysModule } from './journeys/journeys.module';
import { DockModule } from './dock/dock.module';
import { BookingPortalModule } from './booking-portal/booking-portal.module';
import { PushModule } from './push/push.module';
import { AlertingModule } from './alerting/alerting.module';
import { EmailHubModule } from './email-hub/email-hub.module';
import { CopilotModule } from './copilot/copilot.module';
import { BillingModule } from './billing/billing.module';
import { FeatureGuard } from './billing/feature.guard';
import { ForwardingModule } from './forwarding/forwarding.module';
import { RailModule } from './rail/rail.module';
import { OkrModule } from './okr/okr.module';
import { CarriersModule } from './carriers/carriers.module';
import { DisbursementsModule } from './disbursements/disbursements.module';
import { AccountingIntegrationsModule } from './accounting-integrations/accounting-integrations.module';
import { AutopilotModule } from './autopilot/autopilot.module';
import { SsoModule } from './sso/sso.module';
import { ReturnsModule } from './returns/returns.module';
import { AccountingModule } from './accounting/accounting.module';
import { SupportModule } from './support/support.module';
import { SlaModule } from './sla/sla.module';
import { EsgModule } from './esg/esg.module';
import { CourierManagementModule } from './courier-management/courier-management.module';
import { CustomerPortalModule } from './customer-portal/customer-portal.module';
import { LogisticsAnalyticsModule } from './logistics-analytics/logistics-analytics.module';
import { CommercialAnalyticsModule } from './commercial-analytics/commercial-analytics.module';
import { OtpModule } from './otp/otp.module';
import { WarehouseManagementModule } from './warehouse-management/warehouse-management.module'
import { ProcessControlModule } from './process-control/process-control.module'
import { ProductMasterModule } from './product-master/product-master.module';
import { FleetIntelligenceModule } from './fleet-intelligence/fleet-intelligence.module';
import { FleetMaintenanceModule } from './fleet-maintenance/fleet-maintenance.module';
import { DriverSafetyModule } from './driver-safety/driver-safety.module';
import { TripLegModule } from './driver-safety/trip-leg.module';
import { BorderDwellModule } from './driver-safety/border-dwell.module';
import { FieldRecordsModule } from './driver-safety/field-records.module';
import { LogisticsOpsModule } from './logistics-ops/logistics-ops.module';
import { CarbonModule } from './carbon/carbon.module';
import { RouteOptimizationModule } from './route-optimization/route-optimization.module';
import { DeliveryNotesModule } from './delivery-notes/delivery-notes.module';
import { OrderFlowModule } from './order-flow/order-flow.module';
import { SmartRoutingModule } from './smart-routing/smart-routing.module';
import { MarketTrendsModule } from './market-trends/market-trends.module';
import { EpodModule } from './epod/epod.module';
import { LiveTrackingModule } from './live-tracking/live-tracking.module';
import { DigitalPaymentsModule } from './digital-payments/digital-payments.module';
import { IntelligenceModule } from './intelligence/intelligence.module';
import { DispatchModule } from './dispatch/dispatch.module';
import { GeneralAverageModule } from './general-average/general-average.module';
import { MultimodalModule } from './multimodal/multimodal.module';
import { PortIntelModule } from './port-intel/port-intel.module';
import { AfcftaComplianceModule } from './afcfta-compliance/afcfta-compliance.module';

@Module({
  imports: [
    // Config loaded globally — all modules can inject ConfigService
    ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),

    // Structured JSON logs + x-request-id correlation. First in the list so
    // pino-http's middleware is mounted before the guards and controllers that
    // log; see observability/logging.ts.
    LoggerModule.forRoot(buildLoggerParams()),

    // Shared Redis connection for distributed one-time and idempotency state.
    RedisModule,
    // Global: Prometheus registry, /metrics, HTTP recorder, queue gauges.
    // Distinct from ObservabilityModule below, which is the CLAW error
    // intelligence console.
    MetricsModule,
    // HTTP spans. Independent of MetricsModule: traces push to a collector,
    // metrics are scraped, and either can be absent without the other failing.
    TracingModule,

    // Cron scheduling
    ScheduleModule.forRoot(),

    // Distributed cron lock. Global so every @Cron service can inject
    // CronLockService without 20 feature modules importing it individually.
    CronLockModule,

    // In-process event bus (enables @OnEvent decorators across modules)
    EventEmitterModule.forRoot(),

    // ── API rate limiting (anti-scrape / anti-abuse) ─────────────────────
    // Generous global backstop (600 req / 60s per client) that only trips on
    // bulk scraping or floods; sensitive routes set tighter @Throttle limits.
    // ttl is in milliseconds (throttler v5).
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 600 }]),

    // Database (global — exported PrismaService available everywhere)
    PrismaModule,

    // Plan entitlements + limit enforcement (global)
    BillingModule,

    // Freight forwarding (import/export — Enterprise, feature-gated)
    ForwardingModule,
    // Rail / intermodal coordination (RASA demo)
    RailModule,
    // OKRs — owner strategic cockpit
    OkrModule,
    CarriersModule,
    DisbursementsModule,

    // Storage (Cloudflare R2 — global)
    StorageModule,

    // Email (SendGrid — global, gracefully no-ops when key not set)
    EmailModule,

    // Geocoding (address -> coordinates; global, powers routing/map/ETA/tracking)
    GeocodingModule,
    CodModule,
    DriverPortalModule,
    JourneysModule,
    DockModule,
    BookingPortalModule,
    PushModule,

    // Route optimization (nearest-neighbour + 2-opt over geocoded stops)
    RoutingModule,

    // Public parcel tracking (no auth) + predictive ETA
    TrackingModule,

    // Tenant integration platform: outbound webhooks + public API (Shopify etc.)
    WebhooksModule,
    ApiModule,
    EcommerceModule,
    RateShoppingModule,
    // Per-tenant integration credentials (WhatsApp / Shopify / WooCommerce)
    IntegrationsModule,

    // Platform audit trail (global)
    AuditModule,
    ClaimsModule,
    MaintenanceModule,

    // Owner alerting engine (global)
    AlertingModule,
    EmailHubModule,
    CopilotModule,
    AccountingIntegrationsModule,
    AutopilotModule,
    SsoModule,
    // CLAW error intelligence (the /observability routes + capture interceptor).
    // Not to be confused with MetricsModule above.
    ObservabilityModule,
    SupportModule,
    SlaModule,
    EsgModule,
    CourierManagementModule,
    CustomerPortalModule,
    LogisticsAnalyticsModule,
    CommercialAnalyticsModule,
    WarehouseManagementModule,
    ProcessControlModule,
    ProductMasterModule,
    FleetIntelligenceModule,
    FleetMaintenanceModule,
    DriverSafetyModule,
    TripLegModule,
    BorderDwellModule,
    FieldRecordsModule,
    LogisticsOpsModule,
    CarbonModule,

    // CLAW Intel — competitive action items (#352–#356 + Detrack/Bringg parity)
    RouteOptimizationModule,
    DeliveryNotesModule,
    OrderFlowModule,
    SmartRoutingModule,
    MarketTrendsModule,
    EpodModule,
    LiveTrackingModule,
    DigitalPaymentsModule,

    // Predictive Delivery Intelligence (AI-powered, self-learning)
    IntelligenceModule,

    // Smart Auto-Dispatch + Customer Live Tracking
    DispatchModule,
    GeneralAverageModule,
    MultimodalModule,
    PortIntelModule,
    AfcftaComplianceModule,

    OtpModule,

    // Domain modules
    AuthModule,
    CompaniesModule,
    UsersModule,
    DriversModule,
    BranchesModule,
    WaybillsModule,
    CollectionsModule,
    TripCostsModule,
    ClientsModule,
    ShipmentsModule,
    ReturnsModule,
    ManifestsModule,
    InvoicesModule,
    AccountingModule,
    RateCardsModule,
    QuotesModule,
    NotificationsModule,
    DashboardModule,
    WhatsAppModule,
    PaystackModule,
    AiModule,
    OwnerModule,

    // Real-time Socket.IO gateway
    // Shared, cross-cutting policy services (@Global):
    //  - ComplianceModule: ONE driver-compliance policy for every dispatch,
    //    assignment and route-creation path.
    //  - KpiModule: safe aggregation (null — never a bogus 0% — on no data).
    ComplianceModule,
    KpiModule,
    GatewayModule,

    // ── Public freight tools ──────────────────────────────────────────────
    // Unauthenticated calculators (landed cost, HS lookup). Prospects use
    // them before they have an account; that is the point of them.
    PublicToolsModule,
  ],
  controllers: [AppController, PublicHealthController],
  providers: [
    // API Shield — first line of defence (injection, XSS, bot detection)
    { provide: APP_GUARD, useClass: ApiShieldGuard },

    // Apply JwtAuthGuard globally — all routes need a valid token
    // unless decorated with @Public()
    { provide: APP_GUARD, useClass: JwtAuthGuard },

    // Apply RolesGuard globally — only enforced when @Roles() is present
    { provide: APP_GUARD, useClass: RolesGuard },

    // Plan-entitlement guard globally — no-ops unless @RequireFeature() is
    // present, and passes @Public() routes. This is the server-side
    // enforcement behind the frontend <RequireFeature> UX gate (which fails
    // open on network errors): every paid capability must declare its
    // feature here so direct API calls cannot bypass the plan.
    { provide: APP_GUARD, useClass: FeatureGuard },

    // Rate limiting runs last so authenticated requests are tracked per-user
    { provide: APP_GUARD, useClass: ThrottlerProxyGuard },

    // CSRF for cookie-authenticated state changes. No-ops unless
    // AUTH_COOKIE_MODE is `dual` or `on`, because with no cookies issued there
    // is no cookie-authenticated request to protect — and enforcing it earlier
    // would break every existing header-based client.
    { provide: APP_GUARD, useClass: CsrfGuard },

    // Health Sentinel — background health monitoring (not a guard, but a service)
    HealthSentinelService,

    // API Health Monitor — tests all critical cycles every 10 minutes
    ApiHealthMonitorService,
  ],
})
export class AppModule {}