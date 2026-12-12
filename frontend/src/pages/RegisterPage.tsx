import { useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AuthError } from "../lib/auth";
import { useAuth } from "../lib/AuthContext";

const USERNAME_REGEX = /^[A-Za-z0-9_]+$/;
const MAX_PASSWORD_UTF8_BYTES = 72;
const textEncoder = new TextEncoder();

interface RegisterErrors {
  username?: string;
  displayName?: string;
  password?: string;
  confirmPassword?: string;
  form?: string;
}

function validateRegisterForm(
  username: string,
  displayName: string,
  password: string,
  confirmPassword: string,
): RegisterErrors {
  const errors: RegisterErrors = {};

  if (username.length < 3) {
    errors.username = "Username must be at least 3 characters.";
  } else if (username.length > 32) {
    errors.username = "Username must be at most 32 characters.";
  } else if (!USERNAME_REGEX.test(username)) {
    errors.username = "Username may only contain letters, digits, and underscores.";
  }

  const trimmedDisplayName = displayName.trim();
  if (trimmedDisplayName.length > 64) {
    errors.displayName = "Display name must be at most 64 characters.";
  }

  const passwordBytes = textEncoder.encode(password).length;
  if (password.length < 10) {
    errors.password = "Password must be at least 10 characters.";
  } else if (passwordBytes > MAX_PASSWORD_UTF8_BYTES) {
    errors.password = "Password must be at most 72 UTF-8 bytes.";
  } else if (username.length > 0 && password.toLowerCase() === username.toLowerCase()) {
    errors.password = "Password must not equal username.";
  }

  if (confirmPassword !== password) {
    errors.confirmPassword = "Passwords do not match.";
  }

  return errors;
}

export function RegisterPage() {
  const { register } = useAuth();
  const navigate = useNavigate();

  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [errors, setErrors] = useState<RegisterErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const validationErrors = validateRegisterForm(username, displayName, password, confirmPassword);
    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      return;
    }

    setErrors({});
    setIsSubmitting(true);

    try {
      await register({
        username,
        password,
        display_name: displayName.trim() || undefined,
      });
      navigate("/chat", { replace: true });
    } catch (err) {
      if (err instanceof AuthError) {
        if (err.status === 409 && err.detail === "username_taken") {
          setErrors({ username: "That username is already taken." });
        } else {
          setErrors({ form: err.message || "Registration failed. Please try again." });
        }
      } else {
        setErrors({ form: "Unable to create account. Please check your connection and try again." });
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <section className="card auth-card">
      <h1>Create account</h1>
      <p className="rule">What has been read cannot be silently removed.</p>

      <form className="auth-form" onSubmit={handleSubmit} noValidate>
        {errors.form && (
          <p className="form-error" role="alert">
            {errors.form}
          </p>
        )}

        <div className="form-group">
          <label htmlFor="register-username">Username</label>
          <input
            id="register-username"
            name="username"
            type="text"
            autoComplete="username"
            value={username}
            onChange={(e) => {
              setUsername(e.target.value);
              if (errors.username) setErrors((prev) => ({ ...prev, username: undefined }));
            }}
            aria-invalid={Boolean(errors.username)}
            aria-describedby={errors.username ? "register-username-error" : undefined}
            disabled={isSubmitting}
          />
          {errors.username && (
            <p id="register-username-error" className="field-error" role="alert">
              {errors.username}
            </p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="register-display-name">Display name (optional)</label>
          <input
            id="register-display-name"
            name="display_name"
            type="text"
            autoComplete="name"
            value={displayName}
            onChange={(e) => {
              setDisplayName(e.target.value);
              if (errors.displayName) setErrors((prev) => ({ ...prev, displayName: undefined }));
            }}
            aria-invalid={Boolean(errors.displayName)}
            aria-describedby={errors.displayName ? "register-display-name-error" : undefined}
            disabled={isSubmitting}
          />
          {errors.displayName && (
            <p id="register-display-name-error" className="field-error" role="alert">
              {errors.displayName}
            </p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="register-password">Password</label>
          <input
            id="register-password"
            name="password"
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              if (errors.password) setErrors((prev) => ({ ...prev, password: undefined }));
            }}
            aria-invalid={Boolean(errors.password)}
            aria-describedby={errors.password ? "register-password-error" : undefined}
            disabled={isSubmitting}
          />
          {errors.password && (
            <p id="register-password-error" className="field-error" role="alert">
              {errors.password}
            </p>
          )}
        </div>

        <div className="form-group">
          <label htmlFor="register-confirm-password">Confirm password</label>
          <input
            id="register-confirm-password"
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => {
              setConfirmPassword(e.target.value);
              if (errors.confirmPassword) {
                setErrors((prev) => ({ ...prev, confirmPassword: undefined }));
              }
            }}
            aria-invalid={Boolean(errors.confirmPassword)}
            aria-describedby={errors.confirmPassword ? "register-confirm-password-error" : undefined}
            disabled={isSubmitting}
          />
          {errors.confirmPassword && (
            <p id="register-confirm-password-error" className="field-error" role="alert">
              {errors.confirmPassword}
            </p>
          )}
        </div>

        <button type="submit" className="btn-primary" disabled={isSubmitting}>
          {isSubmitting ? "Creating account..." : "Create account"}
        </button>
      </form>

      <p className="muted auth-footer">
        Already have an account? <Link to="/login">Log in</Link>
      </p>
    </section>
  );
}
