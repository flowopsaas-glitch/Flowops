import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Mock the API client the queue replays through.
vi.mock('../api/client', () => ({
  api: { post: vi.fn() },
}));

import { api } from '../api/client';
import { getPodQueue, getRejectedPods, queuePod, syncPodQueue } from './offlinePod';

const post = api.post as unknown as ReturnType<typeof vi.fn>;

// A tiny 1x1 transparent PNG data URL (valid base64 for atob()).
const PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { value, configurable: true });
}

describe('offlinePod queue', () => {
  beforeEach(() => {
    localStorage.clear();
    post.mockReset();
    setOnline(true);
  });

  afterEach(() => {
    setOnline(true);
  });

  it('starts empty', () => {
    expect(getPodQueue()).toEqual([]);
  });

  it('queuePod persists an entry with a generated id and timestamp', () => {
    const entry = queuePod({
      waybillId: 'wb1',
      waybillNumber: 'FO-001',
      recipient: 'Alice',
      signatureDataUrl: PNG_DATA_URL,
    });
    expect(entry.id).toMatch(/^pod_/);
    expect(entry.queuedAt).toBeTruthy();

    const queue = getPodQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0].waybillId).toBe('wb1');
    expect(queue[0].waybillNumber).toBe('FO-001');
  });

  it('returns a tolerant empty array if storage holds invalid JSON', () => {
    localStorage.setItem('flowops_pod_queue', '{not valid json');
    expect(getPodQueue()).toEqual([]);
  });

  it('does not attempt to sync while offline', async () => {
    queuePod({ waybillId: 'wb1', waybillNumber: 'FO-001', signatureDataUrl: PNG_DATA_URL });
    setOnline(false);
    const synced = await syncPodQueue();
    expect(synced).toBe(0);
    expect(post).not.toHaveBeenCalled();
    // item stays queued for the next attempt
    expect(getPodQueue()).toHaveLength(1);
  });

  it('replays queued PODs and clears them on success', async () => {
    post.mockResolvedValue({ data: { ok: true } });
    queuePod({ waybillId: 'wb1', waybillNumber: 'FO-001', signatureDataUrl: PNG_DATA_URL });
    queuePod({ waybillId: 'wb2', waybillNumber: 'FO-002', signatureDataUrl: PNG_DATA_URL });

    const synced = await syncPodQueue();

    expect(synced).toBe(2);
    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledWith('/waybills/wb1/deliver', expect.any(FormData));
    expect(getPodQueue()).toHaveLength(0);
  });

  it('keeps failed items queued and counts only the successes', async () => {
    post
      .mockResolvedValueOnce({ data: { ok: true } }) // wb1 succeeds
      .mockRejectedValueOnce(new Error('network')); // wb2 fails
    queuePod({ waybillId: 'wb1', waybillNumber: 'FO-001', signatureDataUrl: PNG_DATA_URL });
    queuePod({ waybillId: 'wb2', waybillNumber: 'FO-002', signatureDataUrl: PNG_DATA_URL });

    const synced = await syncPodQueue();

    expect(synced).toBe(1);
    const remaining = getPodQueue();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].waybillId).toBe('wb2');
  });

  it('returns 0 when there is nothing queued', async () => {
    const synced = await syncPodQueue();
    expect(synced).toBe(0);
    expect(post).not.toHaveBeenCalled();
  });

  it('separates signatureBase64, photo File, and scannedCodes in FormData', async () => {
    post.mockResolvedValueOnce({ data: { ok: true } });
    queuePod({
      waybillId: 'wb3',
      waybillNumber: 'FO-003',
      recipient: 'Bob',
      signatureDataUrl: PNG_DATA_URL,
      photoDataUrl: PNG_DATA_URL,
      scannedCodes: ['PKG-1', 'PKG-2'],
    });

    const synced = await syncPodQueue();
    expect(synced).toBe(1);
    const fd = post.mock.calls[0][1] as FormData;
    expect(fd.get('signatureBase64')).toBe(PNG_DATA_URL);
    expect(fd.get('photo')).toBeInstanceOf(File);
    expect(fd.get('recipient')).toBe('Bob');
    expect(fd.get('scannedCodes')).toBe('["PKG-1","PKG-2"]');
  });

  it('moves permanent 4xx errors to rejected log instead of blocking the queue forever', async () => {
    post
      .mockRejectedValueOnce({ response: { status: 422, data: { message: 'Already delivered' } } })
      .mockResolvedValueOnce({ data: { ok: true } });
    queuePod({ waybillId: 'wb-dup', waybillNumber: 'FO-DUP', signatureDataUrl: PNG_DATA_URL });
    queuePod({ waybillId: 'wb-ok', waybillNumber: 'FO-OK', signatureDataUrl: PNG_DATA_URL });

    const synced = await syncPodQueue();
    expect(synced).toBe(1);
    expect(getPodQueue()).toHaveLength(0);
    const rejected = getRejectedPods();
    expect(rejected).toHaveLength(1);
    expect(rejected[0].waybillId).toBe('wb-dup');
    expect(rejected[0].status).toBe(422);
    expect(rejected[0].error).toBe('Already delivered');
  });

  it('sends the time the proof was captured, not the time it is replayed', async () => {
    post.mockResolvedValueOnce({ data: { ok: true } });
    queuePod({
      waybillId: 'wb-cap',
      waybillNumber: 'FO-CAP',
      recipient: 'Carol',
      signatureDataUrl: PNG_DATA_URL,
      capturedAt: '2026-11-08T08:00:00.000Z',
    });

    await syncPodQueue();

    const fd = post.mock.calls[0][1] as FormData;
    expect(fd.get('capturedAt')).toBe('2026-11-08T08:00:00.000Z');
  });

  it('falls back to the queue time for an entry queued before capturedAt existed', async () => {
    post.mockResolvedValueOnce({ data: { ok: true } });
    localStorage.setItem(
      'flowops_pod_queue',
      JSON.stringify([
        {
          id: 'pod_old',
          waybillId: 'wb-old',
          waybillNumber: 'FO-OLD',
          recipient: 'Dan',
          signatureDataUrl: PNG_DATA_URL,
          queuedAt: '2026-11-07T17:30:00.000Z',
        },
      ]),
    );

    await syncPodQueue();

    const fd = post.mock.calls[0][1] as FormData;
    expect(fd.get('capturedAt')).toBe('2026-11-07T17:30:00.000Z');
  });

  it('sends the trip the proof was captured on, when the entry has one', async () => {
    post.mockResolvedValueOnce({ data: { ok: true } });
    queuePod({
      waybillId: 'wb-trip',
      waybillNumber: 'FO-TRIP',
      recipient: 'Erin',
      signatureDataUrl: PNG_DATA_URL,
      capturedAt: '2026-11-08T08:00:00.000Z',
      shipmentId: 'shp-42',
    });

    await syncPodQueue();

    const fd = post.mock.calls[0][1] as FormData;
    expect(fd.get('shipmentId')).toBe('shp-42');
  });

  it('keeps every refusal on record, not only the newest 20', async () => {
    post.mockRejectedValue({ response: { status: 422, data: { message: 'Already delivered' } } });
    for (let i = 0; i < 25; i++) {
      queuePod({ waybillId: `wb-${i}`, waybillNumber: `FO-${i}`, signatureDataUrl: PNG_DATA_URL });
    }

    await syncPodQueue();

    expect(getPodQueue()).toHaveLength(0);
    expect(getRejectedPods().map((r) => r.waybillId)).toEqual(Array.from({ length: 25 }, (_, i) => `wb-${i}`));
  });

  it('returns null, and stores nothing, when the device cannot take the proof even without its photo', () => {
    const realSetItem = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === 'flowops_pod_queue') throw new DOMException('quota', 'QuotaExceededError');
      realSetItem(key, value);
    });

    try {
      const saved = queuePod({ waybillId: 'wb-full', waybillNumber: 'FO-F', signatureDataUrl: PNG_DATA_URL, photoDataUrl: PNG_DATA_URL });
      expect(saved).toBeNull();
    } finally {
      setItem.mockRestore();
    }
    expect(getPodQueue()).toHaveLength(0);
  });

  it('keeps a refused proof queued when its refusal record cannot be stored, instead of dropping it', async () => {
    post.mockRejectedValueOnce({ response: { status: 422, data: { message: 'Already delivered' } } });
    queuePod({ waybillId: 'wb-refused', waybillNumber: 'FO-R', signatureDataUrl: PNG_DATA_URL });
    const realSetItem = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === 'flowops_pod_rejected') throw new DOMException('quota', 'QuotaExceededError');
      realSetItem(key, value);
    });

    try {
      await syncPodQueue();
    } finally {
      setItem.mockRestore();
    }

    expect(getRejectedPods()).toHaveLength(0);
    expect(getPodQueue().map((q) => q.waybillId)).toEqual(['wb-refused']);
  });

  it('keeps a refused proof once, marked, and does not send it again when its record cannot be stored', async () => {
    post.mockRejectedValueOnce({ response: { status: 409, data: { message: 'Reassigned' } } });
    queuePod({ waybillId: 'wb-marked', waybillNumber: 'FO-M', signatureDataUrl: PNG_DATA_URL });
    const realSetItem = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === 'flowops_pod_rejected') throw new DOMException('quota', 'QuotaExceededError');
      realSetItem(key, value);
    });

    try {
      await syncPodQueue();
      // A later sync still cannot store the record: the proof is not sent again and is not copied.
      await syncPodQueue();
    } finally {
      setItem.mockRestore();
    }

    expect(post).toHaveBeenCalledTimes(1);
    const queued = getPodQueue();
    expect(queued).toHaveLength(1);
    expect(queued[0].refusal).toMatchObject({ status: 409, error: 'Reassigned' });
    expect(queued[0].signatureDataUrl).toBe(PNG_DATA_URL);
  });

  it('moves a marked refusal to the log on a later sync, once storage can take it', async () => {
    post.mockRejectedValueOnce({ response: { status: 409, data: { message: 'Reassigned' } } });
    queuePod({ waybillId: 'wb-later', waybillNumber: 'FO-L', signatureDataUrl: PNG_DATA_URL });
    const realSetItem = localStorage.setItem.bind(localStorage);
    let full = true;
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((key: string, value: string) => {
      if (key === 'flowops_pod_rejected' && full) throw new DOMException('quota', 'QuotaExceededError');
      realSetItem(key, value);
    });

    try {
      await syncPodQueue();
      full = false;
      await syncPodQueue();
    } finally {
      setItem.mockRestore();
    }

    expect(post).toHaveBeenCalledTimes(1);
    expect(getPodQueue()).toHaveLength(0);
    const rejected = getRejectedPods();
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ waybillId: 'wb-later', status: 409, error: 'Reassigned' });
    expect(rejected[0]).not.toHaveProperty('refusal');
  });
});

