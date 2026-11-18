import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Table, TableBody, TableCell, TableHead, TableRow, Alert } from "@/components/ui";
import { Badge, Search, AlertTriangle, ShieldAlert, Clock, MapPin,
  RefreshCw, CheckCircle2, XCircle, X } from "lucide-react";
import { api } from "../api/client";
import { errorMessageOf } from "../components/patterns/errorMessage";
import { useDismissOnEscape } from "../components/patterns/useDismissOnEscape";

type SafetyIncident = {
  id: string;
  companyId: string;
  type: string;
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  status: "REPORTED" | "CORROBORATED" | "VERIFIED" | "REJECTED" | "WITHDRAWN";
  reportedByDriverId: string | null;
  reportedByDriverName: string | null;
  reportedByUserId: string | null;
  reportedByUserName: string | null;
  reportedAt: string;
  reportLat: number;
  reportLng: number;
  locationSource: string;
  geohash6: string | null;
  narrative: string | null;
  verifiedByUserId: string | null;
  verifiedByUserName: string | null;
  verifiedAt: string | null;
  rejectedByUserId: string | null;
  rejectedByUserName: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  zoneId: string | null;
  broadcastCount: number;
  createdAt: string;
  updatedAt: string;
};

const SEVERITY_COLORS: Record<string, string> = {
  LOW: "bg-green-100 text-green-800",
  MEDIUM: "bg-blue-100 text-blue-800",
  HIGH: "bg-amber-100 text-amber-800",
  CRITICAL: "bg-red-100 text-red-800",
};

const STATUS_COLORS: Record<string, string> = {
  REPORTED: "bg-blue-100 text-blue-800",
  CORROBORATED: "bg-amber-100 text-amber-800",
  VERIFIED: "bg-green-100 text-green-800",
  REJECTED: "bg-red-100 text-red-800",
  WITHDRAWN: "bg-slate-100 text-slate-800",
};

