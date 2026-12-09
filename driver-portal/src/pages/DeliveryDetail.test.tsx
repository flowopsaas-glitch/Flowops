import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

// jsdom has no canvas and no camera; both are incidental to what is under test.
vi.mock('react-signature-canvas', async () => {
  const React = await import('react');
  return {
    // Must be a function component with an imperative handle, not a class:
    // React cannot invoke an ES class without `new`.
    default: React.forwardRef((_props: unknown, ref: React.Ref<unknown>) => {
      React.useImperativeHandle(ref, () => ({
        isEmpty: () => true,
        clear: () => undefined,
        toDataURL: () => '',
      }));
      return React.createElement('div', { 'data-testid': 'signature' });
    }),
  };
});
vi.mock('../components/PhotoCapture', () => ({
  default: ({ label }: { label: string }) => <div>{label}</div>,
}));

const apiMocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../services/api', () => ({
  default: { get: apiMocks.get, post: apiMocks.post },
  api: { get: apiMocks.get, post: apiMocks.post },
}));

import DeliveryDetail from './DeliveryDetail';
import { cacheJobs, getPendingMutations, getRejectedMutations, queueMutation, removeMutation } from '../services/offlineDB';
import { clearSession } from '../services/auth';
import { getDriverCurrency, setDriverCurrency } from '../services/currency';
import { flushOutbox } from '../services/syncEngine';

/**
 * Recovering the job after a reload.
 *
 * The bug this file exists for: router state does not survive a refresh, and
 * the page used to substitute an empty object. Because the branch is derived
 * from `job.waybillId`, a refreshed DELIVERY rendered the collection form and
 * offered the driver a "Confirm Pickup" button for a parcel they were standing
 * there to drop — an action that creates a waybill.
 */

const DELIVERY = {
  id: 'job-1',
  waybillId: 'wb-1',
  type: 'delivery',
  status: 'IN_TRANSIT',
  trackingNumber: 'TRK-9001',
  recipientName: 'Thandi Mokoena',
  recipientAddress: '14 Commissioner St, Johannesburg',
  recipientPhone: '+27820001111',
  codAmount: 0,
};

const COLLECTION = {
  id: 'job-2',
  type: 'collection',
  status: 'PENDING',
  trackingNumber: 'TRK-9002',
  recipientName: 'Sipho Ndlovu',
  recipientAddress: '8 Beach Rd, Cape Town',
  codAmount: 0,
};

function renderAt(path: string, state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[state ? { pathname: path, state } : path]}>
      <Routes>
        <Route path="/delivery/:id" element={<DeliveryDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  apiMocks.get.mockReset();
  apiMocks.post.mockReset();
  setDriverCurrency(null);
  localStorage.removeItem('flowops.driver');
  void cacheJobs([]);
});

