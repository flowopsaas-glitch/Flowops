import type { CreateAfcftaCompliancePayload, LogPowerOutagePayload } from "../api/afcfta";

/**
 * Outage-resilient offline action staging queue for AfCFTA compliance filings
 * and grid outage logs. Scoped by tenant companyId, synchronised across browser
 * tabs via the `storage` event, and wiped on logout by `session.clearSession()`.
 */

export type QueuedResilienceItem =
  | {
      id: string;
      companyId: string;
      kind: "COMPLIANCE";
      payload: CreateAfcftaCompliancePayload;
      queuedAt: string;
      attempts: number;
      lastError?: string;
    }
  | {
      id: string;
      companyId: string;
      kind: "OUTAGE";
      payload: LogPowerOutagePayload;
      queuedAt: string;
      attempts: number;
      lastError?: string;
    };

const STORAGE_KEY = "flowops.afcfta.resilienceQueue.v1";

type Listener = () => void;

const EMPTY_ITEMS: QueuedResilienceItem[] = [];
const listeners = new Set<Listener>();
let items: QueuedResilienceItem[] = loadFromStorage();
let scopedCache = new Map<string, QueuedResilienceItem[]>();
let storageListenerBound = false;

function loadFromStorage(): QueuedResilienceItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueuedResilienceItem[]) : [];
  } catch {
    return [];
  }
}

function saveToStorage(next: QueuedResilienceItem[]): void {
  items = next;
  scopedCache = new Map();
  if (typeof window !== "undefined") {
    try {
      if (next.length === 0) {
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      }
    } catch {
      /* ignore quota / private mode errors */
    }
  }
  for (const listener of listeners) listener();
}

function bindStorageListener(): void {
  if (storageListenerBound || typeof window === "undefined") return;
  storageListenerBound = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    items = loadFromStorage();
    scopedCache = new Map();
    for (const listener of listeners) listener();
  });
}

bindStorageListener();

export function subscribeResilienceQueue(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getQueuedResilienceItems(companyId?: string | number | null): QueuedResilienceItem[] {
  if (!companyId) return EMPTY_ITEMS;
  const cid = String(companyId);
  const cached = scopedCache.get(cid);
  if (cached) return cached;
  const filtered = items.filter((item) => item.companyId === cid);
  scopedCache.set(cid, filtered);
  return filtered;
}

export function enqueueComplianceOffline(
  companyId: string | number,
  payload: CreateAfcftaCompliancePayload,
  lastError?: string,
): QueuedResilienceItem {
  const entry: QueuedResilienceItem = {
    id:
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `afc-q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    companyId: String(companyId),
    kind: "COMPLIANCE",
    payload,
    queuedAt: new Date().toISOString(),
    attempts: 1,
    lastError,
  };
  saveToStorage([...items, entry]);
  return entry;
}

export function enqueueOutageOffline(
  companyId: string | number,
  payload: LogPowerOutagePayload,
  lastError?: string,
): QueuedResilienceItem {
  const entry: QueuedResilienceItem = {
    id:
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `pwr-q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    companyId: String(companyId),
    kind: "OUTAGE",
    payload,
    queuedAt: new Date().toISOString(),
    attempts: 1,
    lastError,
  };
  saveToStorage([...items, entry]);
  return entry;
}

export function removeQueuedResilienceItem(id: string): void {
  saveToStorage(items.filter((item) => item.id !== id));
}

export function markQueuedResilienceAttemptFailed(id: string, lastError: string): void {
  saveToStorage(
    items.map((item) =>
      item.id === id ? { ...item, attempts: item.attempts + 1, lastError } : item,
    ),
  );
}

export function clearAll(): void {
  saveToStorage([]);
}

export function __resetForTest(): void {
  clearAll();
  listeners.clear();
}
