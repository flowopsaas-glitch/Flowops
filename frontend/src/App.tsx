import { useEffect, lazy, Suspense } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { io } from "socket.io-client";
import { getToken } from "./api/client";
import { FLOWOPS_WS_ORIGIN } from "./lib/env";

// Eager imports (initial shell)
import AppLayout from "./components/layout/AppLayout";
import OwnerLayout from "./components/layout/OwnerLayout";
import OwnerRoute from "./components/owner/OwnerRoute";
import ProtectedRoute from "./components/auth/ProtectedRoute";
import RequirePermission from "./components/auth/RequirePermission";
import Claims from "./pages/Claims";
import Maintenance from "./pages/Maintenance";
import DriverCompliance from "./pages/DriverCompliance";
import RequireFeature from "./components/auth/RequireFeature";
import RootRoute from "./components/auth/RootRoute";
import { ErrorBoundary } from "./components/ErrorBoundary";
import PageLoader from "./components/PageLoader";

// Lazy-loaded pages
const LoginPage = lazy(() => import("./pages/LoginPage"));
const SsoFinish = lazy(() => import("./pages/SsoFinish"));
const Dashboard = lazy(() => import("./pages/Dashboard"));
const Shipments = lazy(() => import("./pages/Shipments"));
const WaybillInbox = lazy(() => import("./pages/WaybillInbox"));
const Waybills = lazy(() => import("./pages/Waybills"));
const AskFlowOps = lazy(() => import("./pages/AskFlowOps"));
const Returns = lazy(() => import("./pages/Returns"));
const Accounting = lazy(() => import("./pages/Accounting"));
const Disbursements = lazy(() => import("./pages/Disbursements"));
const Clients = lazy(() => import("./pages/Clients"));
const Notifications = lazy(() => import("./pages/Notifications"));
const Collections = lazy(() => import("./pages/Collections"));
const OperationsDashboard = lazy(() => import("./pages/operations/OperationsDashboard"));
const PodDeliveries = lazy(() => import("./pages/PodDeliveries"));
const DriverDispatch = lazy(() => import("./pages/DriverDispatch"));
const RateCards = lazy(() => import("./pages/RateCards"));
const BillingBatches = lazy(() => import("./pages/BillingBatches"));
const FinanceDashboard = lazy(() => import("./pages/FinanceDashboard"));
const InvoiceDraftsPage = lazy(() => import("./pages/InvoiceDrafts"));
const ProofPayments = lazy(() => import("./pages/ProofPayments"));
const FleetDutyBoard = lazy(() => import("./pages/FleetDutyBoard"));
const TripLegsBoard = lazy(() => import("./pages/TripLegsBoard"));
const BorderDwellBoard = lazy(() => import("./pages/BorderDwellBoard"));
const SafetyIncidentDispatch = lazy(() => import("./pages/SafetyIncidentDispatch"));
const SafetyIncidentReport = lazy(() => import("./pages/SafetyIncidentReport"));
const TripDocumentPack = lazy(() => import("./pages/TripDocumentPack"));
const TransactionLog = lazy(() => import("./pages/TransactionLog"));
const TripsNotRecorded = lazy(() => import("./pages/TripsNotRecorded"));
const Invoices = lazy(() => import("./pages/Invoices"));
// Surfaces the tenant's shareable customer booking-portal + public tracking links.
const ClientPortalLinks = lazy(() => import("./pages/billing/ClientPortalLinks"));
const CreditControl     = lazy(() => import("./pages/CreditControl"));
const CODReconciliation = lazy(() => import("./pages/billing/CODReconciliation"));
const DriverWalletPage  = lazy(() => import("./pages/billing/DriverWalletPage"));
const RateShopping      = lazy(() => import("./pages/billing/RateShopping"));
const FieldDeliveryPage = lazy(() => import("./pages/FieldDeliveryPage"));
const DriverChatPage    = lazy(() => import("./pages/DriverChatPage"));
const CustomerServiceHub = lazy(() => import("./pages/CustomerServiceHub"));
const WarehouseHubPage  = lazy(() => import("./pages/WarehouseHubPage"));
const BillingPlans      = lazy(() => import("./pages/billing/BillingPlans"));
const BillingCallback   = lazy(() => import("./pages/billing/BillingCallback"));
const QuotesPage = lazy(() => import("./pages/QuotesPage"));
const AIControlTower = lazy(() => import("./pages/AIControlTower"));
const CompetitiveIntelligence = lazy(() => import("./pages/CompetitiveIntelligence"));
const Observatory = lazy(() => import("./pages/Observatory"));
const ForwardingConsole = lazy(() => import("./pages/forwarding/ForwardingConsole"));
const RailOperations = lazy(() => import("./pages/RailOperations"));
const MultimodalSwitchboard = lazy(() => import("./pages/MultimodalSwitchboard"));
const RailHandshake = lazy(() => import("./pages/RailHandshake"));
const RailTimetable = lazy(() => import("./pages/RailTimetable"));
const RailKpis = lazy(() => import("./pages/RailKpis"));
const RailCapacity = lazy(() => import("./pages/RailCapacity"));
const RailTariffs = lazy(() => import("./pages/RailTariffs"));
const RailRegister = lazy(() => import("./pages/RailRegister"));
const RailInvestment = lazy(() => import("./pages/RailInvestment"));
const RailOccurrence = lazy(() => import("./pages/RailOccurrence"));
const RailStatement = lazy(() => import("./pages/RailStatement"));
const RailCancellation = lazy(() => import("./pages/RailCancellation"));
const RailAccess = lazy(() => import("./pages/RailAccess"));
const RailEmergency = lazy(() => import("./pages/RailEmergency"));
const RailAgreement = lazy(() => import("./pages/RailAgreement"));
const RailCoverage = lazy(() => import("./pages/RailCoverage"));
const RailSources = lazy(() => import("./pages/RailSources"));
const ShipmentFilePage = lazy(() => import("./pages/forwarding/ShipmentFile"));
const SadcCorridorsPage = lazy(() => import("./pages/forwarding/SadcCorridors"));
const GeneralAveragePage = lazy(() => import("./pages/forwarding/GeneralAverage"));
const AutopilotConsole = lazy(() => import("./pages/enterprise/AutopilotConsole"));
const SupportAgent = lazy(() => import("./pages/SupportAgent"));
const CourierManagement = lazy(() => import("./pages/CourierManagement"));
const LogisticsAnalytics = lazy(() => import("./pages/LogisticsAnalytics"));
const CommercialAnalytics = lazy(() => import("./pages/CommercialAnalytics"));
const FleetIntelligence = lazy(() => import("./pages/FleetIntelligence"));
const SafetyZones = lazy(() => import("./pages/SafetyZones"));
const WarehouseManagement = lazy(() => import("./pages/WarehouseManagement"));
const WmsCrossDocking = lazy(() => import("./pages/wms/CrossDocking"));
const ProcessBookPage = lazy(() => import("./pages/ProcessBookPage"));
const ProductMasterPage = lazy(() => import("./pages/ProductMasterPage"));
const WmsWavePlanning = lazy(() => import("./pages/wms/WavePlanning"));
const WmsAISlotting = lazy(() => import("./pages/wms/AISlotting"));
const WmsBarcodeScan = lazy(() => import("./pages/wms/BarcodeScan"));
const CarrierManagement = lazy(() => import("./pages/CarrierManagement"));
const SsoSettings = lazy(() => import("./pages/enterprise/SsoSettings"));
const DepotsPage        = lazy(() => import("./pages/DepotsPage"));
const SettingsPage = lazy(() => import("./pages/Settings"));
const BrandingSettings = lazy(() => import("./pages/settings/BrandingSettings"));
const NotificationPreferences = lazy(
  () => import("./pages/settings/NotificationPreferences"),
);
const Integrations = lazy(() => import("./pages/settings/Integrations"));
const WhatsAppHub = lazy(() => import("./pages/automation/WhatsAppHub"));
const EmailHub = lazy(() => import("./pages/automation/EmailHub"));
const ClientQueries = lazy(() => import("./pages/communications/ClientQueries"));
const SuperAdminDashboard = lazy(() => import("./pages/owner/SuperAdminDashboard"));
const OwnerTenants = lazy(() => import("./pages/owner/OwnerTenants"));
const OwnerAccessManager = lazy(() => import("./pages/owner/OwnerAccessManager"));
const OwnerAudit = lazy(() => import("./pages/owner/OwnerAudit"));
const OwnerTenantDetail = lazy(() => import("./pages/owner/OwnerTenantDetail"));
const OwnerUpgradeRequests = lazy(() => import("./pages/owner/OwnerUpgradeRequests"));
const OwnerQuoteMachine = lazy(() => import("./pages/owner/OwnerQuoteMachine"));
const OwnerOkrs = lazy(() => import("./pages/owner/OwnerOkrs"));
const OwnerPresence = lazy(() => import("./pages/owner/OwnerPresence"));
const OwnerOpsMap = lazy(() => import("./pages/owner/OwnerOpsMap"));
const WaybillCapture = lazy(() => import("./pages/WaybillCapture"));
const BatchScan      = lazy(() => import("./pages/BatchScan"));
const BulkImport     = lazy(() => import("./pages/BulkImport"));
const DriverManifest = lazy(() => import("./pages/driver/DriverManifest"));
const DriverDutyHome = lazy(() => import("./pages/driver/DriverDutyHome"));
const TenantUsersRolesPage = lazy(() => import("./pages/admin/TenantUsersRolesPage"));
const TenantAdminHome = lazy(() => import("./pages/admin/TenantAdminHome"));
const ManifestsPage = lazy(() => import("./pages/ManifestsPage"));
const LoadScan = lazy(() => import("./pages/LoadScan"));
const RouteOptimizer = lazy(() => import("./pages/RouteOptimizer"));
const FleetMaintenance = lazy(() => import("./pages/FleetMaintenance"));
const DriverLeaderboard = lazy(() => import("./pages/DriverLeaderboard"));
const DriversManagement = lazy(() => import("./pages/DriversManagement"));
const HighRiskQueuePage = lazy(() => import("./pages/HighRiskQueuePage"));
const AIRouteOptimization = lazy(() => import("./pages/AIRouteOptimization"));
const DeliveryNotes = lazy(() => import("./pages/DeliveryNotes"));
const AfcftaCompliance = lazy(() => import("./pages/AfcftaCompliance"));
const PowerOutageStatus = lazy(() => import("./pages/PowerOutageStatus"));
const OrderFlowIntegrations = lazy(() => import("./pages/OrderFlowIntegrations"));
const SmartRouting = lazy(() => import("./pages/SmartRouting"));
const MarketTrends = lazy(() => import("./pages/MarketTrends"));
const ElectronicPodPage = lazy(() => import("./pages/ElectronicPod"));
const LiveTrackingDashboard = lazy(() => import("./pages/LiveTrackingDashboard"));
const DigitalPaymentsPage = lazy(() => import("./pages/DigitalPayments"));
const UserRolesPage = lazy(() => import("./pages/UsersRoles"));
const TermsPage = lazy(() => import('./pages/legal/TermsPage'));
const PrivacyPage = lazy(() => import('./pages/legal/PrivacyPage'));
const StatusPage = lazy(() => import('./pages/Status'));
const TrackingPage = lazy(() => import('./pages/TrackingPage'));
const GateAppointmentPage = lazy(() => import('./pages/GateAppointmentPage'));
const CustomerPortal = lazy(() => import("./pages/CustomerPortal"));
const CompanySetupPage = lazy(() => import('./pages/CompanySetup'));
const OnboardingWizard = lazy(() => import("./pages/OnboardingWizard"));
const EsgDashboard = lazy(() => import("./pages/EsgDashboard"));
const DriverHomePage   = lazy(() => import("./pages/driver/DriverHomePage"));
const SignupPage = lazy(() => import("./pages/Signup"));
const SignupMobilePage = lazy(() => import("./pages/SignupMobile"));
const VerifyEmailPage = lazy(() => import('./pages/VerifyEmail'));
const ResetPasswordPage = lazy(() => import('./pages/ResetPassword'));
const ForgotPasswordPage = lazy(() => import('./pages/ForgotPassword'));
const RatingPage   = lazy(() => import("./pages/RatingPage"));
const ReturnRequestPage = lazy(() => import("./pages/ReturnRequestPage"));
// Marketing pages
const LandingPage   = lazy(() => import("./pages/marketing/LandingPage"));
const FeaturesPage  = lazy(() => import("./pages/marketing/FeaturesPage"));
const PricingPage   = lazy(() => import("./pages/marketing/PricingPage"));
const SubcontractorPage = lazy(() => import("./pages/marketing/SubcontractorPage"));
const LandedCostCalculator = lazy(() => import("./pages/marketing/LandedCostCalculator"));
const HsCodeLookup = lazy(() => import("./pages/marketing/HsCodeLookup"));
const AdminApprovalDashboard = lazy(() => import("./pages/AdminApprovalDashboard"));
const SarsEdiSetup  = lazy(() => import("./pages/forwarding/SarsEdiSetup"));
const NotFoundPage  = lazy(() => import("./pages/NotFoundPage"));

