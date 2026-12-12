import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AuthError } from "../lib/auth";
import { useAuth } from "../lib/AuthContext";

interface LocationState {
  from?: {
    pathname?: string;
  };
}

interface LoginErrors {
  username?: string;
  password?: string;
  form?: string;
}

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();

  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [keepSignedIn, setKeepSignedIn] = useState(false);
  const [errors, setErrors] = useState<LoginErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const destination = (location.state as LocationState | null)?.from?.pathname || "/chat";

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

    setErrors({});
    setIsSubmitting(true);

    try {
      await login(trimmedUsername, password, keepSignedIn);
      navigate(destination, { replace: true });
    } catch (err) {
      if (err instanceof AuthError && (err.status === 401 || err.detail === "invalid_credentials")) {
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
    <section className="card auth-card">
      <h1>Log in</h1>
      <p className="muted">Sign in to continue to your encrypted conversations.</p>

      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        {errors.form && (
          <p className="form-error" role="alert">
            {errors.form}
          </p>
        )}

        <div className="form-group">
          <label htmlFor="login-username">Username</label>
          <input
            id="login-username"
            name="username"
            type="text"
            autoComplete="username"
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
          <input
            id="login-password"
            name="password"
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (errors.password) setErrors((prev) => ({ ...prev, password: undefined }));
            }}
            aria-invalid={Boolean(errors.password)}
            aria-describedby={errors.password ? "login-password-error" : undefined}
            disabled={isSubmitting}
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

        <button type="submit" className="btn-primary" disabled={isSubmitting}>
          {isSubmitting ? "Logging in..." : "Log in"}
        </button>
      </form>

      <p className="muted auth-footer">
        Need an account? <Link to="/register">Create one</Link>
      </p>
    </section>
  );
}
