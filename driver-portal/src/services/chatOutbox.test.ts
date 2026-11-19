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

describe('driver chatOutbox — offline queue lifecycle', () => {
  it('persists queued messages across reloads in localStorage', () => {
    const row = queueMessage('Waiting at Kazungula ferry', 'k1', { journeyStageId: 'border-ferry' });
    expect(row.state).toBe('PENDING');
    expect(pendingCount()).toBe(1);
    const stored = JSON.parse(localStorage.getItem('flowops-driver-chat-outbox') || '[]');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: 'k1', journeyStageId: 'border-ferry' });
  });

  it('replays pending messages FIFO with journeyStageId and separates permanent 4xx rejections', async () => {
    queueMessage('First message', 'k1', { journeyStageId: 'gate-1' });
    queueMessage('Conflicting key', 'k2');
    queueMessage('Third message', 'k3');

    const sent: string[] = [];
    const send = vi.fn(async (msg: string, key: string, stage?: string) => {
      if (key === 'k2') {
        const err = new Error('Duplicate key mismatch') as Error & { status?: number };
        err.status = 409;
        throw err;
      }
      sent.push(`${msg}:${stage ?? ''}`);
    });

    const res = await flush(send);
    expect(res).toEqual({ sent: 2, rejected: 1, stillPending: 0 });
    expect(sent).toEqual(['First message:gate-1', 'Third message:']);
    expect(getRejected()).toHaveLength(1);
    expect(getRejected()[0].rejection?.message).toBe('Duplicate key mismatch');
  });

  it('keeps transient failures PENDING and pauses remaining queue', async () => {
    queueMessage('One', 'k1');
    queueMessage('Two', 'k2');

    const send = vi.fn(async () => {
      throw new Error('Network unreachable');
    });

    const res = await flush(send);
    expect(res).toEqual({ sent: 0, rejected: 0, stillPending: 2 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(getPending()[0].attempts).toBe(1);
  });

  it('tracks follow-up requests, resolutions, and queue cleanup', () => {
    const updates: number[] = [];
    const unsub = onChange((q) => updates.push(q.length));

    queueMessage('Need clearance agent contact', 'k1');
    requestFollowUp('k1', 'driver');
    resolveFollowUp('k1');
    setJourneyStage('k1', 'customs-clear');
    markAttempted('k1', 'retry');
    markSent('k1');

    queueMessage('Bad payload', 'k2');
    markRejected('k2', { status: 400, message: 'Message too long' });
    queueMessage('Keep pending', 'k3');

    expect(clearCompleted()).toBe(2);
    expect(getQueued().map((x) => x.id)).toEqual(['k3']);
    expect(removeMessage('k3')).toBe(true);
    expect(updates.length).toBeGreaterThan(2);
    unsub();
  });

  it('synchronizes across tabs via storage events and clears cleanly on logout', () => {
    const snapshots: number[] = [];
    const unsub = onChange((q) => snapshots.push(q.length));

    localStorage.setItem(
      'flowops-driver-chat-outbox',
      JSON.stringify([
        {
          id: 'tab2-msg',
          message: 'Border grid down',
          createdAt: Date.now(),
          seq: 11,
          attempts: 0,
          state: 'PENDING',
        },
      ]),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'flowops-driver-chat-outbox' }));

    expect(getPending().map((x) => x.id)).toEqual(['tab2-msg']);
    expect(snapshots[snapshots.length - 1]).toBe(1);

    clearAll();
    expect(getPending()).toHaveLength(0);
    expect(localStorage.getItem('flowops-driver-chat-outbox')).toBeNull();
    unsub();
  });
});
