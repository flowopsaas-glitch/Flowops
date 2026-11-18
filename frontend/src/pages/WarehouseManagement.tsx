import { useEffect, useState, type ReactNode } from "react";
import { formatMoney } from "../lib/currency";
import {
  Package, Warehouse, TrendingUp, AlertTriangle, Loader2,
  RefreshCw, Sparkles, BarChart3,
  CheckCircle2, Layers, ScanLine, Truck, Box, Activity, Target,
  ShieldAlert, Clock, Zap,
  type LucideIcon,
} from "lucide-react";
import {
  getWmsDashboard, getWmsKpis, getWmsAiInsights, getInventory, getReplenishment, getMovements, adjustStock, transferStock,
} from "../api/warehouseApi";

type Tab = 'dashboard' | 'inventory' | 'movements' | 'kpis' | 'replenish' | 'ai';


type WmsInventoryItem = {
  sku: string; description?: string; quantityOnHand: number; quantityAvailable: number;
  binId?: string; bin?: { code?: string; id?: string } | null; status: string;
};
type WmsMovement = {
  performedAt: string; quantity: number; reason?: string; reference?: string; sku: string; type: string;
};
type WmsReplenishRow = {
  sku: string; description?: string; currentQty: number; reorderPoint: number;
  suggestedQty: number; urgency: string; bin?: string;
};
type WmsDashboard = {
  inventory?: { totalSKUs?: number; totalUnits?: number; totalValue?: number; expiringSoon?: number; damaged?: number };
  warehouses?: number; pendingReceipts?: number; activePicks?: number;
  replenishmentNeeded?: number; criticalReplenishment?: number; todayMovements?: number;
};
type WmsKpis = {
  throughput?: { avgMovementsPerDay?: number; unitsReceived?: number; unitsPicked?: number; movementsToday?: number };
  accuracy?: {
    inventoryAccuracy?: number | null; inventoryObservations?: number; pickAccuracy?: number | null;
    picksFullyPicked?: number; pickOrdersObserved?: number; totalVariances?: number; varianceValue?: number;
    receiveAccuracy?: number | null; completedReceiptsObserved?: number; undamagedReceipts?: number;
  };
  utilisation?: { totalBins?: number; binUtilisation?: number; occupiedBins?: number; blockedBins?: number };
  efficiency?: { avgPickTimeHours?: number | null; pickOrdersBacklog?: number; receiptsBacklog?: number };
  period?: string; generatedAt?: string;
};
type WmsInsights = {
  insights?: {
    healthScore?: number; summary?: string; alerts?: string[];
    recommendations?: string[]; optimizations?: string[];
  } | null;
  message?: string; generatedAt?: string;
};

