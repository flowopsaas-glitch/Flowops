// Chat outbox queue — safe offline messaging for the driver mobile portal.
//
// A message composed while offline is written locally first (optimistic),
// tagged with a client-generated UUID v4 idempotency key, and replayed to the
// server automatically when connectivity returns. Nothing is silently discarded.

const STORAGE_KEY = 'flowops-driver-chat-outbox';

export type QueuedMessage = {
  id: string;                  // client-generated UUID v4 idempotency key
  message: string;             // trimmed body
  createdAt: number;           // epoch ms — device time when composed
  seq: number;                 // monotonic enqueue sequence — deterministic FIFO ordering
  attempts: number;            // send attempt count
  state: 'PENDING' | 'SENT' | 'REJECTED';
  lastError?: string;
  rejection?: {
    status?: number | null;
    code?: string | null;
    message: string;
    at: number;
  };
  followUp?: boolean;
  followUpAt?: number;
  followUpBy?: string;
  resolvedAt?: number;
  journeyStageId?: string;
};

type OutboxListener = (queue: QueuedMessage[]) => void;

function loadAll(): QueuedMessage[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueuedMessage[]) : [];
  } catch {
    return [];
  }
}

function saveAll(items: QueuedMessage[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    /* storage unavailable — keep in-memory only */
  }
}

let queue: QueuedMessage[] = loadAll();
let seq = queue.reduce((max, row) => Math.max(max, row.seq ?? 0), queue.length);
const listeners = new Set<OutboxListener>();

function notify(): void {
  const snap = [...queue];
  listeners.forEach((fn) => fn(snap));
}

function persist(): void {
  saveAll(queue);
  notify();
}

export function queueMessage(
  message: string,
  clientMessageId: string,
  opts?: { journeyStageId?: string },
): QueuedMessage {
  const row: QueuedMessage = {
    id: clientMessageId,
    message: message.trim(),
    createdAt: Date.now(),
    seq: ++seq,
    attempts: 0,
    state: 'PENDING',
    journeyStageId: opts?.journeyStageId?.trim() || undefined,
  };
  queue = [...queue, row];
  persist();
  return row;
}

export function getQueued(): QueuedMessage[] {
  return [...queue].sort((a, b) => b.seq - a.seq);
}

export function getPending(): QueuedMessage[] {
  return [...queue]
    .filter((m) => m.state === 'PENDING')
    .sort((a, b) => a.seq - b.seq);
}

export function getRejected(): QueuedMessage[] {
  return [...queue]
    .filter((m) => m.state === 'REJECTED')
    .sort((a, b) => b.seq - a.seq);
}

export function pendingCount(): number {
  return queue.filter((m) => m.state === 'PENDING').length;
}

export function markSent(id: string): QueuedMessage | undefined {
  const row = queue.find((m) => m.id === id);
  if (!row || row.state !== 'PENDING') return undefined;
  row.state = 'SENT';
  persist();
  return row;
}

export function markRejected(
  id: string,
  rejection: { status?: number | null; code?: string | null; message: string },
): QueuedMessage | undefined {
  const row = queue.find((m) => m.id === id);
  if (!row || row.state !== 'PENDING') return undefined;
  row.state = 'REJECTED';
  row.attempts += 1;
  row.lastError = rejection.message;
  row.rejection = {
    status: rejection.status ?? null,
    code: rejection.code ?? null,
    message: rejection.message,
    at: Date.now(),
  };
  persist();
  return row;
}

export function markAttempted(id: string, error?: string): QueuedMessage | undefined {
  const row = queue.find((m) => m.id === id);
  if (!row || row.state !== 'PENDING') return undefined;
  row.attempts += 1;
  row.lastError = error;
  persist();
  return row;
}

export function removeMessage(id: string): boolean {
  const before = queue.length;
  queue = queue.filter((m) => m.id !== id);
  if (queue.length === before) return false;
  persist();
  return true;
}

export function clearCompleted(): number {
  const before = queue.length;
  queue = queue.filter((m) => m.state !== 'SENT' && m.state !== 'REJECTED');
  if (queue.length === before) return 0;
  persist();
  return before - queue.length;
}

export function requestFollowUp(
  id: string,
  by: string,
): { followUp: boolean; followUpAt: number } | undefined {
  const row = queue.find((m) => m.id === id);
  if (!row) return undefined;
  row.followUp = true;
  row.followUpAt = Date.now();
  row.followUpBy = by;
  row.resolvedAt = undefined;
  persist();
  return { followUp: true, followUpAt: row.followUpAt };
}

export function resolveFollowUp(id: string): { resolvedAt: number } | undefined {
  const row = queue.find((m) => m.id === id);
  if (!row) return undefined;
  row.resolvedAt = Date.now();
  persist();
  return { resolvedAt: row.resolvedAt };
}

export function setJourneyStage(
  id: string,
  journeyStageId: string | null,
): QueuedMessage | undefined {
  const row = queue.find((m) => m.id === id);
  if (!row) return undefined;
  row.journeyStageId = journeyStageId ?? undefined;
  persist();
  return row;
}

export function onChange(fn: OutboxListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function flush(
  send: (message: string, clientMessageId: string, journeyStageId?: string) => Promise<unknown>,
): Promise<{ sent: number; rejected: number; stillPending: number }> {
  const pending = getPending();
  let sent = 0;
  let rejected = 0;

  for (const item of pending) {
    const current = queue.find((x) => x.id === item.id);
    if (!current || current.state !== 'PENDING') continue;

    try {
      await send(current.message, current.id, current.journeyStageId);
      markSent(current.id);
      sent += 1;
    } catch (err: unknown) {
      const e = err as { status?: number; response?: { status?: number }; code?: string; message?: string };
      const status = e?.status ?? e?.response?.status;
      const code = e?.code ?? null;
      const message = e?.message ?? 'Send failed';
      const permanent = status === 400 || status === 404 || status === 409 || status === 422;

      if (permanent) {
        markRejected(current.id, { status, code, message });
        rejected += 1;
        continue;
      }

      markAttempted(current.id, message);
      break;
    }
  }

  return {
    sent,
    rejected,
    stillPending: pendingCount(),
  };
}

function syncFromStorage(): void {
  queue = loadAll();
  seq = queue.reduce((max, item) => Math.max(max, item.seq || 0), 0);
  notify();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key === null || e.key === STORAGE_KEY) {
      syncFromStorage();
    }
  });
}

export function clearAll(): void {
  queue = [];
  seq = 0;
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  notify();
}

export function __resetForTest(): void {
  clearAll();
}
