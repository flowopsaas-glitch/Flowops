import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Chat from './Chat';
import api from '../services/api';
import { __resetForTest, queueMessage, markRejected } from '../services/chatOutbox';

vi.mock('../services/api', () => ({
  default: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

const mockedApi = api as unknown as {
  get: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
};

describe('Driver Portal Chat — offline queue, delivery receipts, and refusals', () => {
  beforeEach(() => {
    __resetForTest();
    vi.clearAllMocks();
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
    mockedApi.get.mockResolvedValue([
      {
        id: 'm-disp',
        senderType: 'dispatch',
        message: 'Confirm bridge clearance',
        deliveredAt: null,
        readAt: null,
        createdAt: '2026-11-22T08:10:00.000Z',
      },
    ]);
    mockedApi.post.mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    __resetForTest();
    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
  });

  it('queues offline messages with journey stage, shows PENDING SYNC, and replays on reconnect', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Chat />
      </MemoryRouter>,
    );

    await screen.findByText('Confirm bridge clearance');
    expect(mockedApi.post).toHaveBeenCalledWith('/driver-portal/chat/delivered', {
      messageIds: ['m-disp'],
    });

    Object.defineProperty(window.navigator, 'onLine', { value: false, configurable: true });
    window.dispatchEvent(new Event('offline'));

    await user.click(screen.getByRole('button', { name: 'Delay' }));
    await user.type(screen.getByLabelText('Message dispatch'), '45 min customs queue');
    await user.type(screen.getByLabelText('Journey stage'), 'chirundu-north');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByText('Delay: 45 min customs queue')).toBeInTheDocument();
    expect(screen.getByText('PENDING SYNC')).toBeInTheDocument();
    expect(screen.getByText('Stage: chirundu-north')).toBeInTheDocument();

    Object.defineProperty(window.navigator, 'onLine', { value: true, configurable: true });
    window.dispatchEvent(new Event('online'));

    await waitFor(() => {
      expect(mockedApi.post).toHaveBeenCalledWith(
        '/driver-portal/chat/send',
        expect.objectContaining({
          message: 'Delay: 45 min customs queue',
          journeyStageLabel: 'chirundu-north',
          clientMessageId: expect.any(String),
        }),
      );
    });
  });

  it('surfaces permanent 4xx rejections from the outbox as NOT CONFIRMED and preserves draft on transient error', async () => {
    const user = userEvent.setup();
    queueMessage('Refused offline note', 'k-bad');
    markRejected('k-bad', { status: 409, message: 'Conflict on key' });

    render(
      <MemoryRouter>
        <Chat />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Refused offline note')).toBeInTheDocument();
    expect(screen.getByText(/NOT CONFIRMED — Conflict on key/)).toBeInTheDocument();

    mockedApi.post.mockRejectedValueOnce(Object.assign(new Error('Network down'), { status: 503 }));
    await user.type(screen.getByLabelText('Message dispatch'), 'Tyre pressure alert');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/Delivery unconfirmed/);
    expect(screen.getByLabelText('Message dispatch')).toHaveValue('Tyre pressure alert');
  });
});
