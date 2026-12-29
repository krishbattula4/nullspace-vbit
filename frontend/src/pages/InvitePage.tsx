import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Avatar } from "../components/Avatar";
import { ShareIdDialog } from "../components/ShareIdDialog";
import { useAuth } from "../lib/AuthContext";
import { INVITE_USERNAME_RE } from "../lib/authRedirect";
import { ChatApiError, createChatApi } from "../lib/chatApi";
import type { ChatPeer } from "../messaging/transport";
import { useMessaging } from "../messaging/useMessaging";

const defaultChatApi = createChatApi();

export interface InvitePageProps {
  /** Optional user search override for testing (defaults to `createChatApi().searchUsers`). */
  searchUsers?: (query: string, options?: { signal?: AbortSignal }) => Promise<ChatPeer[]>;
}

type LookupState =
  | { kind: "invalid" }
  | { kind: "self" }
  | { kind: "loading" }
  | { kind: "not_found" }
  | { kind: "error"; message: string }
  | { kind: "found"; peer: ChatPeer };

/**
 * Resolves `/invite/:username` links via exact case-insensitive username match against
 * `searchUsers` (which is prefix-based on the server) and asks for confirmation before
 * opening an existing conversation or creating a new one.
 */
export function InvitePage({ searchUsers = defaultChatApi.searchUsers }: InvitePageProps) {
  const { username = "" } = useParams<{ username?: string }>();
  const { user } = useAuth();
  const { conversations, startConversation } = useMessaging();
  const navigate = useNavigate();

  const [lookup, setLookup] = useState<LookupState>({ kind: "loading" });
  const [retryTick, setRetryTick] = useState(0);
  const [isStarting, setIsStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [isShareOpen, setIsShareOpen] = useState(false);

  const isValidFormat = INVITE_USERNAME_RE.test(username);
  const targetLower = username.toLowerCase();
  const isOwnLink = Boolean(
    isValidFormat && user && targetLower === user.username.toLowerCase(),
  );

  useEffect(() => {
    setStartError(null);
    setIsStarting(false);

    if (!isValidFormat) {
      setLookup({ kind: "invalid" });
      return;
    }

    if (isOwnLink) {
      setLookup({ kind: "self" });
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    setLookup({ kind: "loading" });

    void searchUsers(username, { signal: controller.signal })
      .then((results) => {
        if (cancelled) return;
        const exactMatch =
          results.find((peer) => peer.username.toLowerCase() === targetLower) ?? null;
        if (!exactMatch) {
          setLookup({ kind: "not_found" });
          return;
        }
        setLookup({ kind: "found", peer: exactMatch });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (
          (err instanceof DOMException && err.name === "AbortError") ||
          (typeof err === "object" &&
            err !== null &&
            "name" in err &&
            (err as { name?: unknown }).name === "AbortError")
        ) {
          return;
        }
        const message =
          err instanceof ChatApiError && err.status === 429
            ? err.message
            : "Couldn't check this invite link right now. Please try again.";
        setLookup({ kind: "error", message });
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [username, targetLower, isValidFormat, isOwnLink, searchUsers, retryTick]);

  const existingConversation = useMemo(() => {
    if (lookup.kind !== "found") return null;
    return conversations.find((conv) => conv.peer.user_id === lookup.peer.user_id) ?? null;
  }, [conversations, lookup]);

  const handleConfirm = async () => {
    if (lookup.kind !== "found" || isStarting) return;
    setStartError(null);

    const existing = conversations.find((conv) => conv.peer.user_id === lookup.peer.user_id);
    if (existing) {
      navigate(`/chat/${existing.id}`, { replace: true });
      return;
    }

    setIsStarting(true);
    try {
      const created = await startConversation(lookup.peer.user_id);
      navigate(`/chat/${created.id}`, { replace: true });
    } catch (err) {
      setStartError(
        err instanceof Error ? err.message : "Unable to start conversation. Please try again.",
      );
    } finally {
      setIsStarting(false);
    }
  };

  return (
    <section className="card invite-card" aria-label="Invite">
      {lookup.kind === "invalid" && (
        <div className="invite-body">
          <h1>Invalid invite link</h1>
          <p className="muted">
            This invite link isn&apos;t valid. Usernames must be 3 to 32 letters, numbers, or
            underscores.
          </p>
          <div className="invite-actions">
            <Link to="/chat" className="btn-primary invite-action-btn">
              Back to chats
            </Link>
          </div>
        </div>
      )}

      {lookup.kind === "self" && (
        <div className="invite-body">
          <h1>This is your own link</h1>
          <p className="muted">
            Share @{user?.username ?? username} with a friend so they can start a chat with you.
          </p>
          <div className="invite-actions">
            <button
              type="button"
              className="btn-primary invite-action-btn"
              onClick={() => setIsShareOpen(true)}
            >
              Share my ID
            </button>
            <Link to="/chat" className="btn-secondary invite-action-btn">
              Back to chats
            </Link>
          </div>
        </div>
      )}

      {lookup.kind === "loading" && (
        <div className="invite-body" role="status" aria-busy="true">
          <h1>Finding @{username}...</h1>
          <p className="muted">Checking that this username exists.</p>
        </div>
      )}

      {lookup.kind === "not_found" && (
        <div className="invite-body">
          <h1>User not found</h1>
          <p className="muted">
            We couldn&apos;t find <strong>@{username}</strong>. Double-check the username and try
            again.
          </p>
          <div className="invite-actions">
            <Link to="/chat" className="btn-primary invite-action-btn">
              Back to chats
            </Link>
          </div>
        </div>
      )}

      {lookup.kind === "error" && (
        <div className="invite-body" role="alert">
          <h1>Couldn&apos;t load invite</h1>
          <p className="muted">{lookup.message}</p>
          <div className="invite-actions">
            <button
              type="button"
              className="btn-primary invite-action-btn"
              onClick={() => setRetryTick((tick) => tick + 1)}
            >
              Retry
            </button>
            <Link to="/chat" className="btn-secondary invite-action-btn">
              Back to chats
            </Link>
          </div>
        </div>
      )}

      {lookup.kind === "found" && (
        <div className="invite-body">
          <Avatar
            seed={lookup.peer.user_id}
            displayName={lookup.peer.display_name}
            username={lookup.peer.username}
            size="lg"
            decorative
          />
          <h1>Start a chat with @{lookup.peer.username}?</h1>
          <p className="invite-peer-name">{lookup.peer.display_name}</p>
          {existingConversation && (
            <p className="muted">
              You already have a conversation with @{lookup.peer.username}.
            </p>
          )}
          {startError && (
            <p className="form-error invite-start-error" role="alert">
              {startError}
            </p>
          )}
          <div className="invite-actions">
            <button
              type="button"
              className="btn-primary invite-action-btn"
              disabled={isStarting}
              onClick={() => void handleConfirm()}
            >
              {isStarting
                ? "Opening..."
                : existingConversation
                  ? "Open chat"
                  : "Start chat"}
            </button>
            <Link to="/chat" className="btn-secondary invite-action-btn">
              Cancel
            </Link>
          </div>
        </div>
      )}

      {user && (
        <ShareIdDialog
          username={user.username}
          open={isShareOpen}
          onClose={() => setIsShareOpen(false)}
        />
      )}
    </section>
  );
}
