import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { MAX_TEXT_CHARS } from "../crypto/messagePayload";
import type { ConnectionStatus } from "../messaging/transport";
import { useMessaging } from "../messaging/useMessaging";
import "../pages/chat.css";

export const COMPOSER_MAX_HEIGHT_PX = 140;
export const CHAR_WARNING_THRESHOLD = 9_000;

export interface MessageComposerProps {
  conversationId: string;
  peerDisplayName?: string;
}

function getConnectionNotice(status: ConnectionStatus): string | null {
  switch (status) {
    case "authenticated":
      return null;
    case "connecting":
      return "Connecting to messaging server... Drafts are saved while you type.";
    case "authenticating":
      return "Signing in to messaging... Drafts are saved while you type.";
    case "reconnecting":
      return "Reconnecting... You can keep typing; sending unlocks once connected.";
    case "auth_failed":
      return "Session expired. Please sign in again to send messages.";
    case "disconnected":
    default:
      return "Disconnected. Waiting to reconnect before sending.";
  }
}

export function MessageComposer({
  conversationId,
  peerDisplayName,
}: MessageComposerProps) {
  const { drafts, connectionStatus, keysStatus, sendMessage, setDraft } = useMessaging();
  const draft = drafts[conversationId] ?? "";

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const textareaId = useId();
  const errorId = useId();
  const countId = useId();

  useEffect(() => {
    setSendError(null);
    isComposingRef.current = false;
  }, [conversationId]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT_PX);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > COMPOSER_MAX_HEIGHT_PX ? "auto" : "hidden";
  }, [draft, conversationId]);

  const isAuthenticated = connectionStatus === "authenticated";
  const missingLocalKeys = keysStatus === "missing_local_keys";
  const isOverLimit = draft.length > MAX_TEXT_CHARS;
  const isNearLimit = draft.length >= CHAR_WARNING_THRESHOLD;
  const hasNonEmptyText = draft.trim().length > 0;
  const canSend = isAuthenticated && !missingLocalKeys && hasNonEmptyText && !isOverLimit;
  const connectionNotice = missingLocalKeys
    ? "Encryption keys are missing on this browser. Sending is disabled."
    : getConnectionNotice(connectionStatus);

  const submitMessage = () => {
    if (!isAuthenticated || missingLocalKeys) {
      return;
    }
    if (isOverLimit) {
      setSendError(
        `Message exceeds the ${MAX_TEXT_CHARS.toLocaleString()}-character limit.`,
      );
      return;
    }
    if (!hasNonEmptyText) {
      return;
    }

    const result = sendMessage(conversationId, draft);
    if (result.ok) {
      setSendError(null);
      textareaRef.current?.focus();
    } else {
      setSendError(result.error);
      textareaRef.current?.focus();
    }
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitMessage();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey) {
      return;
    }
    if (
      isComposingRef.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    ) {
      return;
    }
    event.preventDefault();
    submitMessage();
  };

  const describedBy = [
    sendError ? errorId : null,
    isNearLimit ? countId : null,
  ]
    .filter(Boolean)
    .join(" ");

  const labelText = peerDisplayName
    ? `Message ${peerDisplayName}`
    : "Message";

  return (
    <div className="composer-wrap">
      {connectionNotice && (
        <div className="composer-connection-banner" role="status" aria-live="polite">
          {connectionNotice}
        </div>
      )}

      {sendError && (
        <p id={errorId} className="composer-error" role="alert">
          {sendError}
        </p>
      )}

      <form className="composer-form" onSubmit={handleFormSubmit} noValidate>
        <label className="sr-only" htmlFor={textareaId}>
          {labelText}
        </label>
        <textarea
          ref={textareaRef}
          id={textareaId}
          className="composer-textarea"
          rows={1}
          placeholder={
            peerDisplayName ? `Message ${peerDisplayName}...` : "Type a message..."
          }
          value={draft}
          onChange={(e) => {
            setDraft(conversationId, e.target.value);
            if (sendError) setSendError(null);
          }}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
          aria-invalid={Boolean(sendError) || isOverLimit}
          aria-describedby={describedBy || undefined}
        />
        <button
          type="submit"
          className="composer-send-btn"
          aria-label="Send"
          disabled={!canSend}
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 19V5" />
            <path d="m5 12 7-7 7 7" />
          </svg>
        </button>
      </form>

      <div className="composer-footer-row">
        <p className="composer-hint">Enter to send, Shift+Enter for a new line</p>
        {isNearLimit && (
          <p
            id={countId}
            className={`composer-char-count${isOverLimit ? " composer-char-count-over" : ""}`}
            aria-live="polite"
          >
            {isOverLimit
              ? `Too long: ${draft.length.toLocaleString()} / ${MAX_TEXT_CHARS.toLocaleString()} characters`
              : `${draft.length.toLocaleString()} / ${MAX_TEXT_CHARS.toLocaleString()} characters`}
          </p>
        )}
      </div>
    </div>
  );
}
