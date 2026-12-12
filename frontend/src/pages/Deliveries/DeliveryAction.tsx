import React, { useEffect, useState } from 'react';
import SignaturePad from '../../components/Delivery/SignaturePad';
import { useToast } from '../../components/toast-context';
import { api } from '../../api/client';
import { errorMessageOf } from '../../components/patterns/errorMessage';

interface DeliveryActionProps {
  waybillId: string | number;
  waybillNumber: string;
  onSuccess: () => void;
}

type Custody =
  | { state: 'loading' }
  | { state: 'ready'; shipmentId: string | null }
  | { state: 'blocked'; reason: string }
  | { state: 'failed' };

// The statuses a parcel may be delivered from. The server checks the same set under its lock, for
// every caller, so a parcel in any other status is refused after the signature. Checking it here
// first means the operator learns the transition they need before taking the signature.
const DELIVERABLE_STATUSES = ['IN_TRANSIT', 'OUT_FOR_DELIVERY', 'AT_DESTINATION_HUB', 'FAILED_DELIVERY'];

function blockedReason(status: string): string {
  const label = status ? status.replace(/_/g, ' ').toLowerCase() : 'not ready';
  if (status === 'DELIVERED') return 'This parcel is already delivered, and its proof of delivery cannot be replaced.';
  if (status === 'PENDING' || status === 'COLLECTED' || status === 'AT_ORIGIN_HUB') {
    return `This parcel is ${label}. Move it to OUT_FOR_DELIVERY first, then take the signature.`;
  }
  return `This parcel is ${label}, so it cannot be delivered. Nothing was recorded.`;
}

const DeliveryAction: React.FC<DeliveryActionProps> = ({ waybillId, waybillNumber, onSuccess }) => {
  const [recipient, setRecipient] = useState('');
  const [loading, setLoading] = useState(false);
  // The live trip the screen opened on. A driver's delivery must name it; the server checks it.
  // Until that trip is known (or we know there is none), the signature cannot be taken: a
  // failed lookup must not leave the form open to submit without the trip.
  const [custody, setCustody] = useState<Custody>({ state: 'loading' });
  const [lookupAttempt, setLookupAttempt] = useState(0);
  const { showToast } = useToast();

  useEffect(() => {
    let cancelled = false;
    setCustody({ state: 'loading' });
    api.get(`/waybills/${waybillId}`)
      .then((res) => {
        const data = ((res as { data?: unknown })?.data ?? res) as {
          status?: string;
          shipments?: { id?: string | number; status?: string }[];
        } | null;
        const status = String(data?.status ?? '');
        if (!DELIVERABLE_STATUSES.includes(status)) {
          if (!cancelled) setCustody({ state: 'blocked', reason: blockedReason(status) });
          return;
        }
        const live = (data?.shipments ?? []).find((sh) => sh.status === 'PENDING' || sh.status === 'IN_TRANSIT');
        // The server refuses a proof with no LIVE trip, so the form is not offered without one.
        if (live?.id == null) {
          if (!cancelled) {
            setCustody({
              state: 'blocked',
              reason: 'This parcel has no live trip, so the proof has nothing to be recorded against. Assign a driver or reattempt it first, then take the signature.',
            });
          }
          return;
        }
        if (!cancelled) setCustody({ state: 'ready', shipmentId: String(live.id) });
      })
      .catch(() => {
        if (!cancelled) setCustody({ state: 'failed' });
      });
    return () => { cancelled = true; };
  }, [waybillId, lookupAttempt]);

  const handleDelivery = async (signatureBase64: string) => {
    if (custody.state !== 'ready') {
      showToast('The trip is still loading. Try again in a moment.', 'error');
      return;
    }
    if (!recipient.trim()) {
      showToast("Please enter the recipient's name.", "error");
      return;
    }

    setLoading(true);
    try {
      const fd = new FormData();
      fd.append('recipient', recipient.trim());
      fd.append('signatureBase64', signatureBase64);
      // The proof is taken now, at the signature, on the trip the screen opened on.
      // A driver's delivery must say both; the server refuses a proof for another trip.
      fd.append('capturedAt', new Date().toISOString());
      if (custody.shipmentId) fd.append('shipmentId', custody.shipmentId);
      await api.post(`/waybills/${waybillId}/deliver`, fd);

      showToast(`Success! Waybill ${waybillNumber} marked as Delivered.`, "success");
      onSuccess();
    } catch (err) {
      showToast(errorMessageOf(err), "error");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="p-6 max-w-md mx-auto bg-white rounded-xl shadow-lg space-y-4">
      <h2 className="text-xl font-bold border-b pb-2 text-blue-900">Finalize Delivery</h2>
      <div className="bg-blue-50 p-3 rounded-lg border border-blue-100">
         <p className="text-xs text-blue-600 uppercase font-bold tracking-wider">Tracking Number</p>
         <p className="text-lg font-mono font-black text-blue-900">{waybillNumber}</p>
      </div>

      <div className="space-y-1">
        <label className="block text-sm font-bold text-gray-700" htmlFor="field-received-by-1">Received By</label>
        <input id="field-received-by-1"
          type="text"
          disabled={loading}
          value={recipient}
          onChange={(e) => setRecipient(e.target.value)}
          placeholder="e.g. John Doe"
          className="block w-full p-3 border-2 border-gray-200 rounded-lg focus:border-blue-500 focus:outline-none transition-colors disabled:opacity-50"
        />
      </div>

      {custody.state === 'loading' && (
        <div role="status" className="py-6 text-center text-sm font-bold text-blue-700">Loading the trip…</div>
      )}
      {custody.state === 'blocked' && (
        <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm font-bold text-amber-800">
          {custody.reason}
        </div>
      )}
      {custody.state === 'failed' && (
        <div role="alert" className="space-y-3 rounded-lg border border-red-200 bg-red-50 p-4">
          <p className="text-sm font-bold text-red-700">
            We couldn't load this trip, so the proof can't be recorded yet.
          </p>
          <button
            type="button"
            onClick={() => setLookupAttempt((n) => n + 1)}
            className="rounded bg-red-600 px-4 py-2 text-sm font-bold text-white hover:bg-red-700"
          >
            Try again
          </button>
        </div>
      )}
      {loading ? (
        <div className="py-6 text-center text-sm font-bold text-blue-700">Recording delivery…</div>
      ) : custody.state === 'ready' ? (
        <SignaturePad onSave={handleDelivery} />
      ) : null}
    </div>
  );
};

export default DeliveryAction;
