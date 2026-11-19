import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileCheck2,
  Globe2,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  UploadCloud,
  WifiOff,
  XCircle,
  Zap,
} from "lucide-react";
import {
  createAfcftaCompliance,
  getAfcftaOverview,
  verifyAfcftaCompliance,
  type AfcftaComplianceRecord,
  type AfcftaComplianceStatus,
  type AfcftaDocumentKind,
  type AfcftaOriginRegime,
  type AfcftaOverview,
} from "../api/afcfta";
import { ApiError } from "../api/client";
import { errorMessageOf } from "../components/patterns/errorMessage";
import { useToast } from "../components/toast-context";
import { useAuth } from "../contexts/auth-context";
import { useSocket } from "../hooks/useSocket";
import {
  enqueueComplianceOffline,
  getQueuedResilienceItems,
  markQueuedResilienceAttemptFailed,
  removeQueuedResilienceItem,
  subscribeResilienceQueue,
} from "../services/afcftaResilienceQueue";

const SIGNATORY_ROLES = new Set(["ADMIN", "COMPANY_ADMIN", "MANAGER"]);
const WRITE_ROLES = new Set(["ADMIN", "COMPANY_ADMIN", "MANAGER", "DISPATCH"]);

function isSafeLinkUrl(raw: string): boolean {
  const trimmed = String(raw || "").trim();
  if (/^\/uploads\/[A-Za-z0-9._/-]+$/.test(trimmed)) return true;
  try {
    const u = new URL(trimmed);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function isNetworkFailure(err: unknown): boolean {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  if (err instanceof ApiError && !err.status) return true;
  const msg = errorMessageOf(err).toLowerCase();
  return msg.includes("can’t reach") || msg.includes("can't reach") || msg.includes("network");
}

const STATUS_BADGE: Record<AfcftaComplianceStatus, string> = {
  PENDING: "bg-amber-50 text-amber-800 border-amber-200",
  VERIFIED: "bg-emerald-50 text-emerald-800 border-emerald-200",
  REJECTED: "bg-rose-50 text-rose-800 border-rose-200",
  EXPIRED: "bg-slate-100 text-slate-700 border-slate-200",
};

export default function AfcftaCompliance() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const companyId = user?.companyId ? String(user.companyId) : "";
  const role = String(user?.role || "").toUpperCase();
  const canWrite = WRITE_ROLES.has(role);
  const canVerify = SIGNATORY_ROLES.has(role);

  const { socket, isConnected } = useSocket(companyId);

  const [overview, setOverview] = useState<AfcftaOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [filterStatus, setFilterStatus] = useState<"ALL" | AfcftaComplianceStatus>("ALL");
  const [search, setSearch] = useState("");
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");

  const [form, setForm] = useState({
    documentKind: "CERTIFICATE_OF_ORIGIN" as AfcftaDocumentKind,
    originRegime: "AFCFTA_PREFERENTIAL" as AfcftaOriginRegime,
    originCountry: "ZA",
    destinationCountry: "KE",
    corridorCode: "NS-BEITBRIDGE-NAIROBI",
    hsCode: "870421",
    certificateRef: "",
    documentUrl: "",
    valueAddedPct: "58",
    estimatedDutySaving: "42000",
    currency: "ZAR",
    notes: "",
  });

  const queuedItems = useSyncExternalStore(
    subscribeResilienceQueue,
    useCallback(() => getQueuedResilienceItems(companyId), [companyId]),
    () => getQueuedResilienceItems(null),
  );
  const queuedCompliance = useMemo(
    () => queuedItems.filter((item) => item.kind === "COMPLIANCE"),
    [queuedItems],
  );

  const loadOverview = useCallback(async (withSpinner = false) => {
    try {
      if (withSpinner) setLoading(true);
      const data = await getAfcftaOverview();
      setOverview(data);
    } catch (err) {
      showToast(errorMessageOf(err) || "Unable to load AfCFTA compliance workspace", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  const flushOfflineQueue = useCallback(async () => {
    if (!companyId || flushing) return;
    const pending = getQueuedResilienceItems(companyId).filter((i) => i.kind === "COMPLIANCE");
    if (pending.length === 0) return;

    setFlushing(true);
    let sent = 0;
    try {
      for (const item of pending) {
        if (item.kind !== "COMPLIANCE") continue;
        try {
          await createAfcftaCompliance(item.payload);
          removeQueuedResilienceItem(item.id);
          sent++;
        } catch (err) {
          markQueuedResilienceAttemptFailed(
            item.id,
            errorMessageOf(err) || "Replay failed while syncing offline AfCFTA draft",
          );
          if (isNetworkFailure(err)) break;
        }
      }
      if (sent > 0) {
        showToast(`Synced ${sent} queued AfCFTA compliance record(s) to server`, "success");
        await loadOverview();
      }
    } finally {
      setFlushing(false);
    }
  }, [companyId, flushing, loadOverview, showToast]);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const data = await getAfcftaOverview();
        if (active) setOverview(data);
      } catch (err) {
        if (active) showToast(errorMessageOf(err) || "Unable to load AfCFTA compliance workspace", "error");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [showToast]);

  useEffect(() => {
    const onOnline = () => {
      setOnline(true);
      void flushOfflineQueue();
    };
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [flushOfflineQueue]);

  useEffect(() => {
    if (!socket) return;
    const refresh = () => {
      void loadOverview();
    };
    socket.on("afcfta-compliance-updated", refresh);
    socket.on("afcfta-power-outage", refresh);
    return () => {
      socket.off("afcfta-compliance-updated", refresh);
      socket.off("afcfta-power-outage", refresh);
    };
  }, [socket, loadOverview]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    const payload = {
      documentKind: form.documentKind,
      originRegime: form.originRegime,
      originCountry: form.originCountry.trim().toUpperCase(),
      destinationCountry: form.destinationCountry.trim().toUpperCase(),
      corridorCode: form.corridorCode.trim() || undefined,
      hsCode: form.hsCode.trim() || undefined,
      certificateRef: form.certificateRef.trim() || undefined,
      documentUrl: form.documentUrl.trim(),
      valueAddedPct: form.valueAddedPct ? Number(form.valueAddedPct) : undefined,
      estimatedDutySaving: form.estimatedDutySaving ? Number(form.estimatedDutySaving) : undefined,
      currency: form.currency.trim().toUpperCase() || "ZAR",
      notes: form.notes.trim() || undefined,
    };

    if (!payload.documentUrl) {
      showToast("Provide a certificate/document URL or tenant /uploads/ path.", "error");
      return;
    }

    if (!online && companyId) {
      enqueueComplianceOffline(companyId, payload, "Browser offline during grid outage");
      showToast("Offline mode active: AfCFTA submission staged in local resilience queue.", "info");
      setForm((prev) => ({ ...prev, certificateRef: "", documentUrl: "", notes: "" }));
      return;
    }

    try {
      setSubmitting(true);
      await createAfcftaCompliance(payload);
      showToast("AfCFTA compliance record filed", "success");
      setForm((prev) => ({ ...prev, certificateRef: "", documentUrl: "", notes: "" }));
      await loadOverview();
    } catch (err) {
      if (isNetworkFailure(err) && companyId) {
        enqueueComplianceOffline(companyId, payload, errorMessageOf(err) || "Connection dropped");
        showToast("Server unreachable: submission saved offline and will replay on reconnect.", "info");
        setForm((prev) => ({ ...prev, certificateRef: "", documentUrl: "", notes: "" }));
      } else {
        showToast(errorMessageOf(err) || "Failed to submit AfCFTA compliance record", "error");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerify = async (record: AfcftaComplianceRecord, decision: "VERIFY" | "REJECT") => {
    if (!canVerify) return;
    if (decision === "REJECT" && !rejectReason.trim()) {
      showToast("Enter a rejection reason before rejecting an origin proof.", "error");
      return;
    }
    try {
      await verifyAfcftaCompliance(record.id, {
        decision,
        rejectionReason: decision === "REJECT" ? rejectReason.trim() : undefined,
      });
      showToast(
        decision === "VERIFY"
          ? `${record.recordNumber} verified for preferential AfCFTA tariff`
          : `${record.recordNumber} rejected`,
        "success",
      );
      setRejectingId(null);
      setRejectReason("");
      await loadOverview();
    } catch (err) {
      showToast(errorMessageOf(err) || "Unable to update verification status", "error");
    }
  };

  const filteredRecords = useMemo(() => {
    const list = overview?.records ?? [];
    const term = search.trim().toLowerCase();
    return list.filter((row) => {
      if (filterStatus !== "ALL" && row.status !== filterStatus) return false;
      if (!term) return true;
      return (
        row.recordNumber.toLowerCase().includes(term) ||
        row.originCountry.toLowerCase().includes(term) ||
        row.destinationCountry.toLowerCase().includes(term) ||
        (row.hsCode ?? "").toLowerCase().includes(term) ||
        (row.corridorCode ?? "").toLowerCase().includes(term) ||
        (row.certificateRef ?? "").toLowerCase().includes(term)
      );
    });
  }, [overview?.records, filterStatus, search]);

  const kpis = overview?.kpis;
  const posture = overview?.resilience;
  const numericRvc = form.valueAddedPct ? Number(form.valueAddedPct) : null;
  const originMatchWarning =
    form.originCountry.trim().toUpperCase() === form.destinationCountry.trim().toUpperCase();

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-700">
            <Globe2 className="h-4 w-4" />
            African Continental Free Trade Area · Rules of Origin & Resilience
          </div>
          <h1 className="mt-1 text-2xl font-bold text-slate-900">
            AfCFTA Trade Compliance
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Issue, audit, and verify Appendix IV Certificates of Origin, preferential SADC/AfCFTA corridors, and outage-resilient clearance proofs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
              online
                ? isConnected
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : "border-slate-200 bg-slate-50 text-slate-700"
                : "border-amber-300 bg-amber-50 text-amber-900"
            }`}
          >
            {online ? <ShieldCheck className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
            {online ? (isConnected ? "Live Sync Connected" : "API Online") : "Offline Continuity Mode"}
          </span>

          <Link
            to="/afcfta/outage"
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold transition ${
              posture?.mode === "OFFLINE_CONTINUITY"
                ? "border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100"
                : posture?.mode === "DEGRADED_BACKUP"
                  ? "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
          >
            <Zap className="h-3.5 w-3.5" />
            Grid Resilience: {posture?.mode ?? "NORMAL"} ({kpis?.activeOutagesCount ?? 0} active)
          </Link>

          <button
            type="button"
            onClick={() => void loadOverview(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {queuedCompliance.length > 0 && (
        <div className="flex flex-col gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <UploadCloud className="mt-0.5 h-5 w-5 text-amber-700" />
            <div>
              <p className="text-sm font-semibold text-amber-950">
                {queuedCompliance.length} offline AfCFTA submission(s) waiting for grid/network sync
              </p>
              <p className="text-xs text-amber-800">
                Drafts stay safely scoped to your tenant in local outage storage and replay automatically when connectivity resumes.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={!online || flushing}
            onClick={() => void flushOfflineQueue()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-700 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
          >
            {flushing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UploadCloud className="h-3.5 w-3.5" />}
            Flush Offline Queue
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Verified Origin Proofs</span>
            <CheckCircle2 className="h-4 w-4 text-emerald-600" />
          </div>
          <p className="mt-2 text-2xl font-bold text-slate-900">{kpis?.verifiedCount ?? 0}</p>
          <p className="mt-1 text-xs text-slate-500">
            {kpis?.preferentialCorridorsCount ?? 0} preferential trade corridors active
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Pending Sign-off</span>
            <Clock className="h-4 w-4 text-amber-600" />
          </div>
          <p className="mt-2 text-2xl font-bold text-slate-900">{kpis?.pendingCount ?? 0}</p>
          <p className="mt-1 text-xs text-slate-500">
            {kpis?.rejectedCount ?? 0} rejected requiring resubmission
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Verified Duty Savings</span>
            <FileCheck2 className="h-4 w-4 text-indigo-600" />
          </div>
          <p className="mt-2 text-2xl font-bold text-slate-900">
            {(kpis?.estimatedDutySavingsTotal ?? 0).toLocaleString()} ZAR
          </p>
          <p className="mt-1 text-xs text-slate-500">Preferential vs MFN tariff spread</p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="flex items-center justify-between text-xs font-medium text-slate-500">
            <span>Plan Record Quota</span>
            <ShieldAlert className="h-4 w-4 text-slate-500" />
          </div>
          <p className="mt-2 text-2xl font-bold text-slate-900">
            {kpis?.quotaUsed ?? 0} / {kpis?.quotaLimit === -1 ? "Unlimited" : (kpis?.quotaLimit ?? 250)}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {kpis?.quotaLimit === -1
              ? "Enterprise unlimited AfCFTA filings"
              : `${kpis?.quotaRemaining ?? 0} filings remaining`}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        {canWrite && (
          <form
            onSubmit={handleSubmit}
            className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
          >
            <div className="flex items-center gap-2">
              <Plus className="h-4 w-4 text-emerald-700" />
              <h2 className="text-base font-semibold text-slate-900">File Compliance Proof</h2>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-slate-700">
                Document Kind
                <select
                  value={form.documentKind}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, documentKind: e.target.value as AfcftaDocumentKind }))
                  }
                  className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
                >
                  <option value="CERTIFICATE_OF_ORIGIN">Certificate of Origin</option>
                  <option value="SUPPLIER_DECLARATION">Supplier Declaration</option>
                  <option value="MOVEMENT_CERTIFICATE">Movement Certificate</option>
                  <option value="ORIGIN_RULING">Advance Origin Ruling</option>
                  <option value="TRANSIT_BOND">Cross-Border Transit Bond</option>
                  <option value="CUSTOMS_EXEMPTION">Customs Exemption</option>
                </select>
              </label>

              <label className="block text-xs font-medium text-slate-700">
                Origin Regime
                <select
                  value={form.originRegime}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, originRegime: e.target.value as AfcftaOriginRegime }))
                  }
                  className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
                >
                  <option value="AFCFTA_PREFERENTIAL">AfCFTA Preferential</option>
                  <option value="SADC_PROTOCOL">SADC Trade Protocol</option>
                  <option value="SACU_COMMON">SACU Common</option>
                  <option value="COMESA_PREFERENTIAL">COMESA Preferential</option>
                  <option value="EAC_PROTOCOL">EAC Protocol</option>
                  <option value="ECOWAS_ETLS">ECOWAS ETLS</option>
                  <option value="MFN_STANDARD">MFN Standard (Non-pref)</option>
                </select>
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-slate-700">
                Origin Country (ISO)
                <input
                  required
                  maxLength={3}
                  value={form.originCountry}
                  onChange={(e) => setForm((p) => ({ ...p, originCountry: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
                  placeholder="ZA"
                />
              </label>
              <label className="block text-xs font-medium text-slate-700">
                Destination Country (ISO)
                <input
                  required
                  maxLength={3}
                  value={form.destinationCountry}
                  onChange={(e) => setForm((p) => ({ ...p, destinationCountry: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
                  placeholder="KE"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-slate-700">
                HS Tariff Code (4-10 digits)
                <input
                  value={form.hsCode}
                  onChange={(e) => setForm((p) => ({ ...p, hsCode: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  placeholder="870421"
                />
              </label>
              <label className="block text-xs font-medium text-slate-700">
                Regional Value Content (%)
                <input
                  type="number"
                  min={0}
                  max={100}
                  step="0.5"
                  value={form.valueAddedPct}
                  onChange={(e) => setForm((p) => ({ ...p, valueAddedPct: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </label>
            </div>

            {(originMatchWarning || (numericRvc !== null && numericRvc < 40)) && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                <div>
                  {originMatchWarning && <p>Origin and destination match — domestic dispatch rarely needs AfCFTA preference.</p>}
                  {numericRvc !== null && numericRvc < 40 && (
                    <p>Value added ({numericRvc}%) is below the 40% AfCFTA Appendix IV benchmark.</p>
                  )}
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-slate-700">
                Corridor Code
                <input
                  value={form.corridorCode}
                  onChange={(e) => setForm((p) => ({ ...p, corridorCode: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  placeholder="NS-BEITBRIDGE"
                />
              </label>
              <label className="block text-xs font-medium text-slate-700">
                Est. Duty Saving ({form.currency})
                <input
                  type="number"
                  min={0}
                  value={form.estimatedDutySaving}
                  onChange={(e) => setForm((p) => ({ ...p, estimatedDutySaving: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </label>
            </div>

            <label className="block text-xs font-medium text-slate-700">
              Signed Document URL / Upload Path
              <input
                required
                value={form.documentUrl}
                onChange={(e) => setForm((p) => ({ ...p, documentUrl: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                placeholder="https://cdn.flowops.africa/afcfta/coo-001.pdf"
              />
            </label>

            <label className="block text-xs font-medium text-slate-700">
              Customs Certificate Ref (optional)
              <input
                value={form.certificateRef}
                onChange={(e) => setForm((p) => ({ ...p, certificateRef: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                placeholder="SA-SARS-AFC-2026-019"
              />
            </label>

            <button
              type="submit"
              disabled={submitting}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileCheck2 className="h-4 w-4" />}
              {online ? "Submit AfCFTA Compliance Proof" : "Stage Offline Compliance Draft"}
            </button>
          </form>
        )}

        <div className={`${canWrite ? "xl:col-span-2" : "xl:col-span-3"} space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm`}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-1.5">
              {(["ALL", "PENDING", "VERIFIED", "REJECTED"] as const).map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => setFilterStatus(status)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    filterStatus === status
                      ? "bg-slate-900 text-white"
                      : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                  }`}
                >
                  {status}
                </button>
              ))}
            </div>
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search ref, corridor, HS code, country..."
              className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm sm:w-64"
            />
          </div>

          {loading && !overview ? (
            <div className="flex items-center justify-center py-16 text-slate-500">
              <Loader2 className="mr-2 h-5 w-5 animate-spin" />
              Loading AfCFTA compliance ledger...
            </div>
          ) : filteredRecords.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 py-12 text-center text-sm text-slate-500">
              No AfCFTA compliance records match this filter yet.
            </div>
          ) : (
            <div className="space-y-3">
              {filteredRecords.map((rec) => (
                <div
                  key={rec.id}
                  className="rounded-xl border border-slate-200 p-4 transition hover:border-slate-300"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-bold text-slate-900">
                          {rec.recordNumber}
                        </span>
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold ${STATUS_BADGE[rec.status]}`}
                        >
                          {rec.status}
                        </span>
                        <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                          {rec.originCountry} → {rec.destinationCountry}
                        </span>
                        <span className="text-xs text-slate-500">
                          {rec.originRegime.replaceAll("_", " ")}
                        </span>
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
                        <span>Kind: {rec.documentKind.replaceAll("_", " ")}</span>
                        {rec.hsCode && <span>HS: {rec.hsCode}</span>}
                        {rec.valueAddedPct != null && <span>RVC: {rec.valueAddedPct}%</span>}
                        {rec.estimatedDutySaving != null && (
                          <span>
                            Duty saving: {rec.estimatedDutySaving.toLocaleString()} {rec.currency}
                          </span>
                        )}
                        {rec.certificateRef && <span>Cert Ref: {rec.certificateRef}</span>}
                      </div>
                      {rec.rejectionReason && (
                        <p className="mt-2 text-xs font-medium text-rose-700">
                          Rejection reason: {rec.rejectionReason}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {isSafeLinkUrl(rec.documentUrl) && (
                        <a
                          href={rec.documentUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                        >
                          Document <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                      {canVerify && rec.status === "PENDING" && (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleVerify(rec, "VERIFY")}
                            className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Verify
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRejectingId(rejectingId === rec.id ? null : rec.id);
                              setRejectReason("");
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                          >
                            <XCircle className="h-3.5 w-3.5" />
                            Reject
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {rejectingId === rec.id && (
                    <div className="mt-3 flex flex-col gap-2 border-t border-slate-100 pt-3 sm:flex-row">
                      <input
                        value={rejectReason}
                        onChange={(e) => setRejectReason(e.target.value)}
                        placeholder="Mandatory rejection reason (e.g. missing chamber seal or HS mismatch)..."
                        className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        onClick={() => void handleVerify(rec, "REJECT")}
                        className="rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-700"
                      >
                        Confirm Reject
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
