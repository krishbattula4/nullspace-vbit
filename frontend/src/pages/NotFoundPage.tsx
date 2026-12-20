import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { Logo } from "../components/Logo";
import { useAuth } from "../lib/AuthContext";

export function NotFoundPage() {
  const { isAuthenticated } = useAuth();
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const targetPath = isAuthenticated ? "/chat" : "/login";
  const targetLabel = isAuthenticated ? "Go to chat" : "Go to login";

  return (
    <section className="auth-page state-page" aria-labelledby="not-found-heading">
      <div className="card auth-card state-card">
        <Logo size={48} className="auth-logo state-logo" />
        <h1 id="not-found-heading" ref={headingRef} tabIndex={-1}>
          This page doesn&apos;t exist
        </h1>
        <p className="muted state-card-copy">
          The link may be mistyped or the page may have moved.
        </p>
        <div className="state-card-actions">
          <Link to={targetPath} className="btn-primary state-action-link">
            {targetLabel}
          </Link>
        </div>
      </div>
    </section>
  );
}
