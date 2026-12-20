import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Logo } from "../components/Logo";
import { PasswordInput } from "../components/PasswordInput";
import { createBackup, validatePassphrase } from "../crypto/keyBackup";
import { useAuth } from "../lib/AuthContext";
import { getLastBackupAt, recordKeysBackedUp } from "../lib/backupState";
import { useMessaging } from "../messaging/useMessaging";

function formatBackupDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function BackupPage() {
  const { user } = useAuth();
  const { session, keysStatus, conversations } = useMessaging();

  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [lastBackupAt, setLastBackupAt] = useState<string | null>(() => getLastBackupAt());

  const resultRef = useRef<HTMLParagraphElement | null>(null);
  const inFlightRef = useRef(false);

  const passValidation = validatePassphrase(passphrase);
  const hasPassText = passphrase.length > 0;
  const hasConfirmText = confirmPassphrase.length > 0;
  const confirmMatches = confirmPassphrase === passphrase;

  useEffect(() => {
    if (error || success) {
      resultRef.current?.focus();
    }
  }, [error, success]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (inFlightRef.current || !user || !session) return;

    setError(null);
    setSuccess(null);

    if (!passValidation.ok) {
      setError(passValidation.reason);
      return;
    }
    if (!confirmMatches) {
      setError("Passphrases do not match.");
      return;
    }

    inFlightRef.current = true;
    setIsCreating(true);
    try {
      // Yield one tick so the progress state renders before PBKDF2 runs.
      await new Promise((resolve) => window.setTimeout(resolve, 0));

      const result = await createBackup({
        userId: user.user_id,
        signalStore: session.signalStore,
        messageStore: session.messageStore,
        verificationStore: session.verificationStore,
        conversations: conversations.map((c) => ({
          id: c.id,
          peerId: c.peer.user_id,
          peerName: c.peer.display_name,
        })),
        passphrase,
      });

      const url = URL.createObjectURL(result.blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = result.filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);

      recordKeysBackedUp(result.exportedAt);
      setLastBackupAt(result.exportedAt);
      setPassphrase("");
      setConfirmPassphrase("");
      setSuccess("Your encrypted backup file has been downloaded.");
    } catch {
      setError("Couldn't create your backup. Please try again.");
    } finally {
      inFlightRef.current = false;
      setIsCreating(false);
    }
  };

  if (keysStatus === "missing_local_keys") {
    return (
      <section className="auth-page state-page" aria-labelledby="backup-heading">
        <div className="card auth-card state-card">
          <Logo size={40} className="auth-logo state-logo" />
          <h1 id="backup-heading">Back up your keys</h1>
          <p className="muted state-card-copy">
            This browser doesn&apos;t have your keys yet, so there is nothing here to back up.
          </p>
          <div className="state-card-actions">
            <Link to="/restore" className="btn-primary state-action-link">
              Restore from backup
            </Link>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="auth-page backup-page" aria-labelledby="backup-heading">
      <div className="card auth-card backup-card">
        <Logo size={40} className="auth-logo" />
        <h1 id="backup-heading">Back up your keys</h1>
        <p className="muted backup-intro">
          Download an encrypted file containing your private keys, saved conversations, and
          messages. Your passphrase encrypts this file on your device and can&apos;t be recovered by
          anyone if you forget it.
        </p>
        <p className="muted backup-snapshot-note">
          A backup is a snapshot. Make a new one after long conversations.
        </p>

        {lastBackupAt && (
          <p className="backup-last-status" role="status">
            Last backup: this device, {formatBackupDate(lastBackupAt)}
          </p>
        )}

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
          {success && (
            <p
              ref={resultRef}
              tabIndex={-1}
              className="backup-success-msg backup-result-msg"
              role="status"
            >
              {success}
            </p>
          )}

          <div className="form-group">
            <label htmlFor="backup-passphrase">Passphrase</label>
            <PasswordInput
              id="backup-passphrase"
              name="passphrase"
              autoComplete="new-password"
              value={passphrase}
              visible={showPassphrase}
              onToggle={() => setShowPassphrase((v) => !v)}
              onChange={(e) => {
                setPassphrase(e.target.value);
                if (error) setError(null);
              }}
              aria-describedby="backup-passphrase-helper"
              disabled={isCreating}
            />
            <p
              id="backup-passphrase-helper"
              className={
                hasPassText
                  ? passValidation.ok
                    ? "field-helper field-helper-valid"
                    : "field-error"
                  : "field-helper"
              }
            >
              {hasPassText && !passValidation.ok
                ? passValidation.reason
                : "At least 12 characters with 5 or more different characters."}
            </p>
          </div>

          <div className="form-group">
            <label htmlFor="backup-confirm-passphrase">Confirm passphrase</label>
            <PasswordInput
              id="backup-confirm-passphrase"
              name="confirmPassphrase"
              autoComplete="new-password"
              value={confirmPassphrase}
              visible={showConfirm}
              onToggle={() => setShowConfirm((v) => !v)}
              onChange={(e) => {
                setConfirmPassphrase(e.target.value);
                if (error) setError(null);
              }}
              aria-describedby="backup-confirm-helper"
              disabled={isCreating}
            />
            <p
              id="backup-confirm-helper"
              className={
                hasConfirmText
                  ? confirmMatches
                    ? "field-feedback field-feedback-match"
                    : "field-feedback field-feedback-mismatch"
                  : "field-helper"
              }
            >
              {hasConfirmText
                ? confirmMatches
                  ? "Passphrases match"
                  : "Passphrases do not match"
                : "\u00a0"}
            </p>
          </div>

          <button type="submit" className="btn-primary" disabled={isCreating || !session}>
            {isCreating ? "Creating backup\u2026" : "Download backup"}
          </button>
        </form>
      </div>
    </section>
  );
}
