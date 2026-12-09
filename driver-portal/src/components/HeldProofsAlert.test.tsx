import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import HeldProofsAlert from './HeldProofsAlert';
import type { PendingMutation } from '../services/offlineDB';

const HELD: PendingMutation = {
  id: 'm-1',
  kind: 'pod',
  url: '/driver-portal/pod',
  body: { waybillId: 'wb-legacy', recipientName: 'Thandi Mokoena' },
  createdAt: Date.UTC(2026, 10, 8, 9, 30),
  attempts: 1,
  state: 'NEEDS_TRIP',
};

describe('HeldProofsAlert — held proofs are never discarded from the device', () => {
  it('says what is held, that nothing was sent or discarded, and which waybill and recipient', () => {
    render(<HeldProofsAlert items={[HELD]} />);

    const alert = screen.getByRole('alert', { name: 'Held proofs of delivery' });
    expect(alert.textContent).toContain('1 proof of delivery held on this device');
    expect(alert.textContent).toContain('Nothing has been discarded');
    expect(alert.textContent).toContain('Waybill wb-legacy');
    expect(alert.textContent).toContain('received by Thandi Mokoena');
  });

  it('has no dismiss or delete control, because removing a held row deletes the only copy of its evidence', () => {
    render(<HeldProofsAlert items={[HELD, { ...HELD, id: 'm-2' }]} />);

    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/dismiss|delete|remove/i)).toBeNull();
  });

  it('renders nothing when nothing is held', () => {
    const { container } = render(<HeldProofsAlert items={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});
