export interface AuditUser {
  user_id: string;
  username: string;
  display_name: string;
  created_at: string;
}

export interface AuditIdentity {
  identity_key: string | null;
  registration_id: number | null;
}

export interface AuditPrekeys {
  unused_one_time_count: number;
  signed_prekey_id: number | null;
  signed_prekey_created_at: string | null;
}

export interface AuditConversationItem {
  id: string;
  peer_id: string;
  peer_username: string;
  created_at: string;
  message_count: number;
  last_message_at: string | null;
}

export interface AuditMessageItem {
  id: string;
  conversation_id: string;
  created_at: string;
  status: string;
  delivered_at: string | null;
  read_at: string | null;
  version_count: number;
  ciphertext_bytes: number;
  sender_is_me: boolean;
}

export interface AuditCiphertextSample {
  message_id: string;
  version_no: number;
  ctype: number;
  hex: string;
  total_bytes: number;
}

export interface AuditMedia {
  media_count: number;
  total_encrypted_bytes: number;
}

export interface AuditSessions {
  active_sign_ins: number;
}

export interface AuditResponse {
  user: AuditUser;
  identity: AuditIdentity;
  prekeys: AuditPrekeys;
  conversations: AuditConversationItem[];
  messages: AuditMessageItem[];
  ciphertext_sample: AuditCiphertextSample | null;
  media: AuditMedia;
  sessions: AuditSessions;
  fields_that_do_not_exist: string[];
  generated_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string") {
    throw new Error(`Invalid audit field '${key}': expected string`);
  }
  return val;
}

function requireNullableString(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  if (val !== null && typeof val !== "string") {
    throw new Error(`Invalid audit field '${key}': expected string or null`);
  }
  return val;
}

function requireFiniteNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  if (typeof val !== "number" || !Number.isFinite(val)) {
    throw new Error(`Invalid audit field '${key}': expected number`);
  }
  return val;
}

function requireNullableNumber(obj: Record<string, unknown>, key: string): number | null {
  const val = obj[key];
  if (val !== null && (typeof val !== "number" || !Number.isFinite(val))) {
    throw new Error(`Invalid audit field '${key}': expected number or null`);
  }
  return val;
}

function requireBoolean(obj: Record<string, unknown>, key: string): boolean {
  const val = obj[key];
  if (typeof val !== "boolean") {
    throw new Error(`Invalid audit field '${key}': expected boolean`);
  }
  return val;
}

function requireRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> {
  const val = obj[key];
  if (!isRecord(val)) {
    throw new Error(`Invalid audit field '${key}': expected object`);
  }
  return val;
}

function parseConversation(raw: unknown): AuditConversationItem {
  if (!isRecord(raw)) {
    throw new Error("Invalid audit conversation entry");
  }
  return {
    id: requireString(raw, "id"),
    peer_id: requireString(raw, "peer_id"),
    peer_username: requireString(raw, "peer_username"),
    created_at: requireString(raw, "created_at"),
    message_count: requireFiniteNumber(raw, "message_count"),
    last_message_at: requireNullableString(raw, "last_message_at"),
  };
}

function parseMessage(raw: unknown): AuditMessageItem {
  if (!isRecord(raw)) {
    throw new Error("Invalid audit message entry");
  }
  return {
    id: requireString(raw, "id"),
    conversation_id: requireString(raw, "conversation_id"),
    created_at: requireString(raw, "created_at"),
    status: requireString(raw, "status"),
    delivered_at: requireNullableString(raw, "delivered_at"),
    read_at: requireNullableString(raw, "read_at"),
    version_count: requireFiniteNumber(raw, "version_count"),
    ciphertext_bytes: requireFiniteNumber(raw, "ciphertext_bytes"),
    sender_is_me: requireBoolean(raw, "sender_is_me"),
  };
}

function parseCiphertextSample(raw: unknown): AuditCiphertextSample | null {
  if (raw === null) {
    return null;
  }
  if (!isRecord(raw)) {
    throw new Error("Invalid audit field 'ciphertext_sample'");
  }
  return {
    message_id: requireString(raw, "message_id"),
    version_no: requireFiniteNumber(raw, "version_no"),
    ctype: requireFiniteNumber(raw, "ctype"),
    hex: requireString(raw, "hex"),
    total_bytes: requireFiniteNumber(raw, "total_bytes"),
  };
}

/**
 * Validates the JSON payload from GET /me/audit and throws on any missing or malformed field.
 */
export function parseAuditResponse(raw: unknown): AuditResponse {
  if (!isRecord(raw)) {
    throw new Error("Audit response must be a JSON object");
  }

  const userObj = requireRecord(raw, "user");
  const identityObj = requireRecord(raw, "identity");
  const prekeysObj = requireRecord(raw, "prekeys");
  const mediaObj = requireRecord(raw, "media");
  const sessionsObj = requireRecord(raw, "sessions");

  if (!Array.isArray(raw.conversations)) {
    throw new Error("Invalid audit field 'conversations': expected array");
  }
  if (!Array.isArray(raw.messages)) {
    throw new Error("Invalid audit field 'messages': expected array");
  }
  if (
    !Array.isArray(raw.fields_that_do_not_exist) ||
    !raw.fields_that_do_not_exist.every((item) => typeof item === "string")
  ) {
    throw new Error("Invalid audit field 'fields_that_do_not_exist': expected string array");
  }

  return {
    user: {
      user_id: requireString(userObj, "user_id"),
      username: requireString(userObj, "username"),
      display_name: requireString(userObj, "display_name"),
      created_at: requireString(userObj, "created_at"),
    },
    identity: {
      identity_key: requireNullableString(identityObj, "identity_key"),
      registration_id: requireNullableNumber(identityObj, "registration_id"),
    },
    prekeys: {
      unused_one_time_count: requireFiniteNumber(prekeysObj, "unused_one_time_count"),
      signed_prekey_id: requireNullableNumber(prekeysObj, "signed_prekey_id"),
      signed_prekey_created_at: requireNullableString(prekeysObj, "signed_prekey_created_at"),
    },
    conversations: raw.conversations.map(parseConversation),
    messages: raw.messages.map(parseMessage),
    ciphertext_sample: parseCiphertextSample(raw.ciphertext_sample),
    media: {
      media_count: requireFiniteNumber(mediaObj, "media_count"),
      total_encrypted_bytes: requireFiniteNumber(mediaObj, "total_encrypted_bytes"),
    },
    sessions: {
      active_sign_ins: requireFiniteNumber(sessionsObj, "active_sign_ins"),
    },
    fields_that_do_not_exist: raw.fields_that_do_not_exist,
    generated_at: requireString(raw, "generated_at"),
  };
}

/**
 * Formats a hex string into space-separated 4-byte (8-character) chunks for readability.
 */
export function groupHexChunks(hex: string): string {
  const chunks = hex.match(/.{1,8}/g);
  return chunks ? chunks.join(" ") : "";
}

/**
 * Truncates long base64 identity keys for visual presentation while keeping full copy value.
 */
export function shortenIdentityKey(key: string): string {
  if (key.length <= 24) {
    return key;
  }
  return `${key.slice(0, 12)}...${key.slice(-8)}`;
}
