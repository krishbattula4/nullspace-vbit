import {
  Component,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { decodeMessagePayload } from "../crypto/messagePayload";
import { authFetch } from "../lib/auth";
import { parseUtcTimestamp } from "../lib/history";
import { useMessaging } from "../messaging/useMessaging";
import {
  groupHexChunks,
  parseAuditResponse,
  shortenIdentityKey,
  type AuditCiphertextSample,
  type AuditMessageItem,
  type AuditResponse,
} from "./auditTypes";
import "./audit.css";

const ABSENT_FIELD_LABELS: Record<string, string> = {
  plaintext: "Your message text",
  private_keys: "Your private keys",
  file_keys: "Your file encryption keys",
  plaintext_passwords: "Your password in readable form",
};

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; data: AuditResponse }
  | { kind: "rate_limited"; seconds: number }
  | { kind: "error"; message: string }
  | { kind: "unauthorized" };

function formatTimestamp(iso: string | null): string {
  if (!iso) {
    return "Never";
  }
  const parsed = parseUtcTimestamp(iso);
  if (!parsed) {
    return iso;
  }
  return parsed.toLocaleString();
}

function formatMessageStatus(msg: AuditMessageItem): string {
  if (msg.read_at) {
    return "Read";
  }
  if (msg.status === "DELIVERED" || msg.delivered_at) {
    return "Delivered";
  }
  if (msg.status === "QUEUED") {
    return "Queued";
  }
  return "Sent";
}