export default function App() {
  useEffect(() => {
    // Backend EventsGateway runs on the default namespace (/).
    // Use a *function* for auth so every reconnect attempt reads the
    // current token from storage — this lets the socket auto-recover after
    // the user logs in without any explicit re-setup.
    const socket = io(FLOWOPS_WS_ORIGIN, {
      // Polling-first, then upgrade to WebSocket when the proxy allows it —
      // avoids a hard failure (and console 502) when the WS upgrade is blocked.
      transports: ["polling", "websocket"],
      auth: (cb: (data: Record<string, string>) => void) => {
        cb({ token: getToken?.() ?? '' });
      },
      autoConnect: true,
      // Keep retrying indefinitely — the gateway will accept once the user
      // has a valid tenant JWT (after login).  Without Infinity the socket
      // gives up before the user even reaches the dashboard.
      reconnectionAttempts: Infinity,
      reconnectionDelay: 3000,
      reconnectionDelayMax: 10000,
    });

    socket.on("connect", () => {
      // Connected successfully — no console noise in production.
    });

    socket.on("connect_error", (err) => {
      // "Invalid namespace" fires during NestJS hot-reload restarts (the /
      // namespace briefly disappears then reappears).  "xhr poll error" fires
      // when the backend is temporarily down.  Both are expected in dev and
      // produce no actionable output, so we filter them out.
      const silent = ['Invalid namespace', 'xhr poll error', 'timeout'];
      if (import.meta.env.DEV && getToken?.() && !silent.includes(err.message)) {
        console.warn(
          `WebSocket connection failed. Is the FlowOps backend running at ${FLOWOPS_WS_ORIGIN}?`,
          err.message,
        );
      }
    });

    // system-ui-heal listener REMOVED — it triggered unwanted full page reloads
    // whenever a backend cron perceived a "discrepancy". The reload caused UI
    // jumping and degraded user experience. If a real hot-reload is ever needed,
    // implement it via the PWA service-worker update prompt (already in place).

    return () => {
      socket.disconnect();
    };
  }, []);

  return (
    <ErrorBoundary>
      <Suspense fallback={<PageLoader />}>
        <Routes>
          <Route path="/" element={<RootRoute />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/signup" element={<SignupMobilePage />} />
          <Route path="/signup/classic" element={<SignupPage />} />
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/legal/terms" element={<TermsPage />} />
          <Route path="/legal/privacy" element={<PrivacyPage />} />
          <Route path="/status" element={<StatusPage />} />
          <Route path="/track" element={<TrackingPage />} />
          <Route path="/track/:trackingNumber" element={<TrackingPage />} />
          <Route path="/gate/:token" element={<GateAppointmentPage />} />
          <Route path="/portal/:companyId" element={<CustomerPortal />} />
          <Route path="/rate/:token" element={<RatingPage />} />
          <Route path="/returns/:returnToken" element={<ReturnRequestPage />} />
          <Route path="/sso/finish" element={<SsoFinish />} />
          <Route path="/setup" element={<CompanySetupPage />} />
          {/* Marketing pages — public, no auth required */}
          <Route path="/features" element={<FeaturesPage />} />
          <Route path="/pricing" element={<PricingPage />} />
          {/* Public freight tools — free, unauthenticated, top of funnel */}
          <Route path="/tools/landed-cost" element={<LandedCostCalculator />} />
          <Route path="/tools/hs-codes" element={<HsCodeLookup />} />
          <Route path="/last-mile" element={<SubcontractorPage />} />
          <Route path="/subcontractors" element={<SubcontractorPage />} />
          <Route path="/transport-operators" element={<SubcontractorPage />} />
          {/* Marketing root — shown to visitors going to /home explicitly */}
          <Route path="/home" element={<LandingPage />} />
          <Route
            path="/driver/portal"
            element={
              <div className="min-h-screen bg-[#07111f] flex items-center justify-center p-8">
                <div className="max-w-sm w-full rounded-[28px] border border-white/10 bg-white/[0.05] p-8 text-center">
                  <div className="text-5xl mb-4">🚚</div>
                  <h2 className="text-xl font-black text-white mb-2">Driver App</h2>
                  <p className="text-sm text-white/50 mb-6">
                    The driver app has moved to its own dedicated portal — installable as a PWA, works offline, and supports phone + PIN login.
                  </p>
                  <a
                    href="https://driver.flowop.work"
                    className="block w-full rounded-2xl bg-blue-600 py-4 text-sm font-black text-white hover:bg-blue-500 transition"
                  >
                    Open Driver Portal →
                  </a>
                  <p className="mt-4 text-[11px] text-white/25">driver.flowop.work</p>
                </div>
              </div>
            }
          />
          <Route path="/driver/manifest/:id" element={<DriverManifest />} />
          <Route path="/driver/duty" element={<DriverDutyHome />} />

          <Route element={<OwnerRoute />}>
            <Route element={<OwnerLayout />}>
              <Route path="/owner" element={<Navigate to="/owner/dashboard" replace />} />
              <Route path="/owner/dashboard" element={<SuperAdminDashboard />} />
              <Route path="/owner/tenants" element={<OwnerTenants />} />
              <Route path="/owner/tenants/:id" element={<OwnerTenantDetail />} />
              <Route path="/owner/upgrades" element={<OwnerUpgradeRequests />} />
              <Route path="/owner/quote" element={<OwnerQuoteMachine />} />
              <Route path="/owner/okrs" element={<OwnerOkrs />} />
              <Route path="/owner/presence" element={<OwnerPresence />} />
              <Route path="/owner/access" element={<OwnerAccessManager />} />
              <Route path="/owner/ops" element={<OwnerOpsMap />} />
              <Route path="/owner/audit" element={<OwnerAudit />} />
              <Route path="/owner/intel" element={<CompetitiveIntelligence />} />
              <Route path="/owner/observatory" element={<Observatory />} />
              <Route path="/owner/approvals" element={<AdminApprovalDashboard />} />
              {/* Approval queue is owner-only (@OwnerOnly / OwnerAuthGuard on backend). Keep /admin/approvals here under OwnerRoute so bookmarked URLs keep working for owners and never expose a broken 401 page to tenants. */}
              <Route path="/admin/approvals" element={<AdminApprovalDashboard />} />
            </Route>
          </Route>

          <Route element={<ProtectedRoute />}>
            <Route element={<AppLayout />}>
              <Route path="/" element={<Navigate to="/dashboard" replace />} />
              <Route path="/dashboard" element={<Dashboard />} />
              <Route path="/admin" element={<RequirePermission adminOnly><TenantAdminHome /></RequirePermission>} />
              <Route path="/shipments" element={<RequirePermission perm="shipments"><Shipments /></RequirePermission>} />
              <Route path="/waybills/inbox" element={<RequirePermission perm="waybillInbox"><WaybillInbox /></RequirePermission>} />
              <Route path="/waybills/scan" element={<RequirePermission perm="waybillInbox"><WaybillCapture /></RequirePermission>} />
              <Route path="/waybills/batch-scan" element={<RequirePermission perm="waybillInbox"><BatchScan /></RequirePermission>} />
              <Route path="/waybills/bulk-import" element={<RequirePermission perm="waybillInbox"><BulkImport /></RequirePermission>} />
              <Route path="/waybills" element={<RequirePermission perm="waybills"><Waybills /></RequirePermission>} />
              <Route path="/clients" element={<RequirePermission perm="clients"><Clients /></RequirePermission>} />
              <Route path="/notifications" element={<RequirePermission perm="notifications"><Notifications /></RequirePermission>} />
              <Route path="/collections" element={<RequirePermission perm="collections"><Collections /></RequirePermission>} />
              <Route path="/returns" element={<RequirePermission perm="returns"><RequireFeature feature="returns" name="Returns / RMA"><Returns /></RequireFeature></RequirePermission>} />
              <Route path="/operations" element={<RequirePermission perm="driverDispatch"><OperationsDashboard /></RequirePermission>} />
              <Route path="/warehouse"  element={<RequirePermission perm="waybillInbox"><WarehouseHubPage /></RequirePermission>} />
              <Route path="/driver-chat" element={<RequirePermission perm="driverDispatch"><DriverChatPage /></RequirePermission>} />
              <Route path="/customer-service" element={<RequirePermission perm="quotes"><CustomerServiceHub /></RequirePermission>} />
              <Route path="/field-delivery"   element={<RequirePermission perm="podDeliveries"><FieldDeliveryPage /></RequirePermission>} />
              <Route path="/pod-deliveries" element={<RequirePermission perm="podDeliveries"><PodDeliveries /></RequirePermission>} />
              <Route path="/driver-home"   element={<RequirePermission perm="podDeliveries"><DriverHomePage /></RequirePermission>} />
              <Route path="/driver-dispatch" element={<RequirePermission perm="driverDispatch"><DriverDispatch /></RequirePermission>} />
              <Route path="/dispatch" element={<RequirePermission perm="driverDispatch"><DriverDispatch /></RequirePermission>} />
              <Route path="/manifests" element={<RequirePermission perm="waybillInbox"><ManifestsPage /></RequirePermission>} />
              <Route path="/manifests/:id/load-scan" element={<RequirePermission perm="waybillInbox"><LoadScan /></RequirePermission>} />
              <Route path="/routes" element={<RequirePermission perm="driverDispatch"><RequireFeature feature="routeOptimization" name="Route Optimizer"><RouteOptimizer /></RequireFeature></RequirePermission>} />
              <Route path="/route-optimizer" element={<RequirePermission perm="driverDispatch"><RequireFeature feature="routeOptimization" name="Route Optimizer"><RouteOptimizer /></RequireFeature></RequirePermission>} />
              <Route path="/ai-route-optimization" element={<RequirePermission perm="driverDispatch"><RequireFeature feature="routeOptimization" name="AI Route Optimization"><AIRouteOptimization /></RequireFeature></RequirePermission>} />
              <Route path="/delivery-notes" element={<RequirePermission perm="driverDispatch"><RequireFeature feature="deliveryNotes" name="Delivery Notes"><DeliveryNotes /></RequireFeature></RequirePermission>} />
              <Route path="/order-flow" element={<RequirePermission adminOnly><RequireFeature feature="orderFlowIntegration" name="Order Flow Integrations"><OrderFlowIntegrations /></RequireFeature></RequirePermission>} />
              <Route path="/smart-routing" element={<RequirePermission perm="driverDispatch"><RequireFeature feature="smartRouting" name="Smart Routing"><SmartRouting /></RequireFeature></RequirePermission>} />
              <Route path="/market-trends" element={<RequirePermission adminOnly><RequireFeature feature="marketTrends" name="Market Trends"><MarketTrends /></RequireFeature></RequirePermission>} />
              <Route path="/epod" element={<RequirePermission perm="podDeliveries"><RequireFeature feature="epod" name="Electronic POD"><ElectronicPodPage /></RequireFeature></RequirePermission>} />
              <Route path="/live-tracking" element={<RequirePermission perm="driverDispatch"><RequireFeature feature="liveTracking" name="Live Tracking"><LiveTrackingDashboard /></RequireFeature></RequirePermission>} />
              <Route path="/digital-payments" element={<RequirePermission perm="invoices"><RequireFeature feature="digitalPayments" name="Digital Payments"><DigitalPaymentsPage /></RequireFeature></RequirePermission>} />
              <Route path="/fleet" element={<RequirePermission perm="driverDispatch"><FleetMaintenance /></RequirePermission>} />
              <Route path="/driver-leaderboard" element={<RequirePermission perm="driverDispatch"><DriverLeaderboard /></RequirePermission>} />
              <Route path="/drivers" element={<RequirePermission perm="driverDispatch"><DriversManagement /></RequirePermission>} />
              <Route path="/high-risk-queue" element={<RequirePermission perm="risksExceptions"><HighRiskQueuePage /></RequirePermission>} />
              <Route path="/security/high-risk" element={<RequirePermission perm="risksExceptions"><HighRiskQueuePage /></RequirePermission>} />
              <Route path="/user-roles" element={<RequirePermission perm="usersRoles"><UserRolesPage /></RequirePermission>} />
              <Route path="/settings/roles" element={<RequirePermission perm="usersRoles"><TenantUsersRolesPage /></RequirePermission>} />
              <Route path="/whatsapp" element={<RequirePermission perm="whatsapp"><RequireFeature feature="whatsapp" name="WhatsApp Hub"><WhatsAppHub /></RequireFeature></RequirePermission>} />
              <Route path="/communications/whatsapp" element={<RequirePermission perm="whatsapp"><RequireFeature feature="whatsapp" name="WhatsApp Hub"><WhatsAppHub /></RequireFeature></RequirePermission>} />
              <Route path="/email" element={<RequirePermission perm="email"><RequireFeature feature="emailHub" name="Email Hub"><EmailHub /></RequireFeature></RequirePermission>} />
              <Route path="/communications/email" element={<RequirePermission perm="email"><RequireFeature feature="emailHub" name="Email Hub"><EmailHub /></RequireFeature></RequirePermission>} />
              <Route path="/communications/client-queries" element={<RequirePermission perm="clientQueries"><ClientQueries /></RequirePermission>} />
              <Route path="/rate-cards" element={<RequirePermission perm="rateCards"><RateCards /></RequirePermission>} />
              <Route path="/billing-batches" element={<RequirePermission perm="billingBatches"><BillingBatches /></RequirePermission>} />
              <Route path="/proof-payments" element={<RequirePermission perm="invoices"><ProofPayments /></RequirePermission>} />
              <Route path="/fleet-duty" element={<RequirePermission perm="driverDispatch"><FleetDutyBoard /></RequirePermission>} />
              <Route path="/billing/batches" element={<RequirePermission perm="billingBatches"><BillingBatches /></RequirePermission>} />
              <Route path="/billing/plans"   element={<RequirePermission perm="invoices"><BillingPlans /></RequirePermission>} />
              <Route path="/billing/callback" element={<BillingCallback />} />
              <Route path="/settings/billing" element={<RequirePermission perm="invoices"><BillingPlans /></RequirePermission>} />
              <Route path="/rail" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailOperations /></RequireFeature></RequirePermission>} />
              <Route path="/multimodal" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Multimodal & Waterways"><MultimodalSwitchboard /></RequireFeature></RequirePermission>} />
              <Route path="/afcfta/compliance" element={<RequirePermission perm="afcftaCompliance"><RequireFeature feature="afcftaCompliance" name="AfCFTA Trade Compliance"><AfcftaCompliance /></RequireFeature></RequirePermission>} />
              <Route path="/afcfta/outage" element={<RequirePermission perm="afcftaCompliance"><RequireFeature feature="afcftaCompliance" name="Power-Outage Resilience"><PowerOutageStatus /></RequireFeature></RequirePermission>} />
              <Route path="/rail/handshake" element={<RequirePermission perm="railHandshake"><RequireFeature feature="rail" name="Rail & Intermodal"><RailHandshake /></RequireFeature></RequirePermission>} />
              <Route path="/rail/timetable" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailTimetable /></RequireFeature></RequirePermission>} />
              <Route path="/rail/kpis" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailKpis /></RequireFeature></RequirePermission>} />
              <Route path="/rail/slots" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailCapacity /></RequireFeature></RequirePermission>} />
              <Route path="/rail/tariffs" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailTariffs /></RequireFeature></RequirePermission>} />
              <Route path="/rail/register" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailRegister /></RequireFeature></RequirePermission>} />
              <Route path="/rail/investment" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailInvestment /></RequireFeature></RequirePermission>} />
              <Route path="/rail/occurrence" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailOccurrence /></RequireFeature></RequirePermission>} />
              <Route path="/rail/statement" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailStatement /></RequireFeature></RequirePermission>} />
              <Route path="/rail/cancellations" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailCancellation /></RequireFeature></RequirePermission>} />
              <Route path="/rail/access" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailAccess /></RequireFeature></RequirePermission>} />
              <Route path="/rail/emergency" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailEmergency /></RequireFeature></RequirePermission>} />
              <Route path="/rail/agreement" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailAgreement /></RequireFeature></RequirePermission>} />
              <Route path="/rail/coverage" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailCoverage /></RequireFeature></RequirePermission>} />
              <Route path="/rail/sources" element={<RequirePermission perm="rail"><RequireFeature feature="rail" name="Rail & Intermodal"><RailSources /></RequireFeature></RequirePermission>} />
              {/* Static segment before /forwarding/:id so "general-average" is
                  not captured as a shipment file id. */}
              <Route path="/forwarding/general-average" element={<RequirePermission adminOnly><RequireFeature feature="freightForwarding" name="Freight Forwarding"><GeneralAveragePage /></RequireFeature></RequirePermission>} />
              <Route path="/forwarding" element={<RequirePermission adminOnly><RequireFeature feature="freightForwarding" name="Freight Forwarding"><ForwardingConsole /></RequireFeature></RequirePermission>} />
              <Route path="/forwarding/sadc-corridors" element={<RequirePermission adminOnly><RequireFeature feature="freightForwarding" name="Freight Forwarding"><SadcCorridorsPage /></RequireFeature></RequirePermission>} />
              <Route path="/forwarding/:id" element={<RequirePermission adminOnly><RequireFeature feature="freightForwarding" name="Freight Forwarding"><ShipmentFilePage /></RequireFeature></RequirePermission>} />
              <Route path="/autopilot" element={<RequirePermission perm="aiControlTower"><RequireFeature feature="clawAutopilot" name="CLAW Autopilot"><AutopilotConsole /></RequireFeature></RequirePermission>} />
              <Route path="/settings/sso" element={<RequirePermission adminOnly><RequireFeature feature="sso" name="Single Sign-On"><SsoSettings /></RequireFeature></RequirePermission>} />
              <Route path="/finance" element={<RequirePermission perm="invoices"><FinanceDashboard /></RequirePermission>} />
              <Route path="/invoice-drafts" element={<RequirePermission perm="invoiceDrafts"><InvoiceDraftsPage /></RequirePermission>} />
              <Route path="/invoices" element={<RequirePermission perm="invoices"><Invoices /></RequirePermission>} />
              <Route path="/accounting" element={<RequirePermission perm="accounting"><RequireFeature feature="accounting" name="Accounting"><Accounting /></RequireFeature></RequirePermission>} />
              <Route path="/disbursements" element={<RequirePermission perm="accounting"><RequireFeature feature="accounting" name="Disbursements"><Disbursements /></RequireFeature></RequirePermission>} />
              {/* Client Portal Links — shareable customer booking-portal + public tracking links */}
              <Route path="/billing/client-portal-links" element={<RequirePermission perm="creditControl"><ClientPortalLinks /></RequirePermission>} />
              <Route path="/credit-control" element={<RequirePermission perm="creditControl"><CreditControl /></RequirePermission>} />
              <Route path="/cod" element={<RequirePermission perm="billingBatches"><RequireFeature feature="codReconciliation" name="COD Reconciliation"><CODReconciliation /></RequireFeature></RequirePermission>} />
              <Route path="/cod/wallets/:driverId" element={<RequirePermission perm="billingBatches"><RequireFeature feature="codReconciliation" name="COD Reconciliation"><DriverWalletPage /></RequireFeature></RequirePermission>} />
              <Route path="/rate-shopping" element={<RequirePermission perm="rateCards"><RequireFeature feature="rateShopping" name="Rate Shopping"><RateShopping /></RequireFeature></RequirePermission>} />
              <Route path="/quotes" element={<RequirePermission perm="quotes"><QuotesPage /></RequirePermission>} />
              <Route path="/ai-control-tower" element={<RequirePermission perm="aiControlTower"><RequireFeature feature="aiControlTower" name="AI Control Tower"><AIControlTower /></RequireFeature></RequirePermission>} />
              <Route path="/ask" element={<RequirePermission perm="copilot"><RequireFeature feature="copilot" name="Ask FlowOps"><AskFlowOps /></RequireFeature></RequirePermission>} />
              <Route path="/copilot" element={<RequirePermission perm="copilot"><RequireFeature feature="copilot" name="Ask FlowOps"><AskFlowOps /></RequireFeature></RequirePermission>} />
              <Route path="/support" element={<RequireFeature feature="aiSupportAgent" name="AI Support Agent"><SupportAgent /></RequireFeature>} />
              <Route path="/couriers" element={<RequirePermission perm="couriers"><RequireFeature feature="courierManagement" name="Courier Management"><CourierManagement /></RequireFeature></RequirePermission>} />
              <Route path="/logistics-analytics" element={<RequirePermission perm="logisticsAnalytics"><RequireFeature feature="logisticsAnalytics" name="Logistics Analytics"><LogisticsAnalytics /></RequireFeature></RequirePermission>} />
              <Route path="/commercial-analytics" element={<RequirePermission perm="commercialAnalytics"><RequireFeature feature="commercialAnalytics" name="Commercial Analytics"><CommercialAnalytics /></RequireFeature></RequirePermission>} />
              <Route path="/fleet-intelligence" element={<RequirePermission perm="fleetIntelligence"><FleetIntelligence /></RequirePermission>} />
              <Route path="/safety-zones" element={<RequirePermission perm="safetyZones"><SafetyZones /></RequirePermission>} />
              <Route path="/trip-legs" element={<RequirePermission perm="tripLegs"><TripLegsBoard /></RequirePermission>} />
              <Route path="/border-dwell" element={<RequirePermission perm="borderDwell"><BorderDwellBoard /></RequirePermission>} />
              <Route path="/safety-incident-dispatch" element={<RequirePermission perm="safetyIncidents"><SafetyIncidentDispatch /></RequirePermission>} />
              <Route path="/safety-incident-report" element={<RequirePermission perm="safetyIncidents"><SafetyIncidentReport /></RequirePermission>} />
              <Route path="/trip-document-pack" element={<RequirePermission perm="tripDocuments"><TripDocumentPack /></RequirePermission>} />
              <Route
                path="/transactions"
                element={
                  <RequirePermission perm="transactionLog">
                    <TransactionLog />
                  </RequirePermission>
                }
              />
              <Route
                path="/claims"
                element={
                  <RequirePermission perm="claims">
                    <Claims />
                  </RequirePermission>
                }
              />
              <Route
                path="/maintenance"
                element={
                  <RequirePermission perm="maintenance">
                    <Maintenance />
                  </RequirePermission>
                }
              />
              <Route
                path="/compliance/drivers"
                element={
                  <RequirePermission perm="driverCompliance">
                    <DriverCompliance />
                  </RequirePermission>
                }
              />
              <Route
                path="/transactions/waybills"
                element={
                  <RequirePermission perm="transactionLog">
                    <TransactionLog kind="waybill" />
                  </RequirePermission>
                }
              />
              {/* Kept for existing links. Trips are not event-sourced, so this
                  page states the gap instead of showing a reconstructed list. */}
              <Route
                path="/transactions/trips"
                element={
                  <RequirePermission perm="transactionLog">
                    <TripsNotRecorded />
                  </RequirePermission>
                }
              />
              <Route path="/wms" element={<RequirePermission perm="warehouseManagement"><RequireFeature feature="warehouseManagement" name="Warehouse Management"><WarehouseManagement /></RequireFeature></RequirePermission>} />
              <Route path="/wms/cross-dock" element={<RequirePermission perm="warehouseManagement"><RequireFeature feature="warehouseManagement" name="Cross-Docking"><WmsCrossDocking /></RequireFeature></RequirePermission>} />
              <Route path="/wms/waves" element={<RequirePermission perm="warehouseManagement"><RequireFeature feature="warehouseManagement" name="Wave Planning"><WmsWavePlanning /></RequireFeature></RequirePermission>} />
              <Route path="/wms/slotting" element={<RequirePermission perm="warehouseManagement"><RequireFeature feature="warehouseManagement" name="AI Slotting"><WmsAISlotting /></RequireFeature></RequirePermission>} />
              <Route path="/wms/scan" element={<RequirePermission perm="warehouseManagement"><RequireFeature feature="warehouseManagement" name="Barcode Scan"><WmsBarcodeScan /></RequireFeature></RequirePermission>} />
              {/* Process Control: versioned standards + execution evidence, and the governed
                  product/variant/SKU master data that receipt validation depends on. Both are
                  feature-flagged off by default and render an explicit "switched off" state. */}
              <Route path="/process-book" element={<RequirePermission perm="processControl"><RequireFeature feature="warehouseManagement" name="Process Book"><ProcessBookPage /></RequireFeature></RequirePermission>} />
              <Route path="/product-master" element={<RequirePermission perm="productMaster"><RequireFeature feature="warehouseManagement" name="Product Master"><ProductMasterPage /></RequireFeature></RequirePermission>} />
              <Route path="/carriers" element={<RequirePermission perm="rateCards"><CarrierManagement /></RequirePermission>} />
              <Route path="/ai/control-tower" element={<RequirePermission perm="aiControlTower"><RequireFeature feature="aiControlTower" name="AI Control Tower"><AIControlTower /></RequireFeature></RequirePermission>} />
              <Route path="/depots" element={<RequirePermission perm="driverDispatch"><DepotsPage /></RequirePermission>} />
              <Route path="/onboarding" element={<OnboardingWizard />} />
              {/* The sidebar has always filtered this behind "driverDispatch".
                  The route did not, so anyone who typed the URL saw ESG &
                  Carbon regardless of their permissions. */}
              <Route path="/esg" element={<RequirePermission perm="driverDispatch"><EsgDashboard /></RequirePermission>} />
              <Route path="/forwarding/sars-edi" element={<RequirePermission adminOnly><RequireFeature feature="freightForwarding" name="SARS EDI Setup"><SarsEdiSetup /></RequireFeature></RequirePermission>} />
              <Route path="/settings" element={<RequirePermission perm="settings"><SettingsPage /></RequirePermission>} />
              <Route path="/settings/branding" element={<RequirePermission perm="settings"><BrandingSettings /></RequirePermission>} />
              <Route
                path="/settings/notifications"
                element={<RequirePermission perm="settings"><NotificationPreferences /></RequirePermission>}
              />
              <Route
                path="/settings/integrations"
                element={<RequirePermission perm="settings"><Integrations /></RequirePermission>}
              />
            </Route>
          </Route>

          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}
