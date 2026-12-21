import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  EMPTY_TIMELINE_STATE,
  type ChatPeer,
  type MessageDeliveryState,
  type TimelineMessage,
} from "../messaging/transport";
import { useMessaging } from "../messaging/useMessaging";
import { Avatar } from "./Avatar";
import "../pages/chat.css";

export const NEAR_BOTTOM_THRESHOLD_PX = 80;
export const MESSAGE_GROUP_WINDOW_MS = 5 * 60 * 1000;
const SCROLL_TOP_LOAD_THRESHOLD_PX = 40;

export interface ChatTimelineProps {
  conversationId: string;
  peer: ChatPeer;
  /** Optional current-time provider for deterministic day-separator tests. */
  now?: () => Date;
}

interface PendingScrollRestore {
  prevScrollHeight: number;
  prevScrollTop: number;
  prevFirstKey: string | null;
}

function compareMessagesChronological(a: TimelineMessage, b: TimelineMessage): number {
  if (a.createdAt < b.createdAt) return -1;
  if (a.createdAt > b.createdAt) return 1;
  const keyA = a.id ?? a.localKey;
  const keyB = b.id ?? b.localKey;
  if (keyA < keyB) return -1;
  if (keyA > keyB) return 1;
  return 0;
}

function getLocalDayKey(date: Date): string {
  if (Number.isNaN(date.getTime())) return "invalid";
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

function formatDayLabel(date: Date, today: Date): string {
  if (Number.isNaN(date.getTime())) return "";
  if (getLocalDayKey(date) === getLocalDayKey(today)) {
    return "Today";
  }
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (getLocalDayKey(date) === getLocalDayKey(yesterday)) {
    return "Yesterday";
  }
  if (date.getFullYear() === today.getFullYear()) {
    return date.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function formatMessageTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function getDeliveryLabel(msg: TimelineMessage): string {
  switch (msg.status) {
    case "SENDING":
      return "Sending";
    case "SENT":
      return "Sent";
    case "QUEUED":
      return "Queued";
    case "DELIVERED": {
      if (msg.deliveredAt) {
        const formatted = formatMessageTime(msg.deliveredAt);
        if (formatted) {
          return `Delivered at ${formatted}`;
        }
      }
      return "Delivered";
    }
    case "READ":
      return "Read";
    case "FAILED":
      return "Failed";
  }
}

function DeliveryStatusIndicator({ msg }: { msg: TimelineMessage }) {
  const status: MessageDeliveryState = msg.status;
  if (status === "FAILED") {
    return <span className="timeline-status-failed">Failed</span>;
  }

  const label = getDeliveryLabel(msg);
  const tickCount =
    status === "DELIVERED" || status === "READ"
      ? 2
      : status === "SENT" || status === "QUEUED"
        ? 1
        : 0;
  const stateClass =
    status === "SENDING"
      ? "timeline-status-sending"
      : status === "READ"
        ? "timeline-status-read"
        : status === "DELIVERED"
          ? "timeline-status-delivered"
          : "timeline-status-sent";

  return (
    <span
      className={`timeline-status-ticks ${stateClass}`}
      role="img"
      aria-label={label}
      title={label}
      data-delivery-status={status}
      data-tick-count={String(tickCount)}
    >
      {status === "SENDING" && (
        <svg
          width="14"
          height="14"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5.2V8.2L10.2 9.4" />
        </svg>
      )}
      {tickCount === 1 && (
        <svg
          width="18"
          height="14"
          viewBox="0 0 18 14"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.7}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.5 7.4L6.8 10.7L13.5 3.6" />
        </svg>
      )}
      {tickCount === 2 && (
        <svg
          width="18"
          height="14"
          viewBox="0 0 18 14"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.7}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M1.8 7.4L5.1 10.7L11.8 3.6" />
          <path d="M6.4 7.4L9.7 10.7L16.4 3.6" />
        </svg>
      )}
    </span>
  );
}

function resolveFailureText(msg: TimelineMessage): string {
  if (msg.errorCode === "rate_limited") {
    return "You're sending messages too quickly. Please wait a few seconds and try again.";
  }
  return msg.errorMessage && msg.errorMessage.trim().length > 0
    ? msg.errorMessage
    : "Message could not be sent.";
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function isElementNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_THRESHOLD_PX;
}

function scrollContainerToBottom(el: HTMLElement, behavior: ScrollBehavior): void {
  const effectiveBehavior: ScrollBehavior = prefersReducedMotion() ? "auto" : behavior;
  if (typeof el.scrollTo === "function") {
    el.scrollTo({ top: el.scrollHeight, behavior: effectiveBehavior });
  } else {
    el.scrollTop = el.scrollHeight;
  }
}

export function ChatTimeline({
  conversationId,
  peer,
  now = () => new Date(),
}: ChatTimelineProps) {
  const {
    timelines,
    connectionStatus,
    loadOlderMessages,
    retryLoadMessages,
    retryMessage,
    continueWithNewKey,
  } = useMessaging();
  const [continuingIds, setContinuingIds] = useState<Set<string>>(() => new Set());

  const timeline = timelines[conversationId] ?? EMPTY_TIMELINE_STATE;
  const sortedMessages = useMemo(
    () => [...timeline.messages].sort(compareMessagesChronological),
    [timeline.messages],
  );

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prevLastKeyRef = useRef<string | null>(null);
  const pendingScrollRestoreRef = useRef<PendingScrollRestore | null>(null);
  const committedRef = useRef<{
    convId: string;
    seeded: boolean;
    keys: Set<string>;
    animated: Set<string>;
  }>({
    convId: conversationId,
    seeded: false,
    keys: new Set(),
    animated: new Set(),
  });
  const [hasNewMessages, setHasNewMessages] = useState(false);

  // Reset scroll tracking cleanly when switching conversations.
  useEffect(() => {
    isNearBottomRef.current = true;
    prevLastKeyRef.current = null;
    pendingScrollRestoreRef.current = null;
    setHasNewMessages(false);
  }, [conversationId]);

  const triggerLoadOlder = () => {
    if (timeline.isLoadingOlder || timeline.isLoadingInitial || !timeline.hasMoreOlder) {
      return;
    }
    const el = scrollContainerRef.current;
    if (el) {
      pendingScrollRestoreRef.current = {
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
        prevFirstKey: sortedMessages[0]?.localKey ?? null,
      };
    }
    void loadOlderMessages(conversationId);
  };

  useLayoutEffect(() => {
    const committed = committedRef.current;
    if (committed.convId !== conversationId) {
      committed.convId = conversationId;
      committed.seeded = false;
      committed.keys = new Set();
      committed.animated = new Set();
    }

    if (!committed.seeded) {
      for (const m of sortedMessages) {
        committed.keys.add(m.localKey);
      }
      if (!timeline.isLoadingInitial) {
        committed.seeded = true;
      }
    } else {
      const isPrependedBatch =
        sortedMessages.length > 0 &&
        committed.keys.size > 0 &&
        !committed.keys.has(sortedMessages[0].localKey);
      const allowNewAnimation =
        !timeline.isLoadingInitial &&
        !timeline.isLoadingOlder &&
        !isPrependedBatch &&
        pendingScrollRestoreRef.current === null;

      for (const m of sortedMessages) {
        if (!committed.keys.has(m.localKey)) {
          committed.keys.add(m.localKey);
          if (allowNewAnimation) {
            committed.animated.add(m.localKey);
          }
        }
      }
    }
  }, [conversationId, sortedMessages, timeline.isLoadingInitial, timeline.isLoadingOlder]);

  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    // 1. Preserve scroll anchor after older messages are prepended.
    if (pendingScrollRestoreRef.current && !timeline.isLoadingOlder) {
      const restore = pendingScrollRestoreRef.current;
      pendingScrollRestoreRef.current = null;
      const firstKey = sortedMessages[0]?.localKey ?? null;
      if (firstKey !== null && firstKey !== restore.prevFirstKey) {
        const delta = el.scrollHeight - restore.prevScrollHeight;
        el.scrollTop = restore.prevScrollTop + delta;
        prevLastKeyRef.current = sortedMessages[sortedMessages.length - 1]?.localKey ?? null;
        return;
      }
    }

    if (sortedMessages.length === 0) {
      prevLastKeyRef.current = null;
      return;
    }

    const lastMsg = sortedMessages[sortedMessages.length - 1];
    const isInitialPopulate = prevLastKeyRef.current === null;
    const hasNewTailMessage = !isInitialPopulate && lastMsg.localKey !== prevLastKeyRef.current;

    if (isInitialPopulate) {
      scrollContainerToBottom(el, "auto");
      setHasNewMessages(false);
    } else if (hasNewTailMessage) {
      if (isNearBottomRef.current || lastMsg.isOwn) {
        scrollContainerToBottom(el, "smooth");
        setHasNewMessages(false);
      } else {
        setHasNewMessages(true);
      }
    }

    prevLastKeyRef.current = lastMsg.localKey;
  }, [sortedMessages, timeline.isLoadingOlder]);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const nearBottom = isElementNearBottom(el);
    isNearBottomRef.current = nearBottom;
    if (nearBottom && hasNewMessages) {
      setHasNewMessages(false);
    }

    if (
      el.scrollTop <= SCROLL_TOP_LOAD_THRESHOLD_PX &&
      timeline.hasMoreOlder &&
      !timeline.isLoadingOlder &&
      !timeline.isLoadingInitial
    ) {
      triggerLoadOlder();
    }
  };

  const handleJumpToLatest = () => {
    const el = scrollContainerRef.current;
    isNearBottomRef.current = true;
    setHasNewMessages(false);
    if (el) {
      scrollContainerToBottom(el, "smooth");
    }
  };

  const handleContinueWithNewKey = async (clientMsgId: string) => {
    setContinuingIds((prev) => {
      const next = new Set(prev);
      next.add(clientMsgId);
      return next;
    });
    try {
      await continueWithNewKey(conversationId, clientMsgId);
    } finally {
      setContinuingIds((prev) => {
        const next = new Set(prev);
        next.delete(clientMsgId);
        return next;
      });
    }
  };

  const today = now();
  const isInitialLoading = timeline.isLoadingInitial && sortedMessages.length === 0;
  const isInitialError = Boolean(timeline.error) && sortedMessages.length === 0;
  const isEmpty = !isInitialLoading && !isInitialError && sortedMessages.length === 0;
  const isConnected = connectionStatus === "authenticated";

  const committed = committedRef.current;
  const sameConv = committed.convId === conversationId;
  const isPrependedRender =
    sameConv &&
    committed.seeded &&
    sortedMessages.length > 0 &&
    committed.keys.size > 0 &&
    !committed.keys.has(sortedMessages[0].localKey);
  const canAnimateNewRender =
    sameConv &&
    committed.seeded &&
    !timeline.isLoadingInitial &&
    !timeline.isLoadingOlder &&
    !isPrependedRender &&
    pendingScrollRestoreRef.current === null;

  return (
    <div className="timeline-root">
      <div
        ref={scrollContainerRef}
        className="timeline-scroll"
        role="log"
        aria-label={`Messages with ${peer.display_name}`}
        aria-live="polite"
        onScroll={handleScroll}
      >
        {isInitialLoading && (
          <div className="timeline-skeleton-stack" aria-busy="true" aria-label="Loading messages">
            <div className="timeline-skeleton-bubble" />
            <div className="timeline-skeleton-bubble timeline-skeleton-bubble-own" />
            <div className="timeline-skeleton-bubble" />
            <div className="timeline-skeleton-bubble timeline-skeleton-bubble-own" />
          </div>
        )}

        {isInitialError && (
          <div className="conv-error-box" role="alert">
            <p className="conv-error-text">{timeline.error}</p>
            <button
              type="button"
              className="btn-secondary conv-retry-btn"
              onClick={() => void retryLoadMessages(conversationId)}
            >
              Try again
            </button>
          </div>
        )}

        {isEmpty && (
          <div className="timeline-empty-state">
            <p>No messages yet. Say hello to {peer.display_name}!</p>
          </div>
        )}

        {sortedMessages.length > 0 && (
          <>
            {timeline.error && (
              <div className="conv-error-box" role="alert">
                <p className="conv-error-text">{timeline.error}</p>
                <button
                  type="button"
                  className="btn-secondary conv-retry-btn"
                  onClick={triggerLoadOlder}
                >
                  Try again
                </button>
              </div>
            )}

            {timeline.hasMoreOlder && (
              <div className="timeline-load-older-wrap">
                <button
                  type="button"
                  className="btn-secondary timeline-load-older-btn"
                  disabled={timeline.isLoadingOlder}
                  aria-busy={timeline.isLoadingOlder}
                  onClick={triggerLoadOlder}
                >
                  {timeline.isLoadingOlder ? "Loading older messages..." : "Load older messages"}
                </button>
              </div>
            )}

            {sortedMessages.map((msg, idx) => {
              const currDate = new Date(msg.createdAt);
              const currDayKey = getLocalDayKey(currDate);
              const prevMsg = idx > 0 ? sortedMessages[idx - 1] : null;
              const prevDate = prevMsg ? new Date(prevMsg.createdAt) : null;
              const prevDayKey = prevDate ? getLocalDayKey(prevDate) : null;

              const showDaySeparator = idx === 0 || currDayKey !== prevDayKey;
              const dayLabel = showDaySeparator ? formatDayLabel(currDate, today) : "";

              const groupedWithPrev =
                !showDaySeparator &&
                prevMsg !== null &&
                prevDate !== null &&
                prevMsg.senderId === msg.senderId &&
                prevMsg.isOwn === msg.isOwn &&
                Math.abs(currDate.getTime() - prevDate.getTime()) <= MESSAGE_GROUP_WINDOW_MS;

              const nextMsg = idx < sortedMessages.length - 1 ? sortedMessages[idx + 1] : null;
              const nextDate = nextMsg ? new Date(nextMsg.createdAt) : null;
              const nextDayKey = nextDate ? getLocalDayKey(nextDate) : null;

              const groupedWithNext =
                nextMsg !== null &&
                nextDate !== null &&
                nextDayKey === currDayKey &&
                nextMsg.senderId === msg.senderId &&
                nextMsg.isOwn === msg.isOwn &&
                Math.abs(nextDate.getTime() - currDate.getTime()) <= MESSAGE_GROUP_WINDOW_MS;

              const isGroupStart = !groupedWithPrev;
              const isGroupEnd = !groupedWithNext;
              const isFailed = msg.status === "FAILED";
              const isSending = msg.status === "SENDING";
              const showTimestamp = isGroupEnd || isSending || isFailed;
              const showMeta = msg.isOwn || showTimestamp;
              const timeLabel = formatMessageTime(msg.createdAt);
              const isEntering =
                sameConv &&
                (committed.animated.has(msg.localKey) ||
                  (canAnimateNewRender && !committed.keys.has(msg.localKey)));

              return (
                <div key={msg.localKey} data-message-key={msg.localKey}>
                  {showDaySeparator && dayLabel && (
                    <div
                      className="timeline-day-sep"
                      role="separator"
                      aria-label={dayLabel}
                    >
                      <span>{dayLabel}</span>
                    </div>
                  )}

                  <div
                    className={`timeline-row ${msg.isOwn ? "timeline-row-own" : "timeline-row-peer"}${isGroupStart ? " timeline-row-group-start" : ""}${isEntering ? " timeline-row-enter" : ""}`}
                    data-group-start={isGroupStart ? "true" : "false"}
                    data-group-end={isGroupEnd ? "true" : "false"}
                  >
                    {!msg.isOwn && (
                      <div className="timeline-avatar-slot">
                        {isGroupStart && (
                          <Avatar
                            seed={peer.user_id}
                            displayName={peer.display_name}
                            username={peer.username}
                            size="sm"
                            decorative
                          />
                        )}
                      </div>
                    )}

                    <div className="timeline-msg-col">
                      <div
                        className={`timeline-bubble ${
                          msg.isOwn ? "timeline-bubble-own" : "timeline-bubble-peer"
                        }${isFailed ? " timeline-bubble-failed" : ""}${
                          msg.decodeFailed ? " timeline-bubble-undisplayable" : ""
                        }`}
                      >
                        {msg.decodeFailed ? "Message can't be displayed" : msg.text}
                      </div>

                      {showMeta && (
                        <div className="timeline-meta">
                          {showTimestamp && timeLabel && <span>{timeLabel}</span>}
                          {msg.isOwn && <DeliveryStatusIndicator msg={msg} />}
                        </div>
                      )}

                      {isFailed && (
                        <div className="timeline-error-row" role="alert">
                          <p className="timeline-error-msg">{resolveFailureText(msg)}</p>
                          {msg.clientMsgId && msg.errorCode === "identity_changed" && (
                            <button
                              type="button"
                              className="timeline-continue-key-btn"
                              disabled={!isConnected || continuingIds.has(msg.clientMsgId)}
                              onClick={() => void handleContinueWithNewKey(msg.clientMsgId!)}
                            >
                              {continuingIds.has(msg.clientMsgId)
                                ? "Retrying..."
                                : "Continue with new key"}
                            </button>
                          )}
                          {msg.clientMsgId && msg.errorCode !== "identity_changed" && (
                            <button
                              type="button"
                              className="timeline-retry-btn"
                              disabled={!isConnected}
                              aria-label="Retry sending message"
                              onClick={() => retryMessage(conversationId, msg.clientMsgId!)}
                            >
                              Retry
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </>
        )}
      </div>

      {hasNewMessages && (
        <button
          type="button"
          className="timeline-new-messages-btn"
          onClick={handleJumpToLatest}
        >
          <span aria-hidden="true">&#x2193; </span>New messages
        </button>
      )}
    </div>
  );
}
