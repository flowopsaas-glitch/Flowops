import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MessageCircle, Send, Truck, RefreshCw, X } from "lucide-react";
import api from "../api/client";
import {
  queueMessage,
  getPending,
  getRejected,
  pendingCount,
  removeMessage,
  requestFollowUp,
  resolveFollowUp,
  flush,
  onChange,
  type QueuedMessage,
} from "../services/chatOutbox";

function unwrap<T>(r: unknown): T {
  return ((r as { data?: T } | null)?.data ?? r) as T;
}

function unwrapList<T>(r: unknown): T[] {
  const d = (r as { data?: unknown } | null)?.data ?? r;
  if (Array.isArray(d)) return d as T[];
  const inner = (d as { data?: unknown } | null)?.data;
  return Array.isArray(inner) ? (inner as T[]) : [];
}

function timeAgo(ts: string) {
  const m = Math.floor((Date.now() - new Date(ts).getTime()) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

type Driver = {
  id: string;
  name: string;
  vehicleReg?: string;
  status?: string;
  unreadCount: number;
  lastMessage?: string;
  lastMessageAt?: string;
};

export type Msg = {
  id: string;
  clientMessageId?: string | null;
  senderType: string;
  message: string;
  journeyStageLabel?: string | null;
  followUpStatus?: string | null;
  followUpRequestedAt?: string | null;
  followUpRequestedBy?: string | null;
  followUpResolvedAt?: string | null;
  deliveredAt?: string | null;
  readAt?: string | null;
  attachmentUrl?: string | null;
  createdAt: string;
};

type SendStatus = "offline" | "unconfirmed" | "rejected" | null;
type MessageStatus = "sending" | "sent" | "delivered" | "read";

function DriverItem({
  d,
  selected,
  queuedCount,
  onClick,
}: {
  d: Driver;
  selected: boolean;
  queuedCount: number;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`w-full flex items-center gap-3 p-4 text-left transition border-b border-white/5 ${
        selected ? "bg-white/10" : "hover:bg-white/5"
      }`}
    >
      <div className="relative grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-white/10 border border-white/10">
        <Truck className="h-5 w-5 text-white/60" />
        {d.unreadCount > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] rounded-full bg-rose-500 text-white text-[10px] font-black flex items-center justify-center px-1">
            {d.unreadCount}
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-bold text-white text-sm truncate">{d.name}</span>
          {queuedCount > 0 && (
            <span className="shrink-0 rounded-full bg-amber-500/20 border border-amber-400/30 px-1.5 py-0.5 text-[9px] font-bold text-amber-200">
              {queuedCount} queued
            </span>
          )}
        </div>
        <div className="text-[11px] text-white/40 truncate">{d.lastMessage ?? "No messages yet"}</div>
      </div>
      <div className="flex flex-col items-end gap-1 shrink-0">
        {d.lastMessageAt && <div className="text-[10px] text-white/25">{timeAgo(d.lastMessageAt)}</div>}
        <div
          className={`h-2 w-2 rounded-full ${
            d.status === "AVAILABLE" ? "bg-emerald-400" : d.status === "ON_ROUTE" ? "bg-amber-400" : "bg-white/20"
          }`}
        />
      </div>
    </button>
  );
}

export default function DriverChatPage() {
  const [drivers, setDrivers] = useState<Driver[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [journeyStageText, setJourneyStageText] = useState("");
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [driversLoaded, setDriversLoaded] = useState(false);
  const [driversError, setDriversError] = useState(false);
  const [messagesLoaded, setMessagesLoaded] = useState(false);
  const [messagesError, setMessagesError] = useState(false);
  const [sendStatus, setSendStatus] = useState<SendStatus>(null);
  const [online, setOnline] = useState(typeof navigator !== "undefined" ? navigator.onLine : true);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [pendingBody, setPendingBody] = useState("");
  const [queueTick, setQueueTick] = useState(0);

  const bottomRef = useRef<HTMLDivElement>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const driversSeq = useRef(0);
  const msgsSeq = useRef(0);

  const loadDrivers = useCallback(async () => {
    const sequence = ++driversSeq.current;
    try {
      const r = await api.get("/driver-portal/dispatch/conversations");
      if (sequence !== driversSeq.current) return;
      setDrivers(unwrapList<Driver>(r));
      setDriversError(false);
      setDriversLoaded(true);
    } catch {
      if (sequence !== driversSeq.current) return;
      setDriversError(true);
    } finally {
      if (sequence === driversSeq.current) setLoading(false);
    }
  }, []);

  const loadMessages = useCallback(async (driverId: string, opts?: { initial?: boolean }) => {
    const sequence = ++msgsSeq.current;
    try {
      const r = await api.get(`/driver-portal/dispatch/messages/${driverId}`);
      if (sequence !== msgsSeq.current) return;
      const incoming = unwrapList<Msg>(r);
      setMessages((prev) => {
        const prevLastId = prev[prev.length - 1]?.id;
        const incomingLastId = incoming[incoming.length - 1]?.id;
        const changed =
          prev.length !== incoming.length ||
          prevLastId !== incomingLastId ||
          prev.some((p, i) => {
            const n = incoming[i];
            return (
              !n ||
              p.deliveredAt !== n.deliveredAt ||
              p.readAt !== n.readAt ||
              p.followUpStatus !== n.followUpStatus
            );
          });
        if (!changed) return prev;
        if (!opts?.initial && incoming.length > prev.length) {
          setTimeout(() => bottomRef.current?.scrollIntoView?.({ behavior: "smooth" }), 50);
        }
        return incoming;
      });
      setMessagesError(false);
      setMessagesLoaded(true);

      const toDeliver = incoming
        .filter((m) => m.senderType === "driver" && !m.deliveredAt)
        .map((m) => m.id);
      if (toDeliver.length > 0) {
        api.post(`/driver-portal/dispatch/delivered/${driverId}`, { messageIds: toDeliver }).catch(() => undefined);
      }

      const hasUnreadDriver = incoming.some((m) => m.senderType === "driver" && !m.readAt);
      if (hasUnreadDriver) {
        api.post(`/driver-portal/dispatch/read/${driverId}`, {}).catch(() => undefined);
      }
      setDrivers((ds) => ds.map((d) => (d.id === driverId ? { ...d, unreadCount: 0 } : d)));

      if (opts?.initial) {
        setTimeout(() => bottomRef.current?.scrollIntoView?.({ behavior: "smooth" }), 50);
      }
    } catch {
      if (sequence !== msgsSeq.current) return;
      setMessagesError(true);
    } finally {
      if (opts?.initial && sequence === msgsSeq.current) setLoadingMsgs(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void loadDrivers();
    });
    return () => {
      cancelled = true;
    };
  }, [loadDrivers]);

  useEffect(() => {
    if (!selectedId) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void loadMessages(selectedId, { initial: true });
    });
    intervalRef.current = setInterval(() => void loadMessages(selectedId), 5000);
    return () => {
      cancelled = true;
      if (intervalRef.current) clearInterval(intervalRef.current);
      msgsSeq.current += 1;
    };
  }, [selectedId, loadMessages]);

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);

  useEffect(() => {
    const unsub = onChange(() => setQueueTick((t) => t + 1));

    let active = true;
    const maybeFlush = async () => {
      if (!selectedId || !online) return;
      const result = await flush(selectedId, (message, key, stage) =>
        api.post(`/driver-portal/dispatch/messages/${selectedId}`, {
          message,
          clientMessageId: key,
          ...(stage ? { journeyStageLabel: stage } : {}),
        }),
      );
      if (!active) return;
      setQueueTick((t) => t + 1);
      if (result.sent > 0) {
        void loadMessages(selectedId);
        void loadDrivers();
      }
    };
    void maybeFlush();

    const onFocus = () => {
      void maybeFlush();
    };
    window.addEventListener("focus", onFocus);

    return () => {
      active = false;
      unsub();
      window.removeEventListener("focus", onFocus);
    };
  }, [selectedId, online, loadMessages, loadDrivers]);

  const send = async () => {
    const body = text.trim();
    if (!body || !selectedId || sending) return;
    const stage = journeyStageText.trim() || undefined;

    if (!navigator.onLine) {
      const key = crypto.randomUUID();
      queueMessage(selectedId, body, key, { journeyStageId: stage });
      setText("");
      setJourneyStageText("");
      setSendStatus(null);
      setTimeout(() => bottomRef.current?.scrollIntoView?.({ behavior: "smooth" }), 50);
      return;
    }

    const key = pendingId && pendingBody === body ? pendingId : crypto.randomUUID();
    setPendingId(key);
    setPendingBody(body);
    setSending(true);
    setSendStatus(null);
    try {
      const r = await api.post(`/driver-portal/dispatch/messages/${selectedId}`, {
        message: body,
        clientMessageId: key,
        ...(stage ? { journeyStageLabel: stage } : {}),
      });
      const created = unwrap<Msg>(r);
      setMessages((m) => (m.some((x) => x.id === created.id) ? m : [...m, created]));
      setText("");
      setJourneyStageText("");
      setPendingId(null);
      setPendingBody("");
      setDrivers((ds) =>
        ds.map((d) =>
          d.id === selectedId ? { ...d, lastMessage: body, lastMessageAt: new Date().toISOString() } : d,
        ),
      );
      setTimeout(() => bottomRef.current?.scrollIntoView?.({ behavior: "smooth" }), 50);
    } catch (err: unknown) {
      const status = (err as { status?: number; response?: { status?: number } })?.status ??
        (err as { response?: { status?: number } })?.response?.status;
      const rejected = Boolean(status && status >= 400 && status < 500 && status !== 408);
      setSendStatus(rejected ? "rejected" : "unconfirmed");
      if (rejected) {
        setPendingId(null);
        setPendingBody("");
      }
    } finally {
      setSending(false);
    }
  };

  const toggleServerFollowUp = async (m: Msg) => {
    if (!selectedId) return;
    const action = m.followUpStatus === "REQUESTED" ? "RESOLVE" : "REQUEST";
    try {
      const r = await api.post(`/driver-portal/dispatch/messages/${selectedId}/${m.id}/follow-up`, { action });
      const updated = unwrap<Msg>(r);
      setMessages((prev) => prev.map((x) => (x.id === m.id ? { ...x, ...updated } : x)));
    } catch {
      setMessagesError(true);
    }
  };

  const selectedDriver = drivers.find((d) => d.id === selectedId);

  const serverClientIds = useMemo(
    () => new Set(messages.map((m) => m.clientMessageId).filter((x): x is string => Boolean(x))),
    [messages],
  );

  const visibleQueue = useMemo(() => {
    void queueTick;
    if (!selectedId) return [] as QueuedMessage[];
    return [...getPending(selectedId), ...getRejected(selectedId)]
      .filter((q) => !serverClientIds.has(q.id))
      .sort((a, b) => a.seq - b.seq);
  }, [selectedId, queueTick, serverClientIds]);

  const statusFor = (m: Msg): MessageStatus => {
    if (m.readAt) return "read";
    if (m.deliveredAt) return "delivered";
    return "sent";
  };

  const formatFollowUp = (m: {
    followUpStatus?: string | null;
    followUp?: boolean;
    resolvedAt?: number;
  }) => {
    if (m.followUpStatus === "RESOLVED" || m.resolvedAt) return "Follow-up resolved";
    if (m.followUpStatus === "REQUESTED" || m.followUp) return "Follow-up requested";
    return null;
  };

  return (
    <div className="flex h-full min-h-full bg-[radial-gradient(circle_at_top_left,rgba(56,189,248,0.08),transparent_25%),#07111f]">
      {/* Sidebar — driver list */}
      <div className={`${selectedId ? "hidden md:flex" : "flex"} flex-col w-full md:w-80 shrink-0 border-r border-white/8 bg-black/20`}>
        <div className="flex items-center gap-3 px-5 py-4 border-b border-white/8">
          <MessageCircle className="h-5 w-5 text-sky-400" />
          <div>
            <div className="text-sm font-black text-white">Driver Chat</div>
            <div className="text-[10px] text-white/35">{drivers.length} drivers</div>
          </div>
          <button
            onClick={() => void loadDrivers()}
            aria-label="Refresh drivers"
            className="ml-auto text-white/30 hover:text-white/70"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>

        {driversError && (
          <div role="alert" className="px-4 py-2 bg-amber-500/15 border-b border-amber-400/20 text-[11px] text-amber-200 flex items-center justify-between gap-2">
            <span>{driversLoaded ? "Showing cached list — connection failed." : "Could not load drivers."}</span>
            <button onClick={() => void loadDrivers()} className="underline font-bold shrink-0">
              Retry
            </button>
          </div>
        )}

        <div className="flex-1 overflow-y-auto">
          {loading ? (
            Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="h-16 mx-4 my-2 rounded-xl bg-white/5 animate-pulse" />
            ))
          ) : drivers.length === 0 ? (
            <div className="flex flex-col items-center justify-center h-40 text-white/20 text-xs font-bold uppercase tracking-widest">
              {driversError ? "Offline — no cached drivers" : "No active drivers"}
            </div>
          ) : (
            drivers.map((d) => (
              <DriverItem
                key={d.id}
                d={d}
                selected={d.id === selectedId}
                queuedCount={pendingCount(d.id)}
                onClick={() => {
                  if (d.id !== selectedId) {
                    setLoadingMsgs(true);
                    setMessagesLoaded(false);
                    setMessagesError(false);
                    setMessages([]);
                    setSendStatus(null);
                    setSelectedId(d.id);
                  }
                }}
              />
            ))
          )}
        </div>
      </div>

      {/* Main chat area */}
      {!selectedId ? (
        <div className="hidden md:flex flex-1 flex-col items-center justify-center gap-4 text-white/20">
          <MessageCircle className="h-16 w-16" />
          <p className="text-lg font-black uppercase tracking-widest">Select a driver to chat</p>
          <p className="text-sm">Messages are delivered to the driver&apos;s portal with offline queuing</p>
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-w-0 min-h-0">
          <div className="flex items-center gap-3 px-4 md:px-5 py-4 border-b border-white/8 bg-black/20 shrink-0">
            <button
              type="button"
              onClick={() => setSelectedId(null)}
              className="md:hidden text-xs font-bold text-sky-300 px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10"
            >
              Drivers
            </button>
            <div className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-sky-500/15 border border-sky-500/20">
              <Truck className="h-5 w-5 text-sky-400" />
            </div>
            <div>
              <div className="text-sm font-black text-white">{selectedDriver?.name ?? "Driver"}</div>
              <div className="flex items-center gap-1.5 text-[11px] text-white/40">
                <div
                  className={`h-1.5 w-1.5 rounded-full ${
                    selectedDriver?.status === "AVAILABLE"
                      ? "bg-emerald-400"
                      : selectedDriver?.status === "ON_ROUTE"
                      ? "bg-amber-400"
                      : "bg-white/20"
                  }`}
                />
                {selectedDriver?.status ?? "Unknown"} · {selectedDriver?.vehicleReg ?? "—"}
              </div>
            </div>
          </div>

          {messagesError && (
            <div role="alert" className="px-5 py-2 bg-amber-500/15 border-b border-amber-400/20 text-xs text-amber-200 flex items-center justify-between">
              <span>{messagesLoaded ? "Thread may be out of date — refresh failed." : "Could not load conversation."}</span>
              <button onClick={() => void loadMessages(selectedId)} className="underline font-bold">
                Retry
              </button>
            </div>
          )}

          {/* Messages */}
          <div className="flex-1 overflow-y-auto p-5 space-y-3">
            {loadingMsgs ? (
              <div className="flex items-center justify-center h-32 text-white/25 text-sm">Loading messages...</div>
            ) : messages.length === 0 && visibleQueue.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-32 gap-2">
                <MessageCircle className="h-8 w-8 text-white/10" />
                <p className="text-white/25 text-sm font-bold">
                  {messagesError ? "Unavailable while offline" : "No messages yet. Say hello 👋"}
                </p>
              </div>
            ) : (
              <>
                {messages.map((m) => {
                  const mine = m.senderType === "dispatch";
                  const status = mine ? statusFor(m) : null;
                  const delivered = status === "delivered" || status === "read";
                  const fu = formatFollowUp(m);
                  return (
                    <div key={m.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                      <div
                        className={`max-w-[70%] px-4 py-2.5 rounded-2xl text-sm ${
                          mine ? "bg-sky-600 text-white rounded-br-sm" : "bg-white/10 text-white rounded-bl-sm"
                        }`}
                      >
                        <div>{m.message}</div>
                        {m.journeyStageLabel && (
                          <div className="text-[10px] text-sky-200/80 mt-1">Stage: {m.journeyStageLabel}</div>
                        )}
                        {fu && <div className="text-[10px] text-amber-200 font-bold mt-1">{fu}</div>}
                        <div className="mt-1 flex items-center gap-1.5 text-[10px]">
                          <span className={mine ? "text-sky-200/70" : "text-white/35"}>{timeAgo(m.createdAt)}</span>
                          {mine && (
                            <span className="flex items-center gap-0.5" aria-label={`Status: ${status}`}>
                              <span className="text-sky-200/80" aria-hidden="true">✔</span>
                              {delivered && (
                                <span className={status === "read" ? "text-sky-200 font-bold" : "text-sky-200/80"} aria-hidden="true">
                                  ✔
                                </span>
                              )}
                              {status === "read" && <span className="text-sky-100/90 ml-0.5">Read</span>}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => void toggleServerFollowUp(m)}
                            aria-label={m.followUpStatus === "REQUESTED" ? "Resolve follow-up" : "Request follow-up"}
                            disabled={m.followUpStatus === "RESOLVED"}
                            className="ml-1 h-5 w-5 rounded-full border border-white/20 text-[9px] text-white/70 flex items-center justify-center hover:bg-white/10 disabled:opacity-40"
                          >
                            {m.followUpStatus === "REQUESTED" ? "✓" : "↻"}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}

                {visibleQueue.map((q) => {
                  const isPending = q.state === "PENDING";
                  const isRejected = q.state === "REJECTED";
                  const fu = formatFollowUp(q);
                  const deviceTime = new Date(q.createdAt).toLocaleTimeString("en-ZA", {
                    hour: "2-digit",
                    minute: "2-digit",
                  });
                  return (
                    <div key={q.id} className="flex justify-end">
                      <div className="max-w-[70%] px-4 py-2.5 rounded-2xl rounded-br-sm text-sm bg-sky-700/80 border border-white/15 text-white">
                        <div>{q.message}</div>
                        {q.journeyStageId && (
                          <div className="text-[10px] text-sky-200/80 mt-1">Stage: {q.journeyStageId}</div>
                        )}
                        {isRejected && q.rejection && (
                          <p className="text-[10px] text-rose-200 mt-1 font-bold">
                            NOT CONFIRMED — {q.rejection.message}
                          </p>
                        )}
                        {fu && <div className="text-[10px] text-amber-200 font-bold mt-1">{fu}</div>}
                        <div className="mt-1 flex items-center gap-1.5 text-[10px] text-sky-200/70">
                          <span>{deviceTime} (device time)</span>
                          {isPending && <span className="font-bold text-amber-200">PENDING SYNC</span>}
                          <button
                            type="button"
                            onClick={() => {
                              if (q.followUp) resolveFollowUp(q.id);
                              else requestFollowUp(q.id, "dispatcher");
                            }}
                            aria-label={q.followUp ? "Resolve follow-up" : "Request follow-up"}
                            disabled={q.resolvedAt !== undefined}
                            className="h-5 w-5 rounded-full border border-white/20 text-[9px] text-white/70 flex items-center justify-center hover:bg-white/10 disabled:opacity-40"
                          >
                            {q.followUp ? "✓" : "↻"}
                          </button>
                          {isRejected && (
                            <button
                              type="button"
                              onClick={() => removeMessage(q.id)}
                              aria-label="Dismiss rejected message"
                              className="h-5 w-5 rounded-full border border-white/20 text-white/70 flex items-center justify-center hover:bg-white/10"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </>
            )}
            <div ref={bottomRef} />
          </div>

          {/* Compose */}
          <div className="px-5 py-4 border-t border-white/8 bg-black/20 shrink-0">
            {!online && (
              <p role="status" className="text-amber-300 text-xs mb-2">
                Offline. Your message is queued and will send automatically when you&apos;re back online.
              </p>
            )}
            {sendStatus === "unconfirmed" && (
              <p role="alert" className="text-amber-300 text-xs mb-2">
                Delivery unconfirmed. Check the thread before resending: the driver may already have received it.
              </p>
            )}
            {sendStatus === "rejected" && (
              <p role="alert" className="text-rose-300 text-xs mb-2">
                The server rejected this message. Your draft is still here.
              </p>
            )}
            <input
              value={journeyStageText}
              onChange={(e) => setJourneyStageText(e.target.value)}
              placeholder="Journey stage (optional, e.g. border-crossing-3)"
              aria-label="Journey stage"
              className="w-full rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-xs text-white placeholder-white/30 focus:outline-none focus:border-sky-500/40 mb-2"
            />
            <div className="flex items-center gap-3">
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && !e.shiftKey && void send()}
                placeholder={`Message ${selectedDriver?.name ?? "driver"}…`}
                aria-label={`Message ${selectedDriver?.name ?? "driver"}`}
                className="flex-1 min-w-0 rounded-2xl bg-white/8 border border-white/10 px-4 py-3 text-sm text-white placeholder-white/30 focus:outline-none focus:border-sky-500/40"
                disabled={sending}
              />
              <button
                type="button"
                onClick={() => void send()}
                disabled={!text.trim() || sending}
                aria-label="Send message"
                className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl bg-sky-600 text-white hover:bg-sky-500 transition disabled:opacity-40"
              >
                <Send className="h-4 w-4" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
