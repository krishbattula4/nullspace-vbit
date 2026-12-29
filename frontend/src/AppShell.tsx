import { useState } from "react";
import { Link, Outlet, useNavigate } from "react-router-dom";
import { Logo } from "./components/Logo";
import { ShareIdDialog } from "./components/ShareIdDialog";
import { useAuth } from "./lib/AuthContext";
import { useTheme } from "./lib/ThemeContext";

function ShareQrIcon() {
  return (
    <svg
      className="btn-share-trigger-icon"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <path d="M14 14h3v3h-3z" />
      <path d="M20 14h1v1" />
      <path d="M14 20h1v1" />
      <path d="M18 18h3v3h-3z" />
    </svg>
  );
}

function ThemeIcon({ theme }: { theme: "light" | "dark" }) {
  if (theme === "dark") {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
      </svg>
    );
  }
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
    </svg>
  );
}

export interface AppShellOutletContext {
  openShareId?: () => void;
}

export function AppShell() {
  const { user, isOffline, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const [isShareOpen, setIsShareOpen] = useState(false);

  const handleLogout = async () => {
    setIsShareOpen(false);
    await logout();
    navigate("/login");
  };

  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/chat" className="brand">
          <Logo size={24} showWordmark />
        </Link>
        <nav>
          {user ? (
            <>
              <Link to="/chat">Chat</Link>
              <Link to="/backup">Backup</Link>
              <Link to="/audit">Privacy audit</Link>
              <button
                type="button"
                className="user-badge btn-share-trigger"
                aria-label="Share my ID"
                onClick={() => setIsShareOpen(true)}
              >
                <ShareQrIcon />
                <span className="btn-share-trigger-name" data-testid="authenticated-username">
                  {user.username}
                </span>
              </button>
              <button type="button" className="btn-logout" onClick={handleLogout}>
                Logout
              </button>
            </>
          ) : (
            <>
              <Link to="/login">Login</Link>
              <Link to="/register">Register</Link>
            </>
          )}
        </nav>
        <button
          type="button"
          className="btn-theme-toggle"
          onClick={toggleTheme}
          aria-pressed={theme === "dark"}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
        >
          <ThemeIcon theme={theme} />
        </button>
      </header>
      {isOffline && (
        <div className="offline-banner" role="status">
          Offline, reconnecting
        </div>
      )}
      <main className="content">
        <Outlet
          context={{
            openShareId: user ? () => setIsShareOpen(true) : undefined,
          }}
        />
      </main>
      {user && (
        <ShareIdDialog
          username={user.username}
          open={isShareOpen}
          onClose={() => setIsShareOpen(false)}
        />
      )}
    </div>
  );
}
