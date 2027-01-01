import { useEffect, useMemo, useState } from "react";
import { Link, useOutletContext, useParams } from "react-router-dom";
import type { AppShellOutletContext } from "../AppShell";
import type { VerificationState } from "../crypto/verification";
import { Avatar } from "../components/Avatar";
import { ChatTimeline } from "../components/ChatTimeline";
import { ConversationList } from "../components/ConversationList";
import { Logo } from "../components/Logo";
import { MessageComposer } from "../components/MessageComposer";
import type { ConnectionStatus } from "../messaging/transport";
import { useMessaging } from "../messaging/useMessaging";
import { HeaderBadge } from "../verify/HeaderBadge";
import { KeyChangedBanner } from "../verify/KeyChangedBanner";
import { VerifyNudge } from "../verify/VerifyNudge";
import "./chat.css";

function getConnectionBadge(status: ConnectionStatus): {
  label: string;
  className: string;
} | null {
  switch (status) {
    case "authenticated":
      return null;
    case "connecting":
    case "authenticating":
    case "reconnecting":
    case "disconnected":
    default:
      return { label: "Reconnecting\u2026", className: "chat-status-pill chat-status-warn" };
    case "auth_failed":
      return { label: "Please log in again", className: "chat-status-pill chat-status-error" };
  }
}

