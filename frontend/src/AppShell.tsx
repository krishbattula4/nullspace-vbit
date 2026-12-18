import { Link, Outlet, useNavigate } from "react-router-dom";
import { Logo } from "./components/Logo";
import { useBackendHealth } from "./lib/api";
import { useAuth } from "./lib/AuthContext";
import { useTheme } from "./lib/ThemeContext";

function DevBackendHealth() {
  const health = useBackendHealth();
  return (
    <span className={`health health-${health.state}`} title={health.detail}>
      backend: {health.state}
    </span>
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

export function AppShell() {
  const { user, isOffline, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();
  const isDev = import.meta.env.DEV;

  const handleLogout = async () => {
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
              <Link to="/audit">Server audit</Link>
              {isDev && <Link to="/spike">Spike</Link>}
              <span className="user-badge" data-testid="authenticated-username">
                {user.username}
              </span>
              <button type="button" className="btn-logout" onClick={handleLogout}>
                Logout
              </button>
            </>
          ) : (
            <>
              <Link to="/login">Login</Link>
              <Link to="/register">Register</Link>
              {isDev && <Link to="/spike">Spike</Link>}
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
        {isDev && <DevBackendHealth />}
      </header>
      {isOffline && (
        <div className="offline-banner" role="status">
          Offline, reconnecting
        </div>
      )}
      <main className="content">
        <Outlet />
      </main>
    </div>
  );
}
