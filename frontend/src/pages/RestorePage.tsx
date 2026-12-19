import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Logo } from "../components/Logo";
import { PasswordInput } from "../components/PasswordInput";
import { IndexedDBSignalStore } from "../crypto/IndexedDBSignalStore";
import { BackupError, restoreBackup } from "../crypto/keyBackup";
import { VerificationStore } from "../crypto/verification";
import { authFetch } from "../lib/auth";
import { useAuth } from "../lib/AuthContext";
import { useMessaging } from "../messaging/useMessaging";
import { MessageStore } from "../store/messageStore";

function formatBackupError(err: unknown): string {
  if (err instanceof BackupError) {
    switch (err.code) {
      case "keys_already_present":
        return "This browser already has your keys.";
      case "file_too_large":
        return "This backup file is too large.";
      case "wrong_account":
        return "This backup belongs to a different account.";
      case "identity_mismatch":
        return "This backup does not match your account's keys. Nothing was changed.";
      case "wrong_passphrase_or_corrupted":
        return "Wrong passphrase or damaged file.";
      default:
        return "Couldn't restore your backup. Check your connection and try again.";
    }
  }
  return "Couldn't restore your backup. Please try again.";
}

export function RestorePage() {
  const { user } = useAuth();
  const { session, keysStatus, reloadSession } = useMessaging();

  const [file, setFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [restored, setRestored] = useState(false);
  const [hasExistingKeys, setHasExistingKeys] = useState<boolean | null>(null);

  const resultRef = useRef<HTMLParagraphElement | null>(null);
  const successHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    let active = true;
    if (!user) return;
    if (keysStatus === "missing_local_keys") {
      setHasExistingKeys(false);
      return;
    }
    const checkStore = session?.signalStore ?? new IndexedDBSignalStore(user.user_id);
    const shouldClose = !session?.signalStore;
    void checkStore
      .getIdentityKeyPair()
      .then((kp) => {
        if (active) setHasExistingKeys(Boolean(kp));
      })
      .catch(() => {
        if (active) setHasExistingKeys(false);
      })
      .finally(() => {
        if (shouldClose) checkStore.close();
      });
    return () => {
      active = false;
    };
  }, [user, session, keysStatus]);

  useEffect(() => {
    if (error) {
      resultRef.current?.focus();
    }
  }, [error]);

  useEffect(() => {
    if (restored) {
      successHeadingRef.current?.focus();
    }
  }, [restored]);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0] ?? null;
    setFile(selected);
    if (error) setError(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlightRef.current || !user) return;

    setError(null);

    if (!file) {
      setError("Choose a backup file first.");
      return;
    }
    if (!passphrase) {
      setError("Enter the passphrase for this backup.");
      return;
    }

    inFlightRef.current = true;
    setIsRestoring(true);

    const signalStore = session?.signalStore ?? new IndexedDBSignalStore(user.user_id);
    const messageStore = session?.messageStore ?? new MessageStore(user.user_id);
    const verificationStore = session?.verificationStore ?? new VerificationStore(user.user_id);
    const ownsStores = !session;

    try {
      // Yield one tick so the progress state renders before PBKDF2 runs.
      await new Promise((resolve) => window.setTimeout(resolve, 0));

      await restoreBackup({
        file,
        passphrase,
        expectedUserId: user.user_id,
        signalStore,
        messageStore,
        verificationStore,
        authFetch,
      });

      setPassphrase("");
      setRestored(true);
      reloadSession?.();
    } catch (err) {
      setError(formatBackupError(err));
    } finally {
      if (ownsStores) {
        signalStore.close();
        messageStore.close();
        verificationStore.close();
      }
      inFlightRef.current = false;
      setIsRestoring(false);
    }
  };

  if (restored) {
    return (
      <section className="auth-page state-page" aria-labelledby="restore-success-heading">
        <div className="card auth-card state-card">
          <Logo size={40} className="auth-logo state-logo" />
          <h1 id="restore-success-heading" ref={successHeadingRef} tabIndex={-1}>
            Your keys and messages are back
          </h1>
          <p className="muted state-card-copy">
            You can pick up your conversations right where you left off.
          </p>
          <div className="state-card-actions">
            <Link to="/chat" className="btn-primary state-action-link">
              Go to chat
            </Link>
          </div>
        </div>
      </section>
    );
  }

  if (hasExistingKeys === true) {
    return (
      <section className="auth-page state-page" aria-labelledby="restore-exists-heading">
        <div className="card auth-card state-card">
          <Logo size={40} className="auth-logo state-logo" />
          <h1 id="restore-exists-heading">This browser already has your keys.</h1>
          <p className="muted state-card-copy">
            To protect your existing conversations, restoring over active keys is turned off.
          </p>
          <div className="state-card-actions">
            <Link to="/chat" className="btn-primary state-action-link">
              Go to chat
            </Link>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="auth-page backup-page" aria-labelledby="restore-heading">
      <div className="card auth-card backup-card">
        <Logo size={40} className="auth-logo" />
        <h1 id="restore-heading">Restore from backup</h1>
        <p className="muted backup-intro">
          Choose your backup file and enter its passphrase to bring back your keys and saved
          messages on this browser.
        </p>

        <form className="auth-form" onSubmit={(e) => void handleSubmit(e)} noValidate>
          {error && (
            <p
              ref={resultRef}
              tabIndex={-1}
              className="form-error backup-result-msg"
              role="alert"
            >
              {error}
            </p>
          )}

          <div className="form-group">
            <label htmlFor="restore-file">Backup file</label>
            <input
              id="restore-file"
              name="backupFile"
              type="file"
              accept=".json,application/json"
              className="backup-file-input"
              onChange={handleFileChange}
              disabled={isRestoring}
            />
          </div>

          <div className="form-group">
            <label htmlFor="restore-passphrase">Passphrase</label>
            <PasswordInput
              id="restore-passphrase"
              name="passphrase"
              autoComplete="current-password"
              value={passphrase}
              visible={showPassphrase}
              onToggle={() => setShowPassphrase((v) => !v)}
              onChange={(e) => {
                setPassphrase(e.target.value);
                if (error) setError(null);
              }}
              disabled={isRestoring}
            />
          </div>

          <button type="submit" className="btn-primary" disabled={isRestoring}>
            {isRestoring ? "Restoring\u2026" : "Restore"}
          </button>
        </form>
      </div>
    </section>
  );
}
