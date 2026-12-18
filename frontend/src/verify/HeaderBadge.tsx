import { Link } from "react-router-dom";
import { stateLabel, type VerificationState } from "../crypto/verification";
import { VerificationStateIcon } from "./StatusDot";

export interface HeaderBadgeProps {
  state: VerificationState;
  to: string;
  peerName?: string;
  className?: string;
}

/**
 * Tappable verification status pill rendered in the chat header, linking to
 * the conversation's safety-number verification screen.
 */
export function HeaderBadge({ state, to, peerName, className }: HeaderBadgeProps) {
  const { text, colour } = stateLabel(state);

  return (
    <Link
      to={to}
      className={`verify-header-badge verify-status-${colour}${className ? ` ${className}` : ""}`}
      data-verification-state={state}
      aria-label={peerName ? `${text} — verify ${peerName}` : text}
    >
      <span className="verify-dot-circle" aria-hidden="true" />
      <VerificationStateIcon state={state} />
      <span className="verify-status-text">{text}</span>
    </Link>
  );
}
