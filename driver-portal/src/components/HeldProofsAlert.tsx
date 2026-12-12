import { AlertTriangle } from 'lucide-react';
import type { PendingMutation } from '../services/offlineDB';

/**
 * Proofs of delivery held on this device. They are not refused and not sent: they were captured
 * before proofs recorded their trip. There is deliberately NO dismiss control. Removing a held row
 * deletes the only copy of the evidence, so only reconciliation may clear one.
 */
export default function HeldProofsAlert({ items }: { items: PendingMutation[] }) {
  if (items.length === 0) return null;
  return (
    <div
      role="alert"
      aria-label="Held proofs of delivery"
      className="rounded-xl border border-amber-500/40 bg-amber-500/15 p-3 text-xs text-amber-100 space-y-1.5"
    >
      <div className="flex items-center gap-1.5 font-bold text-amber-200">
        <AlertTriangle className="w-4 h-4 shrink-0" />
        {items.length} proof{items.length === 1 ? '' : 's'} of delivery held on this device — not sent
      </div>
      <p className="text-amber-100/90">
        These were captured before proofs recorded their trip, so they cannot be sent safely.
        Nothing has been discarded. Keep this device signed in and tell operations which waybills to reconcile.
      </p>
      {items.map((m) => (
        <div key={m.id} className="border-t border-amber-500/20 pt-1.5 text-amber-100/90">
          Waybill {String(m.body?.waybillId ?? 'unknown')} · captured {new Date(m.createdAt).toLocaleString()}
          {m.body?.recipientName ? ` · received by ${String(m.body.recipientName)}` : ''}
        </div>
      ))}
    </div>
  );
}
