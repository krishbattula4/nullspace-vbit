import { Link } from "react-router-dom";
import { storeReturnDestination, validateReturnDestination } from "../lib/authRedirect";
import { Logo } from "./Logo";

export interface AuthSwitchProps {
  lead: string;
  label: string;
  to: "/login" | "/register";
  returnTo?: string | null;
}

function ArrowRightIcon() {
  return (
    <svg
      className="auth-door-arrow"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}

/**
 * Shared divider and outlined pill link switching between login and registration routes.
 */
export function AuthSwitch({ lead, label, to, returnTo }: AuthSwitchProps) {
  const safeReturnTo = validateReturnDestination(returnTo);

  return (
    <div className="auth-switch">
      <div className="auth-divider" aria-hidden="true">
        <span className="auth-divider-line" />
        <Logo size={18} className="auth-divider-logo" />
        <span className="auth-divider-line" />
      </div>
      <Link
        to={to}
        state={safeReturnTo ? { from: safeReturnTo } : undefined}
        onClick={() => {
          if (safeReturnTo) {
            storeReturnDestination(safeReturnTo);
          }
        }}
        className="auth-door"
      >
        <span className="auth-door-lead">{lead}</span>
        <span className="auth-door-action">
          <span className="auth-door-label">{label}</span>
          <ArrowRightIcon />
        </span>
      </Link>
    </div>
  );
}
