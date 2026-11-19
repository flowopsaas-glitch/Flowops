import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import {
  AlertOctagon,
  BatteryCharging,
  CheckCircle2,
  FileCheck2,
  Loader2,
  Radio,
  RefreshCw,
  ShieldAlert,
  UploadCloud,
  WifiOff,
  Zap,
} from "lucide-react";
import {
  getAfcftaOverview,
  logPowerOutage,
  resolvePowerOutage,
  type AfcftaOverview,
  type PowerOutageEvent,
  type PowerOutageSeverity,
} from "../api/afcfta";
import { ApiError } from "../api/client";
import { errorMessageOf } from "../components/patterns/errorMessage";
import { useToast } from "../components/toast-context";
import { useAuth } from "../contexts/auth-context";
import { useSocket } from "../hooks/useSocket";
import {
  enqueueOutageOffline,
  getQueuedResilienceItems,
  markQueuedResilienceAttemptFailed,
  removeQueuedResilienceItem,
  subscribeResilienceQueue,
} from "../services/afcftaResilienceQueue";

const WRITE_ROLES = new Set(["ADMIN", "COMPANY_ADMIN", "MANAGER", "DISPATCH"]);
const SYSTEM_CHOICES = ["WEIGHBRIDGE", "GATE_SCANNER", "EDI", "DISPATCH_CHAT", "LABEL_PRINTER"] as const;

function isNetworkFailure(err: unknown): boolean {
  if (typeof navigator !== "undefined" && !navigator.onLine) return true;
  if (err instanceof ApiError && !err.status) return true;
  const msg = errorMessageOf(err).toLowerCase();
  return msg.includes("can’t reach") || msg.includes("can't reach") || msg.includes("network");
}

const SEVERITY_BADGE: Record<PowerOutageSeverity, string> = {
  LOW: "bg-slate-100 text-slate-700 border-slate-200",
  MODERATE: "bg-amber-50 text-amber-800 border-amber-200",
  HIGH: "bg-orange-50 text-orange-800 border-orange-200",
  CRITICAL: "bg-rose-50 text-rose-800 border-rose-300",
};

