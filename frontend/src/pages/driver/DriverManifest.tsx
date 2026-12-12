import React, { useEffect, useState, useRef, useCallback } from 'react';
import { formatMoney } from "../../lib/currency";
import { useParams, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../../api/client';
import { ChevronLeft, Package, CheckCircle, Square, PenTool, X, ScanLine, Camera } from 'lucide-react';
import { useToast } from "../../components/toast-context";
import SignatureCanvas from 'react-signature-canvas';
import BarcodeScanner from '../../components/BarcodeScanner';
import { compressPodPhoto, queuePod, registerPodAutoSync } from '../../lib/offlinePod';
import { trimSignatureCanvas } from '../../lib/signatureCanvas';
import { errorMessageOf } from '../../components/patterns/errorMessage';
import LanguageSwitcher from '../../components/LanguageSwitcher';
import '../../i18n';
const tenantCurrency = () => window.__FLOWOPS_CURRENCY__ ?? 'ZAR';

/**
 * True only for offline / transport failures or 5xx outages where retrying
 * from the offline queue can succeed later. Any 4xx client rejection (400/403/
 * 404/409/422) must surface immediately so the driver can fix the issue
 * rather than sending a permanently rejected POD into localStorage.
 */
function isTransientNetworkOrServerError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true;
  const e = err as { response?: { status?: number }; status?: number } | null | undefined;
  const status = e?.response?.status ?? e?.status;
  return status == null || status >= 500;
}

type ManifestJob = {
  quantity?: number;
  trackingNumber?: string;
  waybillNumber?: string;
  codAmount?: number | string;
  codCollected?: boolean;
  recipientLat?: number | string;
  recipientLng?: number | string;
  recipientAddress?: string;
  recipientName?: string;
  recipientPhone?: string;
  shipments?: { id?: string | number; status?: string; driverId?: string | number; driver?: { id?: string | number } | null }[];
  /** The trip that holds the parcel, chosen by the server with the rule the proof write checks. */
  currentShipmentId?: string | number | null;
};

/**
 * One capture: the signature, the time it was taken, and the trip it was taken on.
 * A retry sends this exact pair, so a repeat cannot pair an old signature with a new time.
 */
type PendingCapture = { signatureDataUrl: string; capturedAt: string; shipmentId: string };

const SAVE_FAILED_MESSAGE =
  "This proof could not be saved on this device, so it has not been sent. Free up device storage and try again. The signature is still here.";

/**
 * The HTTP status of an API error, if it has one. The app's `ApiError` carries it as
 * `status`; an axios-style error carries it as `response.status`. Read both, or the
 * custody-conflict reset (409) never runs for the real error type.
 */
function statusOf(err: unknown): number | undefined {
  const e = err as { status?: unknown; response?: { status?: unknown } } | null;
  if (typeof e?.status === "number") return e.status;
  return typeof e?.response?.status === "number" ? e.response.status : undefined;
}

