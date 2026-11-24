import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Activity,
  AlertTriangle,
  Anchor,
  ArrowLeftRight,
  ArrowRight,
  CheckCircle2,
  Droplets,
  Flame,
  Fuel,
  Gauge,
  Globe,
  Leaf,
  Loader2,
  PauseCircle,
  PlayCircle,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Train,
  Truck,
  Waves,
  Zap,
} from "lucide-react";
import { useToast } from "../components/toast-context";
import { errorMessageOf } from "../components/patterns/errorMessage";
import { TiltCard } from "../components/premium/TiltCard";
import {
  createStandbySlot,
  createWaterwayTerminal,
  executeModalSwitch,
  getMultimodalOverview,
  recordFuelIndex,
  recordFxRate,
  rollbackModalSwitch,
  simulateModalSwitch,
  syncLiveFxRates,
  updateStandbySlotStatus,
  updateWaterwayDepth,
  type FuelIndexProvenance,
  type FxRateProvenance,
  type IntermodalLegMode,
  type MultimodalOverview,
  type PropulsionFuelSource,
  type SimulationResponse,
  type SwitchTriggerKind,
} from "../api/multimodalApi";

type Tab = "switchboard" | "waterways" | "slots" | "fuel";

const MODE_BADGE: Record<IntermodalLegMode, { label: string; icon: typeof Truck; cls: string }> = {
  ROAD: { label: "Road Truck", icon: Truck, cls: "border-amber-400/25 bg-amber-500/10 text-amber-200" },
  RAIL: { label: "Freight Rail", icon: Train, cls: "border-emerald-400/25 bg-emerald-500/10 text-emerald-200" },
  INLAND_WATERWAY: { label: "Inland Barge", icon: Waves, cls: "border-cyan-400/25 bg-cyan-500/10 text-cyan-200" },
  PORT: { label: "Port Terminal", icon: Anchor, cls: "border-indigo-400/25 bg-indigo-500/10 text-indigo-200" },
};

const PROPULSION_LABEL: Record<PropulsionFuelSource, string> = {
  DIESEL: "Diesel (Petroleum)",
  ELECTRIC_GRID: "Electric Grid (0% Diesel)",
  ELECTRIC_RENEWABLE: "Renewable Electric (0% Diesel)",
  MARINE_GAS_OIL: "Marine Gas Oil (MGO)",
  LNG: "Liquefied Natural Gas (LNG)",
  HVO_BIOFUEL: "HVO100 Biofuel",
  JET_A1: "Jet-A1",
  HYBRID: "Diesel-Electric Hybrid",
};

const PROVENANCE_CLS: Record<FuelIndexProvenance, string> = {
  TENANT_OBSERVED: "border-emerald-400/25 bg-emerald-500/15 text-emerald-200",
  CARRIER_CONTRACT: "border-sky-400/25 bg-sky-500/15 text-sky-200",
  EXTERNAL_FEED: "border-indigo-400/25 bg-indigo-500/15 text-indigo-200",
  REFERENCE_BENCHMARK: "border-amber-400/25 bg-amber-500/15 text-amber-200",
};

const FX_PROVENANCE_CLS: Record<FxRateProvenance, string> = {
  LIVE_ECB_FEED: "border-indigo-400/25 bg-indigo-500/15 text-indigo-200",
  TREASURY_CONTRACT: "border-sky-400/25 bg-sky-500/15 text-sky-200",
  TENANT_OBSERVED: "border-emerald-400/25 bg-emerald-500/15 text-emerald-200",
  REFERENCE_BENCHMARK: "border-amber-400/25 bg-amber-500/15 text-amber-200",
};

const clsInput =
  "w-full rounded-xl border border-white/10 bg-black/40 px-3 py-2 text-sm text-white placeholder-white/30 focus:border-cyan-400/50 focus:outline-none";