export default function WarehouseManagement() {
  const [tab, setTab] = useState<Tab>('dashboard');
  const [loadedTab, setLoadedTab] = useState<Tab | null>(null);
  const [data, setData] = useState<unknown>(null);
  const [error, setError] = useState<string | null>(null);
  // Loading is derived from which tab's payload is on screen: switching tabs
  // (a render-time transition) is immediately "loading" without an effect
  // having to raise a flag synchronously.
  const loading = loadedTab !== tab;

  const loadTab = (t: Tab) => (async () => {
    try {
      let result: unknown;
      switch (t) {
        case 'dashboard': result = await getWmsDashboard(); break;
        case 'inventory': result = await getInventory(); break;
        case 'movements': result = await getMovements({ days: 7 }); break;
        case 'kpis': result = await getWmsKpis(30); break;
        case 'replenish': result = await getReplenishment(); break;
        case 'ai': result = await getWmsAiInsights(); break;
      }
      setData((result as { data?: unknown } | null)?.data ?? result);
      setError(null);
    } catch (e) {
      setError(e?.message || 'Failed to load data');
    } finally { setLoadedTab(t); }
  })();

  const refreshTab = (t: Tab) => {
    setLoadedTab(null);
    void loadTab(t);
  };

  useEffect(() => { void loadTab(tab); }, [tab]);

  const tabs: { key: Tab; label: string; icon: LucideIcon }[] = [
    { key: 'dashboard', label: 'Overview', icon: Warehouse },
    { key: 'inventory', label: 'Inventory', icon: Package },
    { key: 'movements', label: 'Movements', icon: Activity },
    { key: 'kpis', label: 'KPIs', icon: BarChart3 },
    { key: 'replenish', label: 'Replenishment', icon: Zap },
    { key: 'ai', label: 'AI Insights', icon: Sparkles },
  ];


  return (
    <div className="min-h-full bg-[#070d19] text-white space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <div className="text-xs uppercase tracking-widest text-amber-400 font-bold">Warehouse Operations</div>
          <h1 className="text-2xl font-black mt-1">Warehouse Management System</h1>
          <p className="text-sm text-white/50 mt-1">Inventory, receiving, pick/pack, cycle counts & AI optimization</p>
        </div>
        <button onClick={() => refreshTab(tab)}
          className="flex items-center gap-2 px-4 py-2 rounded-xl bg-white/5 border border-white/10 hover:bg-white/10 transition text-sm">
          <RefreshCw className="w-4 h-4" /> Refresh
        </button>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 overflow-x-auto pb-2">
        {tabs.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)}
            className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium whitespace-nowrap transition ${
              tab === t.key ? 'bg-amber-600 text-white shadow-lg shadow-amber-600/20'
                : 'bg-white/5 text-white/60 hover:bg-white/10 hover:text-white'
            }`}>
            <t.icon className="w-4 h-4" /> {t.label}
          </button>
        ))}
      </div>

      {/* Content */}
      {loading ? (
        <div className="flex items-center justify-center py-20">
          <Loader2 className="w-8 h-8 animate-spin text-amber-400" />
        </div>
      ) : error ? (
        <div className="rounded-2xl border border-red-500/20 bg-red-500/5 p-8 text-center">
          <AlertTriangle className="w-10 h-10 text-red-400 mx-auto mb-3" />
          <p className="text-red-300">{error}</p>
          <button onClick={() => refreshTab(tab)} className="mt-4 px-4 py-2 bg-red-600 rounded-lg text-sm">Retry</button>
        </div>
      ) : (
        <>
          {tab === 'dashboard' && <DashboardView data={data} />}
          {tab === 'inventory' && <InventoryView data={data} onChanged={() => refreshTab('inventory')} />}
          {tab === 'movements' && <MovementsView data={data} />}
          {tab === 'kpis' && <KpisView data={data} />}
          {tab === 'replenish' && <ReplenishView data={data} />}
          {tab === 'ai' && <AiView data={data} />}
        </>
      )}
    </div>
  );
}


const KPI_COLOR_CLS: Record<string, string> = {
  blue: 'text-blue-400',
  emerald: 'text-emerald-400',
  amber: 'text-amber-400',
  purple: 'text-purple-400',
  red: 'text-red-400',
};

function KpiCard({ label, value, icon: Icon, color = 'amber', sub }: { label: string; value: ReactNode; icon: LucideIcon; color?: string; sub?: string }) {
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
      <div className="flex items-center justify-between mb-3">
        <span className="text-xs text-white/50 uppercase tracking-wider">{label}</span>
        <Icon className={`w-5 h-5 ${KPI_COLOR_CLS[color] ?? 'text-amber-400'}`} />
      </div>
      <div className="text-2xl font-black">{value}</div>
      {sub && <div className="text-xs text-white/40 mt-1">{sub}</div>}
    </div>
  );
}

function DashboardView({ data: rawData }: { data: unknown }) {
  const data = rawData as WmsDashboard | null;
  if (!data) return null;
  const inv = data.inventory || {};
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KpiCard label="Total SKUs" value={inv.totalSKUs || 0} icon={Package} color="blue" />
        <KpiCard label="Units On Hand" value={(inv.totalUnits || 0).toLocaleString()} icon={Box} color="amber" />
        <KpiCard label="Inventory Value" value={formatMoney(inv.totalValue || 0, window.__FLOWOPS_CURRENCY__ ?? 'ZAR')} icon={TrendingUp} color="emerald" />
        <KpiCard label="Warehouses" value={data.warehouses || 0} icon={Warehouse} color="purple" />
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KpiCard label="Pending Receipts" value={data.pendingReceipts || 0} icon={Truck} color="blue" sub="Awaiting goods in" />
        <KpiCard label="Active Picks" value={data.activePicks || 0} icon={ScanLine} color="amber" sub="In progress" />
        <KpiCard label="Replenishment" value={data.replenishmentNeeded || 0} icon={Zap} color="red" sub={`${data.criticalReplenishment || 0} critical`} />
        <KpiCard label="Today's Movements" value={data.todayMovements || 0} icon={Activity} color="emerald" />
      </div>
      {(inv.expiringSoon > 0 || inv.damaged > 0) && (
        <div className="rounded-2xl border border-amber-500/20 bg-amber-500/5 p-4 flex items-center gap-3">
          <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
          <div className="text-sm text-amber-200">
            {inv.expiringSoon > 0 && <span>{inv.expiringSoon} items expiring within 30 days. </span>}
            {inv.damaged > 0 && <span>{inv.damaged} damaged items need attention.</span>}
          </div>
        </div>
      )}
    </div>
  );
}


function InventoryView({ data, onChanged }: { data: unknown; onChanged?: () => void }) {
  const items: WmsInventoryItem[] = Array.isArray(data) ? (data as WmsInventoryItem[]) : ((data as { data?: WmsInventoryItem[] } | null)?.data ?? []);
  const [action, setAction] = useState<{ type: 'adjust' | 'transfer'; item: WmsInventoryItem } | null>(null);
  const [qty, setQty] = useState('');
  const [toBin, setToBin] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const openAction = (type: 'adjust' | 'transfer', item: WmsInventoryItem) => {
    setAction({ type, item });
    setQty(''); setToBin(''); setReason(''); setFormError(null);
  };

  // Escape-to-dismiss: the design-system ratchet counts modals without it.
  useEffect(() => {
    if (!action) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setAction(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [action]);

  const submit = async () => {
    if (!action) return;
    const quantity = Number(qty);
    if (!Number.isFinite(quantity) || quantity === 0) { setFormError('Enter a non-zero quantity.'); return; }
    if (action.type === 'adjust' && reason.trim().length < 3) { setFormError('A reason is required for adjustments.'); return; }
    if (action.type === 'transfer' && quantity < 0) { setFormError('Transfer quantity must be positive.'); return; }
    if (action.type === 'transfer' && !toBin.trim()) { setFormError('Enter the destination bin.'); return; }
    const item = action.item;
    const binId = item.binId ?? item.bin?.id;
    setBusy(true); setFormError(null);
    try {
      if (action.type === 'adjust') {
        await adjustStock({ binId, sku: item.sku, quantity, reason: reason.trim() });
      } else {
        await transferStock({ sku: item.sku, quantity, fromBinId: binId, toBinId: toBin.trim(), reason: reason.trim() || undefined });
      }
      setAction(null);
      onChanged?.();
    } catch (e) {
      setFormError(e?.message || 'Action failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] overflow-hidden">
      <div className="p-4 border-b border-white/10">
        <h3 className="font-bold text-sm">Inventory ({items.length} items)</h3>
        <p className="text-xs text-white/40 mt-1">Adjust stock with a reason, or transfer between bins — every action writes a movement record.</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-white/50 text-xs uppercase">
            <tr className="border-b border-white/5">
              <th className="text-left p-3">SKU</th>
              <th className="text-left p-3">Description</th>
              <th className="text-left p-3">Bin</th>
              <th className="text-right p-3">On Hand</th>
              <th className="text-right p-3">Available</th>
              <th className="text-center p-3">Status</th>
              <th className="text-center p-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.slice(0, 50).map((item, i) => (
              <tr key={i} className="border-b border-white/5 hover:bg-white/[0.02]">
                <td className="p-3 font-mono text-xs font-bold">{item.sku}</td>
                <td className="p-3">{item.description}</td>
                <td className="p-3 font-mono text-xs text-amber-300">{item.bin?.code || '—'}</td>
                <td className="p-3 text-right font-bold">{item.quantityOnHand}</td>
                <td className="p-3 text-right text-emerald-400">{item.quantityAvailable}</td>
                <td className="p-3 text-center">
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                    item.status === 'AVAILABLE' ? 'bg-emerald-500/10 text-emerald-400' :
                    item.status === 'DAMAGED' ? 'bg-red-500/10 text-red-400' :
                    'bg-amber-500/10 text-amber-400'
                  }`}>{item.status}</span>
                </td>
                <td className="p-3 text-center whitespace-nowrap">
                  <button
                    onClick={() => openAction('adjust', item)}
                    className="px-2 py-1 mr-1 rounded-lg text-[11px] font-semibold bg-amber-600/20 text-amber-300 hover:bg-amber-600/30"
                  >
                    Adjust
                  </button>
                  <button
                    onClick={() => openAction('transfer', item)}
                    className="px-2 py-1 rounded-lg text-[11px] font-semibold bg-sky-600/20 text-sky-300 hover:bg-sky-600/30"
                  >
                    Transfer
                  </button>
                </td>
              </tr>
            ))}
            {items.length === 0 && (
              <tr><td colSpan={7} className="p-8 text-center text-white/30">No inventory items yet</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {action && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"><button type="button" aria-label="Close dialog" className="absolute inset-0 h-full w-full cursor-default" onClick={() => setAction(null)} />
          <div
            className="w-full max-w-md rounded-2xl border border-white/10 bg-[#0b0f14] p-6"

            role="dialog"
            aria-label={action.type === 'adjust' ? 'Adjust stock' : 'Transfer stock'}
          >
            <h3 className="text-lg font-black text-white mb-1">
              {action.type === 'adjust' ? 'Adjust stock' : 'Transfer stock'}
            </h3>
            <p className="text-xs text-white/50 mb-4">
              {action.item.sku} · bin {action.item.bin?.code ?? action.item.binId ?? '—'} · on hand {action.item.quantityOnHand}
            </p>

            <label className="block text-xs text-white/50 mb-1">
              {action.type === 'adjust' ? 'Adjustment (e.g. +5 or -3)' : 'Quantity to move'}
            </label>
            <input
              type="number"
              value={qty}
              onChange={(e) => setQty(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-sm text-white mb-3"
              placeholder={action.type === 'adjust' ? '+5' : '10'}
            />

            {action.type === 'transfer' && (
              <>
                <label className="block text-xs text-white/50 mb-1" htmlFor="field-destination-bin-1">Destination bin</label>
                <input id="field-destination-bin-1"
                  value={toBin}
                  onChange={(e) => setToBin(e.target.value)}
                  className="w-full rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-sm text-white mb-3"
                  placeholder="BIN-2-04"
                />
              </>
            )}

            <label className="block text-xs text-white/50 mb-1">
              Reason{action.type === 'adjust' ? ' (required — recorded on the movement)' : ' (optional)'}
            </label>
            <input
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="w-full rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-sm text-white mb-3"
              placeholder={action.type === 'adjust' ? 'Cycle count correction' : 'Rebalance to pick face'}
            />

            {formError && <div className="mb-3 rounded-lg bg-red-500/10 border border-red-500/20 px-3 py-2 text-xs text-red-300">{formError}</div>}

            <div className="flex gap-2">
              <button
                onClick={() => void submit()}
                disabled={busy}
                className="flex-1 rounded-xl bg-amber-600 px-4 py-2 text-sm font-bold text-white hover:bg-amber-500 disabled:opacity-50"
              >
                {busy ? 'Working…' : action.type === 'adjust' ? 'Apply adjustment' : 'Move stock'}
              </button>
              <button
                onClick={() => setAction(null)}
                className="rounded-xl border border-white/10 px-4 py-2 text-sm text-white/70 hover:bg-white/[0.04]"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function MovementsView({ data }: { data: unknown }) {
  const items: WmsMovement[] = Array.isArray(data) ? (data as WmsMovement[]) : ((data as { data?: WmsMovement[] } | null)?.data ?? []);
  const typeColor: Record<string, string> = {
    RECEIPT: 'text-emerald-400', PUT_AWAY: 'text-blue-400', PICK: 'text-amber-400',
    TRANSFER: 'text-purple-400', ADJUSTMENT: 'text-red-400', DISPATCH: 'text-cyan-400',
    CYCLE_COUNT: 'text-pink-400', REPLENISH: 'text-indigo-400',
  };
  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] overflow-hidden">
      <div className="p-4 border-b border-white/10">
        <h3 className="font-bold text-sm">Recent Stock Movements (7 days)</h3>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-white/50 text-xs uppercase">
            <tr className="border-b border-white/5">
              <th className="text-left p-3">Type</th>
              <th className="text-left p-3">SKU</th>
              <th className="text-right p-3">Qty</th>
              <th className="text-left p-3">Reference</th>
              <th className="text-left p-3">Time</th>
            </tr>
          </thead>
          <tbody>
            {items.slice(0, 50).map((m, i) => (
              <tr key={i} className="border-b border-white/5 hover:bg-white/[0.02]">
                <td className={`p-3 font-bold text-xs ${typeColor[m.type] || 'text-white/60'}`}>{m.type}</td>
                <td className="p-3 font-mono text-xs">{m.sku}</td>
                <td className={`p-3 text-right font-bold ${m.quantity > 0 ? 'text-emerald-400' : 'text-red-400'}`}>
                  {m.quantity > 0 ? '+' : ''}{m.quantity}
                </td>
                <td className="p-3 text-white/50 text-xs">{m.reference || m.reason || '—'}</td>
                <td className="p-3 text-white/40 text-xs">{new Date(m.performedAt).toLocaleString('en-ZA')}</td>
              </tr>
            ))}
            {items.length === 0 && (
              <tr><td colSpan={5} className="p-8 text-center text-white/30">No movements yet</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}


/** Format a rate honestly: null/undefined means "no observations" → unavailable, never 100%. */
function rateLabel(rate: unknown): string {
  return typeof rate === 'number' && Number.isFinite(rate) ? `${rate}%` : 'Unavailable';
}

function KpisView({ data: rawData }: { data: unknown }) {
  const data = rawData as WmsKpis | null;
  if (!data) return null;
  const t = data.throughput || {};
  const a = data.accuracy || {};
  const u = data.utilisation || {};
  const e = data.efficiency || {};
  const period = data.period || '30d';
  return (
    <div className="space-y-4">
      <p className="text-xs text-white/40">
        Source: warehouse movements, pick orders, goods receipts and cycle counts recorded in FlowOps for the last {period}.
        Rates are only shown when at least one observation exists; otherwise they are marked unavailable.
        {data.generatedAt ? ` Updated ${new Date(data.generatedAt).toLocaleString('en-ZA')}.` : ''}
      </p>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KpiCard label="Avg Movements/Day" value={t.avgMovementsPerDay || 0} icon={Activity} color="blue" />
        <KpiCard label="Units Received" value={(t.unitsReceived || 0).toLocaleString()} icon={Truck} color="emerald" />
        <KpiCard label="Units Picked" value={(t.unitsPicked || 0).toLocaleString()} icon={ScanLine} color="amber" />
        <KpiCard label="Today's Activity" value={t.movementsToday || 0} icon={Zap} color="purple" />
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KpiCard label="Inventory Accuracy" value={rateLabel(a.inventoryAccuracy)} icon={Target} color="emerald" sub={a.inventoryAccuracy == null ? 'No cycle counts in period' : `From ${a.inventoryObservations ?? 0} cycle count(s)`} />
        <KpiCard label="Pick Accuracy" value={rateLabel(a.pickAccuracy)} icon={CheckCircle2} color="blue" sub={a.pickAccuracy == null ? 'No pick orders in period' : `${a.picksFullyPicked ?? 0} of ${a.pickOrdersObserved ?? 0} pick orders fully picked`} />
        <KpiCard label="Bin Utilisation" value={u.totalBins ? `${u.binUtilisation || 0}%` : 'Unavailable'} icon={Layers} color="amber" sub={u.totalBins ? `${u.occupiedBins || 0}/${u.totalBins} bins` : 'No bins configured'} />
        <KpiCard label="Avg Pick Time" value={e.avgPickTimeHours == null ? 'Unavailable' : `${e.avgPickTimeHours}h`} icon={Clock} color="purple" sub={e.avgPickTimeHours == null ? 'No completed picks in period' : undefined} />
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
          <h3 className="text-sm font-bold text-white/70 mb-3">Backlogs</h3>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between"><span className="text-white/50">Pick orders pending</span><span className="font-bold">{e.pickOrdersBacklog || 0}</span></div>
            <div className="flex justify-between"><span className="text-white/50">Receipts awaiting</span><span className="font-bold">{e.receiptsBacklog || 0}</span></div>
            <div className="flex justify-between"><span className="text-white/50">Blocked bins</span><span className="font-bold text-red-400">{u.blockedBins || 0}</span></div>
          </div>
        </div>
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-5">
          <h3 className="text-sm font-bold text-white/70 mb-3">Variance</h3>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between"><span className="text-white/50">Total variances</span><span className="font-bold">{a.totalVariances || 0}</span></div>
            <div className="flex justify-between"><span className="text-white/50">Variance value</span><span className="font-bold text-red-400">R{(a.varianceValue || 0).toLocaleString()}</span></div>
            <div className="flex justify-between"><span className="text-white/50">Receive accuracy</span><span className="font-bold text-emerald-400">{a.receiveAccuracy == null ? 'Unavailable' : `${a.receiveAccuracy}%`}</span></div>
            <div className="flex justify-between"><span className="text-white/50">Receipts observed</span><span className="font-bold">{a.completedReceiptsObserved ?? 0} completed{a.receiveAccuracy != null ? ` · ${a.undamagedReceipts ?? 0} undamaged` : ''}</span></div>
          </div>
        </div>
      </div>
    </div>
  );
}

function ReplenishView({ data }: { data: unknown }) {
  const items: WmsReplenishRow[] = Array.isArray(data) ? (data as WmsReplenishRow[]) : ((data as { data?: WmsReplenishRow[] } | null)?.data ?? []);
  return (
    <div className="space-y-4">
      {items.length === 0 ? (
        <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/5 p-8 text-center">
          <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto mb-3" />
          <p className="text-emerald-300 font-bold">All pick faces adequately stocked</p>
          <p className="text-sm text-white/40 mt-1">No replenishment needed right now</p>
        </div>
      ) : (
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] overflow-hidden">
          <div className="p-4 border-b border-white/10 flex items-center gap-2">
            <Zap className="w-4 h-4 text-amber-400" />
            <h3 className="font-bold text-sm">AI Replenishment Suggestions ({items.length})</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-white/50 text-xs uppercase">
                <tr className="border-b border-white/5">
                  <th className="text-center p-3">Urgency</th>
                  <th className="text-left p-3">SKU</th>
                  <th className="text-left p-3">Description</th>
                  <th className="text-left p-3">Bin</th>
                  <th className="text-right p-3">Current</th>
                  <th className="text-right p-3">Reorder At</th>
                  <th className="text-right p-3">Suggested Qty</th>
                </tr>
              </thead>
              <tbody>
                {items.map((r, i) => (
                  <tr key={i} className="border-b border-white/5 hover:bg-white/[0.02]">
                    <td className="p-3 text-center">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        r.urgency === 'CRITICAL' ? 'bg-red-500/10 text-red-400' : 'bg-amber-500/10 text-amber-400'
                      }`}>{r.urgency}</span>
                    </td>
                    <td className="p-3 font-mono text-xs font-bold">{r.sku}</td>
                    <td className="p-3">{r.description}</td>
                    <td className="p-3 font-mono text-xs text-amber-300">{r.bin}</td>
                    <td className="p-3 text-right font-bold text-red-400">{r.currentQty}</td>
                    <td className="p-3 text-right text-white/50">{r.reorderPoint}</td>
                    <td className="p-3 text-right font-bold text-emerald-400">{r.suggestedQty}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}


function AiView({ data: rawData }: { data: unknown }) {
  const data = rawData as WmsInsights | null;
  if (!data?.insights) {
    return (
      <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-8 text-center">
        <Sparkles className="w-12 h-12 text-amber-400 mx-auto mb-4" />
        <h3 className="text-lg font-bold mb-2">AI Warehouse Advisor</h3>
        <p className="text-sm text-white/50">{data?.message || 'Generating insights...'}</p>
      </div>
    );
  }
  const ins = data.insights;
  return (
    <div className="space-y-4">
      <p className="text-xs text-white/40">
        Optional AI-generated commentary based on your inventory summary and the last 7 days of stock movements.
        It is advisory only — verify figures on the KPIs and Inventory tabs before acting.
      </p>
      {/* Health Score */}
      <div className="rounded-2xl border border-amber-500/20 bg-amber-500/5 p-6 flex items-center gap-6">
        <div className="text-5xl font-black text-amber-400">{ins.healthScore || '—'}</div>
        <div>
          <div className="text-xs uppercase tracking-wider text-amber-300 font-bold">Warehouse Health Score</div>
          <p className="text-white/70 mt-1 text-sm">{ins.summary}</p>
        </div>
      </div>

      {/* Alerts */}
      {ins.alerts?.length > 0 && (
        <div className="rounded-2xl border border-red-500/20 bg-red-500/5 p-5">
          <h3 className="font-bold text-sm text-red-300 mb-3 flex items-center gap-2">
            <ShieldAlert className="w-4 h-4" /> Alerts
          </h3>
          <ul className="space-y-2">
            {ins.alerts.map((a: string, i: number) => (
              <li key={i} className="text-sm text-white/70 flex gap-2">
                <span className="text-red-400 font-bold">{i + 1}.</span> {a}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Recommendations */}
        <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/5 p-5">
          <h3 className="font-bold text-sm text-emerald-300 mb-3 flex items-center gap-2">
            <TrendingUp className="w-4 h-4" /> Recommendations
          </h3>
          <ul className="space-y-2">
            {(ins.recommendations || []).map((r: string, i: number) => (
              <li key={i} className="text-sm text-white/70 flex gap-2">
                <span className="text-emerald-400 font-bold">{i + 1}.</span> {r}
              </li>
            ))}
          </ul>
        </div>

        {/* Optimizations */}
        <div className="rounded-2xl border border-blue-500/20 bg-blue-500/5 p-5">
          <h3 className="font-bold text-sm text-blue-300 mb-3 flex items-center gap-2">
            <Sparkles className="w-4 h-4" /> Optimizations
          </h3>
          <ul className="space-y-2">
            {(ins.optimizations || []).map((o: string, i: number) => (
              <li key={i} className="text-sm text-white/70 flex gap-2">
                <span className="text-blue-400 font-bold">{i + 1}.</span> {o}
              </li>
            ))}
          </ul>
        </div>
      </div>

      <p className="text-xs text-white/30 text-right">Generated: {data.generatedAt}</p>
    </div>
  );
}