export default function PowerOutageStatus() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const companyId = user?.companyId ? String(user.companyId) : "";
  const canWrite = WRITE_ROLES.has(String(user?.role || "").toUpperCase());

  const { socket, isConnected } = useSocket(companyId);

  const [overview, setOverview] = useState<AfcftaOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [flushing, setFlushing] = useState(false);
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  const [liveAlertText, setLiveAlertText] = useState<string | null>(null);

  const [form, setForm] = useState({
    siteName: "",
    borderPostCode: "ZA-ZW-BEITBRIDGE",
    regionCountry: "ZA",
    utilityStage: "Stage 6 Eskom",
    severity: "HIGH" as PowerOutageSeverity,
    backupPowerMode: "GENERATOR",
    offlineQueueFallback: true,
    affectedSystems: ["WEIGHBRIDGE", "GATE_SCANNER"] as string[],
    description: "",
  });

  const queuedItems = useSyncExternalStore(
    subscribeResilienceQueue,
    useCallback(() => getQueuedResilienceItems(companyId), [companyId]),
    () => getQueuedResilienceItems(null),
  );
  const queuedOutages = useMemo(
    () => queuedItems.filter((item) => item.kind === "OUTAGE"),
    [queuedItems],
  );

  const loadOverview = useCallback(async (withSpinner = false) => {
    try {
      if (withSpinner) setLoading(true);
      const data = await getAfcftaOverview();
      setOverview(data);
    } catch (err) {
      showToast(errorMessageOf(err) || "Unable to load grid & outage resilience status", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  const flushOfflineQueue = useCallback(async () => {
    if (!companyId || flushing) return;
    const pending = getQueuedResilienceItems(companyId).filter((i) => i.kind === "OUTAGE");
    if (pending.length === 0) return;

    setFlushing(true);
    let sent = 0;
    try {
      for (const item of pending) {
        if (item.kind !== "OUTAGE") continue;
        try {
          await logPowerOutage(item.payload);
          removeQueuedResilienceItem(item.id);
          sent++;
        } catch (err) {
          markQueuedResilienceAttemptFailed(
            item.id,
            errorMessageOf(err) || "Replay failed while syncing offline outage log",
          );
          if (isNetworkFailure(err)) break;
        }
      }
      if (sent > 0) {
        showToast(`Synced ${sent} offline outage event(s)`, "success");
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
        if (active) showToast(errorMessageOf(err) || "Unable to load grid & outage resilience status", "error");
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
    const handleOutageBroadcast = (payload: { type?: string; event?: PowerOutageEvent }) => {
      const ev = payload?.event;
      if (ev?.siteName) {
        setLiveAlertText(
          `${payload.type ?? "UPDATED"} · ${ev.eventCode} at ${ev.siteName} (${ev.severity} · ${ev.status})`,
        );
      }
      void loadOverview();
    };
    socket.on("afcfta-power-outage", handleOutageBroadcast);
    return () => {
      socket.off("afcfta-power-outage", handleOutageBroadcast);
    };
  }, [socket, loadOverview]);

  const toggleSystem = (sys: string) => {
    setForm((prev) => ({
      ...prev,
      affectedSystems: prev.affectedSystems.includes(sys)
        ? prev.affectedSystems.filter((s) => s !== sys)
        : [...prev.affectedSystems, sys],
    }));
  };

  const handleLogOutage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canWrite) return;
    const payload = {
      siteName: form.siteName.trim(),
      borderPostCode: form.borderPostCode.trim() || undefined,
      regionCountry: form.regionCountry.trim().toUpperCase() || "ZA",
      utilityStage: form.utilityStage.trim() || undefined,
      severity: form.severity,
      backupPowerMode: form.backupPowerMode,
      offlineQueueFallback: form.offlineQueueFallback,
      affectedSystems: form.affectedSystems,
      description: form.description.trim() || undefined,
    };

    if (!payload.siteName) {
      showToast("Enter the depot, terminal, or border post site name.", "error");
      return;
    }

    if (!online && companyId) {
      enqueueOutageOffline(companyId, payload, "Browser offline during power disruption");
      showToast("Offline mode active: outage event staged locally until link returns.", "info");
      setForm((prev) => ({ ...prev, siteName: "", description: "" }));
      return;
    }

    try {
      setSubmitting(true);
      const created = await logPowerOutage(payload);
      showToast(`Outage ${created.eventCode} logged and broadcast to company stations`, "success");
      setForm((prev) => ({ ...prev, siteName: "", description: "" }));
      await loadOverview();
    } catch (err) {
      if (isNetworkFailure(err) && companyId) {
        enqueueOutageOffline(companyId, payload, errorMessageOf(err) || "Connection dropped");
        showToast("Server unreachable: outage report saved locally for automatic replay.", "info");
        setForm((prev) => ({ ...prev, siteName: "", description: "" }));
      } else {
        showToast(errorMessageOf(err) || "Failed to log power outage", "error");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdateOutage = async (id: string, status: "MITIGATED" | "RESOLVED") => {
    if (!canWrite) return;
    try {
      await resolvePowerOutage(id, {
        status,
        backupPowerMode: status === "RESOLVED" ? "GRID_RESTORED" : "GENERATOR",
        offlineQueueFallback: status !== "RESOLVED",
        mitigationNotes:
          status === "RESOLVED"
            ? "Grid power verified stable; offline dispatch queues drained."
            : "Site running on backup power continuity mode.",
      });
      showToast(
        status === "RESOLVED" ? "Grid power restored & event resolved" : "Backup mitigation recorded",
        "success",
      );
      await loadOverview();
    } catch (err) {
      showToast(errorMessageOf(err) || "Unable to update outage event", "error");
    }
  };

  const posture = overview?.resilience;
  const outages = overview?.outages ?? [];
  const activeCount = outages.filter((o) => o.status !== "RESOLVED").length;

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-700">
            <Zap className="h-4 w-4" />
            Grid & Border-Post Power Resilience · Offline Continuity
          </div>
          <h1 className="mt-1 text-2xl font-bold text-slate-900">
            Power Outage & Resilience Status
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Monitor Eskom/utility load-shedding, switch depots onto generator/solar continuity, and keep border clearance queues alive offline.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium ${
              online
                ? isConnected
                  ? "border-emerald-200 bg-emerald-50 text-emerald-800"
                  : "border-slate-200 bg-slate-50 text-slate-700"
                : "border-rose-300 bg-rose-50 text-rose-800"
            }`}
          >
            {online ? <Radio className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
            {online ? (isConnected ? "Socket Live" : "API Online") : "Device Offline"}
          </span>

          <Link
            to="/afcfta/compliance"
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
          >
            <FileCheck2 className="h-3.5 w-3.5" />
            AfCFTA Compliance Ledger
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

      {liveAlertText && (
        <div className="flex items-center justify-between rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-xs font-medium text-indigo-950">
          <div className="flex items-center gap-2">
            <Radio className="h-4 w-4 text-indigo-600" />
            <span>Live Broadcast: {liveAlertText}</span>
          </div>
          <button
            type="button"
            onClick={() => setLiveAlertText(null)}
            className="text-indigo-700 underline hover:text-indigo-900"
          >
            Dismiss
          </button>
        </div>
      )}

      {queuedOutages.length > 0 && (
        <div className="flex flex-col gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <UploadCloud className="mt-0.5 h-5 w-5 text-amber-700" />
            <div>
              <p className="text-sm font-semibold text-amber-950">
                {queuedOutages.length} offline outage log(s) awaiting reconnection
              </p>
              <p className="text-xs text-amber-800">
                Stored safely under tenant isolation and synced automatically as soon as connectivity returns.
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
            Sync Offline Logs
          </button>
        </div>
      )}

      <div
        className={`rounded-xl border p-5 ${
          posture?.mode === "OFFLINE_CONTINUITY"
            ? "border-rose-300 bg-rose-50"
            : posture?.mode === "DEGRADED_BACKUP"
              ? "border-amber-300 bg-amber-50"
              : "border-emerald-200 bg-emerald-50"
        }`}
      >
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            {posture?.mode === "OFFLINE_CONTINUITY" ? (
              <AlertOctagon className="h-6 w-6 text-rose-700" />
            ) : posture?.mode === "DEGRADED_BACKUP" ? (
              <BatteryCharging className="h-6 w-6 text-amber-700" />
            ) : (
              <CheckCircle2 className="h-6 w-6 text-emerald-700" />
            )}
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Current Resilience Posture: {posture?.mode ?? "NORMAL"}
              </h2>
              <p className="text-xs text-slate-700">
                {activeCount === 0
                  ? "All border posts and corridors report nominal grid power."
                  : `${activeCount} active power disruption(s); ${
                      posture?.offlineFallbackRecommended
                        ? "offline staging queues enabled for continuity."
                        : "backup power active across impacted stations."
                    }`}
              </p>
            </div>
          </div>
          <span className="rounded-lg bg-white/80 px-3 py-1.5 text-xs font-semibold text-slate-800">
            Critical Sites: {posture?.criticalOutages ?? 0}
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        {canWrite && (
          <form
            onSubmit={handleLogOutage}
            className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm"
          >
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 text-rose-600" />
              <h2 className="text-base font-semibold text-slate-900">Report Power Disruption</h2>
            </div>

            <label className="block text-xs font-medium text-slate-700">
              Site / Depot / Border Post
              <input
                required
                value={form.siteName}
                onChange={(e) => setForm((p) => ({ ...p, siteName: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                placeholder="Beitbridge North Clearing Yard"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-slate-700">
                Border Post Code
                <input
                  value={form.borderPostCode}
                  onChange={(e) => setForm((p) => ({ ...p, borderPostCode: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </label>
              <label className="block text-xs font-medium text-slate-700">
                Country (ISO)
                <input
                  maxLength={3}
                  value={form.regionCountry}
                  onChange={(e) => setForm((p) => ({ ...p, regionCountry: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm uppercase"
                />
              </label>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-slate-700">
                Utility / Load-Shedding Stage
                <input
                  value={form.utilityStage}
                  onChange={(e) => setForm((p) => ({ ...p, utilityStage: e.target.value }))}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  placeholder="Stage 6 Eskom"
                />
              </label>
              <label className="block text-xs font-medium text-slate-700">
                Severity
                <select
                  value={form.severity}
                  onChange={(e) =>
                    setForm((p) => ({ ...p, severity: e.target.value as PowerOutageSeverity }))
                  }
                  className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
                >
                  <option value="LOW">LOW</option>
                  <option value="MODERATE">MODERATE</option>
                  <option value="HIGH">HIGH</option>
                  <option value="CRITICAL">CRITICAL</option>
                </select>
              </label>
            </div>

            <label className="block text-xs font-medium text-slate-700">
              Backup Power Mode
              <select
                value={form.backupPowerMode}
                onChange={(e) => setForm((p) => ({ ...p, backupPowerMode: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm"
              >
                <option value="GENERATOR">Diesel Generator</option>
                <option value="SOLAR_BATTERY">Solar + Lithium Bank</option>
                <option value="UPS">UPS Bridge</option>
                <option value="MANUAL_OFFLINE">Manual Offline Continuity</option>
              </select>
            </label>

            <div>
              <span className="block text-xs font-medium text-slate-700">Affected Site Systems</span>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {SYSTEM_CHOICES.map((sys) => {
                  const selected = form.affectedSystems.includes(sys);
                  return (
                    <button
                      key={sys}
                      type="button"
                      onClick={() => toggleSystem(sys)}
                      className={`rounded-md border px-2 py-1 text-xs font-medium ${
                        selected
                          ? "border-slate-900 bg-slate-900 text-white"
                          : "border-slate-200 bg-slate-50 text-slate-700"
                      }`}
                    >
                      {sys}
                    </button>
                  );
                })}
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs font-medium text-slate-700">
              <input
                type="checkbox"
                checked={form.offlineQueueFallback}
                onChange={(e) =>
                  setForm((p) => ({ ...p, offlineQueueFallback: e.target.checked }))
                }
                className="h-4 w-4 rounded border-slate-300"
              />
              Enable offline staging queues for border & chat ops
            </label>

            <label className="block text-xs font-medium text-slate-700">
              Operational Impact Notes
              <textarea
                rows={2}
                value={form.description}
                onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                placeholder="Weighbridge running on generator; EDI batch queued locally..."
              />
            </label>

            <button
              type="submit"
              disabled={submitting}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Zap className="h-4 w-4" />}
              {online ? "Log & Broadcast Power Outage" : "Stage Offline Outage Log"}
            </button>
          </form>
        )}

        <div className={`${canWrite ? "xl:col-span-2" : "xl:col-span-3"} space-y-3 rounded-xl border border-slate-200 bg-white p-5 shadow-sm`}>
          <h2 className="text-base font-semibold text-slate-900">Outage & Grid Event Timeline</h2>

          {loading && !overview ? (
            <div className="flex items-center justify-center py-14 text-slate-500">
              <Loader2 className="mr-2 h-5 w-5 animate-spin" />
              Loading outage events...
            </div>
          ) : outages.length === 0 ? (
            <div className="rounded-lg border border-dashed border-slate-200 py-12 text-center text-sm text-slate-500">
              No grid outages logged yet.
            </div>
          ) : (
            <div className="space-y-3">
              {outages.map((ev) => (
                <div key={ev.id} className="rounded-xl border border-slate-200 p-4">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-sm font-bold text-slate-900">
                          {ev.eventCode}
                        </span>
                        <span
                          className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold ${SEVERITY_BADGE[ev.severity]}`}
                        >
                          {ev.severity}
                        </span>
                        <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-800">
                          {ev.status}
                        </span>
                        {ev.utilityStage && (
                          <span className="text-xs font-medium text-slate-600">
                            {ev.utilityStage}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 text-sm font-semibold text-slate-800">
                        {ev.siteName} ({ev.regionCountry}
                        {ev.borderPostCode ? ` · ${ev.borderPostCode}` : ""})
                      </p>
                      <p className="mt-1 text-xs text-slate-600">
                        Backup: {ev.backupPowerMode || "NONE"} · Offline fallback:{" "}
                        {ev.offlineQueueFallback ? "Enabled" : "Off"}
                        {Array.isArray(ev.affectedSystemsJson) && ev.affectedSystemsJson.length > 0
                          ? ` · Systems: ${ev.affectedSystemsJson.join(", ")}`
                          : ""}
                      </p>
                      {ev.description && (
                        <p className="mt-1.5 text-xs text-slate-600">{ev.description}</p>
                      )}
                      {ev.mitigationNotes && (
                        <p className="mt-1 text-xs font-medium text-emerald-700">
                          Mitigation: {ev.mitigationNotes}
                        </p>
                      )}
                    </div>

                    {canWrite && ev.status !== "RESOLVED" && (
                      <div className="flex flex-wrap gap-2">
                        {ev.status === "ACTIVE" && (
                          <button
                            type="button"
                            onClick={() => void handleUpdateOutage(ev.id, "MITIGATED")}
                            className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-100"
                          >
                            Mark Mitigated
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleUpdateOutage(ev.id, "RESOLVED")}
                          className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                        >
                          Grid Restored
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
