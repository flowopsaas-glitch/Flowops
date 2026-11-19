import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Send, X } from 'lucide-react';
import api from '../services/api';
import {
  queueMessage,
  getPending,
  getRejected,
  removeMessage,
  requestFollowUp,
  resolveFollowUp,
  flush,
  onChange,
  type QueuedMessage,
} from '../services/chatOutbox';

type Msg = {
  id: string;
  clientMessageId?: string | null;
  message: string;
  senderType: string;
  journeyStageLabel?: string | null;
  followUpStatus?: string | null;
  deliveredAt?: string | null;
  readAt?: string | null;
  createdAt: string;
};

type SendStatus = 'unconfirmed' | 'rejected' | null;
type MessageStatus = 'sending' | 'sent' | 'delivered' | 'read';

const QUICK_STARTS = ['Delay', 'Road issue', 'Vehicle issue', 'Safety concern'] as const;

export default function Chat() {
  const navigate = useNavigate();
  const [messages, setMessages] = useState<Msg[]>([]);
  const [text, setText] = useState('');
  const [journeyStageText, setJourneyStageText] = useState('');
  const [sending, setSending] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [sendStatus, setSendStatus] = useState<SendStatus>(null);
  const [online, setOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [pendingBody, setPendingBody] = useState('');
  const [localQueue, setLocalQueue] = useState<QueuedMessage[]>([]);

  const endRef = useRef<HTMLDivElement>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const sequence = ++loadSeq.current;
    try {
      const data = await api.get<Msg[]>('/driver-portal/chat/messages');
      if (sequence !== loadSeq.current) return;
      if (!Array.isArray(data)) throw new Error('Invalid chat response');
      setMessages(data);
      setLoadError(false);
      setHasLoaded(true);

      const toDeliver = data
        .filter((m) => m.senderType === 'dispatch' && !m.deliveredAt)
        .map((m) => m.id);
      if (toDeliver.length > 0) {
        api.post('/driver-portal/chat/delivered', { messageIds: toDeliver }).catch(() => undefined);
      }

      if (data.some((m) => m.senderType === 'dispatch' && !m.readAt)) {
        api.post('/driver-portal/chat/read', {}).catch(() => undefined);
      }
    } catch {
      if (sequence !== loadSeq.current) return;
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    void load();
    api.post('/driver-portal/chat/read', {}).catch(() => undefined);
    const t = setInterval(() => void load(), 5000);
    return () => {
      clearInterval(t);
      loadSeq.current += 1;
    };
  }, [load]);

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  const refreshQueue = useCallback(() => {
    const all = [...getPending(), ...getRejected()].sort((a, b) => a.seq - b.seq);
    setLocalQueue(all);
  }, []);

  useEffect(() => {
    refreshQueue();
    const unsub = onChange(() => refreshQueue());

    let active = true;
    const maybeFlush = async () => {
      if (!online) return;
      const result = await flush((message, key, stage) =>
        api.post('/driver-portal/chat/send', {
          message,
          clientMessageId: key,
          ...(stage ? { journeyStageLabel: stage } : {}),
        }),
      );
      if (!active) return;
      refreshQueue();
      if (result.sent > 0) void load();
    };
    void maybeFlush();

    const onFocus = () => {
      void maybeFlush();
    };
    window.addEventListener('focus', onFocus);

    return () => {
      active = false;
      unsub();
      window.removeEventListener('focus', onFocus);
    };
  }, [online, refreshQueue, load]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: 'smooth' });
  }, [messages, localQueue]);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const body = text.trim();
    if (!body || sending) return;
    const stage = journeyStageText.trim() || undefined;

    if (!navigator.onLine) {
      const key = crypto.randomUUID();
      queueMessage(body, key, { journeyStageId: stage });
      setText('');
      setJourneyStageText('');
      setSendStatus(null);
      return;
    }

    const key = pendingId && pendingBody === body ? pendingId : crypto.randomUUID();
    setPendingId(key);
    setPendingBody(body);
    setSending(true);
    setSendStatus(null);
    try {
      await api.post('/driver-portal/chat/send', {
        message: body,
        clientMessageId: key,
        ...(stage ? { journeyStageLabel: stage } : {}),
      });
      setText('');
      setJourneyStageText('');
      setPendingId(null);
      setPendingBody('');
      await load();
    } catch (error: unknown) {
      const status =
        (error as { status?: number; response?: { status?: number } })?.status ??
        (error as { response?: { status?: number } })?.response?.status;
      const rejected = Boolean(status && status >= 400 && status < 500 && status !== 408);
      setSendStatus(rejected ? 'rejected' : 'unconfirmed');
      if (rejected) {
        setPendingId(null);
        setPendingBody('');
      }
    } finally {
      setSending(false);
    }
  };

  const toggleServerFollowUp = async (m: Msg) => {
    const action = m.followUpStatus === 'REQUESTED' ? 'RESOLVE' : 'REQUEST';
    try {
      const updated = await api.post<Msg>(`/driver-portal/chat/messages/${m.id}/follow-up`, { action });
      setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, ...updated } : x)));
    } catch {
      setLoadError(true);
    }
  };

  const serverClientIds = useMemo(
    () => new Set(messages.map((m) => m.clientMessageId).filter((x): x is string => Boolean(x))),
    [messages],
  );

  const visibleQueue = useMemo(
    () => localQueue.filter((q) => !serverClientIds.has(q.id)),
    [localQueue, serverClientIds],
  );

  const statusFor = (m: Msg): MessageStatus => {
    if (m.readAt) return 'read';
    if (m.deliveredAt) return 'delivered';
    return 'sent';
  };

  const formatFollowUp = (m: {
    followUpStatus?: string | null;
    followUp?: boolean;
    resolvedAt?: number;
  }) => {
    if (m.followUpStatus === 'RESOLVED' || m.resolvedAt) return 'Follow-up resolved';
    if (m.followUpStatus === 'REQUESTED' || m.followUp) return 'Follow-up requested';
    return null;
  };

  return (
    <div className="min-h-screen flex flex-col bg-gradient-to-br from-slate-900 via-blue-900 to-slate-900 text-white safe-area-top safe-area-bottom">
      <div className="sticky top-0 z-10 backdrop-blur-xl bg-white/5 border-b border-white/10 p-4 flex items-center gap-3">
        <button
          type="button"
          onClick={() => navigate('/dashboard')}
          aria-label="Back to dashboard"
          className="p-2 rounded-xl border border-white/10 hover:bg-white/10"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="font-bold">Dispatch Chat</div>
      </div>

      {loadError && (
        <div role="alert" className="px-4 py-2 bg-amber-500/20 border-b border-amber-400/25 text-xs text-amber-200 flex items-center justify-between">
          <span>{hasLoaded ? 'Showing last known messages — refresh failed.' : 'Could not load chat.'}</span>
          <button type="button" onClick={() => void load()} className="underline font-bold">
            Retry
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {messages.length === 0 && visibleQueue.length === 0 ? (
          <p className="text-center text-gray-400 mt-8 text-sm">No messages yet. Say hello to dispatch 👋</p>
        ) : (
          <>
            {messages.map((m) => {
              const mine = m.senderType === 'driver';
              const status = mine ? statusFor(m) : null;
              const delivered = status === 'delivered' || status === 'read';
              const fu = formatFollowUp(m);
              return (
                <div key={m.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
                  <div
                    className={`max-w-[80%] rounded-2xl px-4 py-2.5 text-sm ${
                      mine
                        ? 'bg-gradient-to-r from-blue-600 to-indigo-600 text-white'
                        : 'bg-white/10 border border-white/10 text-gray-100'
                    }`}
                  >
                    <div>{m.message}</div>
                    {m.journeyStageLabel && (
                      <div className="text-[10px] text-blue-200/80 mt-1">Stage: {m.journeyStageLabel}</div>
                    )}
                    {fu && <p className="text-[10px] text-amber-200 mt-1 font-bold">{fu}</p>}
                    <div className="mt-1 flex items-center gap-1.5 text-[10px]">
                      <span className={mine ? 'text-blue-100/70' : 'text-gray-400'}>
                        {new Date(m.createdAt).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' })}
                      </span>
                      {mine && (
                        <span className="flex items-center gap-0.5" aria-label={`Status: ${status}`}>
                          <span className="text-blue-200/80" aria-hidden="true">✔</span>
                          {delivered && (
                            <span className={status === 'read' ? 'text-blue-200 font-bold' : 'text-blue-200/80'} aria-hidden="true">
                              ✔
                            </span>
                          )}
                          {status === 'read' && <span className="text-blue-100 ml-0.5">Read</span>}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void toggleServerFollowUp(m)}
                        aria-label={m.followUpStatus === 'REQUESTED' ? 'Resolve follow-up' : 'Request follow-up'}
                        disabled={m.followUpStatus === 'RESOLVED'}
                        className="ml-1 h-5 w-5 rounded-full border border-white/20 text-[9px] text-white/70 flex items-center justify-center hover:bg-white/10 disabled:opacity-40"
                      >
                        {m.followUpStatus === 'REQUESTED' ? '✓' : '↻'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}

            {visibleQueue.map((q) => {
              const isPending = q.state === 'PENDING';
              const isRejected = q.state === 'REJECTED';
              const fu = formatFollowUp(q);
              const deviceTime = new Date(q.createdAt).toLocaleTimeString('en-ZA', {
                hour: '2-digit',
                minute: '2-digit',
              });
              return (
                <div key={q.id} className="flex justify-end">
                  <div className="max-w-[80%] rounded-2xl px-4 py-2.5 text-sm bg-blue-700/80 border border-white/15 text-white">
                    <div>{q.message}</div>
                    {q.journeyStageId && (
                      <div className="text-[10px] text-blue-200/80 mt-1">Stage: {q.journeyStageId}</div>
                    )}
                    {isRejected && q.rejection && (
                      <p className="text-[10px] text-red-200 mt-1 font-bold">
                        NOT CONFIRMED — {q.rejection.message}
                      </p>
                    )}
                    {fu && <p className="text-[10px] text-amber-200 mt-1 font-bold">{fu}</p>}
                    <div className="mt-1 flex items-center gap-1.5 text-[10px] text-blue-100/80">
                      <span>{deviceTime} (device time)</span>
                      {isPending && <span className="font-bold text-amber-200">PENDING SYNC</span>}
                      <button
                        type="button"
                        onClick={() => {
                          if (q.followUp) resolveFollowUp(q.id);
                          else requestFollowUp(q.id, 'driver');
                        }}
                        aria-label={q.followUp ? 'Resolve follow-up' : 'Request follow-up'}
                        disabled={q.resolvedAt !== undefined}
                        className="h-5 w-5 rounded-full border border-white/20 text-[9px] text-white/70 flex items-center justify-center hover:bg-white/10 disabled:opacity-40"
                      >
                        {q.followUp ? '✓' : '↻'}
                      </button>
                      {isRejected && (
                        <button
                          type="button"
                          onClick={() => removeMessage(q.id)}
                          aria-label="Dismiss rejected message"
                          className="h-5 w-5 rounded-full border border-white/20 text-white/70 flex items-center justify-center hover:bg-white/10"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </>
        )}
        <div ref={endRef} />
      </div>

      <div className="px-3 pt-3 border-t border-white/10 bg-white/5">
        <p className="text-xs text-gray-300 mb-2">Quick start — add details only when safe</p>
        <div className="flex flex-wrap gap-2 mb-2">
          {QUICK_STARTS.map((label) => (
            <button
              key={label}
              type="button"
              disabled={sending}
              onClick={() => setText((current) => (current.trim() ? current : `${label}: `))}
              className="px-3 py-1.5 rounded-xl border border-white/20 text-xs hover:bg-white/10 disabled:opacity-50"
            >
              {label}
            </button>
          ))}
        </div>
        {!online && (
          <p role="status" className="text-amber-300 text-xs mb-2">
            Offline. Your message is queued and will send automatically when you&apos;re back online.
          </p>
        )}
        {sendStatus === 'unconfirmed' && (
          <p role="alert" className="text-amber-300 text-xs mb-2">
            Delivery unconfirmed. Check the conversation before resending: dispatch may already have received it.
          </p>
        )}
        {sendStatus === 'rejected' && (
          <p role="alert" className="text-red-300 text-xs mb-2">
            The server rejected this message. Your draft is still here.
          </p>
        )}
        <input
          value={journeyStageText}
          onChange={(e) => setJourneyStageText(e.target.value)}
          placeholder="Journey stage (optional, e.g. border-crossing-3)"
          aria-label="Journey stage"
          className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white placeholder-white/30 outline-none focus:ring-2 focus:ring-blue-500 mb-2"
        />
      </div>

      <form onSubmit={send} className="p-3 bg-white/5 flex items-center gap-2 safe-area-bottom">
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={sending}
          placeholder="Message dispatch…"
          aria-label="Message dispatch"
          className="flex-1 bg-white/5 border border-white/10 rounded-full px-4 py-3 text-white placeholder-gray-500 outline-none focus:ring-2 focus:ring-blue-500"
        />
        <button
          type="submit"
          aria-label="Send message"
          disabled={sending || !text.trim()}
          className="p-3 rounded-full bg-gradient-to-r from-blue-600 to-indigo-600 disabled:opacity-50"
        >
          <Send className="w-5 h-5" />
        </button>
      </form>
    </div>
  );
}
