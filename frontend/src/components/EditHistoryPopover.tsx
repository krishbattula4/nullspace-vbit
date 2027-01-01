import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { VersionRecord } from "../store/messageStore";
import {
  buildHistoryEntries,
  EDIT_UNDISPLAYABLE_VERSION_TEXT,
  formatVersionTime,
  type EditHistoryEntry,
} from "./messageEditUtils";
import "../pages/chat.css";

export interface EditHistoryPopoverProps {
  messageId: string;
  latestVersionNo: number;
  isOwn: boolean;
  isOpen: boolean;
  onToggle: (messageId: string) => void;
  onClose: () => void;
  /** Lazy IndexedDB reader; called ONLY when the popover is opened. Never hits the server. */
  getVersions: (messageId: string) => Promise<VersionRecord[]>;
  now?: () => Date;
}

/**
 * Displays the `edited (vN)` button on edited message bubbles (for both sender
 * and recipient) and opens a lazily loaded IndexedDB-only edit history popover.
 */
export function EditHistoryPopover({
  messageId,
  latestVersionNo,
  isOwn,
  isOpen,
  onToggle,
  onClose,
  getVersions,
  now = () => new Date(),
}: EditHistoryPopoverProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const wasOpenRef = useRef(false);
  const popoverId = useId();
  const titleId = useId();

  const [entries, setEntries] = useState<EditHistoryEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [desktopPos, setDesktopPos] = useState<CSSProperties | undefined>(undefined);

  // Position popover in viewport coordinates when rendered via portal so scrollable
  // or transformed timeline rows never clip the header or trap position: fixed.
  useLayoutEffect(() => {
    if (!isOpen) {
      setDesktopPos(undefined);
      return;
    }
    const updatePosition = () => {
      if (typeof window === "undefined" || window.innerWidth <= 640) {
        setDesktopPos(undefined);
        return;
      }
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const margin = 12;
      const popWidth = Math.min(320, window.innerWidth - margin * 2);
      const preferredLeft = isOwn ? rect.right - popWidth : rect.left;
      const left = Math.max(margin, Math.min(preferredLeft, window.innerWidth - popWidth - margin));
      const spaceAbove = rect.top - margin;
      const placeBelow = spaceAbove < 220 && window.innerHeight - rect.bottom > spaceAbove;
      if (placeBelow) {
        setDesktopPos({
          position: "fixed",
          top: `${Math.round(rect.bottom + 8)}px`,
          left: `${Math.round(left)}px`,
          width: `${Math.round(popWidth)}px`,
          right: "auto",
          bottom: "auto",
        });
      } else {
        setDesktopPos({
          position: "fixed",
          bottom: `${Math.round(window.innerHeight - rect.top + 8)}px`,
          left: `${Math.round(left)}px`,
          width: `${Math.round(popWidth)}px`,
          right: "auto",
          top: "auto",
        });
      }
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [isOpen, isOwn]);

  // Move focus to the close button when opening, and return focus to the trigger when closing.
  useEffect(() => {
    if (!wasOpenRef.current && isOpen) {
      closeBtnRef.current?.focus();
    } else if (wasOpenRef.current && !isOpen) {
      const active = document.activeElement;
      if (
        !active ||
        active === document.body ||
        popoverRef.current?.contains(active)
      ) {
        triggerRef.current?.focus();
      }
    }
    wasOpenRef.current = isOpen;
  }, [isOpen]);

  // Read from IndexedDB ONLY when opened. Never query on render, never call the server, never log text.
  useEffect(() => {
    if (!isOpen) {
      return;
    }

    let cancelled = false;
    setLoading(true);
    setLoadError(false);

    void Promise.resolve()
      .then(() => getVersions(messageId))
      .then((records) => {
        if (cancelled) return;
        setEntries(buildHistoryEntries(records, latestVersionNo));
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setEntries(null);
        setLoadError(true);
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, messageId, latestVersionNo, getVersions]);

  // Close on Escape and outside click; return focus to the trigger button.
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        triggerRef.current?.focus();
      }
    };

    const handleOutsidePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      onClose();
      const active = document.activeElement;
      if (!active || active === document.body || popoverRef.current?.contains(active)) {
        triggerRef.current?.focus();
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    document.addEventListener("mousedown", handleOutsidePointerDown, true);
    document.addEventListener("touchstart", handleOutsidePointerDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      document.removeEventListener("mousedown", handleOutsidePointerDown, true);
      document.removeEventListener("touchstart", handleOutsidePointerDown, true);
    };
  }, [isOpen, onClose]);

  const referenceNow = isOpen ? now() : new Date();

  const dialogNode = isOpen ? (
    <div
      ref={popoverRef}
      id={popoverId}
      role="dialog"
      aria-labelledby={titleId}
      style={desktopPos}
      className={`edit-history-popover ${
        isOwn ? "edit-history-popover-own" : "edit-history-popover-peer"
      }`}
    >
      <div className="edit-history-header">
        <h3 id={titleId} className="edit-history-title">
          Edit history
        </h3>
        <button
          ref={closeBtnRef}
          type="button"
          className="edit-history-close-btn"
          aria-label="Close edit history"
          onClick={() => {
            onClose();
            triggerRef.current?.focus();
          }}
        >
          &#x2715;
        </button>
      </div>

      {loading && (
        <p className="edit-history-status" role="status">
          Loading history...
        </p>
      )}

      {!loading && loadError && (
        <p className="edit-history-status" role="alert">
          {EDIT_UNDISPLAYABLE_VERSION_TEXT}
        </p>
      )}

      {!loading && !loadError && entries && (
        <ol
          className="edit-history-list"
          tabIndex={0}
          aria-label="Message versions"
        >
          {entries.map((entry) => {
            const timeText = formatVersionTime(entry.createdAt, referenceNow);
            return (
              <li
                key={entry.versionNo}
                className={`edit-history-item${
                  entry.isCurrent ? " edit-history-item-current" : ""
                }`}
                aria-current={entry.isCurrent ? "true" : undefined}
              >
                <div className="edit-history-item-meta">
                  <span className="edit-history-version-label">
                    v{entry.versionNo}
                  </span>
                  {entry.isCurrent && (
                    <span className="edit-history-current-badge">Current</span>
                  )}
                  {timeText && (
                    <span className="edit-history-time">{timeText}</span>
                  )}
                </div>
                <p
                  className={`edit-history-text${
                    entry.isUndisplayable ? " edit-history-text-unavailable" : ""
                  }`}
                >
                  {entry.displayText}
                </p>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  ) : null;

  return (
    <span className="edit-history-anchor">
      <button
        ref={triggerRef}
        type="button"
        className="timeline-edited-btn"
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? popoverId : undefined}
        onClick={() => onToggle(messageId)}
      >
        edited (v{latestVersionNo})
      </button>

      {dialogNode && typeof document !== "undefined"
        ? createPortal(dialogNode, document.body)
        : dialogNode}
    </span>
  );
}