describe('DeliveryDetail after a refresh', () => {
  it('shows the delivery form for a DELIVERY, not the collection form', async () => {
    // THE regression: no router state, so the job must be recovered before the
    // form is chosen. Getting this wrong offers "Confirm Pickup" for a drop.
    apiMocks.get.mockResolvedValue([DELIVERY]);

    renderAt('/delivery/job-1');
    await waitFor(() => expect(screen.getByRole('button', { name: /mark delivered/i })).toBeTruthy());
    expect(screen.queryByRole('button', { name: /confirm pickup/i })).toBeNull();
  });

  it('still shows the collection form for a COLLECTION', async () => {
    apiMocks.get.mockResolvedValue([COLLECTION]);

    renderAt('/delivery/job-2');
    await waitFor(() => expect(screen.getByRole('button', { name: /confirm pickup/i })).toBeTruthy());
    expect(screen.queryByRole('button', { name: /mark delivered/i })).toBeNull();
  });

  it('recovers from the cached job list without a network call', async () => {
    // Offline in the field: the cache is the only source available.
    await cacheJobs([DELIVERY as any]);
    apiMocks.get.mockRejectedValue(new Error('Network Error'));

    renderAt('/delivery/job-1');
    await waitFor(() => expect(screen.getByRole('button', { name: /mark delivered/i })).toBeTruthy());
  });

  it('refuses to guess when the job is not on the driver’s list', async () => {
    apiMocks.get.mockResolvedValue([COLLECTION]);

    renderAt('/delivery/job-1'); // a delivery id that is no longer assigned
    await waitFor(() => expect(screen.getByText(/no longer on your list/i)).toBeTruthy());
    // Neither form is offered, because neither is known to be right.
    expect(screen.queryByRole('button', { name: /confirm pickup/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /mark delivered/i })).toBeNull();
  });

  it('keeps working when the job arrives in router state, as it does from the list', async () => {
    renderAt('/delivery/job-1', DELIVERY);
    expect(await screen.findByRole('button', { name: /mark delivered/i })).toBeTruthy();
    expect(apiMocks.get).not.toHaveBeenCalled();
  });

  it('shows the recipient it recovered, not a blank name field', async () => {
    apiMocks.get.mockResolvedValue([DELIVERY]);
    renderAt('/delivery/job-1');
    await waitFor(() => expect(screen.getByText('Thandi Mokoena')).toBeTruthy());
  });

  it('queues linehaul confirmation offline instead of failing when signal drops', async () => {
    const LINEHAUL = {
      id: 'lh-1',
      manifestId: 'man-9',
      type: 'linehaul',
      status: 'IN_TRANSIT',
      trackingNumber: 'MAN-009',
      destinationBranch: 'Durban Hub',
      parcelCount: 12,
    };
    apiMocks.post.mockRejectedValueOnce(new Error('Network Error'));
    renderAt('/delivery/lh-1', LINEHAUL);

    const btn = await screen.findByRole('button', { name: /confirm linehaul delivered/i });
    fireEvent.click(btn);

    await waitFor(async () => {
      const pending = await getPendingMutations();
      expect(pending.some((m) => m.kind === 'linehaul' && m.url === '/driver-portal/manifest/man-9/deliver')).toBe(true);
    });
    for (const m of await getPendingMutations()) await removeMutation(m.id);
  });

  it('requires explicit COD confirmation before completing a COD delivery', async () => {
    const COD_DELIVERY = { ...DELIVERY, id: 'cod-1', codAmount: 450, codCollected: false };
    apiMocks.post.mockResolvedValue({});
    renderAt('/delivery/cod-1', COD_DELIVERY);

    const btn = await screen.findByRole('button', { name: /mark delivered/i });
    fireEvent.click(btn);
    expect(await screen.findByText(/confirm you collected r450\.00/i)).toBeTruthy();
    expect(apiMocks.post).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(btn);
    await waitFor(() =>
      expect(apiMocks.post).toHaveBeenCalledWith(
        '/driver-portal/pod',
        expect.objectContaining({
          waybillId: 'wb-1',
          shipmentId: 'cod-1',
          notes: expect.stringContaining('COD collected (CASH: R450.00)'),
        }),
      ),
    );
  });

  it('uses tenant currency propagated into driver profile for COD prompts and clears on logout', async () => {
    localStorage.setItem('flowops.driver', JSON.stringify({ id: 'drv-1', name: 'Driver', phone: '1', companyId: 'co-usd', currency: 'USD' }));
    setDriverCurrency('USD');
    const COD_USD = { ...DELIVERY, id: 'cod-usd', codAmount: 125.5, codCollected: false };
    apiMocks.post.mockResolvedValue({});
    renderAt('/delivery/cod-usd', COD_USD);

    expect(await screen.findByText(/Collect COD: \$125\.50/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: /mark delivered/i }));

    await waitFor(() =>
      expect(apiMocks.post).toHaveBeenCalledWith(
        '/driver-portal/pod',
        expect.objectContaining({
          waybillId: 'wb-1',
          shipmentId: 'cod-usd',
          notes: expect.stringContaining('COD collected (CASH: $125.50)'),
        }),
      ),
    );

    clearSession();
    expect(getDriverCurrency()).toBe('ZAR');
  });
});

describe('syncEngine safety invariants', () => {
  beforeEach(async () => {
    localStorage.clear();
    for (const m of [...await getPendingMutations(), ...await getRejectedMutations()]) {
      await removeMutation(m.id);
    }
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  });

  it('does not replay mutations captured by a different driver on a shared tablet', async () => {
    localStorage.setItem('flowops.driver', JSON.stringify({ id: 'driver-A', name: 'Driver A' }));
    await queueMutation('pod', '/driver-portal/pod', { waybillId: 'wb-A' });

    localStorage.setItem('flowops.driver', JSON.stringify({ id: 'driver-B', name: 'Driver B' }));
    await flushOutbox();

    expect(apiMocks.post).not.toHaveBeenCalled();
    const pending = await getPendingMutations();
    expect(pending).toHaveLength(1);
    expect(pending[0].driverId).toBe('driver-A');

    for (const m of pending) await removeMutation(m.id);
  });

  it('marks 403 and 413 as permanent REJECTED instead of blocking the FIFO queue', async () => {
    apiMocks.post
      .mockRejectedValueOnce(Object.assign(new Error('Payload too large'), { status: 413 }))
      .mockResolvedValueOnce({ ok: true });

    await queueMutation('pod', '/driver-portal/pod', { waybillId: 'wb-big', shipmentId: 'shp-big' });
    await queueMutation('collect', '/driver-portal/collect/c1', { parcelCount: 1 });
    await flushOutbox();

    const [pending, rejected] = await Promise.all([getPendingMutations(), getRejectedMutations()]);
    expect(pending).toHaveLength(0);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].rejection?.status).toBe(413);
    expect(apiMocks.post).toHaveBeenCalledTimes(2);

    for (const m of rejected) await removeMutation(m.id);
  });
});
