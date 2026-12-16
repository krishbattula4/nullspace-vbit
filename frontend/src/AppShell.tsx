import { Link, Outlet, useNavigate } from "react-router-dom";
import { useBackendHealth } from "./lib/api";
import { useAuth } from "./lib/AuthContext";
import { useTheme } from "./lib/ThemeContext";

export function AppShell() {
  const health = useBackendHealth();
  const { user, isOffline, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const navigate = useNavigate();

  const handleLogout = async () => {
    await logout();
    navigate("/login");
  };

  return (
    <div className="shell">
      <header className="topbar">
        <Link to="/chat" className="brand">
          Nullspace
        </Link>
        <nav>
          {user ? (
            <>
              <Link to="/chat">Chat</Link>
              <Link to="/audit">Server audit</Link>
              <Link to="/spike">Spike</Link>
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
              <Link to="/spike">Spike</Link>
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
          {theme === "dark" ? "Light" : "Dark"}
        </button>
        <span className={`health health-${health.state}`} title={health.detail}>
          backend: {health.state}
        </span>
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
