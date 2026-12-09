import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Truck, Package, MapPin, LogOut, RefreshCw, Navigation, Inbox,
  ClipboardList, MessageCircle, Wifi, WifiOff, ChevronRight, ScanLine, Bell, BellOff, Fuel, Route, AlertTriangle, X,
} from 'lucide-react';
import api from '../services/api';
import { clearSession, getStoredDriver } from '../services/auth';
import { useGeolocation } from '../hooks/useGeolocation';
import {
  cacheJobs, getCachedJobs, getNeedsTripMutations, getRejectedMutations, onMutationsChange, queueCoalesced, removeMutation,
  type PendingMutation,
} from '../services/offlineDB';
import { flushOutbox } from '../services/syncEngine';
import { enablePush, pushSupported, pushPermission } from '../services/push';
// Gate windows are time-critical and small, so they are NOT lazy-loaded: a
// changed terminal window has to be on screen before the driver scrolls.
import GateWindows from '../components/GateWindows';
import HeldProofsAlert from '../components/HeldProofsAlert';

// Heavy, occasionally-used panels (leaflet maps, zxing camera scanner) are
// code-split so the dashboard loads fast on mobile data; they fetch on demand.
const DeliveryMap = lazy(() => import('../components/DeliveryMap'));
const Analytics = lazy(() => import('../components/Analytics'));
const RouteOptimizer = lazy(() => import('../components/RouteOptimizer'));
const QRScanner = lazy(() => import('../components/QRScanner'));

const PanelLoader = (
  <div className="text-center py-12 text-gray-400">
    <div className="w-8 h-8 border-2 border-gray-600 border-t-blue-500 rounded-full animate-spin mx-auto" />
  </div>
);

type Job = Record<string, any> & { id: string; status: string; type?: string };
type Tab = 'all' | 'collections' | 'deliveries' | 'map' | 'route' | 'analytics';

