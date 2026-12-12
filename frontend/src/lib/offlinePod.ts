import { api } from "../api/client";

/**
 * Offline-first Proof-of-Delivery queue for the driver PWA.
 *
 * Drivers often complete deliveries in areas with no signal. Instead of losing
 * the POD, we persist it to localStorage and replay it to the backend when
 * connectivity returns (on app load and on the browser 'online' event).
 */

const QUEUE_KEY = "flowops_pod_queue";
const REJECTED_KEY = "flowops_pod_rejected";

export type QueuedPod = {
  id: string; // local id
  waybillId: string;
  waybillNumber: string;
  recipient?: string;
  signatureDataUrl: string;
  /** Optional delivery photo (parcel-at-door) captured as a compressed JPEG data URL. */
  photoDataUrl?: string;
  /** Barcodes scanned at handover — the audit trail of exactly what was delivered. */
  scannedCodes?: string[];
  /** When the proof was captured on the device (ISO). Older entries omit it; queuedAt is used then. */
  capturedAt?: string;
  /** The trip (shipment) the proof was captured on. The server refuses a proof for any other trip. */
  shipmentId?: string;
  queuedAt: string;
  /**
   * Set when the server refused this proof and its record could not be written to the refusal log.
   * The proof stays here once, with its evidence, and is not sent again. Each sync retries moving it
   * to the log, and it leaves the queue only after the log has taken it.
   */
  refusal?: { status?: number; error: string; rejectedAt: string };
};

export type RejectedPod = QueuedPod & {
  status?: number;
  error: string;
  rejectedAt: string;
};

export function getPodQueue(): QueuedPod[] {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) || "[]");
  } catch {
    return [];
  }
}

export function getRejectedPods(): RejectedPod[] {
  try {
    return JSON.parse(localStorage.getItem(REJECTED_KEY) || "[]");
  } catch {
    return [];
  }
}

