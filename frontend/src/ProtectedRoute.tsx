import type { ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { getRefreshToken } from "./lib/auth";
import { useAuth } from "./lib/AuthContext";

export function ProtectedRoute({ children }: { children?: ReactNode }) {
  const { isAuthenticated, isLoading, isOffline, authEndReason } = useAuth();
  const location = useLocation();

  if (isLoading) {
    return (
      <section className="card" aria-busy="true">
        <p className="muted">Restoring session...</p>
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

  return <>{children ?? <Outlet />}</>;
}