export default function DriverManifest() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { t } = useTranslation('driver');
  const [job, setJob] = useState<ManifestJob | null>(null);
  const [confirmed, setConfirmed] = useState<number[]>([]);
  const [showSig, setShowSig] = useState(false);
  const sigPad = useRef<SignatureCanvas | null>(null);
  // The capture in progress. Null until the driver submits, and again once it is sent, queued
  // or refused. Drawing again on the pad drops it, so a changed signature gets a new capture.
  const captureRef = useRef<PendingCapture | null>(null);
  const { showToast } = useToast();

  // ── New POD capture state ────────────────────────────────────────────────
  const [showScanner, setShowScanner] = useState(false);
  const [scannedCodes, setScannedCodes] = useState<string[]>([]);
  const [recipientName, setRecipientName] = useState("");
  const [photoDataUrl, setPhotoDataUrl] = useState<string | null>(null);
  const [codConfirmed, setCodConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);

  // Flush any deliveries captured offline as soon as we're back online.
  useEffect(() => {
    return registerPodAutoSync((n) => showToast(`${n} offline delivery${n > 1 ? "ies" : "y"} synced.`, "success"));
  }, [showToast]);

  // 🔄 Sync with FlowOps Backend Engine
  useEffect(() => {
    if (id) {
      api.get(`/waybills/${id}`)
        .then((res) => setJob(res?.data ?? res))
        .catch(() => {
          showToast(t('waybill_not_found'), "error");
          navigate('/driver/portal');
        });
    }
  }, [id, navigate, showToast, t]);

  // ── Hooks must all be declared before the early return ─────────────────
  /**
   * Fire-and-forget geofence check.  Sends the device GPS position to the
   * backend so IN_TRANSIT waybills within 500 m auto-advance to
   * OUT_FOR_DELIVERY before the driver captures the POD signature.
   * Silently no-ops if GPS is unavailable, permissions are denied, or
   * the waybill has no driver assigned yet.
   */
  const triggerGeofence = useCallback(async () => {
    try {
      const shipments = job?.shipments;
      const driverId  = shipments?.[0]?.driverId ?? shipments?.[0]?.driver?.id;
      if (!driverId) return;

      const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
        if (!navigator.geolocation) { reject(new Error('no-geo')); return; }
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: true,
          timeout: 5000,
          maximumAge: 30_000,
        });
      });

      await api.post('/cod/geofence', {
        driverId,
        lat: pos.coords.latitude,
        lng: pos.coords.longitude,
      });
    } catch {
      // GPS unavailable, permission denied, or API error — silently ignore
    }
  }, [job]);

  /** Opens the POD signature overlay and fires the geofence check in the
   *  background so the waybill status can advance before the driver signs. */
  const handleOpenSignature = useCallback(() => {
    void triggerGeofence();   // non-blocking
    setSubmitError(null);
    setShowSig(true);
  }, [triggerGeofence]);

  /** Record a scanned parcel: mark the next unconfirmed unit + keep the code. */
  const handleScan = useCallback((code: string) => {
    setScannedCodes((prev) => (prev.includes(code) ? prev : [...prev, code]));
    setConfirmed((prev) => {
      const total = job?.quantity || 1;
      const next = prev.length; // confirm the next unit in sequence
      if (next < total && !prev.includes(next)) return [...prev, next];
      return prev;
    });
  }, [job]);

  /** Capture (or retake) the delivery photo — compressed to stay within localStorage & upload limits. */
  const handlePhoto = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const compressed = await compressPodPhoto(f);
      setPhotoDataUrl(compressed);
    } catch {
      showToast("Could not process photo — try again.", "error");
    }
  }, [showToast]);

  // This state persists until the API returns data
  if (!job) {
    return (
      <div className="driver-portal-scope min-h-screen bg-[#020817] flex items-center justify-center text-sky-500 font-black italic tracking-widest uppercase animate-pulse">
        {t('syncing')}
      </div>
    );
  }

  const isComplete = confirmed.length === (job.quantity || 1);

  const requiresCodConfirm = Boolean(Number(job.codAmount) > 0 && !job.codCollected);

  const submitPOD = async () => {
    if (submitting) return;
    setSubmitError(null);
    if (requiresCodConfirm && !codConfirmed) {
      const msg = `Confirm COD collection (${formatMoney(Number(job.codAmount) || 0, tenantCurrency())}) before handover.`;
      setSubmitError(msg);
      showToast(msg, "error");
      return;
    }
    if (!recipientName.trim()) {
      const msg = "Enter who received the parcel.";
      setSubmitError(msg);
      showToast(msg, "error");
      return;
    }
    if (!sigPad.current || sigPad.current.isEmpty()) {
      const msg = t('signature_required');
      setSubmitError(msg);
      showToast(msg, "error");
      return;
    }

    setSubmitting(true);
    if (!captureRef.current) {
      // The trip the driver is capturing on. The server names it, using the same rule the proof
      // write checks. Guessing from the shipment list could pick a trip the server does not.
      const liveTripId = job.currentShipmentId;
      if (liveTripId === undefined || liveTripId === null) {
        setSubmitting(false);
        const msg = "This parcel has no live trip to deliver on. Reload the page; if two trips are live, operations must resolve it first.";
        setSubmitError(msg);
        showToast(msg, "error");
        return;
      }
      const canvas = trimSignatureCanvas(sigPad.current.getCanvas());
      captureRef.current = {
        signatureDataUrl: canvas.toDataURL("image/png"),
        // Taken now, at the signature. A retry or a queued send keeps this time.
        capturedAt: new Date().toISOString(),
        shipmentId: String(liveTripId),
      };
    }
    const capture = captureRef.current;
    const waybillNumber = job.trackingNumber ?? job.waybillNumber ?? String(id);

    // Offline-first: if there's no connectivity, queue the FULL POD locally
    // (signature + photo + recipient + scanned codes) and let it sync
    // automatically when the driver is back online — never lose a POD.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      const queued = queuePod({
        waybillId: String(id),
        waybillNumber,
        signatureDataUrl: capture.signatureDataUrl,
        recipient: recipientName.trim(),
        photoDataUrl: photoDataUrl ?? undefined,
        scannedCodes: scannedCodes.length ? scannedCodes : undefined,
        capturedAt: capture.capturedAt,
        shipmentId: capture.shipmentId,
      });
      if (!queued) {
        // Not saved: the capture stays on screen, so nothing is lost and nothing is reported as saved.
        setSubmitting(false);
        setSubmitError(SAVE_FAILED_MESSAGE);
        showToast(SAVE_FAILED_MESSAGE, "error");
        return;
      }
      captureRef.current = null;
      setSubmitting(false);
      showToast(
        queued.photoDroppedForQuota
          ? `${t('saved_offline')} (photo skipped to save device storage)`
          : t('saved_offline'),
        "success",
      );
      navigate("/driver/portal");
      return;
    }

    // Online: signature travels as signatureBase64; the delivery photo (if the
    // driver took one) travels as the `photo` file. Both are stored distinctly.
    const formData = new FormData();
    formData.append('signatureBase64', capture.signatureDataUrl);
    formData.append('recipient', recipientName.trim());
    if (scannedCodes.length) formData.append('scannedCodes', JSON.stringify(scannedCodes));
    formData.append('capturedAt', capture.capturedAt);
    formData.append('shipmentId', capture.shipmentId);
    if (photoDataUrl) {
      const [meta, b64] = photoDataUrl.split(',');
      const mime = meta.match(/:(.*?);/)?.[1] || 'image/jpeg';
      const bin = atob(b64);
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
      formData.append('photo', new File([buf], `POD_PHOTO_${waybillNumber}.jpg`, { type: mime }));
    }

    try {
      await api.post(`/waybills/${id}/deliver`, formData);
      captureRef.current = null;
      showToast(t('delivery_confirmed'), "success");
      navigate('/driver/portal');
    } catch (err) {
      if (isTransientNetworkOrServerError(err)) {
        // Network/5xx failure → queue offline instead of losing the POD. The queued item keeps
        // this exact signature, time and trip; the server decides whether it still applies.
        const queued = queuePod({
          waybillId: String(id),
          waybillNumber,
          signatureDataUrl: capture.signatureDataUrl,
          recipient: recipientName.trim(),
          photoDataUrl: photoDataUrl ?? undefined,
          scannedCodes: scannedCodes.length ? scannedCodes : undefined,
          capturedAt: capture.capturedAt,
          shipmentId: capture.shipmentId,
        });
        if (!queued) {
          // Not saved: the capture stays for a retry, and the driver is told why.
          setSubmitError(SAVE_FAILED_MESSAGE);
          showToast(SAVE_FAILED_MESSAGE, "error");
          return;
        }
        captureRef.current = null;
        showToast(
          queued.photoDroppedForQuota
            ? `${t('saved_offline_sync')} (photo skipped to save device storage)`
            : t('saved_offline_sync'),
          "success",
        );
        navigate('/driver/portal');
      } else {
        // 4xx validation / conflict / custody rejection → show inline immediately. The capture
        // is kept for a retry, so the same signature keeps the same time and trip. Only a custody
        // conflict ends it: the trip changed, so the driver signs again.
        const msg = errorMessageOf(err);
        if (statusOf(err) === 409) {
          // The server refused the proof: the trip or the parcel changed while it uploaded. The
          // capture is the only record of what the driver signed, so it is kept on this device,
          // marked as refused, and is not sent again. It is not reported as delivered.
          const kept = queuePod({
            waybillId: String(id),
            waybillNumber,
            signatureDataUrl: capture.signatureDataUrl,
            recipient: recipientName.trim(),
            photoDataUrl: photoDataUrl ?? undefined,
            scannedCodes: scannedCodes.length ? scannedCodes : undefined,
            capturedAt: capture.capturedAt,
            shipmentId: capture.shipmentId,
          }, { status: 409, error: msg, rejectedAt: new Date().toISOString() });
          if (!kept) {
            // Not kept: the capture stays on screen, the only copy, and the driver is told why.
            setSubmitError(SAVE_FAILED_MESSAGE);
            showToast(SAVE_FAILED_MESSAGE, "error");
            return;
          }
          captureRef.current = null;
          sigPad.current?.clear();
          const notSent = `${msg} The proof was kept on this device and was not sent.`;
          setSubmitError(notSent);
          showToast(notSent, "error");
          return;
        }
        setSubmitError(msg);
        showToast(msg, "error");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="driver-portal-scope min-h-screen bg-[#020817] text-white p-6 pb-32 text-left font-sans">
      <button onClick={() => navigate('/driver/portal')}
        className="mb-8 text-sky-500 font-black text-[10px] uppercase flex items-center gap-2"
      >
        <ChevronLeft size={16}/> {t('return_to_portal')}
      </button>

      <div className="flex items-start justify-between mb-1">
        <h1 className="text-3xl font-black italic tracking-tighter leading-none">
          {job.trackingNumber ?? job.waybillNumber ?? id}
        </h1>
        <LanguageSwitcher />
      </div>
      <p className="text-slate-500 text-[10px] font-black uppercase mt-2">
        {t('audit_list')}: {job.quantity || 1} {t('units_for_delivery')}
      </p>

      {/* COD indicator — show how much cash to collect & require confirmation */}
      {requiresCodConfirm && (
        <div className="rounded-[22px] border border-amber-500/30 bg-amber-500/10 px-5 py-4 space-y-3">
          <div className="flex items-center gap-3">
            <span className="text-2xl">💵</span>
            <div>
              <div className="text-xs font-black uppercase tracking-widest text-amber-300">Cash on Delivery</div>
              <div className="text-xl font-black text-white mt-0.5">
                {formatMoney(Number(job.codAmount) || 0, tenantCurrency())}
              </div>
              <div className="text-[10px] text-amber-200/70">Collect from recipient before handover</div>
            </div>
          </div>
          <label className="flex items-center gap-2.5 text-xs font-bold text-amber-100 cursor-pointer select-none border-t border-amber-500/20 pt-2.5">
            <input
              type="checkbox"
              checked={codConfirmed}
              onChange={(e) => setCodConfirmed(e.target.checked)}
              className="h-4 w-4 rounded border-amber-400"
            />
            <span>I confirm {formatMoney(Number(job.codAmount) || 0, tenantCurrency())} COD was collected</span>
          </label>
        </div>
      )}

      {/* Google Maps navigation */}
      {(job.recipientLat || job.recipientAddress) && (
        <a
          href={
            job.recipientLat
              ? `https://www.google.com/maps/dir/?api=1&destination=${job.recipientLat},${job.recipientLng}`
              : `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(job.recipientAddress ?? "")}`
          }
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-center gap-3 w-full py-4 rounded-[22px] border border-sky-500/25 bg-sky-500/10 text-sky-300 text-sm font-black uppercase tracking-widest"
        >
          🗺️ Navigate to Recipient
        </a>
      )}

      {/* Recipient info */}
      {(job.recipientName || job.recipientAddress) && (
        <div className="rounded-[20px] border border-white/8 bg-white/3 px-5 py-4 text-sm">
          <div className="font-black text-white/80">{job.recipientName}</div>
          {job.recipientAddress && <div className="text-white/40 text-xs mt-1">{job.recipientAddress}</div>}
          {job.recipientPhone && (
            <a
              href={`https://wa.me/${job.recipientPhone.replace(/\D/g,'').replace(/^0/,'27')}`}
              target="_blank" rel="noopener noreferrer"
              className="mt-2 inline-flex items-center gap-1.5 text-green-400 text-xs font-bold"
            >
              💬 WhatsApp recipient
            </a>
          )}
        </div>
      )}

      {/* Scan parcels — primary action */}
      <button
        onClick={() => setShowScanner(true)}
        className="mt-8 flex w-full items-center justify-center gap-3 rounded-[28px] border border-sky-500/40 bg-sky-500/15 py-6 text-sm font-black uppercase tracking-widest text-sky-200 active:scale-95"
      >
        <ScanLine size={22} /> Scan parcel ({confirmed.length}/{job.quantity || 1})
      </button>

      {/* Parcel Audit List — scan fills these; tap still works as manual fallback */}
      <section className="space-y-3 my-6">
        {Array.from({ length: job.quantity || 1 }).map((_, i) => (
          <button
            key={i}
            onClick={() => setConfirmed(prev =>
              prev.includes(i) ? prev.filter(x => x !== i) : [...prev, i]
            )}
            className={`w-full p-7 rounded-[32px] border flex items-center justify-between transition-all ${
              confirmed.includes(i)
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
                : 'bg-white/5 border-white/5 text-slate-500'
            }`}
          >
            <div className="flex items-center gap-4">
              <Package size={22}/>
              <div className="text-left">
                <span className="font-black text-sm uppercase block">{t('item_id')}: {i + 1}</span>
                {scannedCodes[i] && (
                  <span className="text-[10px] font-mono text-emerald-300/70 lowercase">{scannedCodes[i]}</span>
                )}
              </div>
            </div>
            {confirmed.includes(i) ? (
              <CheckCircle size={24} className="fill-emerald-500 text-slate-950"/>
            ) : (
              <Square size={24}/>
            )}
          </button>
        ))}
      </section>

      {/* Bottom Action Button */}
      <button
        onClick={handleOpenSignature}
        disabled={!isComplete}
        className={`w-full py-6 rounded-[32px] font-black text-sm uppercase flex justify-center items-center gap-3 shadow-2xl transition-all ${
          isComplete
            ? 'bg-sky-500 text-white active:scale-95 shadow-sky-500/20'
            : 'bg-slate-800 text-slate-600 opacity-50 cursor-not-allowed'
        }`}
      >
        {isComplete ? <PenTool size={20}/> : <Package size={20}/>}
        {isComplete ? t('sign_for_handover') : t('complete_audit_first')}
      </button>

      {/* Signature Proof of Delivery Overlay */}
      {showSig && (
        <div className="fixed inset-0 bg-slate-950/98 backdrop-blur-2xl z-50 p-8 flex flex-col">
          <div className="flex justify-between items-center mt-8 mb-8">
             <h2 className="text-3xl font-black italic text-white tracking-tighter uppercase">
               {t('proof_of_delivery')}
             </h2>
             <button
               type="button"
               aria-label="Close signature overlay"
               onClick={() => {
                 setSubmitError(null);
                 setShowSig(false);
               }}
               className="p-3 bg-white/5 rounded-full text-white"
             >
               <X size={20}/>
             </button>
          </div>

          {/* Recipient name */}
          <div className="mb-4 space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="pod-recipient-input" className="text-[11px] font-black uppercase tracking-widest text-white/45">
                Received by
              </label>
              {job.recipientName && !recipientName.trim() && (
                <button
                  type="button"
                  onClick={() => setRecipientName(job.recipientName ?? '')}
                  className="text-[11px] font-bold text-sky-400 hover:underline"
                >
                  Use {job.recipientName}
                </button>
              )}
            </div>
            <input
              id="pod-recipient-input"
              value={recipientName}
              onChange={(e) => setRecipientName(e.target.value)}
              placeholder="Received by (name)"
              className="w-full rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-white placeholder-white/30 outline-none focus:border-sky-500/50"
            />
          </div>

          {/* Delivery photo capture */}
          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            onChange={handlePhoto}
            className="hidden"
          />
          <button
            onClick={() => photoInputRef.current?.click()}
            className={`mb-4 flex w-full items-center justify-center gap-2 rounded-2xl border py-3 text-xs font-black uppercase tracking-widest transition ${
              photoDataUrl
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-white/10 bg-white/5 text-white/60'
            }`}
          >
            {photoDataUrl ? <CheckCircle size={16} /> : <Camera size={16} />}
            {photoDataUrl ? 'Delivery photo attached — retake' : 'Take delivery photo (optional)'}
          </button>
          {photoDataUrl && (
            <img src={photoDataUrl} alt="Delivery proof" className="mb-4 h-24 w-full rounded-2xl object-cover" />
          )}

          <p className="mb-2 text-[11px] font-black uppercase tracking-widest text-white/45">Signature</p>
          <div className="flex-1 bg-white rounded-[40px] overflow-hidden shadow-inner min-h-[180px]">
            <SignatureCanvas
              ref={sigPad}
              penColor="black"
              clearOnResize={false}
              onEnd={() => { captureRef.current = null; }}
              canvasProps={{ className: 'w-full h-full' }}
            />
          </div>

          {submitError && (
            <div
              role="alert"
              className="mt-4 rounded-2xl border border-rose-500/40 bg-rose-500/15 px-4 py-3 text-sm font-semibold text-rose-200"
            >
              {submitError}
            </div>
          )}

          <button
            onClick={submitPOD}
            disabled={submitting}
            className="w-full mt-6 bg-emerald-500 py-6 rounded-3xl font-black text-xs uppercase tracking-widest text-white shadow-xl shadow-emerald-500/20 transition-all active:scale-95 disabled:opacity-50"
          >
            {submitting ? t('syncing') : t('confirm_complete')}
          </button>
        </div>
      )}

      {/* Barcode scanner overlay */}
      {showScanner && (
        <BarcodeScanner
          title="Scan parcels"
          alreadyScanned={scannedCodes}
          onScan={handleScan}
          onClose={() => setShowScanner(false)}
        />
      )}
    </div>
  );
}
