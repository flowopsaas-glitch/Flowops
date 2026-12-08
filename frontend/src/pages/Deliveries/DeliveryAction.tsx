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

const DeliveryAction: React.FC<DeliveryActionProps> = ({ waybillId, waybillNumber, onSuccess }) => {
  const [recipient, setRecipient] = useState('');
  const [loading, setLoading] = useState(false);
  // The live trip the screen opened on. A driver's delivery must name it; the server checks it.
  const [liveShipmentId, setLiveShipmentId] = useState<string | null>(null);
  const { showToast } = useToast();

  useEffect(() => {
    let cancelled = false;
    api.get(`/waybills/${waybillId}`)
      .then((res) => {
        const data = ((res as { data?: unknown })?.data ?? res) as { shipments?: { id?: string | number; status?: string }[] } | null;
        const live = (data?.shipments ?? []).find((sh) => sh.status === 'PENDING' || sh.status === 'IN_TRANSIT');
        if (!cancelled && live?.id != null) setLiveShipmentId(String(live.id));
      })
      .catch(() => { /* the delivery still goes; the server decides for a driver */ });
    return () => { cancelled = true; };
  }, [waybillId]);

  const handleDelivery = async (signatureBase64: string) => {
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
      if (liveShipmentId) fd.append('shipmentId', liveShipmentId);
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

      {loading ? (
        <div className="py-6 text-center text-sm font-bold text-blue-700">Recording delivery…</div>
      ) : (
        <SignaturePad onSave={handleDelivery} />
      )}
    </div>
  );
};

export default DeliveryAction;
