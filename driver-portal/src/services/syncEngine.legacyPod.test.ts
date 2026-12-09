import { beforeEach, describe, expect, it, vi } from 'vitest';

// A legacy proof of delivery is one queued before proofs named their trip. It has no shipmentId.
// It must be HELD with its evidence intact: never sent (the server refuses it forever with 400,
// and sending it to the current holder would attach it to the wrong trip), never deleted, and
// never allowed to block the rest of the queue.

const apiMocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('./api', () => ({ default: { post: apiMocks.post } }));

import {
  getNeedsTripMutations, getPendingMutations, getRejectedMutations, queueMutation, removeMutation,
} from './offlineDB';
import { flushOutbox } from './syncEngine';

const LEGACY_BODY = {
  waybillId: 'wb-legacy',
  recipientName: 'Thandi Mokoena',
  notes: 'Left with the gate guard',
  signatureUrl: 'data:image/png;base64,c2ln',
};

const DRIVER_1 = { id: 'drv-1', name: 'Thabo M.' };
const DRIVER_2 = { id: 'drv-2', name: 'Sipho N.' };

/** Signs a driver in on this device, as login does: the queued rows record who captured them. */
function signIn(driver: { id: string; name: string }) {
  localStorage.setItem('flowops.driver', JSON.stringify(driver));
}

async function clearOutbox() {
  for (const m of [
    ...await getPendingMutations(), ...await getRejectedMutations(),
    ...await getNeedsTripMutations(DRIVER_1.id), ...await getNeedsTripMutations(DRIVER_2.id),
  ]) {
    await removeMutation(m.id);
  }
}

describe('syncEngine — a legacy proof with no trip is held, not refused', () => {
  beforeEach(async () => {
    localStorage.clear();
    signIn(DRIVER_1);
    apiMocks.post.mockReset();
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    await clearOutbox();
  });

  it('never sends a POD without shipmentId, and keeps its evidence', async () => {
    const id = await queueMutation('pod', '/driver-portal/pod', { ...LEGACY_BODY });

    await flushOutbox();

    expect(apiMocks.post).not.toHaveBeenCalled();
    const [held] = await getNeedsTripMutations('drv-1');
    expect(held.id).toBe(id);
    expect(held.body).toEqual(LEGACY_BODY); // signature, recipient and notes are untouched
    expect(held.state).toBe('NEEDS_TRIP');
  });

  it('a held proof is neither pending (badge) nor refused (rejected banner): it is visible on its own list', async () => {
    await queueMutation('pod', '/driver-portal/pod', { ...LEGACY_BODY });

    await flushOutbox();

    expect(await getPendingMutations()).toHaveLength(0);
    expect(await getRejectedMutations()).toHaveLength(0);
    expect(await getNeedsTripMutations('drv-1')).toHaveLength(1);
  });

  it('a held proof does not stop the rest of the queue from draining', async () => {
    await queueMutation('pod', '/driver-portal/pod', { ...LEGACY_BODY });
    await queueMutation('collect', '/driver-portal/collect/c1', { parcelCount: 1 });
    apiMocks.post.mockResolvedValueOnce({ ok: true });

    await flushOutbox();

    expect(apiMocks.post).toHaveBeenCalledTimes(1);
    expect(apiMocks.post.mock.calls[0][0]).toBe('/driver-portal/collect/c1');
    expect(await getPendingMutations()).toHaveLength(0);
    expect(await getNeedsTripMutations('drv-1')).toHaveLength(1);
  });

  it('a proof that names its trip is still sent, with the idempotency key, and removed on success', async () => {
    const id = await queueMutation('pod', '/driver-portal/pod', { ...LEGACY_BODY, shipmentId: 'shp-1' });
    apiMocks.post.mockResolvedValueOnce({ ok: true });

    await flushOutbox();

    expect(apiMocks.post).toHaveBeenCalledWith(
      '/driver-portal/pod',
      expect.objectContaining({ shipmentId: 'shp-1' }),
      { headers: { 'X-Idempotency-Key': id } },
    );
    expect(await getNeedsTripMutations('drv-1')).toHaveLength(0);
    expect(await getPendingMutations()).toHaveLength(0);
  });

  it('a held proof is listed only to the driver who captured it; another driver on the same device does not see it, and it is kept', async () => {
    await queueMutation('pod', '/driver-portal/pod', { ...LEGACY_BODY });
    await flushOutbox();

    signIn(DRIVER_2);
    expect(await getNeedsTripMutations(DRIVER_2.id)).toHaveLength(0);

    // The other driver's view did not delete it: its owner still has it to reconcile.
    signIn(DRIVER_1);
    expect(await getNeedsTripMutations(DRIVER_1.id)).toHaveLength(1);
  });

  it('a held proof with no driver recorded is listed to nobody, and no driver signed in lists nothing', async () => {
    localStorage.clear();
    const id = await queueMutation('pod', '/driver-portal/pod', { ...LEGACY_BODY });
    await flushOutbox();

    signIn(DRIVER_1);
    expect(await getNeedsTripMutations(DRIVER_1.id)).toHaveLength(0);
    expect(await getNeedsTripMutations(undefined)).toHaveLength(0);
    await removeMutation(id);
  });
});
