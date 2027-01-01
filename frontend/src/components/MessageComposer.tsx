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
      return "Connecting\u2026";
    case "authenticating":
      return "Getting ready\u2026";
    case "reconnecting":
      return "Reconnecting... You can keep typing; sending unlocks once connected.";
    case "auth_failed":
      return "Session expired. Please sign in again to send messages.";
    case "disconnected":
    default:
      return "You're offline. We'll send once you're back.";
  }
}

export function MessageComposer({
  conversationId,
  peerDisplayName,
}: MessageComposerProps) {
  const {
    drafts,
    connectionStatus,
    keysStatus,
    editingTarget,
    sendMessage,
    setDraft,
    saveEdit,
    cancelEdit,
  } = useMessaging();
  const activeEdit =
    editingTarget && editingTarget.conversationId === conversationId
      ? editingTarget
      : null;
  const isEditing = activeEdit !== null;
  const draft = drafts[conversationId] ?? "";

  // Live edit text stays strictly local so keystrokes never trigger context or timeline re-renders.
  const [editText, setEditText] = useState("");
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const textareaId = useId();
  const errorId = useId();
  const countId = useId();

  const currentValue = isEditing ? editText : draft;

  useEffect(() => {
    setSendError(null);
    isComposingRef.current = false;
  }, [conversationId]);

  // Seed local edit buffer and focus textarea whenever a new edit target opens.
  useEffect(() => {
    if (!activeEdit) {
      setIsSavingEdit(false);
      return;
    }
    setEditText(activeEdit.initialText);
    setSendError(null);
    isComposingRef.current = false;
    const el = textareaRef.current;
    if (el) {
      el.focus();
      const len = activeEdit.initialText.length;
      if (typeof el.setSelectionRange === "function") {
        el.setSelectionRange(len, len);
      }
    }
  }, [activeEdit?.token]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, COMPOSER_MAX_HEIGHT_PX);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > COMPOSER_MAX_HEIGHT_PX ? "auto" : "hidden";
  }, [currentValue, conversationId, isEditing]);

  const isAuthenticated = connectionStatus === "authenticated";
  const missingLocalKeys = keysStatus === "missing_local_keys";
  const isOverLimit = currentValue.length > MAX_TEXT_CHARS;
  const isNearLimit = currentValue.length >= CHAR_WARNING_THRESHOLD;
  const hasNonEmptyText = currentValue.trim().length > 0;
  const canSubmit =
    isAuthenticated &&
    !missingLocalKeys &&
    hasNonEmptyText &&
    !isOverLimit &&
    !isSavingEdit;
  const connectionNotice = missingLocalKeys
    ? "Encryption keys are missing on this browser. Sending is disabled."
    : getConnectionNotice(connectionStatus);

  const handleCancelEdit = () => {
    setSendError(null);
    setIsSavingEdit(false);
    cancelEdit?.();
    textareaRef.current?.focus();
  };

  const submitMessage = () => {
    if (!isAuthenticated || missingLocalKeys || isSavingEdit) {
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

    if (isEditing && saveEdit) {
      setIsSavingEdit(true);
      void saveEdit(editText)
        .then((result) => {
          setIsSavingEdit(false);
          if (result.ok) {
            setSendError(null);
          } else {
            setSendError(result.error);
          }
          textareaRef.current?.focus();
        })
        .catch(() => {
          setIsSavingEdit(false);
          setSendError("Your edit couldn't be saved. Please try again.");
          textareaRef.current?.focus();
        });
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
    if (event.key === "Escape" && isEditing) {
      event.preventDefault();
      handleCancelEdit();
      return;
    }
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

  const labelText = isEditing
    ? "Editing message"
    : peerDisplayName
      ? `Message ${peerDisplayName}`
      : "Message";

  return (
    <div className="composer-wrap">
      {connectionNotice && (
        <div className="composer-connection-banner" role="status" aria-live="polite">
          {connectionNotice}
        </div>
      )}

      {isEditing && (
        <div className="composer-edit-banner" role="status" aria-live="polite">
          <span className="composer-edit-label">Editing message</span>
          <button
            type="button"
            className="composer-edit-cancel-btn"
            onClick={handleCancelEdit}
          >
            Cancel
          </button>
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
            isEditing
              ? "Edit your message..."
              : peerDisplayName
                ? `Message ${peerDisplayName}...`
                : "Type a message..."
          }
          value={currentValue}
          onChange={(e) => {
            if (isEditing) {
              setEditText(e.target.value);
            } else {
              setDraft(conversationId, e.target.value);
            }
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
          aria-label={isEditing ? "Save edit" : "Send"}
          disabled={!canSubmit}
        >
          {isEditing ? (
            <svg
              width="20"
              height="20"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M20 6 9 17l-5-5" />
            </svg>
          ) : (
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
          )}
        </button>
      </form>

      <div className="composer-footer-row">
        <p className="composer-hint">
          {isEditing
            ? "Enter to save, Esc to cancel, Shift+Enter for a new line"
            : "Enter to send, Shift+Enter for a new line"}
        </p>
        {isNearLimit && (
          <p
            id={countId}
            className={`composer-char-count${isOverLimit ? " composer-char-count-over" : ""}`}
            aria-live="polite"
          >
            {isOverLimit
              ? `Too long: ${currentValue.length.toLocaleString()} / ${MAX_TEXT_CHARS.toLocaleString()} characters`
              : `${currentValue.length.toLocaleString()} / ${MAX_TEXT_CHARS.toLocaleString()} characters`}
          </p>
        )}
      </div>
    </div>
  );
}
