import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AuthSwitch } from "../components/AuthSwitch";
import { Logo } from "../components/Logo";
import { PasswordInput } from "../components/PasswordInput";
import { AuthError } from "../lib/auth";
import {
  clearSessionRedirectState,
  getExplicitReturnDestination,
  getReturnDestinationFromLocation,
  resolvePostLoginDestination,
  storeReturnDestination,
} from "../lib/authRedirect";
import { useAuth } from "../lib/AuthContext";
import { evaluatePasswordRules, getFirstPasswordError } from "../lib/passwordPolicy";

const USERNAME_REGEX = /^[A-Za-z0-9_]+$/;

interface RegisterErrors {
  username?: string;
  displayName?: string;
  password?: string;
  confirmPassword?: string;
  form?: string;
}

function getUsernameValidationError(username: string): string | undefined {
  if (username.length < 3) {
    return "Username must be at least 3 characters.";
  }
  if (username.length > 32) {
    return "Username must be at most 32 characters.";
  }
  if (!USERNAME_REGEX.test(username)) {
    return "Username may only contain letters, digits, and underscores.";
  }
  return undefined;
}

function validateRegisterForm(
  username: string,
  displayName: string,
  password: string,
  confirmPassword: string,
): RegisterErrors {
  const errors: RegisterErrors = {};

  const usernameError = getUsernameValidationError(username);
  if (usernameError) {
    errors.username = usernameError;
  }

  const trimmedDisplayName = displayName.trim();
  if (trimmedDisplayName.length > 64) {
    errors.displayName = "Display name must be at most 64 characters.";
  }

  const passwordError = getFirstPasswordError(password, username);
  if (passwordError) {
    errors.password = passwordError;
  }

  if (confirmPassword !== password) {
    errors.confirmPassword = "Passwords do not match.";
  }

  return errors;
}

function formatServerValidationMessage(message: string): string {
  const cleaned = message
    .split("; ")
    .map((part) => part.replace(/^Value error,\s*/i, "").trim())
    .filter(Boolean)
    .join("; ");
  return cleaned || "Password does not meet the requirements.";
}

function ChecklistCheckIcon() {
  return (
    <svg
      className="status-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
    </svg>
  );
}

function ChecklistCrossIcon() {
  return (
    <svg
      className="status-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 4.5L11.5 11.5" />
      <path d="M11.5 4.5L4.5 11.5" />
    </svg>
  );
}

function ChecklistDotIcon() {
  return (
    <svg
      className="status-icon"
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="2.2" />
    </svg>
  );
}

