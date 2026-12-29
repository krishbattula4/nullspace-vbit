import { useEffect, useRef, type ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "./lib/AuthContext";
import { clearSessionRedirectState, resolvePostLoginDestination } from "./lib/authRedirect";
import { SLOW_LOADING_MESSAGE, useSlowLoadingMessage } from "./lib/useSlowLoadingMessage";

export function GuestOnlyRoute({ children }: { children?: ReactNode }) {
  const { isAuthenticated, isLoading } = useAuth();
  const location = useLocation();
  const slowMessage = useSlowLoadingMessage(isLoading);
  const returnDestinationRef = useRef<string | null>(null);

  const redirectDestination =
    !isLoading && isAuthenticated
      ? (returnDestinationRef.current ?? resolvePostLoginDestination(location))
      : null;

  if (!isLoading && isAuthenticated && !returnDestinationRef.current) {
    returnDestinationRef.current = redirectDestination;
  }

  useEffect(() => {
    if (!isLoading && isAuthenticated) {
      clearSessionRedirectState();
    }
  }, [isLoading, isAuthenticated]);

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
    return <Navigate to={redirectDestination ?? "/chat"} replace />;
  }

  returnDestinationRef.current = resolvePostLoginDestination(location);

  return <>{children ?? <Outlet />}</>;
}
