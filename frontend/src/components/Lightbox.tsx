import { useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";

export interface LightboxProps {
  src: string;
  alt: string;
  onClose: () => void;
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Lightbox({ src, alt, onClose, returnFocusRef }: LightboxProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();
  const prevFocusedRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const capturedReturnTarget =
      returnFocusRef?.current ?? (document.activeElement as HTMLElement | null);
    prevFocusedRef.current = capturedReturnTarget;
    closeBtnRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = Array.from(
          dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      const target = capturedReturnTarget ?? prevFocusedRef.current;
      if (target && typeof target.focus === "function" && target.isConnected) {
        target.focus();
      }
    };
  }, [onClose, returnFocusRef]);

  return createPortal(
    <div
      className="lightbox-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="lightbox-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <h2 id={titleId} className="sr-only">
          {alt}
        </h2>
        <button
          ref={closeBtnRef}
          type="button"
          className="lightbox-close-btn"
          aria-label="Close photo"
          onClick={onClose}
        >
          <span aria-hidden="true">&#x2715;</span>
        </button>
        <img className="lightbox-image" src={src} alt={alt} />
      </div>
    </div>,
    document.body,
  );
}
