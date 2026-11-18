import { useEffect, useState } from "react";
import { formatMoney } from "../lib/currency";
import { Leaf, TrendingDown, TrendingUp, Truck, Loader2, RefreshCw, AlertTriangle, BarChart3, TreePine, Plane, Home, Coins,
  type LucideIcon,
} from "lucide-react";
import { api } from "../api/client";

// Matches backend CarbonService.getFleetReport (FleetCarbonReport)
type FleetCarbonReport = {
  period: string;
  totalShipments: number;
  /** Optional: absent from an API that predates the measured-distance split. */
  measuredShipments?: number;
  distanceNotMeasured?: number;
  totalDistanceKm: number;
  totalCo2Kg: number;
  totalCo2Tonnes: number;
  avgCo2PerShipment: number;
  offsetCostZar: number;
  equivalents: { treesNeeded: number; flightsJhbCpt: number; householdDays: number };
};

type CarbonReport = {
  period: string;
  totalKmDriven: number;
  totalDeliveries: number;
  avgKmPerDelivery: number;
  totalCo2Kg: number;
  co2PerDelivery: number;
  co2PerKm: number;
  petrolVehicles: number;
  dieselVehicles: number;
  electricVehicles: number;
  motorbikeCount: number;
  netEmissionsKg: number;
  changePercent: number | null;
};

type Trend = { period: string; totalCo2Kg: number; totalDeliveries: number; co2PerDelivery: number };

