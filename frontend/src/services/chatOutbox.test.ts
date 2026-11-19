import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import {
  queueMessage,
  getQueued,
  getPending,
  getRejected,
  pendingCount,
  markSent,
  markRejected,
  markAttempted,
  removeMessage,
  clearCompleted,
  requestFollowUp,
  resolveFollowUp,
  setJourneyStage,
  onChange,
  flush,
  clearAll,
  __resetForTest,
} from './chatOutbox';

beforeEach(() => {
  __resetForTest();
});
afterEach(() => {
  __resetForTest();
});

function failingSend(overrides?: { status?: number; code?: string | null; message?: string }) {
  return vi.fn(async (_message: string, _key: string, _stage?: string) => {
    const status = overrides?.status ?? 0;
    const err = new Error(overrides?.message ?? 'boom') as Error & { status?: number; code?: string };
    if (status) err.status = status;
    if (overrides?.code) err.code = overrides.code;
    throw err;
  });
}

describe('dispatch chatOutbox — offline queue lifecycle', () => {
  it('queues trimmed messages as PENDING with device time and idempotency key', () => {
    const row = queueMessage('driver-1', '  Delay at border  ', 'key-1', { journeyStageId: 'border-1' });
    expect(row.id).toBe('key-1');
    expect(row.driverId).toBe('driver-1');
    expect(row.message).toBe('Delay at border');
    expect(row.journeyStageId).toBe('border-1');
    expect(row.state).toBe('PENDING');
    expect(pendingCount('driver-1')).toBe(1);
    expect(getPending('driver-1')).toHaveLength(1);
    expect(getRejected('driver-1')).toHaveLength(0);
  });

  it('isolates queues per driver and flushes in FIFO order passing journeyStageId', async () => {
    queueMessage('driver-1', 'First', 'k1', { journeyStageId: 'stage-a' });
    queueMessage('driver-2', 'Other driver', 'k-other');
    queueMessage('driver-1', 'Second', 'k2');

    const sentOrder: Array<[string, string, string | undefined]> = [];
    const send = vi.fn(async (msg: string, key: string, stage?: string) => {
      sentOrder.push([msg, key, stage]);
    });

    const res = await flush('driver-1', send);
    expect(res).toEqual({ sent: 2, rejected: 0, stillPending: 0 });
    expect(sentOrder).toEqual([
      ['First', 'k1', 'stage-a'],
      ['Second', 'k2', undefined],
    ]);
    expect(pendingCount('driver-1')).toBe(0);
    expect(pendingCount('driver-2')).toBe(1);
  });

  it('marks permanent 4xx refusals REJECTED without blocking subsequent queued messages', async () => {
    queueMessage('driver-1', 'Bad key', 'k1');
    queueMessage('driver-1', 'Valid follow-up', 'k2');

    const send = vi.fn(async (_msg: string, key: string) => {
      if (key === 'k1') {
        const err = new Error('clientMessageId conflict') as Error & { status?: number; code?: string };
        err.status = 409;
        err.code = 'CONFLICT';
        throw err;
      }
      return { id: 'server-m2' };
    });

    const res = await flush('driver-1', send);
    expect(res).toEqual({ sent: 1, rejected: 1, stillPending: 0 });
    const rejected = getRejected('driver-1');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].rejection).toMatchObject({
      status: 409,
      code: 'CONFLICT',
      message: 'clientMessageId conflict',
    });
  });

  it('pauses FIFO drain on transient network/5xx errors so message ordering holds', async () => {
    queueMessage('driver-1', 'First', 'k1');
    queueMessage('driver-1', 'Second', 'k2');

    const send = failingSend({ status: 503, message: 'Service Unavailable' });
    const res = await flush('driver-1', send);

    expect(res).toEqual({ sent: 0, rejected: 0, stillPending: 2 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(getPending('driver-1')[0]).toMatchObject({ id: 'k1', attempts: 1, lastError: 'Service Unavailable' });
  });

  it('supports follow-up lifecycle, stage updates, listener notifications, and cleanup', () => {
    const events: number[] = [];
    const unsub = onChange((q) => events.push(q.length));

    queueMessage('driver-1', 'Check seal', 'k1');
    const fu = requestFollowUp('k1', 'dispatch@flowops');
    expect(fu?.followUp).toBe(true);
    expect(resolveFollowUp('k1')?.resolvedAt).toBeTypeOf('number');
    expect(setJourneyStage('k1', 'gate-exit')?.journeyStageId).toBe('gate-exit');

    expect(markAttempted('k1', 'timeout')?.attempts).toBe(1);
    expect(markSent('k1')?.state).toBe('SENT');
    queueMessage('driver-1', 'Rejected item', 'k2');
    expect(markRejected('k2', { status: 400, message: 'Bad message' })?.state).toBe('REJECTED');
    queueMessage('driver-1', 'Still pending', 'k3');

    expect(clearCompleted('driver-1')).toBe(2);
    expect(getQueued('driver-1').map((m) => m.id)).toEqual(['k3']);
    expect(removeMessage('k3')).toBe(true);
    expect(events.length).toBeGreaterThan(2);
    unsub();
  });

  it('synchronizes across tabs via storage events and clears cleanly on logout', () => {
    const snapshots: number[] = [];
    const unsub = onChange((q) => snapshots.push(q.length));

    const externalPayload = [
      {
        id: 'other-tab-1',
        driverId: 'driver-1',
        message: 'Queued in tab 2',
        createdAt: Date.now(),
        seq: 42,
        attempts: 0,
        state: 'PENDING',
      },
    ];
    localStorage.setItem('flowops-chat-outbox', JSON.stringify(externalPayload));
    window.dispatchEvent(new StorageEvent('storage', { key: 'flowops-chat-outbox' }));

    expect(getPending('driver-1').map((m) => m.id)).toEqual(['other-tab-1']);
    expect(snapshots[snapshots.length - 1]).toBe(1);

    clearAll();
    expect(getPending('driver-1')).toHaveLength(0);
    expect(localStorage.getItem('flowops-chat-outbox')).toBeNull();
    unsub();
  });
});