export default function SafetyIncidentDispatch() {
  const [incidents, setIncidents] = useState<SafetyIncident[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("");
  const [criticalOnly, setCriticalOnly] = useState(false);
  const [selected, setSelected] = useState<SafetyIncident | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [deciding, setDeciding] = useState(false);
  const [verdictError, setVerdictError] = useState<string | null>(null);

  useDismissOnEscape(!!selected, () => setSelected(null));

  const loadIncidents = useCallback(async () => {
    try {
      const r = await api.get<SafetyIncident[]>("/safety-incidents");
      setIncidents(Array.isArray(r.data) ? r.data : []);
      setError(null);
    } catch (e: unknown) {
      setError(errorMessageOf(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    api.get<SafetyIncident[]>("/safety-incidents")
      .then((r) => { if (alive) { setIncidents(Array.isArray(r.data) ? r.data : []); setError(null); } })
      .catch((e: unknown) => { if (alive) setError(errorMessageOf(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  const filtered = useMemo(() => {
    return incidents.filter((i) => {
      const matchesQuery = query === "" ||
        i.id.toLowerCase().includes(query.toLowerCase()) ||
        i.type.toLowerCase().includes(query.toLowerCase()) ||
        (i.reportedByDriverName ?? "").toLowerCase().includes(query.toLowerCase()) ||
        (i.reportedByUserName ?? "").toLowerCase().includes(query.toLowerCase()) ||
        (i.narrative ?? "").toLowerCase().includes(query.toLowerCase());
      const matchesStatus = statusFilter === "" || i.status === statusFilter;
      const matchesCritical = !criticalOnly || i.severity === "CRITICAL";
      return matchesQuery && matchesStatus && matchesCritical;
    });
  }, [incidents, query, statusFilter, criticalOnly]);

  const handleVerdict = async (verdict: "VERIFIED" | "REJECTED") => {
    if (!selected) return;
    if (verdict === "REJECTED" && !rejectReason.trim()) {
      setVerdictError("Please provide a reason before rejecting this safety incident.");
      return;
    }
    setDeciding(true);
    setVerdictError(null);
    try {
      const res = await api.patch<SafetyIncident>(`/safety-incidents/${selected.id}/verdict`, {
        verdict,
        reason: verdict === "REJECTED" ? rejectReason.trim() : undefined,
      });
      const updated = (res as unknown as { data?: SafetyIncident })?.data ?? (res as unknown as SafetyIncident);
      setIncidents((prev) => prev.map((x) => (x.id === selected.id ? { ...x, ...updated } : x)));
      setSelected(null);
      setRejectReason("");
    } catch (e: unknown) {
      setVerdictError(errorMessageOf(e));
    } finally {
      setDeciding(false);
    }
  };

  const stats = useMemo(() => ({
    total: incidents.length,
    reported: incidents.filter(i => i.status === "REPORTED").length,
    verified: incidents.filter(i => i.status === "VERIFIED").length,
    critical: incidents.filter(i => i.severity === "CRITICAL").length,
  }), [incidents]);

  return (
    <div className="min-h-full bg-[#07111f]">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-black text-white mb-1">Safety Incident Dispatch</h1>
          <p className="text-sm text-white/50">Review, verify, and action reported safety incidents</p>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => setCriticalOnly((v) => !v)}
            className={`flex items-center gap-2 px-3 py-2 rounded-xl border text-sm transition ${
              criticalOnly
                ? "bg-red-500/20 border-red-400/50 text-red-200"
                : "bg-white/5 border-white/10 text-white hover:bg-white/10"
            }`}
          >
            <AlertTriangle size={16} strokeWidth={2} className="text-red-400" />
            <span className="font-medium">{criticalOnly ? "Showing Critical Only" : `Filter Critical (${stats.critical})`}</span>
          </button>
          <button
            type="button"
            disabled={loading}
            onClick={() => { setLoading(true); void loadIncidents(); }}
            className="flex items-center gap-2 px-3 py-2 rounded-xl bg-white/5 border border-white/10 text-white text-sm hover:bg-white/10 transition disabled:opacity-50"
          >
            <RefreshCw size={16} strokeWidth={2} className={loading ? "animate-spin" : ""} /> Refresh
          </button>
        </div>
      </div>

      {error && (
        <Alert variant="destructive" className="mb-4">
          {error}
        </Alert>
      )}

      {/* Stats bar */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
        <StatCard title="Total Incidents" value={stats.total} icon={<AlertTriangle size={24} strokeWidth={2} />} color="text-red-400" />
        <StatCard title="Reported" value={stats.reported} icon={<Clock size={24} strokeWidth={2} />} color="text-blue-400" />
        <StatCard title="Verified" value={stats.verified} icon={<ShieldAlert size={24} strokeWidth={2} />} color="text-green-400" />
        <StatCard title="Critical" value={stats.critical} icon={<MapPin size={24} strokeWidth={2} />} color="text-red-400" />
      </div>

      {/* Search & filter */}
      <div className="flex gap-3 mb-6">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-3 text-white/40 size={16}" />
          <input
            type="text"
            placeholder="Search incident ID, type, reporter, or narrative..."
            className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-2.5 pl-9 text-sm text-white focus:ring-2 focus:ring-blue-500 focus:border-transparent transition"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="bg-white/5 border border-white/10 rounded-xl px-3 py-2.5 text-sm text-white focus:ring-2 focus:ring-blue-500 transition"
        >
          <option value="">All Statuses</option>
          <option value="REPORTED">Reported</option>
          <option value="CORROBORATED">Corroborated</option>
          <option value="VERIFIED">Verified</option>
          <option value="REJECTED">Rejected</option>
          <option value="WITHDRAWN">Withdrawn</option>
        </select>
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        <div className="bg-white/5 border border-white/10 rounded-xl">
          <Table>
            <TableHead>
              <TableRow className="text-xs text-white/50 border-b border-white/10">
                <TableCell className="font-semibold px-4 py-3">Incident ID</TableCell>
                <TableCell className="font-semibold px-4 py-3">Type</TableCell>
                <TableCell className="font-semibold px-4 py-3">Severity</TableCell>
                <TableCell className="font-semibold px-4 py-3">Status</TableCell>
                <TableCell className="font-semibold px-4 py-3">Reported By</TableCell>
                <TableCell className="font-semibold px-4 py-3">Narrative</TableCell>
                <TableCell className="font-semibold px-4 py-3 text-right">Reported At</TableCell>
                <TableCell className="font-semibold px-4 py-3 text-right">Broadcasts</TableCell>
                <TableCell className="font-semibold px-4 py-3 text-right">Action</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {filtered.map((i) => {
                const sevColor = SEVERITY_COLORS[i.severity];
                const statColor = STATUS_COLORS[i.status];
                const reportedBy = i.reportedByDriverName ?? i.reportedByUserName ?? "Unknown";
                const reportedAt = new Date(i.reportedAt);

                return (
                  <TableRow
                    key={i.id}
                    className="border-b border-white/5 hover:bg-white/10 transition group"
                  >
                    <TableCell className="px-4 py-3 text-sm text-white font-mono">
                      {i.id.slice(-8)}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-sm text-white/70 capitalize">
                      {i.type.replace(/_/g, " ")}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-sm">
                      <Badge className={sevColor}>{i.severity}</Badge>
                    </TableCell>
                    <TableCell className="px-4 py-3 text-sm">
                      <Badge className={statColor}>{i.status}</Badge>
                    </TableCell>
                    <TableCell className="px-4 py-3 text-sm text-white/70">
                      {reportedBy}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-sm text-white/50 truncate max-w-[200px]">
                      {i.narrative ?? "—"}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-sm font-mono text-right text-white/70">
                      {reportedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-sm text-white/50 text-right">
                      {i.broadcastCount}
                    </TableCell>
                    <TableCell className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => { setSelected(i); setRejectReason(""); setVerdictError(null); }}
                        className="rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-xs font-bold text-white hover:bg-white/15"
                      >
                        Review
                      </button>
                    </TableCell>
                  </TableRow>
                );
              })}
              {filtered.length === 0 && (
                <TableRow>
                  <TableCell colSpan={9} className="px-4 py-8 text-center text-white/40">
                    No incidents found
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      {loading && (
        <div className="mt-8 flex items-center justify-center text-white/40 text-sm">
          Loading incidents…
        </div>
      )}

      {selected && (
        <div role="dialog" aria-modal="true" aria-labelledby="incident-review-title" className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
          <div className="w-full max-w-lg rounded-2xl border border-white/10 bg-[#0b1628] p-6 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="incident-review-title" className="text-lg font-black text-white capitalize">{selected.type.replace(/_/g, " ")}</h2>
                <p className="text-xs text-white/50 font-mono">ID {selected.id.slice(-8)} · {new Date(selected.reportedAt).toLocaleString()}</p>
              </div>
              <button type="button" onClick={() => setSelected(null)} aria-label="Close" className="p-1 text-white/50 hover:text-white"><X size={18} /></button>
            </div>
            <div className="flex items-center gap-2">
              <Badge className={SEVERITY_COLORS[selected.severity]}>{selected.severity}</Badge>
              <Badge className={STATUS_COLORS[selected.status]}>{selected.status}</Badge>
              <span className="text-xs text-white/50">via {selected.locationSource.replace(/_/g, " ")}</span>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-xs text-white/80 space-y-1">
              <div><span className="text-white/40">Reported by:</span> {selected.reportedByDriverName ?? selected.reportedByUserName ?? "Unknown"}</div>
              <div><span className="text-white/40">Coordinates:</span> <span className="font-mono">{selected.reportLat.toFixed(5)}, {selected.reportLng.toFixed(5)}</span></div>
              <div><span className="text-white/40">Broadcasts sent:</span> {selected.broadcastCount}</div>
              {selected.narrative && <p className="pt-2 text-sm text-white">{selected.narrative}</p>}
            </div>

            {selected.status !== "VERIFIED" && selected.status !== "REJECTED" ? (
              <div className="space-y-3 pt-2 border-t border-white/10">
                <textarea
                  rows={2}
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="Rejection reason (required if rejecting)..."
                  className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white placeholder:text-white/30"
                />
                {verdictError && (
                  <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-300">{verdictError}</div>
                )}
                <div className="flex gap-2">
                  <button
                    type="button"
                    disabled={deciding}
                    onClick={() => void handleVerdict("VERIFIED")}
                    className="flex-1 flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <CheckCircle2 size={14} /> Verify &amp; Create Zone
                  </button>
                  <button
                    type="button"
                    disabled={deciding}
                    onClick={() => void handleVerdict("REJECTED")}
                    className="flex-1 flex items-center justify-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white hover:bg-red-500 disabled:opacity-50"
                  >
                    <XCircle size={14} /> Reject Report
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-xs text-white/70">
                {selected.status === "VERIFIED" ? (
                  <span>Verified {selected.verifiedByUserName ? `by ${selected.verifiedByUserName}` : ""} {selected.verifiedAt ? `on ${new Date(selected.verifiedAt).toLocaleString()}` : ""}</span>
                ) : (
                  <span>Rejected {selected.rejectedByUserName ? `by ${selected.rejectedByUserName}` : ""}{selected.rejectionReason ? `: ${selected.rejectionReason}` : ""}</span>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function StatCard({ title, value, icon, color }: { title: string; value: number; icon: React.ReactNode; color: string }) {
  return (
    <div className="bg-white/5 border border-white/10 rounded-xl p-4">
      <div className="flex items-center justify-between">
        <div>
          <div className="text-xs text-white/40 uppercase tracking-wider font-bold">{title}</div>
          <div className="text-2xl font-black text-white mt-1">{value}</div>
        </div>
        <div className={`p-2 rounded-lg ${color}`}>{icon}</div>
      </div>
    </div>
  );
}