export default function EsgDashboard() {
  const [report, setReport] = useState<CarbonReport | null>(null);
  const [trends, setTrends] = useState<Trend[]>([]);
  const [carbon, setCarbon] = useState<FleetCarbonReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => {
    Promise.all([
      api.get("/esg/report").then((r) => r?.data ?? r),
      api.get("/esg/trends").then((r) => r?.data ?? r),
      // Carbon engine (DEFRA 2024 factors) — separate controller, complementary
      // detail: offset cost + real-world equivalents. Best-effort; ESG still
      // renders if it fails.
      api.get("/carbon/report").then((r) => r?.data ?? r).catch(() => null),
    ]).then(([r, t, c]) => { setReport(r); setTrends(t); setCarbon(c); })
      .finally(() => setLoading(false));
  }, []);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const r = await api.post("/esg/refresh");
      setReport(r?.data ?? r);
    } finally { setRefreshing(false); }
  };

  if (loading) return <div className="flex min-h-[60vh] items-center justify-center"><Loader2 className="h-8 w-8 animate-spin text-emerald-400/50" /></div>;
  if (!report) return <div className="flex min-h-[40vh] items-center justify-center"><AlertTriangle className="h-10 w-10 text-amber-400/60" /></div>;

  const fleetTotal = report.petrolVehicles + report.dieselVehicles + report.electricVehicles + report.motorbikeCount;
  const evPercent = fleetTotal > 0 ? Math.round((report.electricVehicles / fleetTotal) * 100) : 0;

  return (
    <div className="space-y-6 p-6 lg:p-8">
      {/* Header */}
      <div className="relative overflow-hidden rounded-3xl border border-white/10 bg-gradient-to-br from-emerald-500/[0.08] via-green-500/[0.04] to-transparent p-6 lg:p-8">
        <div className="absolute -right-16 -top-16 h-48 w-48 rounded-full bg-emerald-500/5 blur-3xl" />
        <div className="relative flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <div className="mb-2 inline-flex items-center gap-2 rounded-full border border-emerald-400/20 bg-emerald-400/10 px-3 py-1 text-[10px] font-black uppercase tracking-wider text-emerald-300">
              <Leaf className="h-3 w-3" /> ESG & Carbon Reporting
            </div>
            <h1 className="text-3xl font-black text-white">Fleet Emissions</h1>
            <p className="mt-1 text-sm text-white/50">Period: {report.period} · CO2 tracking for DHL/3PL compliance</p>
          </div>
          <button onClick={refresh} disabled={refreshing} className="flex items-center gap-2 rounded-2xl border border-emerald-400/20 bg-emerald-400/10 px-4 py-2.5 text-xs font-black text-emerald-200 transition hover:bg-emerald-400/20 disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            {refreshing ? "Computing..." : "Refresh"}
          </button>
        </div>
      </div>

      {/* KPI Grid */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <KPI label="Total CO2" value={`${report.totalCo2Kg.toLocaleString()} kg`} icon={Leaf} color="bg-emerald-500/20 text-emerald-300" trend={report.changePercent} />
        <KPI label="Per Delivery" value={`${report.co2PerDelivery} kg`} icon={Truck} color="bg-sky-500/20 text-sky-300" />
        <KPI label="Total km Driven" value={report.totalKmDriven.toLocaleString()} icon={BarChart3} color="bg-violet-500/20 text-violet-300" />
        <KPI label="EV Adoption" value={`${evPercent}%`} icon={Leaf} color="bg-green-500/20 text-green-300" />
      </div>

      {/* Fleet Composition + Trend */}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-6">
          <h2 className="mb-4 text-sm font-black text-white flex items-center gap-2"><Truck className="h-5 w-5 text-sky-300" /> Fleet Composition</h2>
          <div className="space-y-3">
            {[
              { label: "Diesel Vehicles", count: report.dieselVehicles, color: "bg-amber-400" },
              { label: "Petrol Vehicles", count: report.petrolVehicles, color: "bg-sky-400" },
              { label: "Motorbikes", count: report.motorbikeCount, color: "bg-violet-400" },
              { label: "Electric Vehicles", count: report.electricVehicles, color: "bg-emerald-400" },
            ].map(f => (
              <div key={f.label} className="flex items-center gap-3">
                <span className="w-32 text-xs text-white/50">{f.label}</span>
                <div className="flex-1 h-4 rounded-full bg-white/5 overflow-hidden">
                  <div className={`h-full rounded-full ${f.color}`} style={{ width: `${fleetTotal > 0 ? (f.count / fleetTotal) * 100 : 0}%` }} />
                </div>
                <span className="w-8 text-right text-xs font-black text-white">{f.count}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-6">
          <h2 className="mb-4 text-sm font-black text-white flex items-center gap-2"><BarChart3 className="h-5 w-5 text-emerald-300" /> Emissions Trend (6 months)</h2>
          <div className="flex items-end gap-2 h-32">
            {trends.map((t, i) => {
              const max = Math.max(...trends.map(x => x.totalCo2Kg), 1);
              const h = Math.max((t.totalCo2Kg / max) * 100, 4);
              const isLast = i === trends.length - 1;
              return (
                <div key={t.period} className="flex flex-1 flex-col items-center gap-1">
                  <span className="text-[8px] text-white/30">{Math.round(t.totalCo2Kg)}</span>
                  <div className={`w-full rounded-t-lg ${isLast ? "bg-emerald-400" : "bg-emerald-400/30"}`} style={{ height: `${h}%` }} />
                  <span className="text-[9px] text-white/25">{t.period.split("-")[1]}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Carbon Footprint & Offset — DEFRA 2024 factors. The client-facing ESG
          story: what your carbon actually equals, and what it costs to offset. */}
      {carbon && (
        <div className="rounded-2xl border border-emerald-400/15 bg-gradient-to-br from-emerald-500/[0.06] to-transparent p-6">
          <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
            <h2 className="text-sm font-black text-white flex items-center gap-2"><Leaf className="h-5 w-5 text-emerald-300" /> Carbon Footprint &amp; Offset</h2>
            <span className="text-[10px] text-white/35">{carbon.period} · DEFRA 2024 + SA grid factors</span>
          </div>

          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <KPI label="Total CO₂" value={`${carbon.totalCo2Tonnes.toLocaleString()} t`} icon={Leaf} color="bg-emerald-500/20 text-emerald-300" />
            <KPI label="Per Shipment" value={`${carbon.avgCo2PerShipment} kg`} icon={Truck} color="bg-sky-500/20 text-sky-300" />
            <KPI label="Offset Cost" value={formatMoney(carbon.offsetCostZar, window.__FLOWOPS_CURRENCY__ ?? "ZAR")} icon={Coins} color="bg-amber-500/20 text-amber-300" />
            <KPI label="Shipments" value={carbon.totalShipments.toLocaleString()} icon={BarChart3} color="bg-violet-500/20 text-violet-300" />
          </div>

          {/* What the totals do NOT cover. A carbon figure that quietly omits
              shipments reads as complete; saying so is the difference between a
              report and a guess. */}
          {(carbon.distanceNotMeasured ?? 0) > 0 && (
            <div className="mt-4 flex items-start gap-2 rounded-xl border border-amber-400/20 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-200/90">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                {carbon.distanceNotMeasured} of {carbon.totalShipments} shipments have no pickup or
                delivery coordinates, so their distance and CO₂ are <strong>not measured</strong> and are
                excluded from the totals above, which cover{' '}
                {(carbon.measuredShipments ?? carbon.totalShipments - (carbon.distanceNotMeasured ?? 0)).toLocaleString()} shipments.
              </span>
            </div>
          )}

          {/* Relatable equivalents — the part clients actually remember */}
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Equivalent icon={TreePine} color="text-emerald-300"
              value={carbon.equivalents.treesNeeded.toLocaleString()}
              label="trees to absorb this in a year" />
            <Equivalent icon={Plane} color="text-sky-300"
              value={carbon.equivalents.flightsJhbCpt.toLocaleString()}
              label="JHB → CPT flights' worth of CO₂" />
            <Equivalent icon={Home} color="text-violet-300"
              value={carbon.equivalents.householdDays.toLocaleString()}
              label="days of an average SA household" />
          </div>

          <p className="mt-4 text-[11px] text-white/35">
            Offset cost estimated at Gold Standard ~$15/tonne. Share this report with ESG-conscious clients as proof of your carbon accounting.
          </p>
        </div>
      )}
    </div>
  );
}

function Equivalent({ icon: Icon, color, value, label }: { icon: LucideIcon; color: string; value: string; label: string }) {
  return (
    <div className="flex items-center gap-3 rounded-2xl border border-white/10 bg-white/[0.03] p-4">
      <Icon className={`h-6 w-6 shrink-0 ${color}`} />
      <div>
        <div className="text-lg font-black text-white leading-none">{value}</div>
        <div className="text-[11px] text-white/45 mt-1">{label}</div>
      </div>
    </div>
  );
}

function KPI({ label, value, icon: Icon, color, trend }: { label: string; value: string; icon: LucideIcon; color: string; trend?: number | null }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex items-center justify-between mb-2">
        <div className={`grid h-9 w-9 place-items-center rounded-xl ${color}`}><Icon className="h-4 w-4" /></div>
        {trend !== null && trend !== undefined && (
          <span className={`flex items-center gap-0.5 text-[10px] font-bold ${trend <= 0 ? "text-emerald-400" : "text-red-400"}`}>
            {trend <= 0 ? <TrendingDown className="h-3 w-3" /> : <TrendingUp className="h-3 w-3" />}
            {Math.abs(trend)}%
          </span>
        )}
      </div>
      <div className="text-lg font-black text-white">{value}</div>
      <div className="text-[10px] text-white/40">{label}</div>
    </div>
  );
}