// REVIEW (339128c3, 94e4652f): a sync that is waiting for the server must not erase a proof that was
// queued meanwhile. A sync that overlaps another must not send the same proof twice.
describe('offlinePod sync writes back only what it processed', () => {
  const pod = (waybillId: string) => ({
    waybillId,
    waybillNumber: `FO-${waybillId}`,
    recipient: 'Alice',
    signatureDataUrl: PNG_DATA_URL,
  });
  const holdNextPost = () => {
    let release!: () => void;
    post.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    return () => release();
  };

  beforeEach(() => {
    localStorage.clear();
    post.mockReset();
    setOnline(true);
  });

  it('keeps a proof queued while a sync is waiting for the server', async () => {
    queuePod(pod('wb-A'));
    const release = holdNextPost();
    const sync = syncPodQueue();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));

    const late = queuePod(pod('wb-B'));
    release();
    await sync;

    expect(getPodQueue().map((p) => p.id)).toEqual([late!.id]);
  });

  it('keeps a refusal recorded while a sync is waiting, with its refusal mark', async () => {
    queuePod(pod('wb-A'));
    const release = holdNextPost();
    const sync = syncPodQueue();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));

    // The direct submission was refused (409) while the sync waited, and kept its proof.
    const refused = queuePod(pod('wb-B'), { status: 409, error: 'trip moved', rejectedAt: new Date().toISOString() });
    release();
    await sync;

    const kept = getPodQueue();
    expect(kept.map((p) => p.id)).toEqual([refused!.id]);
    expect(kept[0].refusal?.status).toBe(409);
  });

  it('two overlapping syncs send each proof once', async () => {
    queuePod(pod('wb-A'));
    const release = holdNextPost();
    const first = syncPodQueue();
    const second = syncPodQueue();
    release();
    await Promise.all([first, second]);

    expect(post).toHaveBeenCalledTimes(1);
    expect(getPodQueue()).toEqual([]);
  });

  it('sends a proof queued while a sync is running, without waiting for the next online event', async () => {
    queuePod(pod('wb-A'));
    const release = holdNextPost();
    const first = syncPodQueue();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));

    // Queued after the running sync read the queue, then reported by a second caller that joins it.
    queuePod(pod('wb-B'));
    const joined = syncPodQueue();
    release();
    await Promise.all([first, joined]);

    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls.map((c) => c[0])).toEqual(['/waybills/wb-A/deliver', '/waybills/wb-B/deliver']);
    expect(getPodQueue()).toEqual([]);
  });

  it('does not retry at once a proof whose send failed transiently in the running sync', async () => {
    queuePod(pod('wb-A'));
    let fail!: () => void;
    post.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      fail = () => reject(Object.assign(new Error('Service unavailable'), { status: 503 }));
    }));
    const first = syncPodQueue();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(1));

    queuePod(pod('wb-B'));
    const joined = syncPodQueue();
    fail();
    await Promise.all([first, joined]);

    // wb-B is sent by the follow-up; wb-A is not sent again until the next trigger.
    expect(post.mock.calls.map((c) => c[0])).toEqual(['/waybills/wb-A/deliver', '/waybills/wb-B/deliver']);
    expect(getPodQueue().map((p) => p.waybillId)).toEqual(['wb-A']);
  });
});
