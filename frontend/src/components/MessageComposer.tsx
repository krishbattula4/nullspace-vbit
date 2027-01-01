import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { MAX_TEXT_CHARS } from "../crypto/messagePayload";
import { ImagePrepError, prepareImage, type PreparedImage } from "../lib/imagePrep";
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
    sendMedia,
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

  // Staged photo (prepared on pick, never touches the text draft).
  const [preparedPhoto, setPreparedPhoto] = useState<PreparedImage | null>(null);
  const [photoPreviewUrl, setPhotoPreviewUrl] = useState<string | null>(null);
  const [isPreparingPhoto, setIsPreparingPhoto] = useState(false);
  const [isSendingPhoto, setIsSendingPhoto] = useState(false);
  const photoPreviewUrlRef = useRef<string | null>(null);
  const prepAbortRef = useRef<AbortController | null>(null);
  const prepSeqRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const activeConvRef = useRef(conversationId);
  activeConvRef.current = conversationId;
  const sendingPhotoGuardRef = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const clearStagedPhoto = () => {
    prepSeqRef.current += 1;
    prepAbortRef.current?.abort();
    prepAbortRef.current = null;
    setIsPreparingPhoto(false);
    setPreparedPhoto(null);
    if (photoPreviewUrlRef.current) {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(photoPreviewUrlRef.current);
      }
      photoPreviewUrlRef.current = null;
    }
    setPhotoPreviewUrl(null);
  };

  useEffect(() => {
    return () => {
      prepSeqRef.current += 1;
      prepAbortRef.current?.abort();
      prepAbortRef.current = null;
      if (photoPreviewUrlRef.current) {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(photoPreviewUrlRef.current);
        }
        photoPreviewUrlRef.current = null;
      }
    };
  }, []);

  const textareaId = useId();
  const errorId = useId();
  const countId = useId();

  const currentValue = isEditing ? editText : draft;

  useEffect(() => {
    setSendError(null);
    isComposingRef.current = false;
    clearStagedPhoto();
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

  const handlePickPhoto = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset immediately so picking the exact same file twice works.
    event.target.value = "";
    if (!file || isEditing || !isAuthenticated || missingLocalKeys) {
      return;
    }
    clearStagedPhoto();
    setSendError(null);
    setIsPreparingPhoto(true);
    const controller = new AbortController();
    prepAbortRef.current = controller;
    const seq = ++prepSeqRef.current;

    void prepareImage(file, { signal: controller.signal })
      .then((prepared) => {
        if (seq !== prepSeqRef.current || controller.signal.aborted) {
          return;
        }
        const url =
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(prepared.blob)
            : null;
        photoPreviewUrlRef.current = url;
        setPhotoPreviewUrl(url);
        setPreparedPhoto(prepared);
        setIsPreparingPhoto(false);
      })
      .catch((err) => {
        if (seq !== prepSeqRef.current || controller.signal.aborted) {
          return;
        }
        setIsPreparingPhoto(false);
        if (err instanceof ImagePrepError && err.code === "aborted") {
          return;
        }
        setSendError(
          err instanceof Error
            ? err.message
            : "This photo couldn't be read. Try a JPEG, PNG, WebP, or GIF image.",
        );
      });
  };

  const handleSendPhoto = () => {
    if (
      !preparedPhoto ||
      !sendMedia ||
      sendingPhotoGuardRef.current ||
      isSendingPhoto ||
      isPreparingPhoto ||
      !isAuthenticated ||
      missingLocalKeys
    ) {
      return;
    }
    const photoToSend = preparedPhoto;
    const targetConvId = conversationId;
    let bubbleCreated = false;
    sendingPhotoGuardRef.current = true;
    setIsSendingPhoto(true);
    setSendError(null);
    clearStagedPhoto();
    // Never clear or send the typed text draft.
    void sendMedia(targetConvId, photoToSend, {
      onBubbleCreated: () => {
        bubbleCreated = true;
        sendingPhotoGuardRef.current = false;
        setIsSendingPhoto(false);
      },
    })
      .then((result) => {
        if (!result.ok && !bubbleCreated && !result.hasBubble && activeConvRef.current === targetConvId) {
          setSendError(result.error);
        }
      })
      .catch(() => {
        if (!bubbleCreated && activeConvRef.current === targetConvId) {
          setSendError("Couldn't send this photo. Please try again.");
        }
      })
      .finally(() => {
        if (!bubbleCreated) {
          sendingPhotoGuardRef.current = false;
          setIsSendingPhoto(false);
        }
      });
  };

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

      {!isEditing && (isPreparingPhoto || preparedPhoto) && (
        <div className="composer-photo-preview" role="region" aria-label="Selected photo preview">
          {isPreparingPhoto ? (
            <span className="composer-photo-preparing" role="status">
              Preparing photo&hellip;
            </span>
          ) : (
            <>
              {photoPreviewUrl && (
                <img
                  className="composer-photo-thumb"
                  src={photoPreviewUrl}
                  alt="Selected photo preview"
                />
              )}
              <div className="composer-photo-actions">
                <button
                  type="button"
                  className="btn-primary composer-photo-send-btn"
                  disabled={!isAuthenticated || missingLocalKeys || isSendingPhoto}
                  onClick={handleSendPhoto}
                >
                  Send photo
                </button>
                <button
                  type="button"
                  className="composer-photo-remove-btn"
                  onClick={() => {
                    clearStagedPhoto();
                    setSendError(null);
                    textareaRef.current?.focus();
                  }}
                >
                  Remove
                </button>
              </div>
            </>
          )}
        </div>
      )}

      <form className="composer-form" onSubmit={handleFormSubmit} noValidate>
        {!isEditing && sendMedia && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif"
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
              onChange={handlePickPhoto}
            />
            <button
              type="button"
              className="composer-photo-btn"
              aria-label="Attach photo"
              title="Attach photo"
              disabled={!isAuthenticated || missingLocalKeys}
              onClick={() => fileInputRef.current?.click()}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="3" width="18" height="18" rx="3" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <path d="m21 15-5-5L5 21" />
              </svg>
            </button>
          </>
        )}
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