function fmtDateTime(iso?: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("en-ZA", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function MultimodalSwitchboard() {
  const [searchParams] = useSearchParams();
  const { showToast } = useToast();

  const [tab, setTab] = useState<Tab>("switchboard");
  const [overview, setOverview] = useState<MultimodalOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  // Switchboard state
  const [selectedTargetKey, setSelectedTargetKey] = useState("");
  const [selectedSlotId, setSelectedSlotId] = useState("");
  const [triggerKind, setTriggerKind] = useState<SwitchTriggerKind>("FUEL_SHOCK");
  const [triggerReason, setTriggerReason] = useState(
    "Diesel corridor spike above hedged threshold — shifting to pre-wired standby corridor",
  );
  const [fuelShockOverride, setFuelShockOverride] = useState<string>("");
  const [distanceOverride, setDistanceOverride] = useState<string>("");
  const [fxRateOverride, setFxRateOverride] = useState<string>("");
  const [baselineCurrencyOverride, setBaselineCurrencyOverride] = useState<string>("");
  const [sim, setSim] = useState<SimulationResponse | null>(null);
  const [simulating, setSimulating] = useState(false);

  // Inline forms
  const [showNewTerminal, setShowNewTerminal] = useState(false);
  const [wtForm, setWtForm] = useState({
    code: "",
    name: "",
    waterwayName: "",
    country: "IT",
    maxDraftMeters: "2.5",
    currentWaterDepthMeters: "3.1",
    lockDelayMinutes: "20",
    railConnected: true,
    roadGateAvailable: true,
    electrifiedShorePower: true,
  });
  const [depthDraft, setDepthDraft] = useState<Record<string, string>>({});

  const [showNewSlot, setShowNewSlot] = useState(false);
  const [slotForm, setSlotForm] = useState({
    code: "",
    corridorName: "",
    originHub: "",
    destinationHub: "",
    fromMode: "ROAD" as IntermodalLegMode,
    toMode: "RAIL" as IntermodalLegMode,
    propulsion: "ELECTRIC_GRID" as PropulsionFuelSource,
    terminalName: "",
    waterwayTerminalId: "",
    carrierName: "",
    serviceFrequency: "Every 4h shuttle",
    capacityTeu: "12",
    requiredDraftMeters: "2.3",
    allowsDangerousGoods: false,
    baseFreightRate: "6800",
    modalTransferFee: "650",
    fuelComponentRatio: "0",
    co2GramsPerTonneKm: "11",
    handoffLeadHours: "3",
    cutoffLeadHours: "2",
    windowOffsetHours: "8",
    windowDurationHours: "10",
    autoSwitchThresholdPct: "15",
    currency: "EUR",
  });

  const [showNewFuel, setShowNewFuel] = useState(false);
  const [fuelForm, setFuelForm] = useState({
    corridorCode: "ALL",
    fuelType: "DIESEL" as PropulsionFuelSource,
    unitPrice: "2.25",
    baselineUnitPrice: "1.80",
    currency: "EUR",
    unitLabel: "L",
    provenance: "TENANT_OBSERVED" as FuelIndexProvenance,
    sourceLabel: "Fleet Fuel Card Settlement",
  });

  const [showNewFx, setShowNewFx] = useState(false);
  const [fxForm, setFxForm] = useState({
    baseCurrency: "ZAR",
    quoteCurrency: "EUR",
    rate: "0.052",
    provenance: "TREASURY_CONTRACT" as FxRateProvenance,
    sourceLabel: "Corporate Treasury Desk Quote",
  });

  const load = useCallback(() => {
    return getMultimodalOverview()
      .then((data) => {
        setOverview(data);

        const qKind = searchParams.get("kind");
        const qId = searchParams.get("id");
        if (qKind && qId) {
          const match = data.eligibleTargets.find(
            (t) => t.targetKind === qKind && t.targetId === qId,
          );
          if (match) {
            setSelectedTargetKey(`${match.targetKind}::${match.targetId}`);
          }
        } else if (!selectedTargetKey && data.eligibleTargets.length > 0) {
          const first = data.eligibleTargets[0];
          setSelectedTargetKey(`${first.targetKind}::${first.targetId}`);
        }

        if (!selectedSlotId && data.standbySlots.length > 0) {
          const active =
            data.standbySlots.find((s) => s.status === "ACTIVE" && s.availableTeu > 0) ??
            data.standbySlots[0];
          setSelectedSlotId(active.id);
        }
      })
      .catch((e) => {
        showToast(errorMessageOf(e) || "Could not load multimodal switchboard", "error");
      })
      .finally(() => {
        setLoading(false);
      });
  }, [searchParams, selectedSlotId, selectedTargetKey, showToast]);

  useEffect(() => {
    void load();
  }, [load]);

  const selectedTarget = useMemo(() => {
    if (!overview || !selectedTargetKey) return null;
    const [kind, id] = selectedTargetKey.split("::");
    return overview.eligibleTargets.find((t) => t.targetKind === kind && t.targetId === id) ?? null;
  }, [overview, selectedTargetKey]);

  const runSimulation = useCallback(() => {
    if (!selectedTarget || !selectedSlotId) {
      return Promise.resolve().then(() => setSim(null));
    }
    return Promise.resolve()
      .then(() => {
        setSimulating(true);
        return simulateModalSwitch({
          targetKind: selectedTarget.targetKind,
          targetId: selectedTarget.targetId,
          standbySlotId: selectedSlotId,
          triggerKind,
          ...(fuelShockOverride.trim() !== ""
            ? { fuelShockPctOverride: Number(fuelShockOverride) }
            : {}),
          ...(distanceOverride.trim() !== ""
            ? { distanceKm: Number(distanceOverride) }
            : {}),
          ...(fxRateOverride.trim() !== "" && Number(fxRateOverride) > 0
            ? { fxRateOverride: Number(fxRateOverride) }
            : {}),
          ...(baselineCurrencyOverride.trim() !== ""
            ? { baselineCurrencyOverride: baselineCurrencyOverride.trim().toUpperCase() }
            : {}),
        });
      })
      .then((res) => {
        setSim(res);
      })
      .catch((e) => {
        setSim(null);
        showToast(errorMessageOf(e) || "Simulation error", "error");
      })
      .finally(() => {
        setSimulating(false);
      });
  }, [
    baselineCurrencyOverride,
    distanceOverride,
    fuelShockOverride,
    fxRateOverride,
    selectedSlotId,
    selectedTarget,
    showToast,
    triggerKind,
  ]);

  useEffect(() => {
    void runSimulation();
  }, [runSimulation]);

  const handleExecute = async () => {
    if (!selectedTarget || !selectedSlotId) return;
    if (!triggerReason.trim()) {
      showToast("Provide an operational trigger reason for the audit trail", "error");
      return;
    }
    setBusy("execute");
    try {
      const { order } = await executeModalSwitch({
        targetKind: selectedTarget.targetKind,
        targetId: selectedTarget.targetId,
        standbySlotId: selectedSlotId,
        triggerKind,
        triggerReason: triggerReason.trim(),
        ...(fuelShockOverride.trim() !== "" ? { fuelShockPctOverride: Number(fuelShockOverride) } : {}),
        ...(distanceOverride.trim() !== "" ? { distanceKm: Number(distanceOverride) } : {}),
        ...(fxRateOverride.trim() !== "" && Number(fxRateOverride) > 0
          ? { fxRateOverride: Number(fxRateOverride) }
          : {}),
        ...(baselineCurrencyOverride.trim() !== ""
          ? { baselineCurrencyOverride: baselineCurrencyOverride.trim().toUpperCase() }
          : {}),
      });
      showToast(
        `Switch ${order.switchNumber} executed (${order.fromMode} → ${order.toMode})`,
        "success",
      );
      await load();
    } catch (e) {
      showToast(errorMessageOf(e) || "Modal switch blocked", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleRollback = async (switchId: string, switchNumber: string) => {
    setBusy(`rb-${switchId}`);
    try {
      await rollbackModalSwitch(switchId, `Operator rolled back ${switchNumber} from switchboard`);
      showToast(`${switchNumber} rolled back & standby TEU released`, "success");
      await load();
    } catch (e) {
      showToast(errorMessageOf(e) || "Rollback failed", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateTerminal = async () => {
    if (!wtForm.code.trim() || !wtForm.name.trim() || !wtForm.waterwayName.trim()) {
      showToast("Code, terminal name, and waterway name are required", "error");
      return;
    }
    setBusy("create-wt");
    try {
      await createWaterwayTerminal({
        code: wtForm.code.trim(),
        name: wtForm.name.trim(),
        waterwayName: wtForm.waterwayName.trim(),
        country: wtForm.country.trim() || "IT",
        maxDraftMeters: Number(wtForm.maxDraftMeters),
        currentWaterDepthMeters: wtForm.currentWaterDepthMeters
          ? Number(wtForm.currentWaterDepthMeters)
          : undefined,
        lockDelayMinutes: Number(wtForm.lockDelayMinutes || 0),
        railConnected: wtForm.railConnected,
        roadGateAvailable: wtForm.roadGateAvailable,
        electrifiedShorePower: wtForm.electrifiedShorePower,
      });
      showToast("Inland waterway terminal registered", "success");
      setShowNewTerminal(false);
      await load();
    } catch (e) {
      showToast(errorMessageOf(e) || "Failed to register terminal", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleUpdateDepth = async (terminalId: string) => {
    const val = Number(depthDraft[terminalId]);
    if (!Number.isFinite(val) || val <= 0) {
      showToast("Enter a valid water depth in meters", "error");
      return;
    }
    setBusy(`depth-${terminalId}`);
    try {
      await updateWaterwayDepth(terminalId, { currentWaterDepthMeters: val });
      showToast("River/canal depth gauge updated", "success");
      await load();
    } catch (e) {
      showToast(errorMessageOf(e) || "Depth update failed", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateSlot = async () => {
    if (!slotForm.code.trim() || !slotForm.corridorName.trim() || !slotForm.carrierName.trim()) {
      showToast("Code, corridor name, and carrier are required", "error");
      return;
    }
    const startMs = Date.now() + Number(slotForm.windowOffsetHours || 8) * 3_600_000;
    const endMs = startMs + Number(slotForm.windowDurationHours || 10) * 3_600_000;
    setBusy("create-slot");
    try {
      const created = await createStandbySlot({
        code: slotForm.code.trim(),
        corridorName: slotForm.corridorName.trim(),
        originHub: slotForm.originHub.trim() || "Origin Hub",
        destinationHub: slotForm.destinationHub.trim() || "Destination Hub",
        fromMode: slotForm.fromMode,
        toMode: slotForm.toMode,
        propulsion: slotForm.propulsion,
        terminalName: slotForm.terminalName.trim() || slotForm.originHub.trim() || "Intermodal Terminal",
        ...(slotForm.waterwayTerminalId ? { waterwayTerminalId: slotForm.waterwayTerminalId } : {}),
        carrierName: slotForm.carrierName.trim(),
        serviceFrequency: slotForm.serviceFrequency.trim(),
        capacityTeu: Number(slotForm.capacityTeu),
        ...(slotForm.toMode === "INLAND_WATERWAY"
          ? { requiredDraftMeters: Number(slotForm.requiredDraftMeters || 2.2) }
          : {}),
        allowsDangerousGoods: slotForm.allowsDangerousGoods,
        baseFreightRate: Number(slotForm.baseFreightRate),
        modalTransferFee: Number(slotForm.modalTransferFee || 0),
        fuelComponentRatio: Number(slotForm.fuelComponentRatio),
        co2GramsPerTonneKm: Number(slotForm.co2GramsPerTonneKm),
        handoffLeadHours: Number(slotForm.handoffLeadHours || 4),
        cutoffLeadHours: Number(slotForm.cutoffLeadHours || 2),
        nextWindowStart: new Date(startMs).toISOString(),
        nextWindowEnd: new Date(endMs).toISOString(),
        ...(slotForm.autoSwitchThresholdPct
          ? { autoSwitchThresholdPct: Number(slotForm.autoSwitchThresholdPct) }
          : {}),
        currency: slotForm.currency.trim() || "EUR",
      });
      setSelectedSlotId(created.id);
      setShowNewSlot(false);
      showToast(`Standby slot ${created.code} published`, "success");
      await load();
    } catch (e) {
      showToast(errorMessageOf(e) || "Failed to publish standby slot", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleRecordFuel = async () => {
    setBusy("record-fuel");
    try {
      const res = await recordFuelIndex({
        corridorCode: fuelForm.corridorCode.trim() || "ALL",
        fuelType: fuelForm.fuelType,
        unitPrice: Number(fuelForm.unitPrice),
        ...(fuelForm.baselineUnitPrice ? { baselineUnitPrice: Number(fuelForm.baselineUnitPrice) } : {}),
        currency: fuelForm.currency.trim() || "EUR",
        unitLabel: fuelForm.unitLabel.trim() || "L",
        provenance: fuelForm.provenance,
        sourceLabel: fuelForm.sourceLabel.trim() || "Manual Fuel Observation",
      });
      setShowNewFuel(false);
      const alertMsg =
        res.triggeredAlerts && res.triggeredAlerts.length > 0
          ? ` — ${res.triggeredAlerts.length} auto-switch alert(s) triggered`
          : "";
      showToast(`Fuel telemetry recorded${alertMsg}`, "success");
      await load();
    } catch (e) {
      showToast(errorMessageOf(e) || "Failed to record fuel index", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleRecordFxRate = async () => {
    const rateNum = Number(fxForm.rate);
    if (!Number.isFinite(rateNum) || rateNum <= 0) {
      showToast("Enter a positive FX conversion rate", "error");
      return;
    }
    setBusy("record-fx");
    try {
      const snap = await recordFxRate({
        baseCurrency: fxForm.baseCurrency.trim().toUpperCase(),
        quoteCurrency: fxForm.quoteCurrency.trim().toUpperCase(),
        rate: rateNum,
        provenance: fxForm.provenance,
        sourceLabel: fxForm.sourceLabel.trim() || "Tenant FX Quote",
      });
      setShowNewFx(false);
      showToast(
        `FX quote saved: 1 ${snap.baseCurrency} = ${snap.rate} ${snap.quoteCurrency}`,
        "success",
      );
      await load();
    } catch (e) {
      showToast(errorMessageOf(e) || "Failed to save FX quote", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleSyncFxRates = async () => {
    setBusy("sync-fx");
    try {
      const res = await syncLiveFxRates({});
      if (res.degraded) {
        showToast(res.reason || "ECB FX feed unavailable — retaining stored snapshots", "info");
      } else {
        showToast(
          `Synced ${res.syncedCount} live ECB FX rate(s) (${res.effectiveDate ?? "latest"})`,
          "success",
        );
        await load();
      }
    } catch (e) {
      showToast(errorMessageOf(e) || "FX feed sync failed", "error");
    } finally {
      setBusy(null);
    }
  };

  if (loading || !overview) {
    return (
      <div className="min-h-full grid place-items-center bg-[#060d1b] p-12">
        <Loader2 className="h-7 w-7 animate-spin text-cyan-400" />
      </div>
    );
  }

  const { kpis } = overview;

  return (
    <div className="min-h-full bg-[#060d1b] px-4 py-6 sm:px-8 text-white">
      <div className="mx-auto max-w-7xl space-y-6">
        {/* Header */}
        <div className="rounded-[28px] border border-white/10 bg-gradient-to-br from-[#0b1734] via-[#091229] to-[#070f21] p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <div className="inline-flex items-center gap-2 rounded-full border border-cyan-400/25 bg-cyan-500/10 px-3 py-1 text-[11px] font-black uppercase tracking-[0.18em] text-cyan-200">
                <Waves className="h-3.5 w-3.5" /> Multimodal &amp; Inland Waterway Switchboard
              </div>
              <h1 className="mt-3 text-2xl sm:text-3xl font-black tracking-tight">
                1-Click Fuel-Elastic Modal Switching
              </h1>
              <p className="mt-1 text-sm text-white/55 max-w-2xl">
                Shift live road, rail, and forwarding cargo onto pre-wired electrified freight rail or navigable river/canal barge slots with draft checks, cutoff enforcement, atomic TEU reservation, and document-pack sync.
              </p>
            </div>
            <button
              onClick={() => void load()}
              className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 px-3.5 py-2 text-xs font-bold text-white/80 hover:bg-white/10"
            >
              <RefreshCw className="h-3.5 w-3.5" /> Refresh Telemetry
            </button>
          </div>

          {/* KPI Strip */}
          <div className="mt-6 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <TiltCard>
              <KpiTile
                icon={Zap}
                label="Standby TEU Open"
                value={kpis.availableStandbyTeu}
                sub={`${kpis.activeStandbySlots} active corridors`}
                tone="text-cyan-300"
              />
            </TiltCard>
            <TiltCard>
              <KpiTile
                icon={Fuel}
                label="Diesel Shock"
                value={
                  kpis.latestDieselShockPct != null
                    ? `${kpis.latestDieselShockPct >= 0 ? "+" : ""}${kpis.latestDieselShockPct}%`
                    : "No baseline"
                }
                sub="Observed vs baseline"
                tone={
                  kpis.latestDieselShockPct != null && kpis.latestDieselShockPct >= 15
                    ? "text-rose-300"
                    : "text-white"
                }
              />
            </TiltCard>
            <TiltCard>
              <KpiTile
                icon={Anchor}
                label="Waterway Ports"
                value={kpis.activeWaterwayTerminals}
                sub={
                  kpis.lowWaterRiskTerminals > 0
                    ? `${kpis.lowWaterRiskTerminals} low-draft / unmeasured`
                    : "All navigable"
                }
                tone={kpis.lowWaterRiskTerminals > 0 ? "text-amber-300" : "text-emerald-300"}
              />
            </TiltCard>
            <TiltCard>
              <KpiTile
                icon={Flame}
                label="Trigger Alerts"
                value={kpis.triggeredAutoSwitchCount}
                sub="Corridors over threshold"
                tone={kpis.triggeredAutoSwitchCount > 0 ? "text-amber-300" : "text-white/60"}
              />
            </TiltCard>
            <TiltCard>
              <KpiTile
                icon={Activity}
                label="Switches Executed"
                value={kpis.executedSwitchCount}
                sub={`Net ${kpis.totalProjectedSavings.toLocaleString()}${kpis.savingsCurrency ? ` ${kpis.savingsCurrency}` : ""} saved`}
                tone="text-emerald-300"
                badge={
                  (kpis.unconvertedSavingsCount ?? 0) > 0
                    ? `${kpis.unconvertedSavingsCount} switch${(kpis.unconvertedSavingsCount ?? 0) === 1 ? "" : "es"} excluded (no FX)`
                    : undefined
                }
              />
            </TiltCard>
            <TiltCard>
              <KpiTile
                icon={Leaf}
                label="CO2 Displaced"
                value={`${kpis.totalCo2SavedKg.toLocaleString()} kg`}
                sub="Modal carbon delta"
                tone="text-emerald-300"
              />
            </TiltCard>
          </div>
        </div>

        {/* Fuel Shock Action Banner */}
        {overview.fuelAlerts.length > 0 && (
          <div className="rounded-2xl border border-amber-400/30 bg-amber-500/10 p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <AlertTriangle className="h-5 w-5 text-amber-300 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-black text-amber-200">
                  Diesel Shock Trigger Crossed on {overview.fuelAlerts.length} Pre-Wired Standby Corridor(s)
                </p>
                <p className="text-xs text-amber-100/75 mt-0.5">
                  {overview.fuelAlerts
                    .map(
                      (a) =>
                        `${a.slotCode} (${a.toMode}, ${a.dieselSterilized ? "0% diesel pass-through" : "fuel-cushioned"}, ${a.availableTeu} TEU open)`,
                    )
                    .join(" · ")}
                </p>
              </div>
            </div>
            <button
              onClick={() => {
                setSelectedSlotId(overview.fuelAlerts[0].slotId);
                setTab("switchboard");
              }}
              className="rounded-xl border border-amber-300/30 bg-amber-400/20 px-3.5 py-2 text-xs font-black text-amber-100 hover:bg-amber-400/30"
            >
              Load Top Hedge Corridor →
            </button>
          </div>
        )}

        {/* Navigation Tabs */}
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["switchboard", "1-Click Switchboard", Zap],
              ["waterways", `Waterway Terminals (${overview.waterwayTerminals.length})`, Waves],
              ["slots", `Standby Corridors (${overview.standbySlots.length})`, Train],
              ["fuel", `Fuel & Grid Telemetry (${overview.fuelIndices.length})`, Fuel],
            ] as const
          ).map(([id, label, Icon]) => (
            <button
              key={id}
              onClick={() => setTab(id)}
              className={`inline-flex items-center gap-2 rounded-xl border px-4 py-2.5 text-xs font-black transition ${
                tab === id
                  ? "border-cyan-400/40 bg-cyan-500/20 text-cyan-200"
                  : "border-white/10 bg-white/[0.03] text-white/60 hover:bg-white/[0.07]"
              }`}
            >
              <Icon className="h-4 w-4" />
              {label}
            </button>
          ))}
        </div>

        {/* ──────────────── TAB 1: 1-CLICK SWITCHBOARD ──────────────── */}
        {tab === "switchboard" && (
          <div className="space-y-6">
            <div className="grid lg:grid-cols-12 gap-5">
              {/* Left: Cargo & Standby Corridor Selection */}
              <div className="lg:col-span-5 rounded-[24px] border border-white/10 bg-white/[0.03] p-5 space-y-4">
                <h2 className="text-sm font-black uppercase tracking-[0.16em] text-cyan-200">
                  1. Select Live Cargo &amp; Standby Corridor
                </h2>

                <div>
                  <label htmlFor="msw-target" className="block text-[11px] font-bold text-white/55 mb-1">
                    Active Cargo Entity (Forwarding / Rail / Waybill)
                  </label>
                  <select
                    id="msw-target"
                    value={selectedTargetKey}
                    onChange={(e) => setSelectedTargetKey(e.target.value)}
                    className={clsInput}
                  >
                    {overview.eligibleTargets.length === 0 && (
                      <option value="">No active shipment files, consignments, or waybills</option>
                    )}
                    {overview.eligibleTargets.map((t) => (
                      <option key={`${t.targetKind}::${t.targetId}`} value={`${t.targetKind}::${t.targetId}`}>
                        [{t.targetKind.replace("_", " ")}] {t.reference} — {t.currentMode} · {t.estimatedTeu} TEU ({t.origin} → {t.destination})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="msw-slot" className="block text-[11px] font-bold text-white/55 mb-1">
                    Pre-Wired Standby Modal Slot
                  </label>
                  <select
                    id="msw-slot"
                    value={selectedSlotId}
                    onChange={(e) => setSelectedSlotId(e.target.value)}
                    className={clsInput}
                  >
                    {overview.standbySlots.length === 0 && (
                      <option value="">Publish a standby slot in Standby Corridors tab first</option>
                    )}
                    {overview.standbySlots.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.code} — {s.fromMode} → {s.toMode} ({s.propulsion}) · {s.availableTeu}/{s.capacityTeu} TEU [{s.status}]
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="msw-trigger-kind" className="block text-[11px] font-bold text-white/55 mb-1">
                      Trigger Kind
                    </label>
                    <select
                      id="msw-trigger-kind"
                      value={triggerKind}
                      onChange={(e) => setTriggerKind(e.target.value as SwitchTriggerKind)}
                      className={clsInput}
                    >
                      <option value="FUEL_SHOCK">FUEL_SHOCK</option>
                      <option value="TERMINAL_CONGESTION">TERMINAL_CONGESTION</option>
                      <option value="POSSESSION_OUTAGE">POSSESSION_OUTAGE</option>
                      <option value="LOW_WATER_REROUTE">LOW_WATER_REROUTE</option>
                      <option value="MANUAL_HEDGING">MANUAL_HEDGING</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="msw-fuel-override" className="block text-[11px] font-bold text-white/55 mb-1">
                      Diesel Shock What-If (%)
                    </label>
                    <input
                      id="msw-fuel-override"
                      type="number"
                      placeholder={
                        kpis.latestDieselShockPct != null
                          ? `Using live ${kpis.latestDieselShockPct}%`
                          : "e.g. 25"
                      }
                      value={fuelShockOverride}
                      onChange={(e) => setFuelShockOverride(e.target.value)}
                      className={clsInput}
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="msw-distance" className="block text-[11px] font-bold text-white/55 mb-1">
                      Corridor Distance (km)
                    </label>
                    <input
                      id="msw-distance"
                      type="number"
                      placeholder="Auto from cargo"
                      value={distanceOverride}
                      onChange={(e) => setDistanceOverride(e.target.value)}
                      className={clsInput}
                    />
                  </div>
                  <div className="flex items-end">
                    <button
                      onClick={() => void runSimulation()}
                      disabled={simulating}
                      className="w-full rounded-xl border border-white/15 bg-white/5 py-2 text-xs font-black text-white hover:bg-white/10"
                    >
                      {simulating ? "Simulating…" : "Re-Evaluate Gates"}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="msw-base-currency" className="block text-[11px] font-bold text-white/55 mb-1">
                      Baseline Currency (ISO)
                    </label>
                    <input
                      id="msw-base-currency"
                      placeholder="Auto from cargo"
                      value={baselineCurrencyOverride}
                      onChange={(e) => setBaselineCurrencyOverride(e.target.value)}
                      className={clsInput}
                    />
                  </div>
                  <div>
                    <label htmlFor="msw-fx-override" className="block text-[11px] font-bold text-white/55 mb-1">
                      Spot FX Rate Override
                    </label>
                    <input
                      id="msw-fx-override"
                      type="number"
                      step="0.0001"
                      placeholder="Auto live ECB / Treasury"
                      value={fxRateOverride}
                      onChange={(e) => setFxRateOverride(e.target.value)}
                      className={clsInput}
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="msw-reason" className="block text-[11px] font-bold text-white/55 mb-1">
                    Audit Trigger Reason
                  </label>
                  <textarea
                    id="msw-reason"
                    rows={2}
                    value={triggerReason}
                    onChange={(e) => setTriggerReason(e.target.value)}
                    className={clsInput}
                  />
                </div>
              </div>

              {/* Right: Live 7-Gate Readiness & Economics */}
              <div className="lg:col-span-7 rounded-[24px] border border-white/10 bg-white/[0.03] p-5 flex flex-col justify-between space-y-4">
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-black uppercase tracking-[0.16em] text-cyan-200">
                      2. Readiness Gates, Oil Insulation &amp; Carbon Delta
                    </h2>
                    {sim && (
                      <span
                        className={`rounded-full border px-3 py-1 text-[11px] font-black ${
                          sim.outcome.classification === "DIESEL_STERILIZED"
                            ? "border-emerald-400/30 bg-emerald-500/15 text-emerald-200"
                            : sim.outcome.classification === "FUEL_CUSHIONED"
                            ? "border-cyan-400/30 bg-cyan-500/15 text-cyan-200"
                            : sim.outcome.classification === "HEDGE_UNFAVORABLE"
                            ? "border-amber-400/30 bg-amber-500/15 text-amber-200"
                            : "border-rose-400/30 bg-rose-500/15 text-rose-200"
                        }`}
                      >
                        {sim.outcome.classification.replace(/_/g, " ")}
                      </span>
                    )}
                  </div>

                  {!sim ? (
                    <div className="mt-8 rounded-2xl border border-dashed border-white/15 p-8 text-center text-sm text-white/45">
                      Select an active cargo item and a pre-wired standby corridor (or create them in the tabs above) to run the 7-gate physical, capacity, fuel, and draft evaluation.
                    </div>
                  ) : (
                    <div className="mt-4 space-y-4">
                      {/* Physics & Cost Summary */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                        <MiniStat
                          label="Baseline Cost"
                          value={
                            sim.outcome.fxParity?.status === "MISSING_RATE"
                              ? `${sim.outcome.fxParity.baselineCostNative.toLocaleString()} ${sim.outcome.fxParity.baseCurrency}`
                              : `${sim.outcome.baselineCost.toLocaleString()} ${sim.slot.currency}`
                          }
                          sub={
                            sim.outcome.fxParity?.status === "MISSING_RATE"
                              ? `Unconverted → ${sim.slot.currency} FX needed`
                              : sim.outcome.fxParity &&
                                  sim.outcome.fxParity.baseCurrency !== sim.outcome.fxParity.quoteCurrency
                                ? `${sim.outcome.fxParity.baselineCostNative.toLocaleString()} ${sim.outcome.fxParity.baseCurrency} @ ${sim.outcome.fxParity.rate?.toFixed(4)} (${sim.outcome.fxParity.provenance})`
                                : undefined
                          }
                          tone={
                            sim.outcome.fxParity?.status === "MISSING_RATE"
                              ? "text-amber-300"
                              : "text-white"
                          }
                        />
                        <MiniStat
                          label="Switched Cost"
                          value={`${sim.outcome.switchedCost.toLocaleString()} ${sim.slot.currency}`}
                        />
                        <MiniStat
                          label="Net Hedge Delta"
                          value={
                            sim.outcome.fxParity?.status === "MISSING_RATE"
                              ? `N/A (${sim.slot.currency})`
                              : `${sim.outcome.netSavingsAmount >= 0 ? "+" : ""}${sim.outcome.netSavingsAmount.toLocaleString()} ${sim.slot.currency}`
                          }
                          tone={
                            sim.outcome.fxParity?.status === "MISSING_RATE"
                              ? "text-amber-300"
                              : sim.outcome.netSavingsAmount >= 0
                              ? "text-emerald-300"
                              : "text-amber-300"
                          }
                        />
                        <MiniStat
                          label="Diesel Exposure Cut"
                          value={`${sim.outcome.dieselExposureReductionPct}%`}
                          sub={`CO2 saved: ${sim.outcome.co2DeltaKg} kg`}
                          tone={sim.outcome.dieselSterilized ? "text-emerald-300" : "text-cyan-300"}
                        />
                      </div>

                      <div className="rounded-xl border border-white/10 bg-black/30 p-3 text-xs text-white/80">
                        <strong className="text-white">Economics &amp; Propulsion Assessment:</strong>{" "}
                        {sim.outcome.hedgeExplanation}
                        <div className="mt-1 text-[11px] text-white/50">
                          Reserved Drayage Arrival Window: {fmtDateTime(sim.outcome.drayageWindowStart)} →{" "}
                          {fmtDateTime(sim.outcome.drayageWindowEnd)} @ {sim.slot.terminalName}
                        </div>
                      </div>

                      {sim.outcome.warnings.length > 0 && (
                        <div className="rounded-xl border border-amber-400/25 bg-amber-500/10 p-2.5 text-xs text-amber-100 space-y-1">
                          {sim.outcome.warnings.map((w, idx) => (
                            <div key={idx} className="flex items-start gap-2">
                              <AlertTriangle className="h-3.5 w-3.5 text-amber-300 shrink-0 mt-0.5" />
                              <span>{w}</span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* 7 Gates */}
                      <div className="grid sm:grid-cols-2 gap-2">
                        {sim.outcome.gates.map((g) => (
                          <div
                            key={g.gate}
                            className={`rounded-xl border p-2.5 text-xs flex items-start gap-2 ${
                              g.status === "PASS"
                                ? "border-emerald-400/20 bg-emerald-500/5 text-emerald-100"
                                : g.status === "WARN"
                                ? "border-amber-400/25 bg-amber-500/10 text-amber-100"
                                : "border-rose-500/35 bg-rose-500/10 text-rose-100"
                            }`}
                          >
                            {g.status === "PASS" ? (
                              <CheckCircle2 className="h-4 w-4 text-emerald-300 shrink-0 mt-0.5" />
                            ) : g.status === "WARN" ? (
                              <AlertTriangle className="h-4 w-4 text-amber-300 shrink-0 mt-0.5" />
                            ) : (
                              <ShieldAlert className="h-4 w-4 text-rose-300 shrink-0 mt-0.5" />
                            )}
                            <div>
                              <div className="font-black text-[10px] uppercase tracking-wider opacity-80">
                                {g.gate.replace(/_/g, " ")}
                              </div>
                              <div className="mt-0.5 leading-snug">{g.message}</div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                <div className="pt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs text-white/50">
                    {sim?.outcome?.canExecute
                      ? "Atomic commit reserves TEU capacity, updates live cargo, syncs TripDocument & fires webhook."
                      : "Resolve all BLOCKED gates before execution."}
                  </div>
                  <button
                    onClick={() => void handleExecute()}
                    disabled={!sim || !sim.outcome.canExecute || busy === "execute"}
                    className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-cyan-500 to-emerald-500 px-5 py-2.5 text-sm font-black text-slate-950 shadow-lg shadow-cyan-500/20 hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {busy === "execute" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Zap className="h-4 w-4" />
                    )}
                    Execute 1-Click Modal Switch
                  </button>
                </div>
              </div>
            </div>

            {/* Executed & Rolled-Back Switch Ledger */}
            <div className="rounded-[24px] border border-white/10 bg-white/[0.03] overflow-hidden">
              <div className="px-5 py-3.5 border-b border-white/10 flex items-center justify-between">
                <h3 className="text-xs font-black uppercase tracking-[0.18em] text-white/70">
                  Executed Modal Switch Ledger ({overview.recentSwitches.length})
                </h3>
              </div>
              {overview.recentSwitches.length === 0 ? (
                <div className="p-8 text-center text-sm text-white/40">
                  No modal switches executed yet.
                </div>
              ) : (
                <div className="divide-y divide-white/5">
                  {overview.recentSwitches.map((sw) => (
                    <div
                      key={sw.id}
                      className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-3 hover:bg-white/[0.02]"
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-black text-cyan-300">
                            {sw.switchNumber}
                          </span>
                          <span className="rounded-md bg-white/10 px-2 py-0.5 text-[11px] font-bold">
                            {sw.targetReference}
                          </span>
                          <span className="text-xs text-white/70 flex items-center gap-1">
                            {sw.fromMode} <ArrowRight className="h-3 w-3" /> {sw.toMode}
                          </span>
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-[10px] font-black ${
                              sw.status === "EXECUTED"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-white/10 text-white/50"
                            }`}
                          >
                            {sw.status}
                          </span>
                          {sw.documentPackSynced && (
                            <span className="rounded-full border border-emerald-400/20 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-bold text-emerald-200">
                              <ShieldCheck className="inline h-3 w-3 mr-1" />
                              Doc Pack Synced
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-white/50">
                          Slot: {sw.standbySlot?.code} · {sw.teuCount} TEU · Net{" "}
                          <span className="text-emerald-300 font-bold">
                            {sw.netSavingsAmount >= 0 ? "+" : ""}
                            {sw.netSavingsAmount.toLocaleString()} {sw.costCurrency}
                          </span>{" "}
                          {sw.baselineCurrency &&
                            sw.baselineCurrency !== sw.costCurrency &&
                            sw.fxRateApplied != null && (
                              <span className="text-indigo-200 font-semibold">
                                · FX {sw.baselineCurrency}→{sw.costCurrency} @ {sw.fxRateApplied.toFixed(4)}
                              </span>
                            )}{" "}
                          · Oil cut {sw.dieselExposureReductionPct}% · CO2 saved {sw.co2DeltaKg} kg ·{" "}
                          {fmtDateTime(sw.executedAt)}
                        </div>
                      </div>
                      {sw.status === "EXECUTED" && (
                        <button
                          onClick={() => void handleRollback(sw.id, sw.switchNumber)}
                          disabled={busy === `rb-${sw.id}`}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-rose-400/25 bg-rose-500/10 px-3 py-1.5 text-xs font-bold text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          {busy === `rb-${sw.id}` ? "Rolling back…" : "Rollback Switch"}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* ──────────────── TAB 2: INLAND WATERWAY TERMINALS ──────────────── */}
        {tab === "waterways" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-sm text-white/60">
                River and canal barge hubs enforce live water depth against barge draft before any inland waterway switch can fire.
              </p>
              <button
                onClick={() => setShowNewTerminal((v) => !v)}
                className="inline-flex items-center gap-2 rounded-xl border border-cyan-400/30 bg-cyan-500/15 px-3.5 py-2 text-xs font-black text-cyan-200 hover:bg-cyan-500/25"
              >
                <Plus className="h-4 w-4" /> Register Waterway Terminal
              </button>
            </div>

            {showNewTerminal && (
              <div className="rounded-2xl border border-cyan-400/25 bg-white/[0.04] p-4 grid sm:grid-cols-4 gap-3">
                <input placeholder="Code (e.g. IT-MAN-PO)" value={wtForm.code} onChange={(e) => setWtForm({ ...wtForm, code: e.target.value })} className={clsInput} />
                <input placeholder="Terminal Name" value={wtForm.name} onChange={(e) => setWtForm({ ...wtForm, name: e.target.value })} className={clsInput} />
                <input placeholder="River / Canal Name" value={wtForm.waterwayName} onChange={(e) => setWtForm({ ...wtForm, waterwayName: e.target.value })} className={clsInput} />
                <input placeholder="Country ISO (IT, NL, DE, ZA)" value={wtForm.country} onChange={(e) => setWtForm({ ...wtForm, country: e.target.value })} className={clsInput} />
                <input type="number" step="0.1" placeholder="Max Draft (m)" value={wtForm.maxDraftMeters} onChange={(e) => setWtForm({ ...wtForm, maxDraftMeters: e.target.value })} className={clsInput} />
                <input type="number" step="0.1" placeholder="Observed Depth (m)" value={wtForm.currentWaterDepthMeters} onChange={(e) => setWtForm({ ...wtForm, currentWaterDepthMeters: e.target.value })} className={clsInput} />
                <input type="number" placeholder="Lock Delay (min)" value={wtForm.lockDelayMinutes} onChange={(e) => setWtForm({ ...wtForm, lockDelayMinutes: e.target.value })} className={clsInput} />
                <div className="sm:col-span-3 flex flex-wrap items-center gap-4 text-xs text-white/80 px-1">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={wtForm.roadGateAvailable} onChange={(e) => setWtForm({ ...wtForm, roadGateAvailable: e.target.checked })} />
                    <span>Road truck gate</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={wtForm.railConnected} onChange={(e) => setWtForm({ ...wtForm, railConnected: e.target.checked })} />
                    <span>Rail transload siding</span>
                  </label>
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input type="checkbox" checked={wtForm.electrifiedShorePower} onChange={(e) => setWtForm({ ...wtForm, electrifiedShorePower: e.target.checked })} />
                    <span>Electrified shore power</span>
                  </label>
                </div>
                <button
                  onClick={() => void handleCreateTerminal()}
                  disabled={busy === "create-wt"}
                  className="rounded-xl bg-cyan-500 text-slate-950 font-black text-xs py-2.5 hover:brightness-110 disabled:opacity-50"
                >
                  {busy === "create-wt" ? "Saving…" : "Save Terminal"}
                </button>
              </div>
            )}

            <div className="grid md:grid-cols-2 gap-4">
              {overview.waterwayTerminals.map((wt) => {
                const draftOk =
                  wt.currentWaterDepthMeters != null &&
                  wt.currentWaterDepthMeters >= wt.maxDraftMeters;
                return (
                  <div
                    key={wt.id}
                    className="rounded-2xl border border-white/10 bg-white/[0.03] p-4 space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-black text-cyan-300">
                            {wt.code}
                          </span>
                          <span className="text-sm font-black text-white">{wt.name}</span>
                        </div>
                        <p className="text-xs text-white/50 mt-0.5">
                          {wt.waterwayName} ({wt.country}) · Lock delay {wt.lockDelayMinutes} min
                        </p>
                      </div>
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-[10px] font-black ${
                          draftOk
                            ? "border-emerald-400/25 bg-emerald-500/10 text-emerald-200"
                            : "border-rose-400/30 bg-rose-500/15 text-rose-200"
                        }`}
                      >
                        {wt.currentWaterDepthMeters == null
                          ? "DEPTH UNMEASURED"
                          : draftOk
                          ? "NAVIGABLE"
                          : "LOW-WATER BLOCKED"}
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-2 text-xs">
                      <MiniStat label="Max Draft" value={`${wt.maxDraftMeters.toFixed(2)} m`} />
                      <MiniStat
                        label="Observed Depth"
                        value={
                          wt.currentWaterDepthMeters != null
                            ? `${wt.currentWaterDepthMeters.toFixed(2)} m`
                            : "Unknown"
                        }
                        tone={draftOk ? "text-emerald-300" : "text-rose-300"}
                      />
                      <MiniStat
                        label="Connections"
                        value={[
                          wt.roadGateAvailable && "Road",
                          wt.railConnected && "Rail",
                          wt.electrifiedShorePower && "Shore Power",
                        ]
                          .filter(Boolean)
                          .join(" · ") || "Barge only"}
                      />
                    </div>

                    <div className="flex items-center gap-2 pt-1">
                      <Droplets className="h-4 w-4 text-cyan-300 shrink-0" />
                      <input
                        type="number"
                        step="0.1"
                        placeholder="New depth (m)"
                        value={depthDraft[wt.id] ?? ""}
                        onChange={(e) =>
                          setDepthDraft({ ...depthDraft, [wt.id]: e.target.value })
                        }
                        className={clsInput}
                      />
                      <button
                        onClick={() => void handleUpdateDepth(wt.id)}
                        disabled={busy === `depth-${wt.id}`}
                        className="shrink-0 rounded-xl border border-cyan-400/30 bg-cyan-500/15 px-3 py-2 text-xs font-black text-cyan-200 hover:bg-cyan-500/25"
                      >
                        Update Depth
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ──────────────── TAB 3: STANDBY CORRIDOR SLOTS ──────────────── */}
        {tab === "slots" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-sm text-white/60">
                Pre-contracted standby TEU capacity ready for atomic reservation when diesel prices spike or terminals congest.
              </p>
              <button
                onClick={() => setShowNewSlot((v) => !v)}
                className="inline-flex items-center gap-2 rounded-xl border border-emerald-400/30 bg-emerald-500/15 px-3.5 py-2 text-xs font-black text-emerald-200 hover:bg-emerald-500/25"
              >
                <Plus className="h-4 w-4" /> Publish Standby Corridor
              </button>
            </div>

            {showNewSlot && (
              <div className="rounded-2xl border border-emerald-400/25 bg-white/[0.04] p-4 grid sm:grid-cols-4 gap-3">
                <input placeholder="Slot Code (e.g. PO-BARGE-01)" value={slotForm.code} onChange={(e) => setSlotForm({ ...slotForm, code: e.target.value })} className={clsInput} />
                <input placeholder="Corridor Name" value={slotForm.corridorName} onChange={(e) => setSlotForm({ ...slotForm, corridorName: e.target.value })} className={clsInput} />
                <input placeholder="Origin Hub" value={slotForm.originHub} onChange={(e) => setSlotForm({ ...slotForm, originHub: e.target.value })} className={clsInput} />
                <input placeholder="Destination Hub" value={slotForm.destinationHub} onChange={(e) => setSlotForm({ ...slotForm, destinationHub: e.target.value })} className={clsInput} />
                <select value={slotForm.fromMode} onChange={(e) => setSlotForm({ ...slotForm, fromMode: e.target.value as IntermodalLegMode })} className={clsInput}>
                  <option value="ROAD">From: ROAD</option>
                  <option value="RAIL">From: RAIL</option>
                  <option value="PORT">From: PORT</option>
                </select>
                <select value={slotForm.toMode} onChange={(e) => setSlotForm({ ...slotForm, toMode: e.target.value as IntermodalLegMode })} className={clsInput}>
                  <option value="RAIL">To: RAIL</option>
                  <option value="INLAND_WATERWAY">To: INLAND_WATERWAY (Barge)</option>
                  <option value="PORT">To: PORT</option>
                </select>
                <select value={slotForm.propulsion} onChange={(e) => setSlotForm({ ...slotForm, propulsion: e.target.value as PropulsionFuelSource })} className={clsInput}>
                  {Object.entries(PROPULSION_LABEL).map(([k, v]) => (
                    <option key={k} value={k}>{v}</option>
                  ))}
                </select>
                <input placeholder="Carrier / Barge / Rail Line" value={slotForm.carrierName} onChange={(e) => setSlotForm({ ...slotForm, carrierName: e.target.value })} className={clsInput} />
                <input placeholder="Terminal Name" value={slotForm.terminalName} onChange={(e) => setSlotForm({ ...slotForm, terminalName: e.target.value })} className={clsInput} />
                <select value={slotForm.waterwayTerminalId} onChange={(e) => setSlotForm({ ...slotForm, waterwayTerminalId: e.target.value })} className={clsInput}>
                  <option value="">No Waterway Terminal Link</option>
                  {overview.waterwayTerminals.map((wt) => (
                    <option key={wt.id} value={wt.id}>{wt.code} — {wt.name}</option>
                  ))}
                </select>
                <input type="number" placeholder="Capacity TEU" value={slotForm.capacityTeu} onChange={(e) => setSlotForm({ ...slotForm, capacityTeu: e.target.value })} className={clsInput} />
                <input type="number" placeholder="Base Rate / TEU" value={slotForm.baseFreightRate} onChange={(e) => setSlotForm({ ...slotForm, baseFreightRate: e.target.value })} className={clsInput} />
                <input placeholder="Currency (e.g. EUR, ZAR)" value={slotForm.currency} onChange={(e) => setSlotForm({ ...slotForm, currency: e.target.value.toUpperCase() })} className={clsInput} />
                <input type="number" step="0.1" placeholder="Required Draft (m)" value={slotForm.requiredDraftMeters} onChange={(e) => setSlotForm({ ...slotForm, requiredDraftMeters: e.target.value })} className={clsInput} />
                <input type="number" step="0.01" placeholder="Fuel Sensitivity Ratio (0-1)" value={slotForm.fuelComponentRatio} onChange={(e) => setSlotForm({ ...slotForm, fuelComponentRatio: e.target.value })} className={clsInput} />
                <input type="number" placeholder="CO2 g / t-km" value={slotForm.co2GramsPerTonneKm} onChange={(e) => setSlotForm({ ...slotForm, co2GramsPerTonneKm: e.target.value })} className={clsInput} />
                <input type="number" placeholder="Auto-Switch Threshold (%)" value={slotForm.autoSwitchThresholdPct} onChange={(e) => setSlotForm({ ...slotForm, autoSwitchThresholdPct: e.target.value })} className={clsInput} />
                <button
                  onClick={() => void handleCreateSlot()}
                  disabled={busy === "create-slot"}
                  className="rounded-xl bg-emerald-500 text-slate-950 font-black text-xs py-2.5 hover:brightness-110 disabled:opacity-50"
                >
                  {busy === "create-slot" ? "Publishing…" : "Publish Slot"}
                </button>
              </div>
            )}

            <div className="grid md:grid-cols-2 gap-4">
              {overview.standbySlots.map((slot) => {
                const badge = MODE_BADGE[slot.toMode];
                const BadgeIcon = badge.icon;
                return (
                  <div
                    key={slot.id}
                    className="rounded-2xl border border-white/10 bg-white/[0.03] p-4 space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-black text-emerald-300">
                            {slot.code}
                          </span>
                          <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold ${badge.cls}`}>
                            <BadgeIcon className="h-3 w-3" /> {slot.fromMode} → {slot.toMode}
                          </span>
                        </div>
                        <p className="text-sm font-black text-white mt-1">{slot.corridorName}</p>
                        <p className="text-xs text-white/50">
                          {slot.carrierName} · {slot.terminalName} · {PROPULSION_LABEL[slot.propulsion]}
                        </p>
                      </div>
                      <button
                        disabled={busy === `slot-${slot.id}`}
                        onClick={async () => {
                          setBusy(`slot-${slot.id}`);
                          try {
                            const next = slot.status === "ACTIVE" ? "PAUSED" : "ACTIVE";
                            await updateStandbySlotStatus(slot.id, next);
                            showToast(`Standby slot ${slot.code} marked ${next}`, "success");
                            await load();
                          } catch (e) {
                            showToast(errorMessageOf(e) || "Could not update slot status", "error");
                          } finally {
                            setBusy(null);
                          }
                        }}
                        className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] font-bold text-white/70 hover:bg-white/10 disabled:opacity-50"
                      >
                        {slot.status === "ACTIVE" ? (
                          <><PauseCircle className="inline h-3.5 w-3.5 mr-1" />Pause</>
                        ) : (
                          <><PlayCircle className="inline h-3.5 w-3.5 mr-1" />{slot.status}</>
                        )}
                      </button>
                    </div>

                    <div className="grid grid-cols-4 gap-2 text-xs">
                      <MiniStat label="Headroom" value={`${slot.availableTeu}/${slot.capacityTeu} TEU`} />
                      <MiniStat label="Fuel Share" value={`${Math.round(slot.fuelComponentRatio * 100)}%`} />
                      <MiniStat label="CO2 Intensity" value={`${slot.co2GramsPerTonneKm} g`} />
                      <MiniStat
                        label="Alert Trigger"
                        value={slot.autoSwitchThresholdPct != null ? `+${slot.autoSwitchThresholdPct}%` : "Manual"}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* ──────────────── TAB 4: FUEL & GRID TELEMETRY ──────────────── */}
        {tab === "fuel" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <p className="text-sm text-white/60">
                Every fuel observation records explicit provenance (tenant fuel cards, carrier contracts, or reference benchmarks) so financial decisions are never driven by synthetic numbers.
              </p>
              <button
                onClick={() => setShowNewFuel((v) => !v)}
                className="inline-flex items-center gap-2 rounded-xl border border-amber-400/30 bg-amber-500/15 px-3.5 py-2 text-xs font-black text-amber-200 hover:bg-amber-500/25"
              >
                <Plus className="h-4 w-4" /> Record Fuel / Grid Observation
              </button>
            </div>

            {showNewFuel && (
              <div className="rounded-2xl border border-amber-400/25 bg-white/[0.04] p-4 grid sm:grid-cols-4 gap-3">
                <select value={fuelForm.fuelType} onChange={(e) => setFuelForm({ ...fuelForm, fuelType: e.target.value as PropulsionFuelSource })} className={clsInput}>
                  {Object.entries(PROPULSION_LABEL).map(([k, v]) => (
                    <option key={k} value={k}>{v}</option>
                  ))}
                </select>
                <input type="number" step="0.01" placeholder="Observed Unit Price" value={fuelForm.unitPrice} onChange={(e) => setFuelForm({ ...fuelForm, unitPrice: e.target.value })} className={clsInput} />
                <input type="number" step="0.01" placeholder="Baseline Price (optional)" value={fuelForm.baselineUnitPrice} onChange={(e) => setFuelForm({ ...fuelForm, baselineUnitPrice: e.target.value })} className={clsInput} />
                <select value={fuelForm.provenance} onChange={(e) => setFuelForm({ ...fuelForm, provenance: e.target.value as FuelIndexProvenance })} className={clsInput}>
                  <option value="TENANT_OBSERVED">TENANT_OBSERVED</option>
                  <option value="CARRIER_CONTRACT">CARRIER_CONTRACT</option>
                  <option value="EXTERNAL_FEED">EXTERNAL_FEED</option>
                  <option value="REFERENCE_BENCHMARK">REFERENCE_BENCHMARK</option>
                </select>
                <input placeholder="Corridor (e.g. ALL or PO-VALLEY)" value={fuelForm.corridorCode} onChange={(e) => setFuelForm({ ...fuelForm, corridorCode: e.target.value })} className={clsInput} />
                <input placeholder="Source Label" value={fuelForm.sourceLabel} onChange={(e) => setFuelForm({ ...fuelForm, sourceLabel: e.target.value })} className={clsInput} />
                <input placeholder="Currency / Unit (EUR)" value={fuelForm.currency} onChange={(e) => setFuelForm({ ...fuelForm, currency: e.target.value })} className={clsInput} />
                <button
                  onClick={() => void handleRecordFuel()}
                  disabled={busy === "record-fuel"}
                  className="rounded-xl bg-amber-400 text-slate-950 font-black text-xs py-2.5 hover:brightness-110 disabled:opacity-50"
                >
                  {busy === "record-fuel" ? "Recording…" : "Save Price Index"}
                </button>
              </div>
            )}

            <div className="rounded-2xl border border-white/10 bg-white/[0.03] divide-y divide-white/5">
              {overview.fuelIndices.map((idx) => (
                <div key={idx.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-black text-white">
                        {PROPULSION_LABEL[idx.fuelType]}
                      </span>
                      <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${PROVENANCE_CLS[idx.provenance]}`}>
                        {idx.provenance}
                      </span>
                      <span className="text-xs text-white/45">{idx.corridorCode}</span>
                    </div>
                    <div className="text-xs text-white/50">
                      {idx.sourceLabel} · {fmtDateTime(idx.effectiveAt)}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-sm font-black text-white">
                      {idx.unitPrice.toFixed(2)} {idx.currency}/{idx.unitLabel}
                    </div>
                    <div
                      className={`text-xs font-bold ${
                        idx.shockDeltaPct == null
                          ? "text-white/40"
                          : idx.shockDeltaPct > 0
                          ? "text-rose-300"
                          : "text-emerald-300"
                      }`}
                    >
                      {idx.shockDeltaPct == null
                        ? "No baseline"
                        : `${idx.shockDeltaPct >= 0 ? "+" : ""}${idx.shockDeltaPct}% vs ${idx.baselineUnitPrice?.toFixed(2)}`}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Live FX Parity Desk */}
            <div className="pt-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-black uppercase tracking-[0.16em] text-indigo-200 flex items-center gap-2">
                    <Globe className="h-4 w-4" /> Cross-Currency FX Parity Desk ({(overview.fxRates ?? []).length})
                  </h3>
                  <p className="text-xs text-white/55 mt-0.5">
                    Converts cargo baselines and standby corridor rates into a unified quote currency with ECB / Treasury provenance and &gt;48h staleness checks.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={() => void handleSyncFxRates()}
                    disabled={busy === "sync-fx"}
                    className="inline-flex items-center gap-2 rounded-xl border border-indigo-400/30 bg-indigo-500/15 px-3.5 py-2 text-xs font-black text-indigo-200 hover:bg-indigo-500/25 disabled:opacity-50"
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5" />
                    {busy === "sync-fx" ? "Syncing ECB…" : "Sync Live ECB Rates"}
                  </button>
                  <button
                    onClick={() => setShowNewFx((v) => !v)}
                    className="inline-flex items-center gap-2 rounded-xl border border-emerald-400/30 bg-emerald-500/15 px-3.5 py-2 text-xs font-black text-emerald-200 hover:bg-emerald-500/25"
                  >
                    <Plus className="h-3.5 w-3.5" /> Record FX Rate
                  </button>
                </div>
              </div>

              {showNewFx && (
                <div className="rounded-2xl border border-indigo-400/25 bg-white/[0.04] p-4 grid sm:grid-cols-5 gap-3">
                  <input
                    placeholder="Base Currency (ZAR)"
                    value={fxForm.baseCurrency}
                    onChange={(e) => setFxForm({ ...fxForm, baseCurrency: e.target.value })}
                    className={clsInput}
                  />
                  <input
                    placeholder="Quote Currency (EUR)"
                    value={fxForm.quoteCurrency}
                    onChange={(e) => setFxForm({ ...fxForm, quoteCurrency: e.target.value })}
                    className={clsInput}
                  />
                  <input
                    type="number"
                    step="0.0001"
                    placeholder="FX Rate (e.g. 0.052)"
                    value={fxForm.rate}
                    onChange={(e) => setFxForm({ ...fxForm, rate: e.target.value })}
                    className={clsInput}
                  />
                  <select
                    value={fxForm.provenance}
                    onChange={(e) => setFxForm({ ...fxForm, provenance: e.target.value as FxRateProvenance })}
                    className={clsInput}
                  >
                    <option value="TREASURY_CONTRACT">TREASURY_CONTRACT</option>
                    <option value="TENANT_OBSERVED">TENANT_OBSERVED</option>
                    <option value="LIVE_ECB_FEED">LIVE_ECB_FEED</option>
                    <option value="REFERENCE_BENCHMARK">REFERENCE_BENCHMARK</option>
                  </select>
                  <input
                    placeholder="FX Source Label"
                    value={fxForm.sourceLabel}
                    onChange={(e) => setFxForm({ ...fxForm, sourceLabel: e.target.value })}
                    className={clsInput}
                  />
                  <button
                    onClick={() => void handleRecordFxRate()}
                    disabled={busy === "record-fx"}
                    className="sm:col-span-5 rounded-xl bg-indigo-400 text-slate-950 font-black text-xs py-2.5 hover:brightness-110 disabled:opacity-50"
                  >
                    {busy === "record-fx" ? "Saving FX Quote…" : "Save FX Rate"}
                  </button>
                </div>
              )}

              <div className="rounded-2xl border border-white/10 bg-white/[0.03] divide-y divide-white/5">
                {(overview.fxRates ?? []).length === 0 ? (
                  <div className="p-6 text-center text-xs text-white/45">
                    No FX snapshots stored yet — click Sync Live ECB Rates or Record FX Rate for cross-currency corridors.
                  </div>
                ) : (
                  (overview.fxRates ?? []).map((fx) => (
                    <div key={fx.id} className="px-5 py-3 flex flex-wrap items-center justify-between gap-3">
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-sm font-black text-white">
                            {fx.baseCurrency} → {fx.quoteCurrency}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${FX_PROVENANCE_CLS[fx.provenance]}`}
                          >
                            {fx.provenance}
                          </span>
                        </div>
                        <div className="text-xs text-white/50">
                          {fx.sourceLabel} · {fmtDateTime(fx.effectiveAt)}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="font-mono text-sm font-black text-indigo-200">
                          1 {fx.baseCurrency} = {fx.rate.toFixed(6)} {fx.quoteCurrency}
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function KpiTile({
  icon: Icon,
  label,
  value,
  sub,
  tone = "text-white",
  badge,
}: {
  icon: typeof Gauge;
  label: string;
  value: string | number;
  sub?: string;
  tone?: string;
  /**
   * Honesty badge. Rendered as an amber pill under the value so a KPI can never
   * quietly under-report: "this total is incomplete, and here is by how much".
   */
  badge?: string;
}) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.04] p-3.5">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-black uppercase tracking-[0.16em] text-white/45">
          {label}
        </span>
        <Icon className={`h-4 w-4 ${tone}`} />
      </div>
      <div className={`mt-1.5 text-xl font-black ${tone}`}>{value}</div>
      {sub && <div className="mt-0.5 text-[11px] text-white/45 truncate">{sub}</div>}
      {badge && (
        <div
          className="mt-1.5 inline-flex items-center gap-1 rounded-md border border-amber-400/30 bg-amber-400/10 px-1.5 py-0.5 text-[10px] font-bold text-amber-200"
          title="Excluded from the savings total because no FX quote was available — not an estimate."
        >
          <AlertTriangle className="h-3 w-3 shrink-0" />
          {badge}
        </div>
      )}
    </div>
  );
}

function MiniStat({
  label,
  value,
  sub,
  tone = "text-white",
}: {
  label: string;
  value: string;
  sub?: string;
  tone?: string;
}) {
  return (
    <div className="rounded-xl border border-white/8 bg-black/30 p-2.5">
      <div className="text-[10px] font-bold uppercase tracking-wider text-white/45">{label}</div>
      <div className={`mt-0.5 text-sm font-black ${tone}`}>{value}</div>
      {sub && <div className="text-[10px] text-white/45 mt-0.5">{sub}</div>}
    </div>
  );
}
