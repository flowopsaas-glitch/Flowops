import { useCallback, useEffect, useState } from "react";
import { formatMoney } from "../lib/currency";
import {
  Handshake,
  RefreshCw,
  Plus,
  AlertTriangle,
  ShieldAlert,
  Gavel,
  CircleDot,
  X,
  ArrowUpRight,
  CheckCircle2,
  FileText,
  Banknote,
  Download,
  Printer,
} from "lucide-react";
import {
  getHandshakeOverview,
  listHandshakeReports,
  getHandshakeReport,
  createHandshakeReport,
  issueHandshakeReport,
  signOffHandshakeReport,
  runHandshakeEscalation,
  logDeviation,
  reviewDeviation,
  resolveDeviation,
  lodgeDispute,
  RESPONSIBLE_PARTY_LABEL,
  ESCALATION_LABEL,
  DEVIATION_CATEGORY_LABEL,
  type HandshakeOverview,
  type HandshakeReport,
  type HandshakeDeviation,
  type DeviationCategory,
  type ResponsibleParty,
  type SlotImpact,
} from "../api/railHandshakeApi";
import { useToast } from "../components/toast-context";
import { ConfirmDialog, PromptDialog } from "../components/patterns";
import { useAuth } from "../contexts/auth-context";
import { canSignRailHandshake, getRailAccessLevel, userPermissionOverrides } from "../lib/tenantUserPermissions";
import ChangeRequestModal from "./rail/ChangeRequestModal";
import {
  buildHandshakeCsv,
  buildHandshakeDossierHtml,
  downloadTextFile,
  handshakeCsvFilename,
  printHtmlDocument,
} from "../lib/railHandshakeExport";
import { DataTable, StatusBadge, useDismissOnEscape, type StatusTone } from "../components/patterns";

const money = (v?: number | null) =>
  formatMoney(Math.round(v ?? 0), window.__FLOWOPS_CURRENCY__ ?? "ZAR");

const REPORT_STATUS_STYLE: Record<string, string> = {
  DRAFT: "bg-slate-500/15 text-slate-300 border-slate-500/30",
  PENDING_TOC: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  SIGNED_OFF: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  DISPUTED: "bg-rose-500/15 text-rose-300 border-rose-500/30",
  CLOSED: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
};

/**
 * The same status, expressed as a design-system tone.
 *
 * REPORT_STATUS_STYLE is kept for the drawer, which renders its own chrome.
 * New code should use this map with StatusBadge instead, so a status reads the
 * same wherever it appears — the per-page colour choice is how DRAFT came to
 * be grey in one place and blue in another.
 */
const REPORT_TONE: Record<string, StatusTone> = {
  DRAFT: "neutral",
  PENDING_TOC: "warning",
  SIGNED_OFF: "info",
  DISPUTED: "danger",
  CLOSED: "success",
};

const DEV_STATUS_STYLE: Record<string, string> = {
  LOGGED: "bg-slate-500/15 text-slate-300 border-slate-500/30",
  AGREED: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  OPEN: "bg-amber-500/15 text-amber-300 border-amber-500/30",
  RESOLVED: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  DISPUTED: "bg-rose-500/15 text-rose-300 border-rose-500/30",
};

