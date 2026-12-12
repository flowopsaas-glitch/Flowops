import { useState } from "react";
import { api } from "../api/client";
import { useToast } from "./toast-context";
import { REVOKE_REQUEST_CONFIG, describeReturnLinkResult, type ReturnLinkResult } from "../lib/returnLink";

/**
 * Staff controls for a delivered parcel's return link.
 *
 * Reissue sends a fresh link to the recipient. Revoke also kills every link already out. The server
 * decides who may do either: DISPATCH may reissue, and only ADMIN, COMPANY_ADMIN and MANAGER may
 * revoke. `canRevoke` only hides the button, so a hidden control is never the only check.
 *
 * The link URL comes back to staff only. It is shown for copying when the email did not go out.
 */

export default function ReturnLinkControl({
  waybillId,
  trackingNumber,
  delivered,
  canRevoke,
}: {
  waybillId: string;
  trackingNumber: string;
  delivered: boolean;
  canRevoke: boolean;
}) {
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<ReturnLinkResult | null>(null);
  // All hooks come before the early return below. A hook after it changes the hook count when `delivered`
  // flips, and React throws.
  const [copyFailed, setCopyFailed] = useState(false);

  if (!delivered) return <span className="text-white/20 text-xs">—</span>;

  async function run(action: "reissue" | "revoke") {
    if (action === "revoke") {
      const ok = window.confirm(
        `Revoke the return link for ${trackingNumber}? Every link already sent stops working at once.`,
      );
      if (!ok) return;
    }
    setBusy(true);
    // A revoke may take effect on the server before its response arrives or fails. The link copied
    // before is then dead, so it is dropped now and only a successful response brings one back.
    if (action === "revoke") setLast(null);
    try {
      const path = action === "revoke"
        ? `/dispatch/return-link/${waybillId}/revoke`
        : `/dispatch/return-link/${waybillId}`;
      const body = action === "revoke"
        ? await api.post(path, {}, REVOKE_REQUEST_CONFIG)
        : await api.post(path, {});
      const result = ((body as { data?: ReturnLinkResult } | null)?.data ?? body) as ReturnLinkResult;
      setLast(result);
      setCopyFailed(false);
      showToast(describeReturnLinkResult(action, result), result.sent ? "success" : "error");
    } catch (e) {
      const message = e instanceof Error && e.message ? e.message : "Return link request failed.";
      showToast(message, "error");
    } finally {
      setBusy(false);
    }
  }

  // Copying can fail: the page is not a secure context, the browser blocks it, or the clipboard is
  // unavailable. The link is also shown as text below, so staff can select it by hand.
  async function copy() {
    if (!last?.url) return;
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(last.url);
      setCopyFailed(false);
      showToast("Return link copied.", "success");
    } catch {
      setCopyFailed(true);
      showToast("Could not copy. Select the link below and copy it by hand.", "error");
    }
  }

  return (
    <div className="flex flex-col items-start gap-1.5">
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => void run("reissue")}
          className="rounded-lg border border-sky-400/20 bg-sky-500/10 px-2 py-1 text-[11px] font-bold text-sky-300 hover:bg-sky-500/20 disabled:opacity-40"
        >
          Return link
        </button>
        {canRevoke && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void run("revoke")}
            className="rounded-lg border border-rose-400/20 bg-rose-500/10 px-2 py-1 text-[11px] font-bold text-rose-300 hover:bg-rose-500/20 disabled:opacity-40"
          >
            Revoke
          </button>
        )}
        {last?.url && (
          <button
            type="button"
            onClick={() => void copy()}
            className="rounded-lg border border-white/10 bg-white/5 px-2 py-1 text-[11px] font-bold text-white/70 hover:bg-white/10"
          >
            Copy link
          </button>
        )}
      </div>
      {last?.url && copyFailed && (
        <p className="mt-1 break-all rounded-md bg-white/5 px-2 py-1 font-mono text-[11px] text-white/80 select-all" role="status">
          {last.url}
        </p>
      )}
    </div>
  );
}
