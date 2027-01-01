import { useEffect, useRef, type KeyboardEvent, type RefObject } from "react";
import { STICKERS } from "../lib/stickers";

export const STICKER_CLOSE_DELAY_MS = 250;
const COLUMNS = 4;

export interface StickerPickerProps {
  id: string;
  toggleButtonRef: RefObject<HTMLButtonElement | null>;
  onSelect: (stickerId: string) => void;
  onClose: (restoreFocus: boolean) => void;
}

export function StickerPicker({
  id,
  toggleButtonRef,
  onSelect,
  onClose,
}: StickerPickerProps) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const sentLockRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Focus the first sticker when opening so arrow keys work immediately (without opening the phone keyboard).
  useEffect(() => {
    itemRefs.current[0]?.focus();
    return () => {
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  // Close on outside click without pulling focus back to the sticker button.
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if (toggleButtonRef.current?.contains(target)) return;
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      onCloseRef.current(false);
    };
    document.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [toggleButtonRef]);

  const moveFocus = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(STICKERS.length - 1, nextIndex));
    itemRefs.current[clamped]?.focus();
  };

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      onClose(true);
    }
  };

  const handleItemKeyDown = (index: number, event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      return;
    }
    switch (event.key) {
      case "ArrowRight":
        event.preventDefault();
        moveFocus(index + 1);
        break;
      case "ArrowLeft":
        event.preventDefault();
        moveFocus(index - 1);
        break;
      case "ArrowDown":
        event.preventDefault();
        moveFocus(index + COLUMNS);
        break;
      case "ArrowUp":
        event.preventDefault();
        moveFocus(index - COLUMNS);
        break;
      case "Home":
        event.preventDefault();
        moveFocus(0);
        break;
      case "End":
        event.preventDefault();
        moveFocus(STICKERS.length - 1);
        break;
    }
  };

  const handlePick = (stickerId: string) => {
    // Ignore double-taps immediately; keep panel briefly so second tap never hits chat behind it.
    if (sentLockRef.current) {
      return;
    }
    sentLockRef.current = true;
    onSelect(stickerId);
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      onCloseRef.current(true);
    }, STICKER_CLOSE_DELAY_MS);
  };

  return (
    <div
      ref={panelRef}
      id={id}
      className="sticker-picker"
      role="dialog"
      aria-label="Stickers"
      onKeyDown={handlePanelKeyDown}
    >
      <div className="sticker-picker-grid">
        {STICKERS.map((sticker, index) => (
          <button
            key={sticker.id}
            ref={(el) => {
              itemRefs.current[index] = el;
            }}
            type="button"
            className="sticker-picker-item"
            aria-label={`Send sticker: ${sticker.name}`}
            title={sticker.name}
            onKeyDown={(e) => handleItemKeyDown(index, e)}
            onClick={() => handlePick(sticker.id)}
          >
            <img
              src={sticker.src}
              alt=""
              width={48}
              height={48}
              className="sticker-picker-img"
              draggable={false}
            />
          </button>
        ))}
      </div>
    </div>
  );
}