function Badge({ label, cls }: { label: string; cls: string }) {
  return (
    <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${cls}`}>
      {label}
    </span>
  );
}

function Kpi({ icon, label, value, sub, tone }: {
  icon: React.ReactNode; label: string; value: React.ReactNode; sub?: string; tone?: string;
}) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.02] p-5">
      <div className="flex items-center gap-2">
        <span className={tone ?? "text-emerald-400"}>{icon}</span>
        <span className="text-[11px] font-semibold uppercase tracking-widest text-slate-400">{label}</span>
      </div>
      <div className="mt-3 text-3xl font-black text-white">{value}</div>
      {sub && <div className="mt-1 text-xs text-slate-500">{sub}</div>}
    </div>
  );
}

const CATEGORIES: DeviationCategory[] = [
  "DELAY", "CANCELLATION", "NO_SHOW", "RESCHEDULE", "INFRASTRUCTURE",
  "ROLLING_STOCK", "OPERATIONAL", "SECURITY", "WEATHER", "OTHER",
];
const PARTIES: ResponsibleParty[] = [
  "UNDETERMINED", "IM", "THIS_TOC", "ANOTHER_TOC", "EXTERNAL", "FORCE_MAJEURE",
];
const IMPACTS: SlotImpact[] = ["NONE", "NOT_USED", "CANCELLED", "RESCHEDULED", "DELAYED"];

const canLodgeRegulatorDispute = (stage: string) =>
  stage === "ROUTE_LOGISTICS_FORUM" || stage === "REGULATOR_DISPUTE";

const inputCls =
  "w-full rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-sm text-white placeholder:text-slate-500 focus:border-emerald-500/50 focus:outline-none";

export default function RailHandshake() {
  const { showToast } = useToast();
  const { user } = useAuth();
  // Visible vs read-only: VIEWER sees the page but is offered no mutating control.
  // The API enforces the same split (backend/src/rail/rail-roles.ts); hiding the
  // buttons is courtesy, not security.
  const canWrite = getRailAccessLevel(user?.role, userPermissionOverrides(user)) === "FULL";
  const canSign = canSignRailHandshake(user?.role);
  const generatedBy = (user as { name?: string } | null)?.name || user?.email || undefined;
  const [overview, setOverview] = useState<HandshakeOverview | null>(null);
  const [reports, setReports] = useState<HandshakeReport[]>([]);
  const [selected, setSelected] = useState<HandshakeReport | null>(null);
  const [loading, setLoading] = useState(true);
  /**
   * Recorded separately from `loading`.
   *
   * The load below used to swallow every failure with `.catch(() => [])`,
   * which made a dead API indistinguishable from an empty one: the page said
   * "No handshake reports yet" when the request had simply failed. That is the
   * worst message to show an operator mid-dispute, because it invites them to
   * create a duplicate report for a day that already exists.
   */
  const [loadError, setLoadError] = useState<unknown>(null);
  const [busy, setBusy] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const [showChange, setShowChange] = useState(false);
  const [promptAction, setPromptAction] = useState<
    | { kind: "signoff"; reportId: string }
    | { kind: "review"; reportId: string; devId: string }
    | { kind: "resolve"; reportId: string; devId: string }
    | null
  >(null);
  const [disputeTarget, setDisputeTarget] = useState<{ reportId: string; devId: string } | null>(null);

  const load = useCallback(() => (async () => {
    // The overview is a secondary panel, so its failure is tolerated and it
    // simply renders empty. The report list is the primary content: its
    // failure is surfaced rather than swallowed, so a dead API can never be
    // mistaken for an operating day with no reports.
    const [ov, rs] = await Promise.all([
      getHandshakeOverview().catch(() => null),
      listHandshakeReports(),
    ]);
    setOverview(ov);
    setReports(rs);
    setLoadError(null);

  })().catch((e) => {
    setLoadError(e);

  }).finally(() => {
    setLoading(false);

  }), []);

  useEffect(() => { void load(); }, [load]);

  async function openReport(id: string) {
    try {
      const r = await getHandshakeReport(id);
      setSelected(r);
    } catch (e) {
      showToast(e?.message || "Could not open report", "error");
    }
  }

  async function act(key: string, fn: () => Promise<unknown>, ok: string) {
    setBusy(key);
    try {
      await fn();
      showToast(ok, "success");
      await load();
      if (selected) await openReport(selected.id);
    } catch (e) {
      showToast(e?.message || "Action failed", "error");
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-6">
      {/* Header */}
      <div className="mb-6 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="grid h-11 w-11 place-items-center rounded-xl bg-emerald-500/15 border border-emerald-500/30">
            <Handshake className="h-6 w-6 text-emerald-400" />
          </div>
          <div>
            <h1 className="text-2xl font-black text-white">Daily Handshake</h1>
            <p className="text-sm text-slate-400">
              TOC ↔ Infrastructure Manager deviation reconciliation · Network Statement Annexure 28
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {canWrite && (
            <button
              onClick={() => setShowCreate(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/15 px-4 py-2 text-sm font-semibold text-emerald-200 hover:bg-emerald-500/25"
            >
              <Plus className="h-4 w-4" /> New daily report
            </button>
          )}
          <button
            onClick={() => void load()}
            className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-2 text-sm font-semibold text-slate-200 hover:bg-white/[0.07]"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
          </button>
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-5">
        <Kpi icon={<FileText className="h-4 w-4" />} label="Reports" value={overview?.totalReports ?? "—"} />
        <Kpi icon={<AlertTriangle className="h-4 w-4" />} label="Open items" tone="text-amber-400"
          value={overview?.openItems ?? "—"} sub="red-flagged, on the ladder" />
        <Kpi icon={<ShieldAlert className="h-4 w-4" />} label="Disputes" tone="text-rose-400"
          value={overview?.disputes ?? "—"} />
        <Kpi icon={<Gavel className="h-4 w-4" />} label="At Regulator" tone="text-rose-400"
          value={overview?.atRegulator ?? "—"} />
        <Kpi icon={<Banknote className="h-4 w-4" />} label="Recoverable" tone="text-emerald-400"
          value={money(overview?.recoverableExposureZar)} sub="not our fault, unrecovered" />
      </div>

      {/* Responsible-party breakdown */}
      {overview && overview.byResponsibleParty.length > 0 && (
        <div className="mt-6 rounded-2xl border border-white/10 bg-white/[0.02] p-5">
          <h2 className="mb-3 text-sm font-bold uppercase tracking-widest text-slate-300">
            Who's causing the deviations
          </h2>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {overview.byResponsibleParty.map((p) => (
              <div key={p.responsibleParty} className="rounded-xl border border-white/5 bg-white/[0.02] p-4">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-white">{RESPONSIBLE_PARTY_LABEL[p.responsibleParty]}</span>
                  <span className="text-xs text-slate-400">{p.count} items</span>
                </div>
                <div className="mt-1 text-xs text-slate-500">
                  {p.totalDelayMinutes} delay min · {money(p.totalCostZar)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Report list */}
      <div className="mt-6 rounded-2xl border border-white/10 bg-white/[0.02] p-5">
        <h2 className="mb-3 text-sm font-bold uppercase tracking-widest text-slate-300">Daily reports</h2>
        <DataTable
          label="Daily handshake reports"
          rows={reports}
          rowKey={(r) => r.id}
          isLoading={loading}
          error={loadError}
          onRetry={() => void load()}
          onRowClick={(r) => void openReport(r.id)}
          rowActionLabel={(r) => `Open report ${r.reportNumber}`}
          selectedKey={selected?.id ?? null}
          empty={{
            title: "No handshake reports yet",
            description:
              "Create a daily report to start reconciling deviations with the IM.",
            action: canWrite ? (
              <button
                type="button"
                onClick={() => setShowCreate(true)}
                className="inline-flex items-center gap-2 rounded-md bg-sky-500 px-3 py-2 text-sm font-medium text-white transition hover:bg-sky-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/40"
              >
                <Plus className="h-4 w-4" aria-hidden="true" /> Create daily report
              </button>
            ) : undefined,
          }}
          columns={[
            {
              id: "report",
              header: "Report",
              sortable: true,
              sortValue: (r) => r.reportNumber,
              cell: (r) => <span className="font-semibold text-white">{r.reportNumber}</span>,
            },
            {
              id: "day",
              header: "Operating day",
              sortable: true,
              // Sort on the timestamp, not the formatted string: a locale date
              // like "1/10/2026" sorts before "2/9/2026" lexically, which is
              // not the chronological order an operator expects.
              sortValue: (r) => new Date(r.reportDate).getTime(),
              cell: (r) => (
                <span className="text-slate-300">{new Date(r.reportDate).toLocaleDateString()}</span>
              ),
            },
            {
              id: "corridor",
              header: "Corridor / IM",
              cell: (r) => (
                <span className="text-slate-400">
                  {r.corridor || "\u2014"}
                  {r.railOperator ? ` \u00b7 ${r.railOperator}` : ""}
                </span>
              ),
            },
            {
              id: "open",
              header: "Open",
              sortable: true,
              sortValue: (r) => r.openItems ?? 0,
              cell: (r) =>
                (r.openItems ?? 0) > 0 ? (
                  <span className="font-semibold text-amber-300">{r.openItems}</span>
                ) : (
                  <span className="text-slate-500">0</span>
                ),
            },
            {
              id: "status",
              header: "Status",
              sortable: true,
              sortValue: (r) => r.status,
              cell: (r) => (
                <StatusBadge tone={REPORT_TONE[r.status] ?? "neutral"}>
                  {r.status.replace("_", " ")}
                </StatusBadge>
              ),
            },
          ]}
        />
      </div>

      {/* Report detail drawer */}
      {selected && (
        <ReportDrawer
          report={selected}
          busy={busy}
          canWrite={canWrite}
          canSign={canSign}
          generatedBy={generatedBy}
          onClose={() => setSelected(null)}
          onLogDeviation={() => setShowLog(true)}
          onCancelReschedule={() => setShowChange(true)}
          onIssue={() => act("issue", () => issueHandshakeReport(selected.id), "Report issued for review")}
          onSignOff={() => setPromptAction({ kind: "signoff", reportId: selected.id })}
          onRunEscalation={() => act("escalate", () => runHandshakeEscalation(selected.id), "Escalation ladder updated")}
          onReview={(dev, agree) => {
            if (agree) return act(`rev-${dev.id}`, () => reviewDeviation(selected.id, dev.id, true), "Marked agreed");
            setPromptAction({ kind: "review", reportId: selected.id, devId: dev.id });
          }}
          onResolve={(dev) => setPromptAction({ kind: "resolve", reportId: selected.id, devId: dev.id })}
          onDispute={(dev) => setDisputeTarget({ reportId: selected.id, devId: dev.id })}
        />
      )}

      <PromptDialog
        open={!!promptAction}
        onOpenChange={(open) => { if (!open) setPromptAction(null); }}
        title={
          promptAction?.kind === "signoff"
            ? "Sign off handshake report"
            : promptAction?.kind === "review"
              ? "Flag deviation OPEN"
              : "Resolve deviation"
        }
        label={
          promptAction?.kind === "signoff"
            ? "Sign off as (name / role)"
            : promptAction?.kind === "review"
              ? "Dispute reason for flagging OPEN"
              : "Resolution note (optional)"
        }
        optional={promptAction?.kind === "resolve"}
        tone={promptAction?.kind === "review" ? "destructive" : "default"}
        confirmLabel={
          promptAction?.kind === "signoff"
            ? "Sign Off"
            : promptAction?.kind === "review"
              ? "Flag OPEN"
              : "Resolve"
        }
        busy={!!busy}
        onSubmit={async (val) => {
          if (!promptAction) return;
          const p = promptAction;
          setPromptAction(null);
          if (p.kind === "signoff") {
            await act("signoff", () => signOffHandshakeReport(p.reportId, val), "Report signed off");
          } else if (p.kind === "review") {
            await act(`rev-${p.devId}`, () => reviewDeviation(p.reportId, p.devId, false, val), "Flagged OPEN");
          } else {
            await act(`res-${p.devId}`, () => resolveDeviation(p.reportId, p.devId, { resolutionNote: val || undefined }), "Deviation resolved");
          }
        }}
      />

      <ConfirmDialog
        open={!!disputeTarget}
        onOpenChange={(open) => { if (!open) setDisputeTarget(null); }}
        title="Lodge formal dispute with the Regulator?"
        description="Escalates this deviation to a formal regulatory dispute on the handshake dossier."
        confirmLabel="Lodge Dispute"
        busy={!!disputeTarget && busy === `dis-${disputeTarget.devId}`}
        onConfirm={async () => {
          if (!disputeTarget) return;
          const d = disputeTarget;
          setDisputeTarget(null);
          await act(`dis-${d.devId}`, () => lodgeDispute(d.reportId, d.devId), "Dispute lodged with Regulator");
        }}
      />

      {/* Create report modal */}
      {showCreate && (
        <CreateReportModal
          busy={busy === "create"}
          onClose={() => setShowCreate(false)}
          onCreate={(dto) =>
            act("create", async () => { await createHandshakeReport(dto); setShowCreate(false); }, "Daily report created")
          }
        />
      )}

      {/* Log deviation modal */}
      {showLog && selected && canWrite && (
        <LogDeviationModal
          busy={busy === "logdev"}
          onClose={() => setShowLog(false)}
          onLog={(dto) =>
            act("logdev", async () => { await logDeviation(selected.id, dto); setShowLog(false); }, "Deviation logged")
          }
        />
      )}

      {/* Annexure 20a / 20b cancel / reschedule — also logged in this report as a deviation (handshakeReportId) */}
      {showChange && selected && canWrite && (
        <ChangeRequestModal
          context={{ handshakeReportId: selected.id }}
          trainSlotRefSuggestions={Array.from(new Set((selected.deviations ?? []).map((d) => d.trainSlotRef).filter(Boolean)))}
          onClose={() => setShowChange(false)}
          onCreated={() => { setShowChange(false); void load(); void openReport(selected.id); }}
        />
      )}
    </div>
  );
}

// ── Report detail drawer ──────────────────────────────────────────────────────
function ReportDrawer({
  report, busy, canWrite, canSign, generatedBy, onClose, onLogDeviation, onCancelReschedule, onIssue, onSignOff, onRunEscalation, onReview, onResolve, onDispute,
}: {
  report: HandshakeReport;
  busy: string;
  /** May create / edit (false for the read-only VIEWER). */
  canWrite: boolean;
  /** May sign off, resolve and lodge Regulator disputes (authorised representatives). */
  canSign: boolean;
  generatedBy?: string;
  onClose: () => void;
  onLogDeviation: () => void;
  /** Open the Annexure 20a / 20b cancel / reschedule request for this report. */
  onCancelReschedule: () => void;
  onIssue: () => void;
  onSignOff: () => void;
  onRunEscalation: () => void;
  onReview: (dev: HandshakeDeviation, agree: boolean) => void;
  onResolve: (dev: HandshakeDeviation) => void;
  onDispute: (dev: HandshakeDeviation) => void;
}) {
  useDismissOnEscape(Boolean(onClose), onClose);
  const devs = report.deviations ?? [];
  // Report state AND the viewer's role must both allow an action.
  const canLogDeviation = canWrite && (report.status === "DRAFT" || report.status === "PENDING_TOC");
  const canReviewDeviation = canWrite && report.status === "PENDING_TOC";
  const canResolveDeviation = canSign && (report.status === "PENDING_TOC" || report.status === "SIGNED_OFF");
  const canLodgeDisputeForReport =
    canSign && (report.status === "PENDING_TOC" || report.status === "SIGNED_OFF" || report.status === "DISPUTED");

  const exportCsv = () => downloadTextFile(handshakeCsvFilename(report), buildHandshakeCsv(report));
  const printDossier = () => printHtmlDocument(buildHandshakeDossierHtml(report, { generatedBy }));
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60"><button type="button" aria-label="Close dialog" className="absolute inset-0 h-full w-full cursor-default" onClick={onClose} />
      <div
        className="h-full w-full max-w-3xl overflow-y-auto border-l border-white/10 bg-[#0b0f14] p-6"
        role="dialog" aria-modal="true" aria-label={`Handshake report ${report.reportNumber}`}>
        <div className="mb-4 flex items-start justify-between">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-xl font-black text-white">{report.reportNumber}</h2>
              <Badge label={report.status.replace("_", " ")} cls={REPORT_STATUS_STYLE[report.status] ?? ""} />
            </div>
            <p className="mt-1 text-sm text-slate-400">
              Operating day {new Date(report.reportDate).toLocaleDateString()} ·{" "}
              {report.corridor || "no corridor"}{report.railOperator ? ` · ${report.railOperator}` : ""}
            </p>
            {report.signedOffBy && (
              <p className="mt-0.5 text-xs text-slate-500">
                Signed off by {report.signedOffBy}{report.signedOffAt ? ` · ${new Date(report.signedOffAt).toLocaleString()}` : ""}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Close dialog" className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/60">
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Report actions */}
        <div className="mb-5 flex flex-wrap gap-2">
          {canLogDeviation && (
            <button onClick={onLogDeviation}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-white/[0.07]">
              <Plus className="h-3.5 w-3.5" /> Log deviation
            </button>
          )}
          {canLogDeviation && (
            <button onClick={onCancelReschedule} data-testid="handshake-cancel-reschedule"
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25">
              Cancel / reschedule (20a · 20b)
            </button>
          )}
          {canWrite && report.status === "DRAFT" && (
            <button onClick={onIssue} disabled={busy === "issue"}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50">
              <ArrowUpRight className="h-3.5 w-3.5" /> Issue for review
            </button>
          )}
          {canSign && (report.status === "PENDING_TOC" || report.status === "SIGNED_OFF") && (
            <button onClick={onSignOff} disabled={busy === "signoff"}
              className="inline-flex items-center gap-1.5 rounded-lg border border-sky-500/30 bg-sky-500/15 px-3 py-1.5 text-xs font-semibold text-sky-200 hover:bg-sky-500/25 disabled:opacity-50">
              <CheckCircle2 className="h-3.5 w-3.5" /> Sign off
            </button>
          )}
          {canWrite && (
            <button onClick={onRunEscalation} disabled={busy === "escalate"}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/[0.03] px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-white/[0.07] disabled:opacity-50">
              <RefreshCw className={`h-3.5 w-3.5 ${busy === "escalate" ? "animate-spin" : ""}`} /> Run escalation ladder
            </button>
          )}
          {/* Evidence export — read-only, so offered to every role that can open the report. */}
          <button onClick={exportCsv} data-testid="handshake-export-csv"
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/20">
            <Download className="h-3.5 w-3.5" /> Export CSV
          </button>
          <button onClick={printDossier} data-testid="handshake-print-dossier"
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-200 hover:bg-emerald-500/20">
            <Printer className="h-3.5 w-3.5" /> Print / PDF dossier
          </button>
        </div>

        {/* Deviations */}
        {devs.length === 0 ? (
          <div className="rounded-xl border border-white/10 bg-white/[0.02] py-10 text-center text-sm text-slate-500">
            No deviations logged for this operating day.
          </div>
        ) : (
          <div className="space-y-3">
            {devs.map((d) => (
              <div key={d.id} className="rounded-xl border border-white/10 bg-white/[0.02] p-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm font-semibold text-white">{d.trainSlotRef}</span>
                      {d.orderNumber && <span className="text-xs text-slate-500">Order {d.orderNumber}</span>}
                      <Badge label={d.status} cls={DEV_STATUS_STYLE[d.status] ?? ""} />
                    </div>
                    <div className="mt-1 text-sm text-slate-300">
                      <span className="text-slate-400">{DEVIATION_CATEGORY_LABEL[d.category]}:</span> {d.reason}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-500">
                      <span>Responsible: <span className="text-slate-300">{RESPONSIBLE_PARTY_LABEL[d.responsibleParty]}</span></span>
                      {d.delayMinutes != null && <span>{d.delayMinutes} min delay</span>}
                      {d.costZar != null && <span>{money(d.costZar)}{d.costRecovered ? " · recovered" : ""}</span>}
                      {d.slotImpact !== "NONE" && <span>Slot: {d.slotImpact.replace("_", " ")}</span>}
                    </div>
                    {d.status === "OPEN" && (
                      <div className="mt-2 flex items-center gap-1.5 text-[11px] font-semibold text-amber-300">
                        <CircleDot className="h-3 w-3" /> {ESCALATION_LABEL[d.escalationStage]}
                        {d.disputeReason && <span className="font-normal text-slate-400">· {d.disputeReason}</span>}
                      </div>
                    )}
                    {d.resolutionNote && (
                      <div className="mt-2 text-[11px] text-sky-300">Resolved: {d.resolutionNote}</div>
                    )}
                  </div>
                </div>

                {/* Deviation actions */}
                {((canReviewDeviation && d.status === "LOGGED") ||
                  (canResolveDeviation && d.status === "OPEN") ||
                  (canLodgeDisputeForReport && d.status === "OPEN" && canLodgeRegulatorDispute(d.escalationStage))) && (
                  <div className="mt-3 flex flex-wrap gap-2 border-t border-white/5 pt-3">
                    {canReviewDeviation && d.status === "LOGGED" && (
                      <>
                        <button onClick={() => onReview(d, true)} disabled={busy === `rev-${d.id}`}
                          className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50">
                          Agree
                        </button>
                        <button onClick={() => onReview(d, false)} disabled={busy === `rev-${d.id}`}
                          className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-semibold text-amber-300 hover:bg-amber-500/20 disabled:opacity-50">
                          Flag OPEN
                        </button>
                      </>
                    )}
                    {canResolveDeviation && d.status === "OPEN" && (
                      <button onClick={() => onResolve(d)} disabled={busy === `res-${d.id}`}
                        className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-[11px] font-semibold text-sky-300 hover:bg-sky-500/20 disabled:opacity-50">
                        Resolve
                      </button>
                    )}
                    {canLodgeDisputeForReport && d.status === "OPEN" && canLodgeRegulatorDispute(d.escalationStage) && (
                      <button onClick={() => onDispute(d)} disabled={busy === `dis-${d.id}`}
                        className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20 disabled:opacity-50">
                        Lodge dispute
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Create report modal ────────────────────────────────────────────────────────
function CreateReportModal({ busy, onClose, onCreate }: {
  busy: boolean; onClose: () => void;
  onCreate: (dto: { reportDate?: string; railOperator?: string; corridor?: string; imReference?: string }) => void;
}) {
  const [reportDate, setReportDate] = useState("");
  const [railOperator, setRailOperator] = useState("");
  const [corridor, setCorridor] = useState("");
  const [imReference, setImReference] = useState("");
  return (
    <Modal title="New daily handshake report" onClose={onClose}>
      <label className="block text-xs font-semibold text-slate-400" htmlFor="field-operating-day-defaults-to-ye-13">Operating day (defaults to yesterday)</label>
      <input id="field-operating-day-defaults-to-ye-13" type="date" className={inputCls} value={reportDate} onChange={(e) => setReportDate(e.target.value)} />
      <label className="mt-3 block text-xs font-semibold text-slate-400" htmlFor="field-infrastructure-manager-12">Infrastructure Manager</label>
      <input id="field-infrastructure-manager-12" className={inputCls} placeholder="e.g. TRIM" value={railOperator} onChange={(e) => setRailOperator(e.target.value)} />
      <label className="mt-3 block text-xs font-semibold text-slate-400" htmlFor="field-corridor-11">Corridor</label>
      <input id="field-corridor-11" className={inputCls} placeholder="e.g. North / Cape / Ore / Container" value={corridor} onChange={(e) => setCorridor(e.target.value)} />
      <label className="mt-3 block text-xs font-semibold text-slate-400" htmlFor="field-im-reference-tol-10">IM reference (TOL)</label>
      <input id="field-im-reference-tol-10" className={inputCls} placeholder="optional" value={imReference} onChange={(e) => setImReference(e.target.value)} />
      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-400 hover:text-white">Cancel</button>
        <button
          onClick={() => onCreate({
            reportDate: reportDate || undefined,
            railOperator: railOperator || undefined,
            corridor: corridor || undefined,
            imReference: imReference || undefined,
          })}
          disabled={busy}
          className="rounded-lg border border-emerald-500/30 bg-emerald-500/15 px-4 py-2 text-sm font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
        >
          {busy ? "Creating…" : "Create report"}
        </button>
      </div>
    </Modal>
  );
}

// ── Log deviation modal ─────────────────────────────────────────────────────────
function LogDeviationModal({
  busy, onClose, onLog }: {
  busy: boolean; onClose: () => void; onLog: (dto: Partial<HandshakeDeviation>) => void;
}) {
  const [trainSlotRef, setTrainSlotRef] = useState("");
  const [orderNumber, setOrderNumber] = useState("");
  const [category, setCategory] = useState<DeviationCategory>("DELAY");
  const [reason, setReason] = useState("");
  const [responsibleParty, setResponsibleParty] = useState<ResponsibleParty>("UNDETERMINED");
  const [slotImpact, setSlotImpact] = useState<SlotImpact>("DELAYED");
  const [delayMinutes, setDelayMinutes] = useState("");
  const [costZar, setCostZar] = useState("");
  const [location, setLocation] = useState("");

  const canSave = trainSlotRef.trim() && reason.trim();
  return (
    <Modal title="Log deviation" onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="block text-xs font-semibold text-slate-400" htmlFor="field-train-slot-ref-9">Train / Slot ref *</label>
          <input id="field-train-slot-ref-9" className={inputCls} value={trainSlotRef} onChange={(e) => setTrainSlotRef(e.target.value)} placeholder="e.g. NS-0412 / Slot 118" />
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-400" htmlFor="field-order-number-8">Order number</label>
          <input id="field-order-number-8" className={inputCls} value={orderNumber} onChange={(e) => setOrderNumber(e.target.value)} />
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-400" htmlFor="field-category-7">Category</label>
          <select id="field-category-7" className={inputCls} value={category} onChange={(e) => setCategory(e.target.value as DeviationCategory)}>
            {CATEGORIES.map((c) => <option key={c} value={c}>{DEVIATION_CATEGORY_LABEL[c]}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-400" htmlFor="field-slot-impact-6">Slot impact</label>
          <select id="field-slot-impact-6" className={inputCls} value={slotImpact} onChange={(e) => setSlotImpact(e.target.value as SlotImpact)}>
            {IMPACTS.map((c) => <option key={c} value={c}>{c.replace("_", " ")}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-400" htmlFor="field-responsible-party-5">Responsible party</label>
          <select id="field-responsible-party-5" className={inputCls} value={responsibleParty} onChange={(e) => setResponsibleParty(e.target.value as ResponsibleParty)}>
            {PARTIES.map((c) => <option key={c} value={c}>{RESPONSIBLE_PARTY_LABEL[c]}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-400" htmlFor="field-location-4">Location</label>
          <input id="field-location-4" className={inputCls} value={location} onChange={(e) => setLocation(e.target.value)} />
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-400" htmlFor="field-delay-minutes-3">Delay (minutes)</label>
          <input id="field-delay-minutes-3" type="number" min="0" className={inputCls} value={delayMinutes} onChange={(e) => setDelayMinutes(e.target.value)} />
        </div>
        <div>
          <label className="block text-xs font-semibold text-slate-400" htmlFor="field-cost-zar-2">Cost ({window.__FLOWOPS_CURRENCY__ ?? "ZAR"})</label>
          <input id="field-cost-zar-2" type="number" min="0" className={inputCls} value={costZar} onChange={(e) => setCostZar(e.target.value)} />
        </div>
      </div>
      <label className="mt-3 block text-xs font-semibold text-slate-400" htmlFor="field-reason-description-1">Reason / description *</label>
      <textarea id="field-reason-description-1" className={inputCls} rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What happened" />
      <div className="mt-5 flex justify-end gap-2">
        <button onClick={onClose} className="rounded-lg px-4 py-2 text-sm text-slate-400 hover:text-white">Cancel</button>
        <button
          onClick={() => onLog({
            trainSlotRef: trainSlotRef.trim(),
            orderNumber: orderNumber || undefined,
            category, reason: reason.trim(), responsibleParty, slotImpact,
            location: location || undefined,
            delayMinutes: delayMinutes ? Number(delayMinutes) : undefined,
            costZar: costZar ? Number(costZar) : undefined,
          })}
          disabled={busy || !canSave}
          className="rounded-lg border border-emerald-500/30 bg-emerald-500/15 px-4 py-2 text-sm font-semibold text-emerald-200 hover:bg-emerald-500/25 disabled:opacity-50"
        >
          {busy ? "Saving…" : "Log deviation"}
        </button>
      </div>
    </Modal>
  );
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useDismissOnEscape(true, onClose, 1);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"><button type="button" aria-label="Close dialog" className="absolute inset-0 h-full w-full cursor-default" onClick={onClose} />
      <div className="w-full max-w-lg rounded-2xl border border-white/10 bg-[#0b0f14] p-6" role="dialog" aria-modal="true" aria-label={title}>
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-lg font-black text-white">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close dialog" className="rounded-lg p-1.5 text-slate-400 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/60">
            <X className="h-5 w-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}