function saveQueue(items: QueuedPod[]): boolean {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

/**
 * Stores the refusal log. Returns false when storage cannot take it. The log is NOT capped: a silent
 * cap dropped the oldest refusals, which are the evidence a driver most needs to reconcile. Storage
 * limits are handled by the caller, which keeps the proof queued instead of losing it.
 */
function saveRejected(items: RejectedPod[]): boolean {
  try {
    localStorage.setItem(REJECTED_KEY, JSON.stringify(items));
    return true;
  } catch {
    return false;
  }
}

/** Downscale & JPEG-compress a camera photo so it stays well inside 5MB localStorage quota and upload limits. */
export async function compressPodPhoto(file: File, maxDim = 1024, quality = 0.72): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read photo file"));
    reader.readAsDataURL(file);
  });

  if (typeof document === "undefined" || typeof Image === "undefined") {
    return dataUrl;
  }

  return await new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      } catch {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

/**
 * Adds a proof to the queue. Returns null when the device could not store it, even without its
 * photo. The caller must then keep the capture on screen, since that is the only copy left, and must
 * not report the proof as saved. A proof the server has already refused is kept with its `refusal`,
 * so it is never sent again, and is archived to the refusal log when storage allows.
 */
export function queuePod(
  pod: Omit<QueuedPod, "id" | "queuedAt" | "refusal">,
  refusal?: NonNullable<QueuedPod["refusal"]>,
): (QueuedPod & { photoDroppedForQuota?: boolean }) | null {
  const entry: QueuedPod = {
    ...pod,
    id: `pod_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    queuedAt: new Date().toISOString(),
    ...(refusal && { refusal }),
  };
  const existing = getPodQueue();
  if (saveQueue([...existing, entry])) {
    return entry;
  }
  // Storage quota exceeded (e.g. multiple photos offline): keep the critical
  // signature + recipient + scannedCodes and shed the heavy photo so POD isn't lost.
  const slimEntry: QueuedPod = { ...entry, photoDataUrl: undefined };
  if (saveQueue([...existing, slimEntry])) {
    return { ...slimEntry, photoDroppedForQuota: true };
  }
  return null;
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [meta, b64] = dataUrl.split(",");
  const mime = meta.match(/:(.*?);/)?.[1] || "image/png";
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

function isPermanentHttpError(err: unknown): { permanent: boolean; status?: number; message: string } {
  const e = err as { status?: number; response?: { status?: number; data?: { message?: string } }; message?: string } | null;
  const status = e?.status ?? e?.response?.status;
  const message = e?.response?.data?.message || e?.message || "Server rejected POD";
  const permanent =
    status === 400 ||
    status === 403 ||
    status === 404 ||
    status === 409 ||
    status === 410 ||
    status === 413 ||
    status === 415 ||
    status === 422;
  return { permanent, status, message };
}

/**
 * The sync in progress, if any. Two triggers (the online listener and a manual retry) must not replay
 * the same proof twice, so a second call joins the first.
 */
let podSyncInFlight: Promise<number> | null = null;
/** Set when a caller joined a sync that was already running. */
let podFollowUpWanted = false;

/** Replay every queued POD. Returns how many synced successfully. */
export function syncPodQueue(): Promise<number> {
  if (podSyncInFlight) {
    // A caller that joins mid-sync may be reporting a proof the running sync never read. It gets one
    // follow-up pass for those. The proofs the running sync already attempted are not retried by it.
    podFollowUpWanted = true;
    return podSyncInFlight;
  }
  podSyncInFlight = runPodSyncLoop().finally(() => {
    podSyncInFlight = null;
  });
  return podSyncInFlight;
}

async function runPodSyncLoop(): Promise<number> {
  const attempted = new Set<string>();
  let total = 0;
  do {
    podFollowUpWanted = false;
    total += await runPodSync(attempted);
  } while (podFollowUpWanted);
  return total;
}

async function runPodSync(attempted: Set<string>): Promise<number> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return 0;
  const queue = getPodQueue();
  if (queue.length === 0) return 0;

  // What each processed entry becomes: `null` = it left the queue, a value = it stays as that value.
  // The write back is by id against the queue as it is NOW. Writing back a list built from the
  // snapshot read above would erase a proof queued while this sync was waiting for the server.
  const outcome = new Map<string, QueuedPod | null>();
  let synced = 0;
  const refusedItems: QueuedPod[] = [];
  const newRefusals: RejectedPod[] = [];

  for (const item of queue) {
    // Attempted by an earlier pass of this sync. Left exactly as stored, so a transient failure waits
    // for the next trigger rather than being retried straight away.
    if (attempted.has(item.id)) continue;
    attempted.add(item.id);
    if (item.refusal) {
      // Already refused. Archive the record now if storage can take it; otherwise keep the proof once.
      const { refusal, ...evidence } = item;
      if (saveRejected([...getRejectedPods(), { ...evidence, status: refusal.status, error: refusal.error, rejectedAt: refusal.rejectedAt }])) {
        outcome.set(item.id, null);
      } else {
        outcome.set(item.id, item);
      }
      continue;
    }
    try {
      const formData = new FormData();
      // Signature travels as `signatureBase64` in the body (backend stores it as
      // podSignatureUrl). The delivery PHOTO travels as the `photo` file (backend
      // @UploadedFile('photo') → podImageUrl). This keeps the two proofs distinct.
      formData.append("signatureBase64", item.signatureDataUrl);
      if (item.photoDataUrl) {
        formData.append(
          "photo",
          new File([dataUrlToBlob(item.photoDataUrl)], `POD_PHOTO_${item.waybillNumber || item.waybillId}.jpg`, {
            type: "image/jpeg",
          }),
        );
      }
      if (item.recipient) formData.append("recipient", item.recipient);
      if (item.scannedCodes?.length) formData.append("scannedCodes", JSON.stringify(item.scannedCodes));
      // The time the proof was taken, not the time it is sent. The server refuses a proof taken before the current trip began.
      formData.append("capturedAt", item.capturedAt ?? item.queuedAt);
      if (item.shipmentId) formData.append("shipmentId", item.shipmentId);
      // Endpoint is /waybills/:id/deliver — NOT /complete (that route does not exist)
      await api.post(`/waybills/${item.waybillId}/deliver`, formData);
      synced++;
      outcome.set(item.id, null);
    } catch (err) {
      const { permanent, status, message } = isPermanentHttpError(err);
      if (permanent) {
        const rejectedAt = new Date().toISOString();
        const refused: QueuedPod = { ...item, refusal: { status, error: message, rejectedAt } };
        refusedItems.push(refused);
        newRefusals.push({ ...item, status, error: message, rejectedAt });
        outcome.set(item.id, refused);
      } else {
        outcome.set(item.id, item); // transient error — keep for next sync attempt
      }
    }
  }

  // A refusal leaves the queue only once its record is stored. The record is written first. If it
  // cannot be (storage full), the proof stays queued, marked as refused, and is not sent again. It
  // does not get a second full copy in the log, which is what could not be stored.
  if (newRefusals.length > 0 && saveRejected([...getRejectedPods(), ...newRefusals])) {
    for (const refused of refusedItems) outcome.set(refused.id, null);
  }

  const next: QueuedPod[] = [];
  for (const item of getPodQueue()) {
    // Not processed by this sync: added while it was waiting, so it stays exactly as stored.
    if (!outcome.has(item.id)) {
      next.push(item);
      continue;
    }
    const kept = outcome.get(item.id);
    if (kept) next.push(kept);
  }
  saveQueue(next);
  return synced;
}

/** Register a one-time listener that flushes the queue when connectivity returns. */
export function registerPodAutoSync(onSynced?: (count: number) => void) {
  const handler = async () => {
    const n = await syncPodQueue();
    if (n > 0 && onSynced) onSynced(n);
  };
  window.addEventListener("online", handler);
  // Also attempt immediately (covers app-load-while-online).
  void handler();
  return () => window.removeEventListener("online", handler);
}