export function ChatPage() {
  const { conversationId } = useParams<{ conversationId?: string }>();
  const outletContext = useOutletContext<AppShellOutletContext | undefined>();
  const openShareId = outletContext?.openShareId;
  const {
    conversations,
    conversationsLoading,
    conversationsError,
    connectionStatus,
    keysStatus,
    session,
    peerTrustStates,
    peerKeyChangeTokens,
    timelines,
    setActiveConversation,
    refreshConversations,
  } = useMessaging();
  const [dismissedKeyChanges, setDismissedKeyChanges] = useState<Record<string, string>>({});
  const [messageCount, setMessageCount] = useState<number | null>(null);

  useEffect(() => {
    setActiveConversation(conversationId ?? null);
    return () => {
      setActiveConversation(null);
    };
  }, [conversationId, setActiveConversation]);

  const activeConversation = useMemo(
    () =>
      conversationId
        ? conversations.find((conv) => conv.id === conversationId) ?? null
        : null,
    [conversationId, conversations],
  );

  const activeTimeline = conversationId ? timelines[conversationId] : undefined;
  const activeTimelineCount = activeTimeline?.messages.length ?? 0;
  const lastTimelineMsg =
    activeTimelineCount > 0 ? activeTimeline!.messages[activeTimelineCount - 1] : undefined;
  const timelineCountKey = `${activeTimelineCount}:${lastTimelineMsg?.id ?? ""}:${lastTimelineMsg?.status ?? ""}`;
  const connectionBadge = getConnectionBadge(connectionStatus);
  const missingLocalKeys = keysStatus === "missing_local_keys";
  const activePeerId = activeConversation?.peer.user_id ?? null;
  const rawActiveTrustState: VerificationState | undefined = activePeerId
    ? peerTrustStates?.[activePeerId]
    : undefined;
  const activeTrustState: VerificationState = rawActiveTrustState ?? "UNVERIFIED";

  useEffect(() => {
    let cancelled = false;
    if (!conversationId || !session?.messageStore?.countMessages) {
      setMessageCount(null);
      return;
    }
    void session.messageStore
      .countMessages(conversationId)
      .then((count) => {
        if (!cancelled) {
          setMessageCount(count);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setMessageCount(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [session, conversationId, timelineCountKey]);
  const activeKeyChangeToken = activePeerId
    ? (peerKeyChangeTokens?.[activePeerId] ?? "key_changed")
    : "key_changed";
  const activePeerKeyChanged = Boolean(
    activeConversation &&
      activePeerId &&
      activeTrustState === "KEY_CHANGED" &&
      dismissedKeyChanges[activePeerId] !== activeKeyChangeToken,
  );

  const isLoadingMissingConversation =
    Boolean(conversationId) &&
    !activeConversation &&
    ((conversationsLoading && conversations.length === 0) ||
      Boolean(activeTimeline?.isLoadingInitial));

  const isErrorLoadingConversations =
    Boolean(conversationId) &&
    !activeConversation &&
    !isLoadingMissingConversation &&
    Boolean(conversationsError) &&
    conversations.length === 0;

  return (
    <section
      className={`chat-shell${conversationId ? " chat-has-active" : ""}`}
      aria-label="Chat workspace"
    >
      {missingLocalKeys && (
        <div
          className="chat-security-banner chat-security-banner-error chat-security-banner-missing-keys"
          role="alert"
        >
          <span>
            This account already has encryption keys on another browser or device, and this browser
            has none. Existing messages can&apos;t be displayed and sending is disabled to protect
            your identity.
          </span>
          <Link to="/restore" className="btn-secondary chat-banner-action">
            Restore from backup
          </Link>
        </div>
      )}

      <div className="chat-sidebar-pane">
        <ConversationList onShareId={openShareId} />
      </div>

      <div className="chat-main-pane">
        {!conversationId && (
          <div className="chat-welcome">
            <Logo size={96} className="chat-welcome-logo" />
            <h2>Select a conversation</h2>
            <p>
              Choose a conversation from the list or search for a username to start chatting.
            </p>
            {openShareId &&
              !conversationsLoading &&
              !conversationsError &&
              conversations.length === 0 && (
                <button
                  type="button"
                  className="btn-secondary chat-welcome-share-btn"
                  onClick={openShareId}
                >
                  Share my ID
                </button>
              )}
          </div>
        )}

        {conversationId && activeConversation && (
          <>
            <header
              className={`chat-pane-header chat-pane-header-active${connectionBadge ? " chat-pane-header-has-status" : ""}`}
            >
              <Link
                to="/chat"
                className="chat-back-btn"
                aria-label="Back to conversations"
              >
                <span aria-hidden="true">&#x2190;</span>
                <span className="chat-back-label">Back</span>
              </Link>
              <Avatar
                seed={activeConversation.peer.user_id}
                displayName={activeConversation.peer.display_name}
                username={activeConversation.peer.username}
                size="md"
                decorative
              />
              <div className="chat-header-peer">
                <h2 className="chat-header-name">{activeConversation.peer.display_name}</h2>
                <span className="chat-header-username">
                  @{activeConversation.peer.username}
                </span>
              </div>
              <div className="chat-header-badges">
                <HeaderBadge
                  state={activeTrustState}
                  to={`/chat/${encodeURIComponent(activeConversation.id)}/verify`}
                  peerName={activeConversation.peer.display_name}
                />
                {connectionBadge && (
                  <span className={connectionBadge.className} role="status" aria-live="polite">
                    {connectionBadge.label}
                  </span>
                )}
              </div>
            </header>

            {activePeerKeyChanged && activePeerId && (
              <KeyChangedBanner
                peerName={activeConversation.peer.display_name}
                conversationId={activeConversation.id}
                onDismiss={() =>
                  setDismissedKeyChanges((prev) => ({
                    ...prev,
                    [activePeerId]: activeKeyChangeToken,
                  }))
                }
              />
            )}

            <ChatTimeline
              conversationId={activeConversation.id}
              peer={activeConversation.peer}
            />
            <VerifyNudge
              userId={session?.userId ?? null}
              conversationId={activeConversation.id}
              trustState={rawActiveTrustState}
              messageCount={messageCount}
              disabled={missingLocalKeys}
            />
            <MessageComposer
              conversationId={activeConversation.id}
              peerDisplayName={activeConversation.peer.display_name}
            />
          </>
        )}

        {conversationId && !activeConversation && (
          <>
            <header
              className={`chat-pane-header${connectionBadge ? " chat-pane-header-has-status" : ""}`}
            >
              <Link
                to="/chat"
                className="chat-back-btn"
                aria-label="Back to conversations"
              >
                <span aria-hidden="true">&#x2190;</span>
                <span className="chat-back-label">Back</span>
              </Link>
              <div className="chat-header-peer">
                <h2 className="chat-header-name">Conversation</h2>
              </div>
              {connectionBadge && (
                <span className={connectionBadge.className} role="status" aria-live="polite">
                  {connectionBadge.label}
                </span>
              )}
            </header>

            {isLoadingMissingConversation && (
              <div
                className="timeline-skeleton-stack"
                style={{ padding: "1rem" }}
                aria-busy="true"
                aria-label="Loading conversation"
              >
                <div className="timeline-skeleton-bubble" />
                <div className="timeline-skeleton-bubble timeline-skeleton-bubble-own" />
                <div className="timeline-skeleton-bubble" />
              </div>
            )}

            {isErrorLoadingConversations && (
              <div className="chat-not-found" role="alert">
                <h2>Unable to load conversation</h2>
                <p>{conversationsError}</p>
                <div className="chat-state-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => void refreshConversations()}
                  >
                    Try again
                  </button>
                  <Link to="/chat" className="btn-secondary chat-state-link">
                    Back to conversations
                  </Link>
                </div>
              </div>
            )}

            {!isLoadingMissingConversation && !isErrorLoadingConversations && (
              <div className="chat-not-found" role="status">
                <h2>Conversation not found</h2>
                <p>
                  This conversation does not exist or you do not have access to it.
                </p>
                <div className="chat-state-actions">
                  <Link to="/chat" className="btn-primary chat-state-link">
                    Back to conversations
                  </Link>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => void refreshConversations()}
                  >
                    Refresh
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