export default function Dashboard() {
  const navigate = useNavigate();
  const driver = getStoredDriver();
  const driverId = driver?.id;
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<Tab>('all');
  const [online, setOnline] = useState(navigator.onLine);
  const [scanning, setScanning] = useState(false);
  const [pending, setPending] = useState(0);
  const [rejectedItems, setRejectedItems] = useState<PendingMutation[]>([]);
  const [heldItems, setHeldItems] = useState<PendingMutation[]>([]);
  const [notice, setNotice] = useState<{ tone: 'info' | 'warn'; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pushOn, setPushOn] = useState(pushPermission() === 'granted');
  const geo = useGeolocation(true, 30000);

  async function toggleNotifications() {
    const result = await enablePush();
    if (result === 'enabled') {
      setPushOn(true);
      setNotice({ tone: 'info', text: 'Notifications on — dispatch can now alert you to new jobs.' });
    } else if (result === 'ios-install') {
      setNotice({ tone: 'info', text: 'On iPhone: tap Share → "Add to Home Screen", open FlowOps from there, then enable notifications.' });
    } else if (result === 'denied') {
      setNotice({ tone: 'warn', text: 'Notifications are blocked. Enable them for FlowOps in your browser or phone settings.' });
    } else if (result === 'server-off') {
      setNotice({ tone: 'info', text: "Push isn't configured on the server yet. You'll still see jobs in the app." });
    } else if (result === 'unsupported') {
      setNotice({ tone: 'info', text: "This device doesn't support push notifications. You'll still see jobs in the app." });
    } else {
      setNotice({ tone: 'warn', text: "Could not enable notifications right now — you'll still see jobs in the app." });
    }
  }

  const userLocation = geo.latitude != null && geo.longitude != null
    ? { lat: geo.latitude, lng: geo.longitude }
    : null;

  useEffect(() => {
    if (!driver) { navigate('/login', { replace: true }); return; }
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const on = () => { setOnline(true); void flushOutbox(); void load(); };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Track pending AND permanently rejected offline actions so drivers never lose refused writes silently.
  useEffect(() => onMutationsChange((p, r) => {
    setPending(p);
    if (r > 0) {
      void getRejectedMutations().then(setRejectedItems);
    } else {
      setRejectedItems([]);
    }
    // Only this driver's held proofs: another driver's evidence on a shared device stays stored, unlisted.
    void getNeedsTripMutations(driverId).then(setHeldItems);
  }), [driverId]);

  useEffect(() => {
    if (geo.latitude != null && geo.longitude != null) {
      const body = { lat: geo.latitude, lng: geo.longitude, speed: geo.speed ?? 0 };
      // Only the latest fix matters, so an offline ping COALESCES into the one
      // queued row rather than appending. Queuing each fix individually meant an
      // hour in a notspot produced 120 stale rows that all replayed ahead of the
      // driver's real work, and a badge claiming "120 to sync".
      if (navigator.onLine) {
        api.post('/driver-portal/gps', body).catch(() => undefined);
      } else {
        void queueCoalesced('gps', '/driver-portal/gps', body);
      }
    }
  }, [geo.latitude, geo.longitude, geo.speed]);

  async function load() {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await api.get<Job[]>('/driver-portal/deliveries');
      const all = Array.isArray(data) ? data : [];
      setJobs(all);
      void cacheJobs(all);
    } catch (err: any) {
      const cached = await getCachedJobs();
      if (cached.length) {
        setJobs(cached as Job[]);
        setLoadError('Showing cached jobs stored on this device — could not refresh from server.');
      } else {
        setLoadError(err?.message || 'Could not load assigned jobs. Pull to retry.');
      }
    } finally {
      setLoading(false);
    }
  }

  function logout() {
    clearSession();
    navigate('/login', { replace: true });
  }

  function handleScan(tn: string) {
    setScanning(false);
    const match = jobs.find(
      (j) => [j.trackingNumber, j.waybillNumber, j.id].filter(Boolean).some((v) => String(v).toLowerCase() === tn.toLowerCase()),
    );
    if (match) navigate(`/delivery/${match.id}`, { state: match });
    else setNotice({ tone: 'warn', text: `Waybill "${tn}" is not in your assigned jobs.` });
  }

  const collections = useMemo(() => jobs.filter((j) => j.status === 'PENDING'), [jobs]);
  const deliveries = useMemo(() => jobs.filter((j) => j.status !== 'PENDING'), [jobs]);
  const delivered = useMemo(() => jobs.filter((j) => j.status === 'DELIVERED').length, [jobs]);
  const visible = tab === 'collections' ? collections : tab === 'deliveries' ? deliveries : jobs;
  const isListTab = tab === 'all' || tab === 'collections' || tab === 'deliveries';

  const statusColor = (s: string, type?: string) =>
    type === 'linehaul' ? 'from-purple-500 to-violet-500'
    : s === 'PENDING' ? 'from-yellow-500 to-orange-500'
    : s === 'IN_TRANSIT' ? 'from-blue-500 to-cyan-500'
    : s === 'DELIVERED' ? 'from-green-500 to-emerald-500'
    : 'from-gray-500 to-gray-600';

  const TABS: { key: Tab; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'collections', label: `Collections (${collections.length})` },
    { key: 'deliveries', label: `Deliveries (${deliveries.length})` },
    { key: 'map', label: 'Map' },
    { key: 'route', label: 'Route' },
    { key: 'analytics', label: 'Stats' },
  ];

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-900 to-slate-900 safe-area-top safe-area-bottom text-white">
      {/* Header */}
      <div className="backdrop-blur-xl bg-white/5 border-b border-white/10 p-4 sticky top-0 z-10">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 bg-gradient-to-br from-blue-500 to-indigo-600 rounded-2xl flex items-center justify-center shadow-lg">
              <Truck className="w-6 h-6 text-white" />
            </div>
            <div>
              <h1 className="font-bold text-lg leading-tight">{driver?.name ?? 'Driver'}</h1>
              <p className="text-xs text-gray-400">{driver?.vehicleReg ?? driver?.phone}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={() => setScanning(true)} className="p-3 rounded-xl border border-white/10 hover:bg-white/10 transition" title="Scan waybill">
              <ScanLine className="w-5 h-5 text-emerald-300" />
            </button>
            <button onClick={() => navigate('/costs')} className="p-3 rounded-xl border border-white/10 hover:bg-white/10 transition" title="Log a cost (fuel or toll)">
              <Fuel className="w-5 h-5" />
            </button>
            <button onClick={() => navigate('/journeys')} className="p-3 rounded-xl border border-white/10 hover:bg-white/10 transition" title="My journeys">
              <Route className="w-5 h-5 text-emerald-300" />
            </button>
            <button onClick={() => navigate('/chat')} className="p-3 rounded-xl border border-white/10 hover:bg-white/10 transition" title="Chat with dispatch">
              <MessageCircle className="w-5 h-5 text-blue-300" />
            </button>
            {pushSupported() && (
              <button onClick={toggleNotifications} className="p-3 rounded-xl border border-white/10 hover:bg-white/10 transition" title={pushOn ? 'Job notifications on' : 'Turn on job notifications'}>
                {pushOn ? <Bell className="w-5 h-5 text-amber-300" /> : <BellOff className="w-5 h-5 text-gray-400" />}
              </button>
            )}
            <button onClick={logout} className="p-3 rounded-xl border border-white/10 hover:bg-white/10 transition" title="Sign out">
              <LogOut className="w-5 h-5 text-gray-300" />
            </button>
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="flex items-center gap-2 text-xs bg-white/5 border border-white/10 rounded-xl p-3">
            {online ? <Wifi className="w-4 h-4 text-green-400" /> : <WifiOff className="w-4 h-4 text-red-400" />}
            <span className="text-gray-300">{online ? 'Online' : 'Offline'}</span>
            {pending > 0 && (
              <button
                type="button"
                onClick={() => { if (online) void flushOutbox(); }}
                title={online ? 'Tap to sync now' : 'Will upload when back online'}
                className="ml-auto flex items-center gap-1 text-[10px] font-bold text-amber-300 bg-amber-500/15 border border-amber-500/30 rounded-md px-1.5 py-0.5 cursor-pointer"
              >
                {pending} to sync
              </button>
            )}
          </div>
          <div className="flex items-center gap-2 text-xs bg-white/5 border border-white/10 rounded-xl p-3">
            <Navigation className={`w-4 h-4 ${geo.latitude != null ? 'text-green-400 animate-pulse' : 'text-gray-400'}`} />
            <span className="text-gray-300 truncate">
              {geo.loading ? 'GPS…' : geo.error ? 'GPS off' : `${geo.latitude?.toFixed(3)}, ${geo.longitude?.toFixed(3)}`}
            </span>
          </div>
        </div>
      </div>

      {/* Inline alerts (no blocking window.alert dialogs, and rejected offline mutations stay visible) */}
      {(notice || loadError || rejectedItems.length > 0 || heldItems.length > 0) && (
        <div className="px-4 pt-3 space-y-2">
          {notice && (
            <div
              role="status"
              className={`flex items-start justify-between gap-2 rounded-xl border p-3 text-xs ${
                notice.tone === 'warn'
                  ? 'border-amber-500/30 bg-amber-500/15 text-amber-100'
                  : 'border-sky-500/30 bg-sky-500/15 text-sky-100'
              }`}
            >
              <span>{notice.text}</span>
              <button
                type="button"
                aria-label="Dismiss notice"
                onClick={() => setNotice(null)}
                className="p-0.5 rounded hover:bg-white/10 shrink-0"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {loadError && (
            <div role="alert" className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/15 p-3 text-xs text-amber-100">
              <span className="flex items-center gap-1.5"><AlertTriangle className="w-4 h-4 shrink-0" /> {loadError}</span>
              <button type="button" onClick={() => void load()} className="underline font-semibold shrink-0">Retry</button>
            </div>
          )}
          {heldItems.length > 0 && <HeldProofsAlert items={heldItems} />}
          {rejectedItems.length > 0 && (
            <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/15 p-3 text-xs text-red-100 space-y-1.5">
              <div className="flex items-center gap-1.5 font-bold text-red-200">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                {rejectedItems.length} offline {rejectedItems.length === 1 ? 'action was' : 'actions were'} rejected by the server
              </div>
              {rejectedItems.map((m) => (
                <div key={m.id} className="flex items-start justify-between gap-2 border-t border-red-500/20 pt-1.5">
                  <span className="text-red-100/90">
                    <strong className="uppercase">{m.kind}</strong>: {m.rejection?.message ?? m.lastError ?? 'Server rejected this action'}
                  </span>
                  <button
                    type="button"
                    onClick={() => void removeMutation(m.id)}
                    className="shrink-0 underline text-red-200 hover:text-white"
                  >
                    Dismiss
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-3 gap-3 p-4">
        <Stat icon={<Inbox className="w-5 h-5 text-yellow-400" />} value={collections.length} label="Collections" />
        <Stat icon={<Package className="w-5 h-5 text-cyan-400" />} value={deliveries.length} label="Deliveries" />
        <Stat icon={<ClipboardList className="w-5 h-5 text-green-400" />} value={delivered} label="Delivered" />
      </div>

      {/* Terminal gate windows: the driver's half of the window-change loop. */}
      <div className="pb-3"><GateWindows /></div>

      {/* Tabs */}
      <div className="px-4 mb-3">
        <div className="bg-white/5 border border-white/10 rounded-2xl p-1 flex gap-1 overflow-x-auto">
          {TABS.map((t) => (
            <button
              key={t.key} onClick={() => setTab(t.key)}
              className={`flex-1 whitespace-nowrap py-2.5 px-3 rounded-xl text-xs font-semibold transition ${tab === t.key ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white shadow' : 'text-gray-400 hover:text-white'}`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {/* Content */}
      <div className="px-4 pb-8 space-y-3">
        {tab === 'map' ? (
          <Suspense fallback={PanelLoader}><DeliveryMap jobs={jobs} userLocation={userLocation} /></Suspense>
        ) : tab === 'route' ? (
          <Suspense fallback={PanelLoader}><RouteOptimizer jobs={jobs} userLocation={userLocation} /></Suspense>
        ) : tab === 'analytics' ? (
          <Suspense fallback={PanelLoader}><Analytics jobs={jobs} /></Suspense>
        ) : (
          <>
            <div className="flex items-center justify-between">
              <h2 className="font-bold">{tab === 'collections' ? 'Collections' : tab === 'deliveries' ? 'Deliveries' : 'All Jobs'}</h2>
              <button onClick={load} className="p-2 rounded-xl border border-white/10 hover:bg-white/10">
                <RefreshCw className={`w-4 h-4 text-gray-300 ${loading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {loading && jobs.length === 0 ? (
              <div className="text-center py-10 text-gray-400">
                <div className="w-8 h-8 border-2 border-gray-600 border-t-blue-500 rounded-full animate-spin mx-auto mb-2"></div>
                Loading…
              </div>
            ) : visible.length === 0 ? (
              <div className="text-center py-10 bg-white/5 border border-white/10 rounded-2xl">
                <Package className="w-12 h-12 text-gray-500 mx-auto mb-2" />
                <p className="text-gray-400">No jobs assigned</p>
              </div>
            ) : (
              visible.map((j) => (
                <button
                  key={j.id} onClick={() => navigate(`/delivery/${j.id}`, { state: j })}
                  className="w-full text-left bg-white/5 border border-white/10 rounded-2xl p-4 hover:bg-white/10 transition flex items-center gap-3"
                >
                  <div className={`w-1.5 self-stretch rounded-full bg-gradient-to-b ${statusColor(j.status, j.type)}`} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold truncate">{j.trackingNumber ?? j.waybillNumber ?? j.id}</span>
                      {j.type === 'linehaul' ? (
                        <span className="text-[10px] uppercase tracking-wider text-purple-300 bg-purple-500/20 border border-purple-500/30 rounded-md px-1.5 py-0.5 flex items-center gap-1">
                          <Truck className="w-3 h-3" /> LINEHAUL
                        </span>
                      ) : (
                        <span className="text-[10px] uppercase tracking-wider text-gray-400">{j.status}</span>
                      )}
                    </div>
                    <div className="text-sm text-gray-300 truncate mt-0.5">
                      {j.type === 'linehaul' ? `→ ${j.destinationBranch ?? j.recipientName}` : (j.recipientName ?? j.receiverName ?? '—')}
                    </div>
                    {(j.recipientAddress ?? j.destination) && (
                      <div className="flex items-center gap-1 text-xs text-gray-400 mt-1">
                        <MapPin className="w-3 h-3" /> <span className="truncate">{j.recipientAddress ?? j.destination}</span>
                      </div>
                    )}
                    {j.type === 'linehaul' && j.parcelCount && (
                      <div className="mt-1 inline-block text-[11px] font-bold text-purple-300 bg-purple-500/15 border border-purple-500/30 rounded-md px-2 py-0.5">
                        {j.parcelCount} parcel{j.parcelCount > 1 ? 's' : ''} in manifest
                      </div>
                    )}
                    {Number(j.codAmount) > 0 && (
                      <div className="mt-1 inline-block text-[11px] font-bold text-red-300 bg-red-500/15 border border-red-500/30 rounded-md px-2 py-0.5">
                        COD R{Number(j.codAmount).toFixed(2)}
                      </div>
                    )}
                  </div>
                  <ChevronRight className="w-5 h-5 text-gray-500 shrink-0" />
                </button>
              ))
            )}
          </>
        )}
      </div>

      {scanning && <Suspense fallback={null}><QRScanner onScan={handleScan} onClose={() => setScanning(false)} /></Suspense>}
    </div>
  );
}

function Stat({ icon, value, label }: { icon: React.ReactNode; value: number; label: string }) {
  return (
    <div className="bg-white/5 border border-white/10 rounded-2xl p-4">
      <div className="mb-2">{icon}</div>
      <div className="text-2xl font-bold">{value}</div>
      <div className="text-xs text-gray-400">{label}</div>
    </div>
  );
}
