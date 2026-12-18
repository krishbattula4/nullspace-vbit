import { forwardRef, useState, type InputHTMLAttributes } from "react";

export interface PasswordInputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "className"> {
  /** Optional controlled visibility state (defaults to independent local state). */
  visible?: boolean;
  /** Optional controlled toggle handler when `visible` is supplied. */
  onToggle?: () => void;
}

function EyeIcon({ visible }: { visible: boolean }) {
  if (visible) {
    return (
      <svg
        width="20"
        height="20"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-6.5 0-10-7-10-7a18.45 18.45 0 0 1 5.06-5.94" />
        <path d="M9.9 4.24A9.12 9.12 0 0 1 12 5c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19" />
        <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
        <path d="M2 2l20 20" />
      </svg>
    );
  }

  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export const PasswordInput = forwardRef<HTMLInputElement, PasswordInputProps>(
  function PasswordInput({ visible, onToggle, ...inputProps }, ref) {
    const [internalVisible, setInternalVisible] = useState(false);
    const isVisible = visible ?? internalVisible;
    const handleToggle = onToggle ?? (() => setInternalVisible((prev) => !prev));

    return (
      <div className="password-field">
        <input
          {...inputProps}
          ref={ref}
          type={isVisible ? "text" : "password"}
          className="password-input"
        />
        <button
          type="button"
          className="password-toggle-btn"
          aria-label={isVisible ? "Hide password" : "Show password"}
          aria-pressed={isVisible}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleToggle}
        >
          <EyeIcon visible={isVisible} />
        </button>
      </div>
    );
  },
);
