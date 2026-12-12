import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import SignatureCanvas from 'react-signature-canvas';
import { ArrowLeft, MapPin, Phone, Package, PenLine, Eraser, CheckCircle2, User, Navigation as NavIcon } from 'lucide-react';
import api from '../services/api';
import { cacheJobs, getCachedJobs, queueMutation } from '../services/offlineDB';
import { formatDriverMoney } from '../services/currency';
import PhotoCapture from '../components/PhotoCapture';

/**
 * True when a failed request was a connectivity problem (not a server rejection).
 * The api interceptor turns errors into plain Error objects, so we also treat a
 * missing HTTP status as "network" — that's the offline / timeout case where we
 * want to queue the action rather than lose it.
 */
function isNetworkError(err: any): boolean {
  if (!navigator.onLine) return true;
  const status = err?.response?.status ?? err?.status;
  return status == null; // no HTTP response came back
}

type Job = Record<string, any> & { id: string };

export default function DeliveryDetail() {
  const navigate = useNavigate();
  const { id } = useParams();
  const location = useLocation();

  /**
   * Router state does not survive a reload, and `|| { id }` used to paper over
   * that with an empty object. The cost was not an empty screen: `isDelivery`
   * is derived from `job.waybillId`, so a refreshed DELIVERY fell through to
   * the collection branch and offered the driver a "Confirm Pickup" button for
   * a parcel they were there to drop.
   *
   * So the job is recovered properly — cached copy first, then the list — and
   * the screen refuses to guess while it does not know what it is showing.
   */
  const [job, setJob] = useState<Job | null>((location.state as Job) ?? null);
  const [resolving, setResolving] = useState(!location.state);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    if (job || !id) return;
    let cancelled = false;
    (async () => {
      const cached = (await getCachedJobs()).find((j) => j.id === id) as Job | undefined;
      if (cached && !cancelled) { setJob(cached); setResolving(false); return; }
      try {
        const list = await api.get<Job[]>('/driver-portal/deliveries');
        const all = Array.isArray(list) ? list : [];
        if (cancelled) return;
        void cacheJobs(all);
        const found = all.find((j) => j.id === id) ?? null;
        setJob(found);
        setUnavailable(!found);
      } catch {
        if (!cancelled) setUnavailable(true);
      } finally {
        if (!cancelled) setResolving(false);
      }
    })();
    return () => { cancelled = true; };
  }, [id, job]);

  const sigRef = useRef<SignatureCanvas>(null);
  const [recipientName, setRecipientName] = useState(job?.recipientName ?? job?.receiverName ?? '');
  const [notes, setNotes] = useState('');
  const [photo, setPhoto] = useState<string | null>(null);
  const [parcelCount, setParcelCount] = useState(1);
  const [codConfirmed, setCodConfirmed] = useState(false);
  const [codMethod, setCodMethod] = useState<'CASH' | 'DIGITAL' | 'EFT'>('CASH');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [queued, setQueued] = useState(false);
  const [error, setError] = useState('');

  // Fill the name in once the job resolves, without clobbering what the driver
  // has already typed.
  useEffect(() => {
    if (job && !recipientName) setRecipientName(job.recipientName ?? job.receiverName ?? '');
  }, [job, recipientName]);

  // Never render a form for a job we have not identified. This is the fix for
  // the collection-form-on-a-delivery bug: rather than deriving the branch from
  // half-known data, we wait until we know which kind of job this is.
  if (resolving) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-900 to-slate-900 text-white safe-area-top safe-area-bottom">
        <div className="sticky top-0 z-10 backdrop-blur-xl bg-white/5 border-b border-white/10 p-4 flex items-center gap-3">
          <button onClick={() => navigate(-1)} className="p-2 rounded-xl border border-white/10 hover:bg-white/10">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="font-bold">Loading…</div>
        </div>
        <div className="text-center py-16 text-gray-400">
          <div className="w-8 h-8 border-2 border-gray-600 border-t-blue-500 rounded-full animate-spin mx-auto mb-2" />
          Loading job…
        </div>
      </div>
    );
  }

  if (!job || unavailable) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-900 to-slate-900 text-white safe-area-top safe-area-bottom">
        <div className="sticky top-0 z-10 backdrop-blur-xl bg-white/5 border-b border-white/10 p-4 flex items-center gap-3">
          <button onClick={() => navigate(-1)} className="p-2 rounded-xl border border-white/10 hover:bg-white/10">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <div className="font-bold">Job</div>
        </div>
        <div className="p-4">
          <div className="text-center py-16 bg-white/5 border border-white/10 rounded-2xl">
            <Package className="w-10 h-10 text-gray-500 mx-auto mb-2" />
            <p className="text-gray-400">This job is no longer on your list.</p>
            <button onClick={() => navigate('/dashboard')} className="mt-3 text-sm text-blue-300 underline">
              Back to my jobs
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isLinehaul = job.type === 'linehaul';
  const isDelivery = !isLinehaul && !!job.waybillId && job.type !== 'collection';
  const requiresCodConfirm = isDelivery && Number(job.codAmount) > 0 && !job.codCollected;
  const phone: string | undefined = job.recipientPhone ?? job.receiverPhone;
  const address: string | undefined = job.recipientAddress ?? job.destination;

  const submitPod = async () => {
    setError('');
    if (!recipientName.trim()) { setError('Enter who received the parcel.'); return; }
    const codDisplay = formatDriverMoney(job.codAmount);
    if (requiresCodConfirm && !codConfirmed) {
      setError(`Confirm you collected ${codDisplay} (${codMethod}) before completing delivery.`);
      return;
    }
    setSaving(true);
    const signatureUrl = sigRef.current && !sigRef.current.isEmpty()
      ? sigRef.current.toDataURL('image/png')
      : undefined;
    const codNote = requiresCodConfirm
      ? `COD collected (${codMethod}: ${codDisplay})`
      : '';
    const mergedNotes = [codNote, notes.trim()].filter(Boolean).join(' · ') || undefined;
    const payload = {
      waybillId: job.waybillId,
      // The trip this proof is for. For a delivery job the job id is the live shipment the
      // backend listed for this driver. The server refuses a proof that does not name it.
      shipmentId: job.type === 'delivery' ? job.id : undefined,
      recipientName: recipientName.trim(),
      notes: mergedNotes,
      signatureUrl,
      imageUrl: photo || undefined, // proof photo → stored as waybill.podImageUrl
    };
    try {
      await api.post('/driver-portal/pod', payload);
      setDone(true);
      setTimeout(() => navigate('/dashboard', { replace: true }), 1200);
    } catch (err: any) {
      // In a dead zone? Queue it locally and confirm to the driver — the sync
      // engine replays it (idempotently) the moment signal returns.
      if (isNetworkError(err)) {
        await queueMutation('pod', '/driver-portal/pod', payload);
        setQueued(true);
        setDone(true);
        setTimeout(() => navigate('/dashboard', { replace: true }), 1400);
      } else {
        setError(err?.message || 'Could not save proof of delivery');
      }
    } finally {
      setSaving(false);
    }
  };

  const submitLinehaul = async () => {
    setError('');
    setSaving(true);
    const url = `/driver-portal/manifest/${job.manifestId ?? job.id}/deliver`;
    try {
      await api.post(url);
      setDone(true);
      setTimeout(() => navigate('/dashboard', { replace: true }), 1200);
    } catch (err: any) {
      if (isNetworkError(err)) {
        await queueMutation('linehaul', url, {});
        setQueued(true);
        setDone(true);
        setTimeout(() => navigate('/dashboard', { replace: true }), 1400);
      } else {
        setError(err?.message || 'Could not confirm linehaul delivery');
      }
    } finally {
      setSaving(false);
    }
  };

  const submitCollection = async () => {
    setError('');
    setSaving(true);
    const url = `/driver-portal/collect/${job.id}`;
    const payload = { parcelCount, notes: notes.trim() || undefined };
    try {
      await api.post(url, payload);
      setDone(true);
      setTimeout(() => navigate('/dashboard', { replace: true }), 1200);
    } catch (err: any) {
      if (isNetworkError(err)) {
        await queueMutation('collect', url, payload);
        setQueued(true);
        setDone(true);
        setTimeout(() => navigate('/dashboard', { replace: true }), 1400);
      } else {
        setError(err?.message || 'Could not confirm collection');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-900 to-slate-900 text-white safe-area-top safe-area-bottom">
      <div className="sticky top-0 z-10 backdrop-blur-xl bg-white/5 border-b border-white/10 p-4 flex items-center gap-3">
        <button onClick={() => navigate(-1)} className="p-2 rounded-xl border border-white/10 hover:bg-white/10">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="min-w-0">
          <div className="font-bold truncate">{job.trackingNumber ?? job.waybillNumber ?? job.id}</div>
          <div className="text-xs text-gray-400">
            {isLinehaul ? 'Linehaul' : job.type === 'collection' ? 'Collection' : 'Delivery'} · {job.status}
          </div>
        </div>
      </div>

      <div className="p-4 space-y-4">
        {/* Recipient / destination */}
        <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-2">
          <div className="flex items-center gap-2"><User className="w-4 h-4 text-blue-300" /><span className="font-semibold">{job.recipientName ?? job.receiverName ?? '—'}</span></div>
          {address && <div className="flex items-start gap-2 text-sm text-gray-300"><MapPin className="w-4 h-4 mt-0.5 text-gray-400" /><span>{address}</span></div>}
          {phone && (
            <a href={`tel:${phone}`} className="flex items-center gap-2 text-sm text-blue-300"><Phone className="w-4 h-4" />{phone}</a>
          )}
          {Number(job.codAmount) > 0 && (
            <div className="mt-1 inline-block text-sm font-bold text-red-300 bg-red-500/15 border border-red-500/30 rounded-lg px-3 py-1">
              Collect COD: {formatDriverMoney(job.codAmount)}
            </div>
          )}
          {address && (
            <a
              href={`https://maps.google.com/?q=${encodeURIComponent(address)}`} target="_blank" rel="noreferrer"
              className="mt-2 inline-flex items-center gap-2 rounded-xl bg-blue-600/20 border border-blue-500/30 px-4 py-2 text-sm font-semibold text-blue-200"
            >
              <NavIcon className="w-4 h-4" /> Navigate
            </a>
          )}
        </div>

        {done ? (
          <div className={`rounded-2xl p-6 text-center border ${queued ? 'bg-amber-500/15 border-amber-500/30' : 'bg-green-500/15 border-green-500/30'}`}>
            <CheckCircle2 className={`w-12 h-12 mx-auto mb-2 ${queued ? 'text-amber-400' : 'text-green-400'}`} />
            <p className={`font-bold ${queued ? 'text-amber-200' : 'text-green-200'}`}>
              {queued
                ? (isLinehaul ? 'Linehaul saved — will sync' : job.type === 'collection' ? 'Collection saved — will sync' : 'Delivery saved — will sync')
                : (isLinehaul ? 'Linehaul delivery confirmed' : job.type === 'collection' ? 'Collection confirmed' : 'Proof of delivery saved')}
            </p>
            {queued && (
              <p className="text-xs text-amber-300/80 mt-1">No signal right now. It's stored on your phone and uploads automatically when you're back online.</p>
            )}
          </div>
        ) : isDelivery ? (
          <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-4">
            <div className="flex items-center gap-2 font-semibold"><Package className="w-4 h-4 text-emerald-300" /> Proof of Delivery</div>
            <div>
              <label className="block text-xs text-gray-400 mb-1">Received by</label>
              <input
                value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder="Recipient name"
                className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder-gray-500 outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            {requiresCodConfirm && (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase tracking-wider text-red-200">Cash on Delivery Required</span>
                  <span className="text-sm font-black text-red-200">{formatDriverMoney(job.codAmount)}</span>
                </div>
                <div className="flex gap-1.5">
                  {(['CASH', 'DIGITAL', 'EFT'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setCodMethod(m)}
                      className={`flex-1 py-1.5 rounded-lg text-xs font-bold border transition ${
                        codMethod === m ? 'border-red-300 bg-red-500/30 text-white' : 'border-white/10 bg-white/5 text-gray-300'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                <label className="flex items-start gap-2 text-xs text-red-100 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={codConfirmed}
                    onChange={(e) => setCodConfirmed(e.target.checked)}
                    className="mt-0.5 rounded border-red-400"
                  />
                  <span>I have collected {formatDriverMoney(job.codAmount)} via {codMethod} from the recipient.</span>
                </label>
              </div>
            )}
            <div>
              <label className="block text-xs text-gray-400 mb-1">Notes (optional)</label>
              <input
                value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. left with reception"
                className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder-gray-500 outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-xs text-gray-400 flex items-center gap-1"><PenLine className="w-3.5 h-3.5" /> Signature</label>
                <button onClick={() => sigRef.current?.clear()} className="text-xs text-gray-400 flex items-center gap-1 hover:text-white"><Eraser className="w-3.5 h-3.5" /> Clear</button>
              </div>
              <SignatureCanvas ref={sigRef} canvasProps={{ className: 'sig-canvas' }} penColor="#0f172a" />
            </div>
            <div>
              <label className="block text-xs text-gray-400 mb-1">Photo (optional — proof of delivery / safe place)</label>
              <PhotoCapture label="Take delivery photo" onCapture={setPhoto} />
            </div>
            {error && <div className="bg-red-500/20 border border-red-500/30 text-red-200 p-3 rounded-xl text-sm">{error}</div>}
            <button
              onClick={submitPod} disabled={saving}
              className="w-full bg-gradient-to-r from-green-600 to-emerald-600 py-4 rounded-xl font-bold text-lg disabled:opacity-50 transition shadow-lg flex items-center justify-center gap-2"
            >
              <CheckCircle2 className="w-5 h-5" /> {saving ? 'Saving…' : 'Mark Delivered'}
            </button>
          </div>
        ) : isLinehaul ? (
          <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-4">
            <div className="flex items-center gap-2 font-semibold text-purple-200"><Package className="w-4 h-4 text-purple-300" /> Linehaul Delivery</div>
            <div className="text-sm text-gray-300 space-y-1">
              <p>Deliver this manifest to: <strong className="text-white">{job.destinationBranch ?? job.recipientName}</strong></p>
              {job.parcelCount && <p>Parcels in manifest: <strong className="text-white">{job.parcelCount}</strong></p>}
              <p className="text-xs text-gray-400 mt-2">Once you arrive at the destination branch, confirm delivery below. All waybills will be marked as received.</p>
            </div>
            {error && <div className="bg-red-500/20 border border-red-500/30 text-red-200 p-3 rounded-xl text-sm">{error}</div>}
            <button
              onClick={submitLinehaul}
              disabled={saving}
              className="w-full bg-gradient-to-r from-purple-600 to-violet-600 py-4 rounded-xl font-bold text-lg disabled:opacity-50 transition shadow-lg flex items-center justify-center gap-2"
            >
              <CheckCircle2 className="w-5 h-5" /> {saving ? 'Confirming…' : 'Confirm Linehaul Delivered'}
            </button>
          </div>
        ) : (
          <div className="bg-white/5 border border-white/10 rounded-2xl p-4 space-y-4">
            <div className="flex items-center gap-2 font-semibold text-amber-200"><Package className="w-4 h-4 text-amber-300" /> Confirm Collection</div>
            <div className="text-sm text-gray-300 space-y-1">
              <p>Pick up the parcel from <strong className="text-white">{job.recipientName ?? job.receiverName ?? 'the client'}</strong> at the address above.</p>
              <p className="text-xs text-gray-400">Once you have it, confirm the pickup below. A waybill is created automatically and assigned for delivery.</p>
            </div>
            <div>
              <label className="block text-xs text-gray-400 mb-1"># of parcels</label>
              <input
                type="number" min={1} value={parcelCount}
                onChange={(e) => setParcelCount(Math.max(1, Number(e.target.value) || 1))}
                className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder-gray-500 outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>
            <div>
              <label className="block text-xs text-gray-400 mb-1">Notes (optional)</label>
              <input
                value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="e.g. 2 boxes, sealed"
                className="w-full bg-white/5 border border-white/10 rounded-xl px-4 py-3 text-white placeholder-gray-500 outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>
            {error && <div className="bg-red-500/20 border border-red-500/30 text-red-200 p-3 rounded-xl text-sm">{error}</div>}
            <button
              onClick={submitCollection} disabled={saving}
              className="w-full bg-gradient-to-r from-amber-600 to-orange-600 py-4 rounded-xl font-bold text-lg disabled:opacity-50 transition shadow-lg flex items-center justify-center gap-2"
            >
              <CheckCircle2 className="w-5 h-5" /> {saving ? 'Confirming…' : 'Confirm Pickup'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
