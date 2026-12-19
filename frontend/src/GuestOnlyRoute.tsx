import { useRef, type ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "./lib/AuthContext";
import { resolvePostLoginDestination } from "./lib/authRedirect";
import { SLOW_LOADING_MESSAGE, useSlowLoadingMessage } from "./lib/useSlowLoadingMessage";

export function GuestOnlyRoute({ children }: { children?: ReactNode }) {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();
  const slowMessage = useSlowLoadingMessage(isLoading);
  const returnDestinationRef = useRef<string | null>(null);

  if (isLoading) {
    return (
      <section className="card" aria-busy="true">
        <p className="muted" role="status" aria-live="polite">
          {slowMessage ?? SLOW_LOADING_MESSAGE}
        </p>
      </section>
    );
  }

  if (isAuthenticated) {
    const destination = returnDestinationRef.current ?? resolvePostLoginDestination(location);
    return <Navigate to={destination} replace />;
  }

  returnDestinationRef.current = resolvePostLoginDestination(location);

  return <>{children ?? <Outlet />}</>;
}
