import { useEffect, useRef } from "react";
import { useRouteError } from "react-router-dom";
import { Logo } from "../components/Logo";

export function RouteErrorPage() {
  const error = useRouteError();
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    try {
      console.error("[RouteError]", error);
    } catch {
      // Logging failure must never break the crash screen itself.
    }
  }, [error]);

  const handleReload = () => {
    try {
      window.location.reload();
    } catch {
      // Ignore reload errors in restricted environments.
    }
  };

  return (
    <main className="state-screen" aria-labelledby="route-error-heading">
      <div className="card auth-card state-card">
        <Logo size={48} className="auth-logo state-logo" />
        <h1 id="route-error-heading" ref={headingRef} tabIndex={-1}>
          Something went wrong
        </h1>
        <p className="muted state-card-copy">
          Please reload the page. Your messages are safe on this device.
        </p>
        <div className="state-card-actions">
          <button type="button" className="btn-primary" onClick={handleReload}>
            Reload
          </button>
          <a href="/" className="btn-secondary state-action-link">
            Go to start
          </a>
        </div>
      </div>
    </main>
  );
}
