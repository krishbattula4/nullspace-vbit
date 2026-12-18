import { stateLabel, type VerificationState } from "../crypto/verification";

export interface VerificationStateIconProps {
  state: VerificationState;
}

/**
 * Accessible geometric icon paired with text/colour so verification state
 * never relies on colour alone.
 */
export function VerificationStateIcon({ state }: VerificationStateIconProps) {
  if (state === "VERIFIED") {
    return (
      <svg
        className="verify-state-icon"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
      </svg>
    );
  }

  if (state === "KEY_CHANGED") {
    return (
      <svg
        className="verify-state-icon"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M8 2.2L14.2 13.2H1.8L8 2.2Z" />
        <path d="M8 6.4V9.4" />
        <circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none" />
      </svg>
    );
  }

  return (
    <svg
      className="verify-state-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d="M5.5 8H10.5" />
    </svg>
  );
}

export interface StatusDotProps {
  state?: VerificationState;
  className?: string;
}

/**
 * Displays a peer's local verification state as a dot, icon, and text label.
 */
export function StatusDot({ state = "UNVERIFIED", className }: StatusDotProps) {
  const { text, colour } = stateLabel(state);

  return (
    <span
      className={`verify-status-dot verify-status-${colour}${className ? ` ${className}` : ""}`}
      data-verification-state={state}
    >
      <span className="verify-dot-circle" aria-hidden="true" />
      <VerificationStateIcon state={state} />
      <span className="verify-status-text">{text}</span>
    </span>
  );
}
