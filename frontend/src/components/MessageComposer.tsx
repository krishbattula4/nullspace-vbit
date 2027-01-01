import {
  useCallback,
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
import {
  createVoiceRecorder,
  formatVoiceDuration,
  isVoiceRecordingSupported,
  MAX_RECORDING_MS,
  type RecordedVoice,
  type VoiceRecorder,
} from "../lib/voiceRecorder";
import type { ConnectionStatus } from "../messaging/transport";
import { useMessaging } from "../messaging/useMessaging";
import { StickerPicker } from "./StickerPicker";
import {
  claimActiveAudio,
  releaseActiveAudio,
  stopActiveAudioPlayback,
} from "../lib/activeAudio";
import "../pages/chat.css";

export const COMPOSER_MAX_HEIGHT_PX = 140;
export const CHAR_WARNING_THRESHOLD = 9_000;
export const MIC_POST_SEND_COOLDOWN_MS = 500;
export const VOICE_SEND_GUARD_MS = 600;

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
    sendSticker,
    sendMedia,
    sendVoice,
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

  // Voice recording & preview state.
  const [voiceSupported] = useState(() => isVoiceRecordingSupported());
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0);
  const [recordedVoice, setRecordedVoice] = useState<RecordedVoice | null>(null);
  const [voicePreviewUrl, setVoicePreviewUrl] = useState<string | null>(null);
  const [isSendingVoice, setIsSendingVoice] = useState(false);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
  const [previewCurrentSec, setPreviewCurrentSec] = useState(0);
  const [voiceAnnouncement, setVoiceAnnouncement] = useState("");

  const recorderRef = useRef<VoiceRecorder | null>(null);
  const timerIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const voicePreviewUrlRef = useRef<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const sendingVoiceGuardRef = useRef(false);
  const lastSendAtRef = useRef(0);
  const previewReadyAtRef = useRef(0);
  const pendingFocusRef = useRef<"mic" | "stop" | "send_voice" | null>(null);
  const micBtnRef = useRef<HTMLButtonElement | null>(null);
  const stopBtnRef = useRef<HTMLButtonElement | null>(null);
  const sendVoiceBtnRef = useRef<HTMLButtonElement | null>(null);
  const stickerBtnRef = useRef<HTMLButtonElement | null>(null);
  const [isStickerOpen, setIsStickerOpen] = useState(false);
  const stickerPanelId = useId();

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isComposingRef = useRef(false);
  const activeConvRef = useRef(conversationId);
  activeConvRef.current = conversationId;
  const sendingPhotoGuardRef = useRef(false);
  const [sendError, setSendError] = useState<string | null>(null);

  const stopTimerLoop = useCallback(() => {
    if (timerIntervalRef.current !== null) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
  }, []);

  const pausePreviewAudio = useCallback(() => {
    setIsPreviewPlaying(false);
    const el = previewAudioRef.current;
    if (el && !el.paused) {
      el.pause();
    }
  }, []);

  const clearStagedVoice = useCallback(() => {
    pausePreviewAudio();
    releaseActiveAudio(pausePreviewAudio);
    previewReadyAtRef.current = 0;
    setRecordedVoice(null);
    setPreviewCurrentSec(0);
    if (voicePreviewUrlRef.current) {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(voicePreviewUrlRef.current);
      }
      voicePreviewUrlRef.current = null;
    }
    setVoicePreviewUrl(null);
  }, [pausePreviewAudio]);

  const cancelAndClearVoice = useCallback(() => {
    stopTimerLoop();
    recorderRef.current?.cancel();
    setIsRecordingVoice(false);
    setRecordingElapsedMs(0);
    clearStagedVoice();
  }, [clearStagedVoice, stopTimerLoop]);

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

  // Focus management for voice recording controls (Correction #9: never focus textarea after send/delete/cancel).
  useEffect(() => {
    const target = pendingFocusRef.current;
    if (!target) return;
    if (target === "stop" && isRecordingVoice && stopBtnRef.current) {
      pendingFocusRef.current = null;
      stopBtnRef.current.focus();
    } else if (target === "send_voice" && recordedVoice && !isEditing && sendVoiceBtnRef.current) {
      pendingFocusRef.current = null;
      sendVoiceBtnRef.current.focus();
    } else if (target === "mic" && !isRecordingVoice && !recordedVoice && micBtnRef.current) {
      pendingFocusRef.current = null;
      micBtnRef.current.focus();
    }
  }, [isRecordingVoice, recordedVoice, isEditing]);

  // Guard the preview's Send button for 600 ms after the preview appears (without disabling focus).
  useEffect(() => {
    if (recordedVoice && !isEditing) {
      previewReadyAtRef.current = Date.now();
    }
  }, [recordedVoice, isEditing]);

  // Create/dispose recorder once.
  useEffect(() => {
    const recorder = createVoiceRecorder({
      onStateChange: (nextState) => {
        if (nextState === "recording") {
          setIsRecordingVoice(true);
          setRecordingElapsedMs(0);
          setVoiceAnnouncement("Recording started.");
          pendingFocusRef.current = "stop";
          stopTimerLoop();
          timerIntervalRef.current = setInterval(() => {
            // Correction #2: read elapsed time from the recorder's single performance.now clock.
            setRecordingElapsedMs(recorder.getElapsedMs());
          }, 200);
        } else if (nextState === "idle") {
          stopTimerLoop();
          setIsRecordingVoice(false);
          setRecordingElapsedMs(0);
        }
      },
      onComplete: (recorded) => {
        stopTimerLoop();
        const url =
          typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(recorded.blob)
            : null;
        if (voicePreviewUrlRef.current && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(voicePreviewUrlRef.current);
        }
        voicePreviewUrlRef.current = url;
        setVoicePreviewUrl(url);
        setPreviewCurrentSec(0);
        setRecordedVoice(recorded);
        setIsRecordingVoice(false);
        setRecordingElapsedMs(0);
        setSendError(null);
        previewReadyAtRef.current = Date.now();
        pendingFocusRef.current = "send_voice";
        setVoiceAnnouncement(
          recorded.autoStopped
            ? "60-second recording limit reached."
            : "Recording stopped.",
        );
      },
      onError: (err) => {
        stopTimerLoop();
        setIsRecordingVoice(false);
        setRecordingElapsedMs(0);
        setSendError(err.message);
        setVoiceAnnouncement(err.message);
        pendingFocusRef.current = "mic";
      },
    });
    recorderRef.current = recorder;

    return () => {
      stopTimerLoop();
      recorder.dispose();
      recorderRef.current = null;
      if (photoPreviewUrlRef.current) {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(photoPreviewUrlRef.current);
        }
        photoPreviewUrlRef.current = null;
      }
      if (voicePreviewUrlRef.current) {
        if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
          URL.revokeObjectURL(voicePreviewUrlRef.current);
        }
        voicePreviewUrlRef.current = null;
      }
      prepSeqRef.current += 1;
      prepAbortRef.current?.abort();
      prepAbortRef.current = null;
      releaseActiveAudio(pausePreviewAudio);
    };
  }, [pausePreviewAudio, stopTimerLoop]);

  const textareaId = useId();
  const errorId = useId();
  const countId = useId();

  const currentValue = isEditing ? editText : draft;

  useEffect(() => {
    setSendError(null);
    isComposingRef.current = false;
    clearStagedPhoto();
    cancelAndClearVoice();
    setIsStickerOpen(false);
    setVoiceAnnouncement("");
  }, [conversationId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Correction #3: starting to edit while recording stops and keeps the recording (preview hides during edit).
  // Bug fix #1: if permission prompt is still open ("requesting"), cancel so late permission stops tracks at once.
  useEffect(() => {
    if (!activeEdit) {
      setIsSavingEdit(false);
      return;
    }
    const recState = recorderRef.current?.getState();
    if (recState === "requesting") {
      recorderRef.current?.cancel();
    } else if (isRecordingVoice || recState === "recording") {
      recorderRef.current?.stop();
    }
    pendingFocusRef.current = null;
    pausePreviewAudio();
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
  const showStickerButton =
    Boolean(sendSticker) &&
    !isEditing &&
    !isRecordingVoice &&
    !recordedVoice;

  // Close the sticker panel on edit, recording, preview, lost connection, or missing keys
  // (unmounting StickerPicker cancels its 250 ms post-send close timer automatically).
  useEffect(() => {
    if (!showStickerButton || !isAuthenticated || missingLocalKeys) {
      setIsStickerOpen(false);
    }
  }, [showStickerButton, isAuthenticated, missingLocalKeys]);
  const isOverLimit = currentValue.length > MAX_TEXT_CHARS;
  const isNearLimit = currentValue.length >= CHAR_WARNING_THRESHOLD;
  const hasNonEmptyText = currentValue.trim().length > 0;
  const canSubmit =
    isAuthenticated &&
    !missingLocalKeys &&
    hasNonEmptyText &&
    !isOverLimit &&
    !isSavingEdit;
  const showMicButton =
    !isEditing &&
    !hasNonEmptyText &&
    !preparedPhoto &&
    !isPreparingPhoto &&
    !recordedVoice &&
    Boolean(sendVoice) &&
    voiceSupported;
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
    lastSendAtRef.current = Date.now();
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

  const handleCloseStickerPicker = useCallback((restoreFocus: boolean) => {
    setIsStickerOpen(false);
    if (restoreFocus) {
      stickerBtnRef.current?.focus();
    }
  }, []);

  const handleToggleStickerPicker = () => {
    if (!showStickerButton || !isAuthenticated || missingLocalKeys) {
      return;
    }
    setIsStickerOpen((prev) => {
      const next = !prev;
      if (next) {
        // Hide the on-screen keyboard on phones when opening the sticker panel.
        textareaRef.current?.blur();
      }
      return next;
    });
  };

  const handleSendSticker = (stickerId: string) => {
    if (!sendSticker || !isAuthenticated || missingLocalKeys) {
      return;
    }
    const result = sendSticker(conversationId, stickerId);
    if (result.ok) {
      setSendError(null);
    } else {
      setSendError(result.error);
    }
  };

  const handleStartVoice = () => {
    if (!showMicButton || !isAuthenticated || missingLocalKeys) {
      return;
    }
    // 500 ms post-send guard so double-tapping Send never starts recording.
    if (Date.now() - lastSendAtRef.current < MIC_POST_SEND_COOLDOWN_MS) {
      return;
    }
    stopActiveAudioPlayback();
    setSendError(null);
    void recorderRef.current?.start();
  };

  const handleCancelVoice = () => {
    cancelAndClearVoice();
    setSendError(null);
    setVoiceAnnouncement("Recording cancelled.");
    pendingFocusRef.current = "mic";
  };

  const handleStopVoice = () => {
    recorderRef.current?.stop();
  };

  const handleDeleteVoice = () => {
    clearStagedVoice();
    setSendError(null);
    setVoiceAnnouncement("Recording deleted.");
    pendingFocusRef.current = "mic";
  };

  const handleTogglePreviewPlay = () => {
    const el = previewAudioRef.current;
    if (!el || !voicePreviewUrl) return;
    if (isPreviewPlaying) {
      pausePreviewAudio();
      releaseActiveAudio(pausePreviewAudio);
      return;
    }
    claimActiveAudio(pausePreviewAudio);
    setIsPreviewPlaying(true);
    void Promise.resolve(el.play()).catch(() => {
      setIsPreviewPlaying(false);
      releaseActiveAudio(pausePreviewAudio);
    });
  };

  const handlePreviewSeek = (event: ChangeEvent<HTMLInputElement>) => {
    const nextSec = Number(event.target.value);
    if (Number.isNaN(nextSec)) return;
    setPreviewCurrentSec(nextSec);
    if (previewAudioRef.current) {
      previewAudioRef.current.currentTime = nextSec;
    }
  };

  const ignoreRepeatActivate = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
    }
  };

  const handleSendVoice = () => {
    if (
      !recordedVoice ||
      !sendVoice ||
      sendingVoiceGuardRef.current ||
      isSendingVoice ||
      !isAuthenticated ||
      missingLocalKeys
    ) {
      return;
    }
    // Prevent accidental send right after Stop turns into Send (focus stays on Send).
    if (Date.now() - previewReadyAtRef.current < VOICE_SEND_GUARD_MS) {
      return;
    }
    const voiceToSend = recordedVoice;
    const targetConvId = conversationId;
    let bubbleCreated = false;
    sendingVoiceGuardRef.current = true;
    lastSendAtRef.current = Date.now();
    setIsSendingVoice(true);
    setSendError(null);

    void sendVoice(targetConvId, voiceToSend, {
      onBubbleCreated: () => {
        bubbleCreated = true;
        sendingVoiceGuardRef.current = false;
        setIsSendingVoice(false);
        clearStagedVoice();
        pendingFocusRef.current = "mic";
      },
    })
      .then((result) => {
        // Keep the staged recording if sending was refused before a bubble exists (e.g. offline).
        if (!result.ok && !bubbleCreated && !result.hasBubble && activeConvRef.current === targetConvId) {
          setSendError(result.error);
        }
      })
      .catch(() => {
        if (!bubbleCreated && activeConvRef.current === targetConvId) {
          setSendError("Couldn't send this voice message. Please try again.");
        }
      })
      .finally(() => {
        if (!bubbleCreated) {
          sendingVoiceGuardRef.current = false;
          setIsSendingVoice(false);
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

    lastSendAtRef.current = Date.now();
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

  const previewDurationSec = recordedVoice
    ? Math.max(0.001, recordedVoice.durationMs / 1000)
    : 1;

  return (
    <div className="composer-wrap">
      {voiceAnnouncement && (
        <div className="sr-only" role="status" aria-live="polite">
          {voiceAnnouncement}
        </div>
      )}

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

      {isStickerOpen && showStickerButton && isAuthenticated && !missingLocalKeys && (
        <StickerPicker
          id={stickerPanelId}
          toggleButtonRef={stickerBtnRef}
          onSelect={handleSendSticker}
          onClose={handleCloseStickerPicker}
        />
      )}

      {!isEditing && isRecordingVoice ? (
        <div className="composer-voice-recording" role="region" aria-label="Recording voice message">
          <button
            type="button"
            className="composer-voice-cancel-btn"
            aria-label="Cancel recording"
            title="Cancel recording"
            onClick={handleCancelVoice}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" />
            </svg>
          </button>
          <span className="composer-voice-dot" aria-hidden="true" />
          <span className="composer-voice-timer" aria-label="Recording time">
            {formatVoiceDuration(recordingElapsedMs)} / {formatVoiceDuration(MAX_RECORDING_MS)}
          </span>
          <button
            ref={stopBtnRef}
            type="button"
            className="composer-voice-stop-btn"
            aria-label="Stop recording"
            title="Stop recording"
            onKeyDown={ignoreRepeatActivate}
            onClick={handleStopVoice}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <rect x="6" y="6" width="12" height="12" rx="2" />
            </svg>
          </button>
        </div>
      ) : !isEditing && recordedVoice ? (
        <div className="composer-voice-preview" role="region" aria-label="Voice message preview">
          {voicePreviewUrl && (
            <audio
              ref={previewAudioRef}
              src={voicePreviewUrl}
              preload="metadata"
              onPlay={() => {
                setIsPreviewPlaying(true);
                claimActiveAudio(pausePreviewAudio);
              }}
              onPause={(e) => {
                const el = e.currentTarget;
                if (!el.paused || el.ended) {
                  return;
                }
                setIsPreviewPlaying(false);
                releaseActiveAudio(pausePreviewAudio);
              }}
              onTimeUpdate={(e) => setPreviewCurrentSec(e.currentTarget.currentTime)}
              onEnded={() => {
                setIsPreviewPlaying(false);
                setPreviewCurrentSec(0);
                releaseActiveAudio(pausePreviewAudio);
              }}
            />
          )}
          <button
            type="button"
            className="composer-voice-delete-btn"
            aria-label="Delete recording"
            title="Delete recording"
            onClick={handleDeleteVoice}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 6h18" />
              <path d="M8 6V4h8v2" />
              <path d="M19 6l-1 14H6L5 6" />
            </svg>
          </button>
          <button
            type="button"
            className="audio-bubble-play-btn"
            aria-label={isPreviewPlaying ? "Pause preview" : "Play preview"}
            onClick={handleTogglePreviewPlay}
          >
            {isPreviewPlaying ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <rect x="6" y="4" width="4" height="16" rx="1" />
                <rect x="14" y="4" width="4" height="16" rx="1" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14Z" />
              </svg>
            )}
          </button>
          <div className="composer-voice-seek-wrap">
            <input
              type="range"
              className="audio-bubble-seek"
              min={0}
              max={previewDurationSec}
              step={0.1}
              value={Math.min(previewCurrentSec, previewDurationSec)}
              aria-label="Preview progress"
              onChange={handlePreviewSeek}
            />
            <span className="composer-voice-duration">
              {formatVoiceDuration(previewCurrentSec * 1000)} /{" "}
              {formatVoiceDuration(recordedVoice.durationMs)}
            </span>
          </div>
          <button
            ref={sendVoiceBtnRef}
            type="button"
            className="composer-send-btn"
            aria-label="Send voice message"
            title="Send voice message"
            disabled={!isAuthenticated || missingLocalKeys || isSendingVoice}
            onKeyDown={ignoreRepeatActivate}
            onClick={handleSendVoice}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 19V5" />
              <path d="m5 12 7-7 7 7" />
            </svg>
          </button>
        </div>
      ) : (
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
          <div className="composer-input-wrap">
            <textarea
              ref={textareaRef}
              id={textareaId}
              className={`composer-textarea${showStickerButton ? " composer-textarea-with-sticker" : ""}`}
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
            {showStickerButton && (
              <button
                ref={stickerBtnRef}
                type="button"
                className="composer-sticker-btn"
                aria-label="Choose a sticker"
                title="Choose a sticker"
                aria-expanded={isStickerOpen}
                aria-controls={stickerPanelId}
                disabled={!isAuthenticated || missingLocalKeys}
                onKeyDown={ignoreRepeatActivate}
                onClick={handleToggleStickerPicker}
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
                  <circle cx="12" cy="12" r="9" />
                  <path d="M8.5 14.5s1.3 2 3.5 2 3.5-2 3.5-2" />
                  <circle cx="9" cy="10" r="0.8" fill="currentColor" stroke="none" />
                  <circle cx="15" cy="10" r="0.8" fill="currentColor" stroke="none" />
                </svg>
              </button>
            )}
          </div>
          {showMicButton ? (
            <button
              ref={micBtnRef}
              type="button"
              className="composer-mic-btn"
              aria-label="Record voice message"
              title="Record voice message"
              disabled={!isAuthenticated || missingLocalKeys}
              onKeyDown={ignoreRepeatActivate}
              onClick={handleStartVoice}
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
                <rect x="9" y="3" width="6" height="11" rx="3" />
                <path d="M5 10a7 7 0 0 0 14 0" />
                <path d="M12 17v4" />
                <path d="M9 21h6" />
              </svg>
            </button>
          ) : (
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
          )}
        </form>
      )}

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