export function RegisterPage() {
  const { register } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const locationReturnTo = getReturnDestinationFromLocation(location);
  const returnTo = getExplicitReturnDestination(location);

  useEffect(() => {
    if (locationReturnTo) {
      storeReturnDestination(locationReturnTo);
    }
  }, [locationReturnTo]);

  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [usernameHasTyped, setUsernameHasTyped] = useState(false);
  const [usernameBlurred, setUsernameBlurred] = useState(false);
  const [passwordBlurred, setPasswordBlurred] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [errors, setErrors] = useState<RegisterErrors>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  const usernameInputRef = useRef<HTMLInputElement>(null);
  const displayNameInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const confirmPasswordInputRef = useRef<HTMLInputElement>(null);
  const pendingFocusRef = useRef<"username" | "password" | null>(null);

  useEffect(() => {
    if (isSubmitting || !pendingFocusRef.current) return;
    const target = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (target === "username") {
      usernameInputRef.current?.focus();
    } else if (target === "password") {
      passwordInputRef.current?.focus();
    }
  }, [isSubmitting, errors]);

  const usernameLiveProblem =
    (usernameHasTyped && usernameBlurred) || submitAttempted
      ? getUsernameValidationError(username)
      : undefined;
  const displayedUsernameError = errors.username ?? usernameLiveProblem;
  const isUsernameValid =
    username.length > 0 && getUsernameValidationError(username) === undefined;

  const passwordRules = evaluatePasswordRules(password, username);
  const isOverByteLimit = !passwordRules.withinByteLimit;
  const displayedPasswordError =
    errors.password ?? (isOverByteLimit ? "Password is too long (72 bytes maximum)" : undefined);

  const showPasswordErrors = passwordBlurred || submitAttempted;
  const checklistItems = [
    { id: "length", label: "At least 10 characters", met: passwordRules.hasMinLength },
    { id: "uppercase", label: "One uppercase letter", met: passwordRules.hasUppercase },
    { id: "lowercase", label: "One lowercase letter", met: passwordRules.hasLowercase },
    {
      id: "special",
      label: "One special character (for example ! @ # $ ?)",
      met: passwordRules.hasSpecial,
    },
    {
      id: "username",
      label: "Not the same as your username",
      met: passwordRules.notEqualToUsername,
    },
  ] as const;

  const confirmHasText = confirmPassword.length > 0;
  const confirmMatches = confirmHasText && confirmPassword === password;

  const focusFirstInvalidField = (validationErrors: RegisterErrors) => {
    if (validationErrors.username) {
      usernameInputRef.current?.focus();
    } else if (validationErrors.displayName) {
      displayNameInputRef.current?.focus();
    } else if (validationErrors.password) {
      passwordInputRef.current?.focus();
    } else if (validationErrors.confirmPassword) {
      confirmPasswordInputRef.current?.focus();
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitAttempted(true);

    const validationErrors = validateRegisterForm(username, displayName, password, confirmPassword);
    if (Object.keys(validationErrors).length > 0) {
      setErrors(validationErrors);
      focusFirstInvalidField(validationErrors);
      return;
    }

    const postRegisterDestination = resolvePostLoginDestination(location);
    setErrors({});
    setIsSubmitting(true);

    try {
      await register({
        username,
        password,
        display_name: displayName.trim() || undefined,
      });
      clearSessionRedirectState();
      navigate(postRegisterDestination, { replace: true });
    } catch (err) {
      if (err instanceof AuthError) {
        if (err.status === 409 && err.detail === "username_taken") {
          pendingFocusRef.current = "username";
          setErrors({ username: "That username is already taken." });
        } else if (err.status === 422) {
          pendingFocusRef.current = "password";
          setErrors({ password: formatServerValidationMessage(err.message) });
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

  const passwordDescribedBy = [
    displayedPasswordError ? "register-password-error" : null,
    "register-password-checklist",
  ]
    .filter(Boolean)
    .join(" ");

  const confirmDescribedBy = errors.confirmPassword
    ? "register-confirm-password-error"
    : confirmHasText
      ? "register-confirm-password-feedback"
      : undefined;

  return (
    <div className="auth-page">
      <Logo size={64} className="auth-logo" />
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
              ref={usernameInputRef}
              id="register-username"
              name="username"
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              maxLength={32}
              value={username}
              onChange={(e) => {
                const sanitized = e.target.value.replace(/[^A-Za-z0-9_]/g, "").slice(0, 32);
                setUsername(sanitized);
                setUsernameHasTyped(true);
                if (errors.username) {
                  setErrors((prev) => ({ ...prev, username: undefined }));
                }
              }}
              onBlur={() => {
                if (usernameHasTyped) {
                  setUsernameBlurred(true);
                }
              }}
              aria-invalid={Boolean(displayedUsernameError)}
              aria-describedby="register-username-helper"
              disabled={isSubmitting}
            />
            {displayedUsernameError ? (
              <p
                id="register-username-helper"
                className="field-error"
                role="alert"
              >
                {displayedUsernameError}
              </p>
            ) : (
              <p
                id="register-username-helper"
                className={isUsernameValid ? "field-helper field-helper-valid" : "field-helper"}
              >
                {isUsernameValid && <ChecklistCheckIcon />}
                <span>3 to 32 characters: letters, numbers and underscores.</span>
              </p>
            )}
          </div>

          <div className="form-group">
            <label htmlFor="register-display-name">Display name (optional)</label>
            <input
              ref={displayNameInputRef}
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
            <PasswordInput
              ref={passwordInputRef}
              id="register-password"
              name="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (errors.password) setErrors((prev) => ({ ...prev, password: undefined }));
              }}
              onBlur={() => setPasswordBlurred(true)}
              aria-invalid={Boolean(displayedPasswordError)}
              aria-describedby={passwordDescribedBy}
              disabled={isSubmitting}
            />
            {displayedPasswordError && (
              <p id="register-password-error" className="field-error" role="alert">
                {displayedPasswordError}
              </p>
            )}

            <ul id="register-password-checklist" className="password-checklist">
              {checklistItems.map((item) => {
                const state = item.met
                  ? "met"
                  : showPasswordErrors
                    ? "unmet"
                    : "neutral";
                return (
                  <li
                    key={item.id}
                    className={`password-check-item password-check-${state}`}
                    data-state={state}
                  >
                    {state === "met" ? (
                      <ChecklistCheckIcon />
                    ) : state === "unmet" ? (
                      <ChecklistCrossIcon />
                    ) : (
                      <ChecklistDotIcon />
                    )}
                    <span>{item.label}</span>
                    <span className="sr-only">{item.met ? " met" : " not met"}</span>
                  </li>
                );
              })}
            </ul>
          </div>

          <div className="form-group">
            <label htmlFor="register-confirm-password">Confirm password</label>
            <PasswordInput
              ref={confirmPasswordInputRef}
              id="register-confirm-password"
              name="confirmPassword"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (errors.confirmPassword) {
                  setErrors((prev) => ({ ...prev, confirmPassword: undefined }));
                }
              }}
              aria-invalid={Boolean(errors.confirmPassword)}
              aria-describedby={confirmDescribedBy}
              disabled={isSubmitting}
            />
            {errors.confirmPassword ? (
              <p id="register-confirm-password-error" className="field-error" role="alert">
                {errors.confirmPassword}
              </p>
            ) : confirmHasText ? (
              <p
                id="register-confirm-password-feedback"
                className={
                  confirmMatches
                    ? "field-feedback field-feedback-match"
                    : "field-feedback field-feedback-mismatch"
                }
              >
                {confirmMatches ? <ChecklistCheckIcon /> : <ChecklistCrossIcon />}
                <span>{confirmMatches ? "Passwords match" : "Passwords do not match"}</span>
              </p>
            ) : null}
          </div>

          <button type="submit" className="btn-primary" disabled={isSubmitting}>
            {isSubmitting ? "Creating account..." : "Create account"}
          </button>
        </form>

        <AuthSwitch
          lead="Already have an account?"
          label="Log in"
          to="/login"
          returnTo={returnTo}
        />
      </section>
    </div>
  );
}
