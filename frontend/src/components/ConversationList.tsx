import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  dismissBackupReminderForSession,
  hasBackedUpKeys,
  isBackupReminderDismissed,
} from "../lib/backupState";
import {
  ChatApiError,
  createChatApi,
  MAX_USER_SEARCH_QUERY_LEN,
  MIN_USER_SEARCH_QUERY_LEN,
} from "../lib/chatApi";
import {
  UNDISPLAYABLE_MESSAGE_TEXT,
  type ChatPeer,
  type ConversationItem,
} from "../messaging/transport";
import { useMessaging } from "../messaging/useMessaging";
import type { VerificationState } from "../crypto/verification";
import { StatusDot } from "../verify/StatusDot";
import { Avatar } from "./Avatar";
import "../pages/chat.css";

export const USER_SEARCH_DEBOUNCE_MS = 250;

const defaultChatApi = createChatApi();

export interface ConversationListProps {
  /** Optional user search function override (defaults to `createChatApi().searchUsers`). */
  searchUsers?: (query: string, options?: { signal?: AbortSignal }) => Promise<ChatPeer[]>;
  /** Optional callback invoked after selecting or starting a conversation. */
  onSelectConversation?: (conversationId: string) => void;
  /** Debounce delay in milliseconds for remote user search (defaults to 250ms). */
  debounceMs?: number;
  /** Optional callback to open the "Share my ID" card from the empty state. */
  onShareId?: () => void;
}

