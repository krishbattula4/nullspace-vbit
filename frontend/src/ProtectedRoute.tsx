import type { ReactNode } from "react";
import { Navigate, Outlet, useLocation, useOutletContext } from "react-router-dom";
import { getRefreshToken } from "./lib/auth";
import { useAuth } from "./lib/AuthContext";
import { SLOW_LOADING_MESSAGE, useSlowLoadingMessage } from "./lib/useSlowLoadingMessage";

export function ProtectedRoute({ children }: { children?: ReactNode }) {
  const { isAuthenticated, isLoading, isOffline, authEndReason } = useAuth();
  const location = useLocation();
  const outletContext = useOutletContext();
  const slowMessage = useSlowLoadingMessage(isLoading);

  if (isLoading) {
    return (
      <section className="card" aria-busy="true">
        <p className="muted" role="status" aria-live="polite">
          {slowMessage ?? SLOW_LOADING_MESSAGE}
        </p>
      </section>
    );
  }

  if (!isAuthenticated) {
    if (isOffline && getRefreshToken()) {
      return (
        <section className="card" role="status">
          <p className="muted">Waiting for connection to restore your session...</p>
        </section>
      );
    }
    if (authEndReason === "logged_out") {
      return <Navigate to="/login" replace />;
    }
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: location, sessionExpired: authEndReason === "expired" }}
      />
    );
  }

  return <>{children ?? <Outlet context={outletContext} />}</>;
}
