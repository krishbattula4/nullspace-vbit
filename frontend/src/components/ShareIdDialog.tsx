import { useEffect, useId, useMemo, useRef, useState } from "react";
import { copyTextSafely } from "../lib/clipboard";
import { InviteQrCode } from "./InviteQrCode";

export interface ShareIdDialogProps {
  username: string;
  open: boolean;
  onClose: () => void;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function buildInviteUrl(username: string): string {
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin
      : "";
  return `${origin}/invite/${encodeURIComponent(username)}`;
}

/**
 * Accessible modal displaying the signed-in user's @username, copyable invite link,
 * and scannable QR code. Supports Escape to close, focus trapping, and focus restoration.
 */
export function ShareIdDialog({ username, open, onClose }: ShareIdDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const copyButtonRef = useRef<HTMLButtonElement>(null);
  const fallbackInputRef = useRef<HTMLInputElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const resetTimerRef = useRef<number | null>(null);

  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "fallback">("idle");

  const inviteUrl = useMemo(() => buildInviteUrl(username), [username]);

  useEffect(() => {
    if (!open) {
      setCopyStatus("idle");
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
      return;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const focusTimer = window.setTimeout(() => {
      copyButtonRef.current?.focus();
    }, 0);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }

      if (event.key === "Tab" && dialogRef.current) {
        const focusable = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null || el === document.activeElement);
        if (focusable.length === 0) return;

        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", handleKeyDown);
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = null;
      }
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [open, onClose]);

  useEffect(() => {
    if (copyStatus === "fallback") {
      fallbackInputRef.current?.focus();
      fallbackInputRef.current?.select();
    }
  }, [copyStatus]);

  if (!open) {
    return null;
  }

  const handleCopy = async () => {
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }

    const ok = await copyTextSafely(inviteUrl);
    if (ok) {
      setCopyStatus("copied");
      resetTimerRef.current = window.setTimeout(() => {
        setCopyStatus("idle");
        resetTimerRef.current = null;
      }, 2500);
    } else {
      setCopyStatus("fallback");
    }
  };

  return (
    <div
      className="share-dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="share-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
      >
        <div className="share-dialog-header">
          <h2 id={titleId} className="share-dialog-title">
            Share my ID
          </h2>
          <button
            type="button"
            className="share-dialog-close"
            aria-label="Close"
            onClick={onClose}
          >
            <span aria-hidden="true">&times;</span>
          </button>
        </div>

        <p id={descriptionId} className="share-dialog-subtitle muted">
          Share your username, link, or QR code so a friend can start a chat with you.
        </p>

        <div className="share-id-handle" data-testid="share-id-username">
          @{username}
        </div>

        <InviteQrCode url={inviteUrl} username={username} />

        <div className="share-link-section">
          <p className="share-link-text" data-testid="share-id-url">
            {inviteUrl}
          </p>
          <button
            ref={copyButtonRef}
            type="button"
            className="btn-primary share-copy-btn"
            onClick={() => void handleCopy()}
          >
            {copyStatus === "copied" ? "Copied" : "Copy link"}
          </button>

          <p className="sr-only" role="status" aria-live="polite">
            {copyStatus === "copied"
              ? "Invite link copied to clipboard."
              : copyStatus === "fallback"
                ? "Clipboard unavailable. Select and copy the link manually."
                : ""}
          </p>

          {copyStatus === "fallback" && (
            <div className="share-fallback-box">
              <label htmlFor="share-id-manual-link" className="share-fallback-label">
                Clipboard is unavailable. Copy this link manually:
              </label>
              <input
                ref={fallbackInputRef}
                id="share-id-manual-link"
                type="text"
                readOnly
                className="share-fallback-input"
                value={inviteUrl}
                onFocus={(e) => e.currentTarget.select()}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
