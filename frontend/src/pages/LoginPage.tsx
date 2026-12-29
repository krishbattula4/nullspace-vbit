import { useEffect, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AuthSwitch } from "../components/AuthSwitch";
import { Logo } from "../components/Logo";
import { PasswordInput } from "../components/PasswordInput";
import { AuthError } from "../lib/auth";
import {
  clearSessionRedirectState,
  extractSessionExpiredFromState,
  getExplicitReturnDestination,
  getReturnDestinationFromLocation,
  readSessionExpiredFlag,
  resolvePostLoginDestination,
  SESSION_EXPIRED_MESSAGE,
  storeReturnDestination,
} from "../lib/authRedirect";
import { useAuth } from "../lib/AuthContext";

interface LoginErrors {
  username?: string;
  password?: string;
  form?: string;
}

export function LoginPage() {
  const { login, authEndReason } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [keepSignedIn, setKeepSignedIn] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [retrySeconds, setRetrySeconds] = useState(0);
  const [errors, setErrors] = useState<LoginErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const sessionExpired =
    authEndReason !== "logged_out" &&
    (extractSessionExpiredFromState(location.state) || readSessionExpiredFlag());
  const formError = retrySeconds > 0
    ? `Too many attempts. Try again in ${retrySeconds} seconds`
    : errors.form;
  const locationReturnTo = getReturnDestinationFromLocation(location);
  const returnTo = getExplicitReturnDestination(location);

  useEffect(() => {
    if (locationReturnTo) {
      storeReturnDestination(locationReturnTo);
    }
  }, [locationReturnTo]);

  useEffect(() => {
    try {
      window.localStorage.removeItem("nullspace.username");
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    if (retrySeconds <= 0) return;
    const timer = window.setTimeout(() => {
      setRetrySeconds((seconds) => Math.max(0, seconds - 1));
      if (retrySeconds === 1) setErrors((previous) => ({ ...previous, form: undefined }));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [retrySeconds]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const trimmedUsername = username.trim();
    const validationErrors: LoginErrors = {};
    if (!trimmedUsername) {
      validationErrors.username = "Username is required.";
    }
    if (!password) {
      validationErrors.password = "Password is required.";
    }

    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      return;
    }

    const postLoginDestination = resolvePostLoginDestination(location);
    setErrors({});
    setIsSubmitting(true);

    try {
      await login(trimmedUsername, password, keepSignedIn);
      clearSessionRedirectState();
      navigate(postLoginDestination, { replace: true });
    } catch (err) {
      if (err instanceof AuthError && err.status === 429) {
        const seconds = err.retryAfterSeconds ?? 30;
        setRetrySeconds(seconds);
        setErrors({ form: `Too many attempts. Try again in ${seconds} seconds` });
      } else if (err instanceof AuthError && (err.status === 401 || err.detail === "invalid_credentials")) {
        setErrors({ form: "Invalid username or password." });
      } else if (err instanceof AuthError) {
        setErrors({ form: err.message || "Unable to log in. Please try again." });
      } else {
        setErrors({ form: "Unable to log in. Please check your connection and try again." });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="auth-page">
      <Logo size={64} className="auth-logo" />
      <section className="card auth-card">
        <h1>Log in</h1>
      <p className="muted">Sign in to continue to your encrypted conversations.</p>

      {sessionExpired && (
        <p className="session-expired-notice" role="status">
          {SESSION_EXPIRED_MESSAGE}
        </p>
      )}

      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}

        <div className="form-group">
          <label htmlFor="login-username">Username</label>
          <input
            id="login-username"
            name="username"
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              if (errors.username) setErrors((prev) => ({ ...prev, username: undefined }));
            }}
            aria-invalid={Boolean(errors.username)}
            aria-describedby={errors.username ? "login-username-error" : undefined}
            disabled={isSubmitting}
          />
          {errors.username && (
            <p id="login-username-error" className="field-error" role="alert">
              {errors.username}
            </p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="login-password">Password</label>
          <PasswordInput
            id="login-password"
            name="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (errors.password) setErrors((prev) => ({ ...prev, password: undefined }));
            }}
            aria-invalid={Boolean(errors.password)}
            aria-describedby={errors.password ? "login-password-error" : undefined}
            disabled={isSubmitting}
            visible={showPassword}
            onToggle={() => setShowPassword((visible) => !visible)}
          />
          {errors.password && (
            <p id="login-password-error" className="field-error" role="alert">
              {errors.password}
            </p>
          )}
        </div>

        <div className="form-checkbox">
          <input
            id="login-keep-signed-in"
            name="keepSignedIn"
            type="checkbox"
            checked={keepSignedIn}
            onChange={(e) => setKeepSignedIn(e.target.checked)}
            disabled={isSubmitting}
          />
          <label htmlFor="login-keep-signed-in">Keep me signed in</label>
        </div>

        <button type="submit" className="btn-primary" disabled={isSubmitting || retrySeconds > 0}>
          {isSubmitting ? "Logging in..." : retrySeconds > 0 ? `Try again in ${retrySeconds} seconds` : "Log in"}
        </button>
      </form>

      <AuthSwitch
        lead="New to Nullspace?"
        label="Create your account"
        to="/register"
        returnTo={returnTo}
      />
      </section>
    </div>
  );
}