function parseRetryAfter(res: Response): number {
  const raw = res.headers.get("Retry-After");
  if (!raw) {
    return 30;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
}

async function copyTextSafely(value: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // Fall back to execCommand copy below if clipboard permission is blocked.
    }
  }

  if (typeof document === "undefined") {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

class SilentErrorBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

interface SampleHexCardProps {
  sample: AuditCiphertextSample;
  groupedHex: string;
  copiedHex: boolean;
  onCopyHex: () => void;
  title?: string;
}

function SampleHexCard({ sample, groupedHex, copiedHex, onCopyHex, title }: SampleHexCardProps) {
  const shownBytes = Math.floor(sample.hex.length / 2);

  return (
    <div className="audit-compare-card">
      {title && <p className="audit-compare-label">{title}</p>}
      <div className="audit-hex-box" aria-label="Server ciphertext sample in hexadecimal">
        {groupedHex || "(empty)"}
      </div>
      <div className="audit-sample-meta">
        <span className="muted">
          first {shownBytes} of {sample.total_bytes} bytes (message size: {sample.total_bytes} bytes)
        </span>
        <button type="button" className="btn-secondary audit-btn" onClick={onCopyHex}>
          {copiedHex ? "Copied" : "Copy sample"}
        </button>
      </div>
    </div>
  );
}

interface LocalComparisonReaderProps {
  sample: AuditCiphertextSample;
  groupedHex: string;
  copiedHex: boolean;
  onCopyHex: () => void;
}

function LocalComparisonReader({
  sample,
  groupedHex,
  copiedHex,
  onCopyHex,
}: LocalComparisonReaderProps) {
  const { session } = useMessaging();
  const [localText, setLocalText] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLocalText(null);

    const store = session?.messageStore;
    if (!store) {
      return;
    }

    void (async () => {
      try {
        const message = await store.getMessage(sample.message_id);
        if (!message || message.deletedAt) {
          return;
        }
        const versions = await store.getVersions(sample.message_id);
        if (versions.length === 0) {
          return;
        }
        const targetVersion =
          versions.find((v) => v.versionNo === sample.version_no) ??
          versions[versions.length - 1];
        if (!targetVersion?.plaintext) {
          return;
        }
        const decoded = decodeMessagePayload(targetVersion.plaintext);
        if (!cancelled && decoded.type === "TEXT") {
          setLocalText(decoded.text);
        }
      } catch {
        // Optional comparison must never surface errors if local store lookup/decode fails.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [session, sample.message_id, sample.version_no]);

  if (localText === null) {
    return (
      <SampleHexCard
        sample={sample}
        groupedHex={groupedHex}
        copiedHex={copiedHex}
        onCopyHex={onCopyHex}
      />
    );
  }

  return (
    <div className="audit-compare-grid">
      <div className="audit-compare-card audit-compare-local">
        <p className="audit-compare-label">On your device it reads:</p>
        <p className="audit-local-plaintext">{localText}</p>
      </div>
      <SampleHexCard
        sample={sample}
        groupedHex={groupedHex}
        copiedHex={copiedHex}
        onCopyHex={onCopyHex}
        title="On the server it is:"
      />
    </div>
  );
}

export function AuditPage() {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedHex, setCopiedHex] = useState(false);

  const keyCopyTimerRef = useRef<number | null>(null);
  const hexCopyTimerRef = useRef<number | null>(null);
  const requestIdRef = useRef(0);

  const loadAudit = useCallback(async () => {
    const reqId = (requestIdRef.current += 1);
    setState({ kind: "loading" });

    try {
      const res = await authFetch("/me/audit", { method: "GET" });
      if (reqId !== requestIdRef.current) {
        return;
      }

      if (res.status === 401) {
        setState({ kind: "unauthorized" });
        return;
      }

      if (res.status === 429) {
        setState({ kind: "rate_limited", seconds: parseRetryAfter(res) });
        return;
      }

      if (!res.ok) {
        setState({
          kind: "error",
          message: "Couldn't load the privacy audit. Please try again.",
        });
        return;
      }

      const raw: unknown = await res.json();
      if (reqId !== requestIdRef.current) {
        return;
      }

      const parsed = parseAuditResponse(raw);
      setState({ kind: "ready", data: parsed });
    } catch {
      if (reqId !== requestIdRef.current) {
        return;
      }
      setState({
        kind: "error",
        message: "Couldn't load the privacy audit. Check your connection and try again.",
      });
    }
  }, []);

  useEffect(() => {
    void loadAudit();
    return () => {
      requestIdRef.current += 1;
      if (keyCopyTimerRef.current !== null) {
        window.clearTimeout(keyCopyTimerRef.current);
      }
      if (hexCopyTimerRef.current !== null) {
        window.clearTimeout(hexCopyTimerRef.current);
      }
    };
  }, [loadAudit]);

  useEffect(() => {
    if (state.kind !== "rate_limited" || state.seconds <= 0) {
      return;
    }
    const timer = window.setTimeout(() => {
      setState((prev) =>
        prev.kind === "rate_limited"
          ? { kind: "rate_limited", seconds: Math.max(0, prev.seconds - 1) }
          : prev,
      );
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [state]);

  const handleCopyIdentityKey = async (fullKey: string) => {
    const ok = await copyTextSafely(fullKey);
    if (!ok) {
      return;
    }
    setCopiedKey(true);
    if (keyCopyTimerRef.current !== null) {
      window.clearTimeout(keyCopyTimerRef.current);
    }
    keyCopyTimerRef.current = window.setTimeout(() => setCopiedKey(false), 2000);
  };

  const handleCopyHexSample = async (rawHex: string) => {
    const ok = await copyTextSafely(rawHex);
    if (!ok) {
      return;
    }
    setCopiedHex(true);
    if (hexCopyTimerRef.current !== null) {
      window.clearTimeout(hexCopyTimerRef.current);
    }
    hexCopyTimerRef.current = window.setTimeout(() => setCopiedHex(false), 2000);
  };

  return (
    <div className="audit-page">
      <header className="audit-header">
        <h1>What the server knows about you</h1>
        <p className="muted audit-intro">
          This is everything Nullspace&apos;s server stores about you. It can see who you talk to
          and when, but never what you say.
        </p>
        {state.kind === "ready" && (
          <div className="audit-header-actions">
            <button type="button" className="btn-secondary audit-btn" onClick={() => void loadAudit()}>
              Refresh audit
            </button>
            <span className="muted">Snapshot generated: {formatTimestamp(state.data.generated_at)}</span>
          </div>
        )}
      </header>

      {state.kind === "loading" && (
        <div className="audit-skeleton-stack" aria-busy="true" aria-label="Loading the privacy audit">
          <div className="audit-skeleton-card" />
          <div className="audit-skeleton-card" />
          <div className="audit-skeleton-card" />
        </div>
      )}

      {state.kind === "error" && (
        <section className="card" role="alert">
          <p className="form-error">{state.message}</p>
          <div className="audit-header-actions">
            <button type="button" className="btn-primary audit-btn" onClick={() => void loadAudit()}>
              Try again
            </button>
          </div>
        </section>
      )}

      {state.kind === "rate_limited" && (
        <section className="card" role="alert">
          <p className="form-error">
            {state.seconds > 0
              ? `Too many requests, try again in ${state.seconds} seconds`
              : "Rate limit window ended. You can try again now."}
          </p>
          <div className="audit-header-actions">
            <button
              type="button"
              className="btn-primary audit-btn"
              disabled={state.seconds > 0}
              onClick={() => void loadAudit()}
            >
              Try again
            </button>
          </div>
        </section>
      )}

      {state.kind === "ready" && (
        <>
          <section className="audit-section" aria-labelledby="audit-account-heading">
            <h2 id="audit-account-heading">Your account</h2>
            <p className="muted audit-explain">
              Basic profile details and active device sign-ins held in the server database.
            </p>
            <dl className="audit-kv-grid">
              <div className="audit-kv-item">
                <dt>Username</dt>
                <dd>{state.data.user.username}</dd>
              </div>
              <div className="audit-kv-item">
                <dt>Display name</dt>
                <dd>{state.data.user.display_name}</dd>
              </div>
              <div className="audit-kv-item">
                <dt>Joined</dt>
                <dd>{formatTimestamp(state.data.user.created_at)}</dd>
              </div>
              <div className="audit-kv-item">
                <dt>Devices signed in</dt>
                <dd>{state.data.sessions.active_sign_ins}</dd>
              </div>
            </dl>
          </section>

          <section className="audit-section" aria-labelledby="audit-keys-heading">
            <h2 id="audit-keys-heading">Your public keys</h2>
            <p className="muted audit-explain">
              Public keys are meant to be shared. Your private keys never leave your device.
            </p>
            <dl className="audit-kv-grid">
              <div className="audit-kv-item">
                <dt>Identity key</dt>
                <dd>
                  {state.data.identity.identity_key ? (
                    <div className="audit-key-row">
                      <span className="audit-mono">
                        {shortenIdentityKey(state.data.identity.identity_key)}
                      </span>
                      <button
                        type="button"
                        className="btn-secondary audit-btn"
                        onClick={() => void handleCopyIdentityKey(state.data.identity.identity_key!)}
                      >
                        {copiedKey ? "Copied" : "Copy identity key"}
                      </button>
                    </div>
                  ) : (
                    "Not published yet"
                  )}
                </dd>
              </div>
              <div className="audit-kv-item">
                <dt>Registration ID</dt>
                <dd>{state.data.identity.registration_id ?? "None"}</dd>
              </div>
              <div className="audit-kv-item">
                <dt>Unused one-time prekeys</dt>
                <dd>{state.data.prekeys.unused_one_time_count}</dd>
              </div>
              <div className="audit-kv-item">
                <dt>Current signed prekey</dt>
                <dd>
                  {state.data.prekeys.signed_prekey_id !== null
                    ? `#${state.data.prekeys.signed_prekey_id} (${formatTimestamp(state.data.prekeys.signed_prekey_created_at)})`
                    : "None"}
                </dd>
              </div>
            </dl>
          </section>

          <section className="audit-section" aria-labelledby="audit-conversations-heading">
            <h2 id="audit-conversations-heading">Your conversations</h2>
            <p className="muted audit-explain">
              Who you have chatted with, when each chat started, and how many messages were relayed.
            </p>
            {state.data.conversations.length === 0 ? (
              <p className="muted">No conversations yet. Start a chat and come back.</p>
            ) : (
              <div className="audit-table-wrap">
                <table className="audit-table" aria-label="Your conversations">
                  <caption>Server metadata for each conversation you participate in.</caption>
                  <thead>
                    <tr>
                      <th scope="col">Peer</th>
                      <th scope="col">Created</th>
                      <th scope="col">Messages</th>
                      <th scope="col">Last activity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.data.conversations.map((conv) => (
                      <tr key={conv.id}>
                        <td data-label="Peer">{conv.peer_username}</td>
                        <td data-label="Created">{formatTimestamp(conv.created_at)}</td>
                        <td data-label="Messages">{conv.message_count}</td>
                        <td data-label="Last activity">{formatTimestamp(conv.last_message_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="audit-section" aria-labelledby="audit-messages-heading">
            <h2 id="audit-messages-heading">Your messages (latest 50)</h2>
            <p className="muted audit-explain">
              Timing, direction, encrypted size, edit counts, and delivery receipts—never message
              contents.
            </p>
            {state.data.messages.length === 0 ? (
              <p className="muted">No messages yet.</p>
            ) : (
              <div className="audit-table-wrap">
                <table className="audit-table" aria-label="Your messages (latest 50)">
                  <caption>Metadata for up to 50 most recent messages.</caption>
                  <thead>
                    <tr>
                      <th scope="col">Time</th>
                      <th scope="col">Direction</th>
                      <th scope="col">Size</th>
                      <th scope="col">Versions</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.data.messages.map((msg) => (
                      <tr key={msg.id}>
                        <td data-label="Time">{formatTimestamp(msg.created_at)}</td>
                        <td data-label="Direction">{msg.sender_is_me ? "You" : "Them"}</td>
                        <td data-label="Size">{msg.ciphertext_bytes} bytes</td>
                        <td data-label="Versions">{msg.version_count}</td>
                        <td data-label="Status">{formatMessageStatus(msg)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="audit-section" aria-labelledby="audit-stored-heading">
            <h2 id="audit-stored-heading">What is actually stored</h2>
            <p className="muted audit-explain">
              This is how one of your messages looks on the server. Without your private key it is
              unreadable.
            </p>
            {state.data.ciphertext_sample === null ? (
              <p className="muted">No encrypted message ciphertext is stored for your account yet.</p>
            ) : (
              <SilentErrorBoundary
                fallback={
                  <SampleHexCard
                    sample={state.data.ciphertext_sample}
                    groupedHex={groupHexChunks(state.data.ciphertext_sample.hex)}
                    copiedHex={copiedHex}
                    onCopyHex={() => void handleCopyHexSample(state.data.ciphertext_sample!.hex)}
                  />
                }
              >
                <LocalComparisonReader
                  sample={state.data.ciphertext_sample}
                  groupedHex={groupHexChunks(state.data.ciphertext_sample.hex)}
                  copiedHex={copiedHex}
                  onCopyHex={() => void handleCopyHexSample(state.data.ciphertext_sample!.hex)}
                />
              </SilentErrorBoundary>
            )}
            <p className="muted audit-explain">
              Uploaded encrypted media files: {state.data.media.media_count} (
              {state.data.media.total_encrypted_bytes} bytes total).
            </p>
          </section>

          <section className="audit-section" aria-labelledby="audit-absent-heading">
            <h2 id="audit-absent-heading">What does NOT exist on the server</h2>
            <p className="muted audit-explain">
              These sensitive items are absent from the database by cryptographic design.
            </p>
            <ul className="audit-absent-list">
              {state.data.fields_that_do_not_exist.map((fieldKey) => (
                <li key={fieldKey} className="audit-absent-item">
                  <span>{ABSENT_FIELD_LABELS[fieldKey] ?? fieldKey}</span>
                  <span className="audit-not-stored-badge">
                    <span aria-hidden="true">&#x2715;</span>
                    <span>Not stored</span>
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <footer className="audit-footer muted">
            Metadata such as who you talk to, when, and message sizes is visible to the server.
            Nullspace v1 does not hide it.
          </footer>
        </>
      )}
    </div>
  );
}