function compareConversationsNewestFirst(a: ConversationItem, b: ConversationItem): number {
  const timeA = a.lastMessageAt ?? a.createdAt;
  const timeB = b.lastMessageAt ?? b.createdAt;
  if (timeA > timeB) return -1;
  if (timeA < timeB) return 1;
  if (a.id > b.id) return -1;
  if (a.id < b.id) return 1;
  return 0;
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function formatConversationTime(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";

  if (isSameLocalDay(date, now)) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (isSameLocalDay(date, yesterday)) {
    return "Yesterday";
  }

  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString([], { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

interface ConversationRowSubtitle {
  text: string;
  isPreview: boolean;
  isStatus: boolean;
}

function resolveConversationRowSubtitle(conv: ConversationItem): ConversationRowSubtitle {
  const preview = conv.lastMessagePreview;
  if (!preview) {
    return {
      text: `@${conv.peer.username}`,
      isPreview: false,
      isStatus: false,
    };
  }

  switch (preview.kind) {
    case "message": {
      const prefix = preview.isOwn
        ? preview.isFailed
          ? "Not sent: "
          : "You: "
        : "";
      return {
        text: `${prefix}${preview.text}`,
        isPreview: true,
        isStatus: false,
      };
    }
    case "sticker": {
      const prefix = preview.isOwn
        ? preview.isFailed
          ? "Not sent: "
          : "You: "
        : "";
      return {
        text: `${prefix}Sticker`,
        isPreview: true,
        isStatus: false,
      };
    }
    case "photo": {
      const prefix = preview.isOwn
        ? preview.isFailed
          ? "Not sent: "
          : "You: "
        : "";
      return {
        text: `${prefix}Photo`,
        isPreview: true,
        isStatus: false,
      };
    }
    case "voice": {
      const prefix = preview.isOwn
        ? preview.isFailed
          ? "Not sent: "
          : "You: "
        : "";
      return {
        text: `${prefix}Voice message`,
        isPreview: true,
        isStatus: false,
      };
    }
    case "deleted":
      return {
        text: "Message deleted",
        isPreview: true,
        isStatus: true,
      };
    case "retracted":
      return {
        text: "Message retracted",
        isPreview: true,
        isStatus: true,
      };
    case "decrypt_failed":
      return {
        text: UNDISPLAYABLE_MESSAGE_TEXT,
        isPreview: true,
        isStatus: true,
      };
    case "pending":
      return {
        text: "New message",
        isPreview: true,
        isStatus: false,
      };
  }
}

interface ConversationRowProps {
  conv: ConversationItem;
  isActive: boolean;
  trustState: VerificationState;
  onSelect: (conversationId: string) => void;
}

const ConversationRow = memo(function ConversationRow({
  conv,
  isActive,
  trustState,
  onSelect,
}: ConversationRowProps) {
  const timeLabel = formatConversationTime(conv.lastMessageAt);
  const subtitle = resolveConversationRowSubtitle(conv);
  const isUnread = conv.unreadCount > 0;
  // "New message" is unread by definition, even when the local unread count missed it (sent while offline).
  const isPreviewUnread = isUnread || conv.lastMessagePreview?.kind === "pending";
  const subtitleClassName = subtitle.isPreview
    ? `conv-item-preview${subtitle.isStatus ? " conv-item-preview-status" : ""}${isPreviewUnread ? " conv-item-preview-unread" : ""}`
    : "conv-item-username";

  return (
    <li>
      <button
        type="button"
        className={`conv-item-btn${isActive ? " conv-item-active" : ""}`}
        aria-current={isActive ? "page" : undefined}
        onClick={() => onSelect(conv.id)}
      >
        <Avatar
          seed={conv.peer.user_id}
          displayName={conv.peer.display_name}
          username={conv.peer.username}
          size="md"
          decorative
        />
        <span className="conv-item-body">
          <span className="conv-item-top">
            <span className="conv-item-name">{conv.peer.display_name}</span>
            {timeLabel && <span className="conv-item-time">{timeLabel}</span>}
          </span>
          <span className="conv-item-bottom">
            <span className={subtitleClassName}>{subtitle.text}</span>
            <span className="conv-item-indicators">
              <StatusDot state={trustState} />
              {isUnread && (
                <span
                  className="conv-unread-badge"
                  aria-label={`${conv.unreadCount} unread messages`}
                >
                  {conv.unreadCount > 99 ? "99+" : conv.unreadCount}
                </span>
              )}
            </span>
          </span>
        </span>
      </button>
    </li>
  );
});

export function ConversationList({
  searchUsers = defaultChatApi.searchUsers,
  onSelectConversation,
  debounceMs = USER_SEARCH_DEBOUNCE_MS,
  onShareId,
}: ConversationListProps) {
  const {
    conversations,
    conversationsLoading,
    conversationsError,
    activeConversationId,
    keysStatus,
    peerTrustStates,
    refreshConversations,
    startConversation,
  } = useMessaging();
  const navigate = useNavigate();
  const [reminderDismissed, setReminderDismissed] = useState<boolean>(() =>
    isBackupReminderDismissed(),
  );
  const backedUp = hasBackedUpKeys();
  const hasLocalKeys =
    keysStatus === "ok" || keysStatus === "skipped" || keysStatus === "failed";
  const showBackupReminder =
    hasLocalKeys && !backedUp && !reminderDismissed && conversations.length > 0;

  const [searchQuery, setSearchQuery] = useState("");
  const [userResults, setUserResults] = useState<ChatPeer[]>([]);
  const [isSearchingUsers, setIsSearchingUsers] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchCompletedFor, setSearchCompletedFor] = useState("");
  const [searchRetryTick, setSearchRetryTick] = useState(0);
  const [startingPeerId, setStartingPeerId] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  const trimmedQuery = searchQuery.trim();
  const isQueryTooShort =
    trimmedQuery.length > 0 && trimmedQuery.length < MIN_USER_SEARCH_QUERY_LEN;
  const isQueryTooLong = trimmedQuery.length > MAX_USER_SEARCH_QUERY_LEN;
  const canSearchUsers =
    trimmedQuery.length >= MIN_USER_SEARCH_QUERY_LEN &&
    trimmedQuery.length <= MAX_USER_SEARCH_QUERY_LEN;

  useEffect(() => {
    if (!canSearchUsers) {
      setUserResults([]);
      setIsSearchingUsers(false);
      setSearchError(null);
      setSearchCompletedFor("");
      return;
    }

    let cancelled = false;
    let controller: AbortController | null = null;
    setIsSearchingUsers(true);
    setSearchError(null);

    const timerId = globalThis.setTimeout(() => {
      if (cancelled) return;
      controller = new AbortController();
      void searchUsers(trimmedQuery, { signal: controller.signal })
        .then((users) => {
          if (cancelled) return;
          setUserResults(users);
          setSearchCompletedFor(trimmedQuery);
          setIsSearchingUsers(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          if (err instanceof DOMException && err.name === "AbortError") {
            return;
          }
          if (
            typeof err === "object" &&
            err !== null &&
            "name" in err &&
            (err as { name?: unknown }).name === "AbortError"
          ) {
            return;
          }
          setUserResults([]);
          setSearchCompletedFor("");
          setIsSearchingUsers(false);
          if (err instanceof ChatApiError && err.status === 429) {
            setSearchError(err.message);
          } else {
            setSearchError(
              err instanceof Error ? err.message : "Unable to search users right now.",
            );
          }
        });
    }, debounceMs);

    return () => {
      cancelled = true;
      globalThis.clearTimeout(timerId);
      controller?.abort();
    };
  }, [canSearchUsers, trimmedQuery, debounceMs, searchUsers, searchRetryTick]);

  const sortedConversations = useMemo(
    () => [...conversations].sort(compareConversationsNewestFirst),
    [conversations],
  );

  const filteredConversations = useMemo(() => {
    if (!trimmedQuery) return sortedConversations;
    const qLower = trimmedQuery.toLowerCase();
    return sortedConversations.filter(
      (conv) =>
        conv.peer.display_name.toLowerCase().includes(qLower) ||
        conv.peer.username.toLowerCase().includes(qLower),
    );
  }, [sortedConversations, trimmedQuery]);

  const existingPeerIds = useMemo(
    () => new Set(conversations.map((c) => c.peer.user_id)),
    [conversations],
  );

  const newUserResults = useMemo(
    () => userResults.filter((peer) => !existingPeerIds.has(peer.user_id)),
    [userResults, existingPeerIds],
  );

  const handleSelectConversation = useCallback(
    (conversationId: string) => {
      onSelectConversation?.(conversationId);
      navigate(`/chat/${conversationId}`);
    },
    [onSelectConversation, navigate],
  );

  const handleStartConversation = async (peer: ChatPeer) => {
    if (startingPeerId !== null) return;
    setStartingPeerId(peer.user_id);
    setStartError(null);
    try {
      const created = await startConversation(peer.user_id);
      setSearchQuery("");
      onSelectConversation?.(created.id);
      navigate(`/chat/${created.id}`);
    } catch (err) {
      setStartError(
        err instanceof Error ? err.message : "Unable to start conversation. Please try again.",
      );
    } finally {
      setStartingPeerId(null);
    }
  };

  const showInitialSkeleton = conversationsLoading && conversations.length === 0;
  const showInitialError = Boolean(conversationsError) && conversations.length === 0;
  const showEmptyConversations =
    !showInitialSkeleton &&
    !showInitialError &&
    !trimmedQuery &&
    sortedConversations.length === 0;
  const showNoMatches =
    Boolean(trimmedQuery) &&
    filteredConversations.length === 0 &&
    !isSearchingUsers &&
    !searchError &&
    (!canSearchUsers || (searchCompletedFor === trimmedQuery && newUserResults.length === 0));

  return (
    <aside className="conv-sidebar" aria-label="Conversations">
      <div className="conv-header">
        <h1 className="conv-title">Chat</h1>
        <div className="conv-search-wrap">
          <label className="sr-only" htmlFor="conv-search-input">
            Search conversations or users
          </label>
          <input
            id="conv-search-input"
            type="search"
            className="conv-search-input"
            placeholder="Search people or chats..."
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (startError) setStartError(null);
            }}
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              className="conv-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setSearchQuery("");
                setStartError(null);
              }}
            >
              &#x2715;
            </button>
          )}
        </div>
        {isQueryTooShort && (
          <p className="conv-search-hint">Type at least 2 characters to search for new users.</p>
        )}
        {isQueryTooLong && (
          <p className="conv-search-hint">Search query must be 32 characters or fewer.</p>
        )}
      </div>

      <div className="conv-scroll">
        {startError && (
          <div className="conv-error-box" role="alert">
            <p className="conv-error-text">{startError}</p>
          </div>
        )}

        {showInitialSkeleton && (
          <div className="conv-skeleton-list" aria-busy="true" aria-label="Loading conversations">
            <div className="conv-skeleton-row" />
            <div className="conv-skeleton-row" />
            <div className="conv-skeleton-row" />
            <div className="conv-skeleton-row" />
          </div>
        )}

        {showInitialError && (
          <div className="conv-error-box" role="alert">
            <p className="conv-error-text">{conversationsError}</p>
            <button
              type="button"
              className="btn-secondary conv-retry-btn"
              onClick={() => void refreshConversations()}
            >
              Try again
            </button>
          </div>
        )}

        {showEmptyConversations && (
          <div className="conv-state-box">
            <p className="conv-state-text">
              Ask your friend for their username, or share yours.
            </p>
            {onShareId && (
              <button
                type="button"
                className="btn-secondary conv-share-btn"
                onClick={onShareId}
              >
                Share my ID
              </button>
            )}
          </div>
        )}

        {filteredConversations.length > 0 && (
          <section aria-label="Conversation list">
            {trimmedQuery && <h2 className="conv-section-label">Conversations</h2>}
            <ul className="conv-list">
              {filteredConversations.map((conv) => (
                <ConversationRow
                  key={conv.id}
                  conv={conv}
                  isActive={conv.id === activeConversationId}
                  trustState={peerTrustStates?.[conv.peer.user_id] ?? "UNVERIFIED"}
                  onSelect={handleSelectConversation}
                />
              ))}
            </ul>
          </section>
        )}

        {canSearchUsers && (
          <section aria-label="People">
            <h2 className="conv-section-label">People</h2>
            {isSearchingUsers && (
              <div className="conv-skeleton-list" aria-busy="true" aria-label="Searching users">
                <div className="conv-skeleton-row" />
                <div className="conv-skeleton-row" />
              </div>
            )}

            {!isSearchingUsers && searchError && (
              <div className="conv-error-box" role="alert">
                <p className="conv-error-text">{searchError}</p>
                <button
                  type="button"
                  className="btn-secondary conv-retry-btn"
                  onClick={() => setSearchRetryTick((t) => t + 1)}
                >
                  Try again
                </button>
              </div>
            )}

            {!isSearchingUsers && !searchError && newUserResults.length > 0 && (
              <ul className="conv-list">
                {newUserResults.map((peer) => {
                  const isStarting = startingPeerId === peer.user_id;
                  return (
                    <li key={peer.user_id}>
                      <button
                        type="button"
                        className="conv-item-btn"
                        disabled={startingPeerId !== null}
                        onClick={() => void handleStartConversation(peer)}
                      >
                        <Avatar
                          seed={peer.user_id}
                          displayName={peer.display_name}
                          username={peer.username}
                          size="md"
                          decorative
                        />
                        <span className="conv-item-body">
                          <span className="conv-item-top">
                            <span className="conv-item-name">{peer.display_name}</span>
                            {isStarting && <span className="conv-item-time">Starting...</span>}
                          </span>
                          <span className="conv-item-bottom">
                            <span className="conv-item-username">@{peer.username}</span>
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {showNoMatches && (
          <div className="conv-state-box">
            <p className="conv-state-text">
              No conversations or users match &ldquo;{trimmedQuery}&rdquo;.
            </p>
          </div>
        )}
      </div>

      {showBackupReminder && (
        <div className="conv-backup-reminder" role="region" aria-label="Backup reminder">
          <p className="conv-backup-reminder-text">
            Back up your keys so you never lose your messages.{" "}
            <Link to="/backup" className="conv-backup-reminder-link">
              Back up now
            </Link>
          </p>
          <button
            type="button"
            className="conv-backup-dismiss-btn"
            aria-label="Dismiss backup reminder"
            onClick={() => {
              dismissBackupReminderForSession();
              setReminderDismissed(true);
            }}
          >
            &times;
          </button>
        </div>
      )}
    </aside>
  );
}
