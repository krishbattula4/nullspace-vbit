import { openDB, deleteDB, type DBSchema, type IDBPDatabase } from "idb";

export type MessageStatus =
  | "SENDING"
  | "SENT"
  | "QUEUED"
  | "DELIVERED"
  | "READ"
  | "FAILED";

export type VersionAction = "CREATE" | "EDIT";

export type DecryptErrorCode =
  | "no_session"
  | "bad_mac"
  | "replayed_or_old"
  | "identity_changed"
  | "payload_invalid"
  | "storage"
  | "unknown"
  | "own_unavailable";

export interface FailedEnvelopeRecord {
  messageId: string;
  conversationId: string;
  senderId: string;
  ctype: 1 | 3;
  body: string; // base64 ciphertext exactly as received
  receivedAt: string; // ISO 8601 UTC
  attempts: number;
  lastErrorCode: DecryptErrorCode;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  senderId: string;
  clientMsgId?: string;
  createdAt: string; // ISO 8601 UTC
  status: MessageStatus;
  currentVersion: number;
  deletedAt?: string;
  deletedBy?: string;
  retractedAt?: string;
  retractedBy?: string;
  deliveredAt?: string;
  decryptFailed?: boolean;
  decryptErrorCode?: DecryptErrorCode;
  sendErrorCode?: string;
  sendErrorMessage?: string;
  importedAt?: string;
}

export interface VersionRecord {
  messageId: string;
  versionNo: number;
  plaintext: string;
  action: VersionAction;
  createdAt: string;
}

export interface ConversationMetaRecord {
  conversationId: string;
  oldest: { createdAt: string; id: string } | null;
  historyComplete: boolean;
}

export interface PendingEditRecord {
  messageId: string;
  conversationId: string;
  tempVersionNo: number;
  /** Exact base64 ciphertext body sent in the EDIT frame. Never logged; excluded from backups. */
  sentBody: string;
  /** Plaintext text the user typed, kept so a failed/rejected edit can offer "Try again". */
  newText: string;
  /** Encoded MessagePayload JSON stored under [messageId, tempVersionNo] while pending. */
  plaintext: string;
  sentAt: string; // ISO 8601 UTC
}

export interface LatestMessageEntry {
  message: MessageRecord;
  latestVersion?: VersionRecord;
}

export interface MessageStoreSnapshot {
  messages: MessageRecord[];
  versions: VersionRecord[];
  meta: ConversationMetaRecord[];
}

export interface MessageDBSchema extends DBSchema {
  messages: {
    key: string;
    value: MessageRecord;
    indexes: {
      byConversationTime: [string, string, string];
      byClientMsgId: string;
    };
  };
  versions: {
    key: [string, number];
    value: VersionRecord;
    indexes: {
      byMessage: string;
    };
  };
  meta: {
    key: string;
    value: ConversationMetaRecord;
  };
  failedEnvelopes: {
    key: string;
    value: FailedEnvelopeRecord;
    indexes: {
      bySenderId: string;
      byConversationId: string;
      byReceivedAt: string;
    };
  };
  pendingEdits: {
    key: string;
    value: PendingEditRecord;
  };
}

const STATUS_RANK: Record<MessageStatus, number> = {
  SENDING: 0,
  SENT: 1,
  QUEUED: 2,
  DELIVERED: 3,
  READ: 4,
  FAILED: -1,
};

export class MessageStore {
  private static readonly activeConnections = new Map<
    string,
    Set<IDBPDatabase<MessageDBSchema>>
  >();

  readonly userId: string;
  readonly dbName: string;
  private db: IDBPDatabase<MessageDBSchema> | null = null;

  constructor(userId: string) {
    this.userId = userId;
    this.dbName = `nullspace-messages-${userId}`;
  }

  private async getDb(): Promise<IDBPDatabase<MessageDBSchema>> {
    if (this.db) {
      return this.db;
    }

    const dbName = this.dbName;
    const db = await openDB<MessageDBSchema>(dbName, 4, {
      upgrade(database, oldVersion) {
        if (oldVersion < 1) {
          if (!database.objectStoreNames.contains("messages")) {
            const msgStore = database.createObjectStore("messages", {
              keyPath: "id",
            });
            msgStore.createIndex("byConversationTime", [
              "conversationId",
              "createdAt",
              "id",
            ]);
            msgStore.createIndex("byClientMsgId", "clientMsgId", {
              unique: true,
            });
          }
          if (!database.objectStoreNames.contains("versions")) {
            const verStore = database.createObjectStore("versions", {
              keyPath: ["messageId", "versionNo"],
            });
            verStore.createIndex("byMessage", "messageId");
          }
          if (!database.objectStoreNames.contains("meta")) {
            database.createObjectStore("meta", {
              keyPath: "conversationId",
            });
          }
        }
        if (oldVersion < 2) {
          if (!database.objectStoreNames.contains("failedEnvelopes")) {
            const failedStore = database.createObjectStore("failedEnvelopes", {
              keyPath: "messageId",
            });
            failedStore.createIndex("bySenderId", "senderId");
            failedStore.createIndex("byConversationId", "conversationId");
            failedStore.createIndex("byReceivedAt", "receivedAt");
          }
        }
        if (oldVersion < 3) {
          // Schema v3 adds optional sendErrorCode / sendErrorMessage fields on
          // MessageRecord objects in the `messages` store. Existing rows stay
          // intact and simply omit both fields (UI falls back to generic text).
        }
        if (oldVersion < 4) {
          if (!database.objectStoreNames.contains("pendingEdits")) {
            database.createObjectStore("pendingEdits", {
              keyPath: "messageId",
            });
          }
        }
      },
      blocking() {
        db.close();
      },
    });

    let set = MessageStore.activeConnections.get(dbName);
    if (!set) {
      set = new Set();
      MessageStore.activeConnections.set(dbName, set);
    }
    set.add(db);

    this.db = db;
    return this.db;
  }

  close(): void {
    if (this.db) {
      const set = MessageStore.activeConnections.get(this.dbName);
      if (set) {
        set.delete(this.db);
      }
      this.db.close();
      this.db = null;
    }
  }

  async wipe(): Promise<void> {
    const set = MessageStore.activeConnections.get(this.dbName);
    if (set) {
      for (const conn of set) {
        conn.close();
      }
      set.clear();
      MessageStore.activeConnections.delete(this.dbName);
    }
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    await deleteDB(this.dbName);
  }

  async putMessage(msg: MessageRecord): Promise<void> {
    const db = await this.getDb();
    await db.put("messages", msg);
  }

  async getMessage(id: string): Promise<MessageRecord | undefined> {
    const db = await this.getDb();
    return db.get("messages", id);
  }

  async getByClientMsgId(clientMsgId: string): Promise<MessageRecord | undefined> {
    const db = await this.getDb();
    return db.getFromIndex("messages", "byClientMsgId", clientMsgId);
  }

  async addVersion(v: VersionRecord): Promise<boolean> {
    const db = await this.getDb();
    const tx = db.transaction(["versions", "messages"], "readwrite");
    const verStore = tx.objectStore("versions");
    const existing = await verStore.get([v.messageId, v.versionNo]);
    if (existing) {
      await tx.done;
      return false;
    }

    const msgStore = tx.objectStore("messages");
    const msg = await msgStore.get(v.messageId);

    // A deleted message must never get its text back: a version that arrives late (out of
    // order) for a message already deleted on this device is stored with empty plaintext.
    await verStore.add(msg?.deletedAt ? { ...v, plaintext: "" } : v);

    if (msg) {
      if (msg.currentVersion === undefined || v.versionNo > msg.currentVersion) {
        msg.currentVersion = v.versionNo;
        await msgStore.put(msg);
      }
    }

    await tx.done;
    return true;
  }

  async getVersions(messageId: string): Promise<VersionRecord[]> {
    const db = await this.getDb();
    const list = await db.getAllFromIndex("versions", "byMessage", messageId);
    return list.sort((a, b) => a.versionNo - b.versionNo);
  }

  async listMessages(
    conversationId: string,
    options?: {
      before?: { createdAt: string; id: string };
      limit?: number;
    },
  ): Promise<MessageRecord[]> {
    const limit = options?.limit ?? 50;
    if (limit <= 0) return [];

    const db = await this.getDb();
    const tx = db.transaction("messages", "readonly");
    const index = tx.store.index("byConversationTime");

    const range = options?.before
      ? IDBKeyRange.bound(
          [conversationId],
          [conversationId, options.before.createdAt, options.before.id],
          false,
          true,
        )
      : IDBKeyRange.bound([conversationId], [conversationId, []]);

    const results: MessageRecord[] = [];
    let cursor = await index.openCursor(range, "prev");
    while (cursor && results.length < limit) {
      if (cursor.value.conversationId !== conversationId) {
        break;
      }
      results.push(cursor.value);
      cursor = await cursor.continue();
    }
    return results;
  }

  async getLatestMessage(
    conversationId: string,
  ): Promise<MessageRecord | undefined> {
    const db = await this.getDb();
    const tx = db.transaction("messages", "readonly");
    const index = tx.store.index("byConversationTime");
    const range = IDBKeyRange.bound([conversationId], [conversationId, []]);
    const cursor = await index.openCursor(range, "prev");
    if (cursor && cursor.value.conversationId === conversationId) {
      return cursor.value;
    }
    return undefined;
  }

  /**
   * Reads only the single newest message per conversation in one readonly
   * transaction using the `byConversationTime` index cursor (`prev`), and
   * fetches only the newest version record (via primary-key `versions` cursor)
   * when the message is readable (not deleted, retracted, or decrypt-failed).
   */
  async getLatestMessageEntries(
    conversationIds: string[],
  ): Promise<Map<string, LatestMessageEntry>> {
    const result = new Map<string, LatestMessageEntry>();
    if (conversationIds.length === 0) {
      return result;
    }

    const uniqueIds = Array.from(new Set(conversationIds));
    const db = await this.getDb();
    const tx = db.transaction(["messages", "versions"], "readonly");
    const msgIndex = tx.objectStore("messages").index("byConversationTime");
    const verStore = tx.objectStore("versions");

    await Promise.all(
      uniqueIds.map(async (conversationId) => {
        const range = IDBKeyRange.bound([conversationId], [conversationId, []]);
        const cursor = await msgIndex.openCursor(range, "prev");
        if (!cursor || cursor.value.conversationId !== conversationId) {
          return;
        }
        const message = cursor.value;
        if (message.deletedAt || message.retractedAt || message.decryptFailed) {
          result.set(conversationId, { message });
          return;
        }
        const verRange = IDBKeyRange.bound([message.id], [message.id, []]);
        const verCursor = await verStore.openCursor(verRange, "prev");
        result.set(conversationId, {
          message,
          latestVersion: verCursor?.value,
        });
      }),
    );

    await tx.done;
    return result;
  }

  async countMessages(conversationId: string): Promise<number> {
    const db = await this.getDb();
    const range = IDBKeyRange.bound([conversationId], [conversationId, []]);
    return db.countFromIndex("messages", "byConversationTime", range);
  }

  async setStatus(
    id: string,
    status: MessageStatus,
  ): Promise<MessageStatus | undefined> {
    const db = await this.getDb();
    const tx = db.transaction("messages", "readwrite");
    const msg = await tx.store.get(id);
    if (!msg) {
      await tx.done;
      return undefined;
    }

    const current = msg.status;
    if (current === status) {
      if (
        status !== "FAILED" &&
        (msg.sendErrorCode !== undefined || msg.sendErrorMessage !== undefined)
      ) {
        delete msg.sendErrorCode;
        delete msg.sendErrorMessage;
        await tx.store.put(msg);
      }
      await tx.done;
      return current;
    }

    let shouldUpdate = false;
    if (status === "FAILED") {
      shouldUpdate = current === "SENDING";
    } else if (current === "FAILED") {
      shouldUpdate = false;
    } else {
      const currentRank = STATUS_RANK[current];
      const newRank = STATUS_RANK[status];
      if (newRank > currentRank) {
        shouldUpdate = true;
      }
    }

    if (shouldUpdate) {
      msg.status = status;
      if (status !== "FAILED") {
        delete msg.sendErrorCode;
        delete msg.sendErrorMessage;
      }
      await tx.store.put(msg);
    } else if (
      msg.status !== "FAILED" &&
      (msg.sendErrorCode !== undefined || msg.sendErrorMessage !== undefined)
    ) {
      delete msg.sendErrorCode;
      delete msg.sendErrorMessage;
      await tx.store.put(msg);
    }
    await tx.done;
    return msg.status;
  }

  async setSendFailure(
    id: string,
    reason: { errorCode?: string; errorMessage?: string },
  ): Promise<MessageStatus | undefined> {
    const db = await this.getDb();
    const tx = db.transaction("messages", "readwrite");
    const msg = await tx.store.get(id);
    if (!msg) {
      await tx.done;
      return undefined;
    }

    if (msg.status === "SENDING") {
      msg.status = "FAILED";
    } else if (msg.status !== "FAILED") {
      await tx.done;
      return msg.status;
    }

    if (reason.errorCode !== undefined && reason.errorCode.length > 0) {
      msg.sendErrorCode = reason.errorCode;
    }
    if (
      reason.errorMessage !== undefined &&
      reason.errorMessage.trim().length > 0
    ) {
      msg.sendErrorMessage = reason.errorMessage;
    }
    await tx.store.put(msg);
    await tx.done;
    return msg.status;
  }

  async setDeliveredAt(id: string, deliveredAt: string): Promise<boolean> {
    if (!deliveredAt) {
      return false;
    }
    const db = await this.getDb();
    const tx = db.transaction("messages", "readwrite");
    const msg = await tx.store.get(id);
    if (!msg) {
      await tx.done;
      return false;
    }
    if (msg.deliveredAt) {
      await tx.done;
      return false;
    }
    msg.deliveredAt = deliveredAt;
    await tx.store.put(msg);
    await tx.done;
    return true;
  }

  async confirmSent(
    clientMsgId: string,
    confirmation: {
      messageId: string;
      status?: MessageStatus;
      createdAt?: string;
    },
  ): Promise<void> {
    const { messageId, status, createdAt } = confirmation;
    const db = await this.getDb();
    const tx = db.transaction(["messages", "versions"], "readwrite");
    const msgStore = tx.objectStore("messages");
    const verStore = tx.objectStore("versions");

    const tempMsg = await msgStore.get(clientMsgId);
    const existingRealMsg = await msgStore.get(messageId);

    if (!tempMsg) {
      if (existingRealMsg && status) {
        const currentRank = STATUS_RANK[existingRealMsg.status];
        const newRank = STATUS_RANK[status];
        const hasStaleReason =
          status !== "FAILED" &&
          (existingRealMsg.sendErrorCode !== undefined ||
            existingRealMsg.sendErrorMessage !== undefined);
        if (newRank > currentRank || hasStaleReason) {
          if (newRank > currentRank) {
            existingRealMsg.status = status;
          }
          if (existingRealMsg.status !== "FAILED") {
            delete existingRealMsg.sendErrorCode;
            delete existingRealMsg.sendErrorMessage;
          }
          await msgStore.put(existingRealMsg);
        }
      }
      await tx.done;
      return;
    }

    const tempVersions = await verStore.index("byMessage").getAll(clientMsgId);

    // Delete temporary message record FIRST to release the unique byClientMsgId index key
    await msgStore.delete(clientMsgId);

    if (existingRealMsg) {
      existingRealMsg.clientMsgId =
        existingRealMsg.clientMsgId ?? tempMsg.clientMsgId ?? clientMsgId;

      const currentRank = STATUS_RANK[existingRealMsg.status];
      const incomingStatus = status ?? tempMsg.status;
      const incomingRank = STATUS_RANK[incomingStatus];
      if (incomingRank > currentRank) {
        existingRealMsg.status = incomingStatus;
      }

      if (createdAt && !existingRealMsg.createdAt) {
        existingRealMsg.createdAt = createdAt;
      }
      existingRealMsg.currentVersion = Math.max(
        existingRealMsg.currentVersion ?? 0,
        tempMsg.currentVersion ?? 0,
      );
      if (tempMsg.deletedAt && !existingRealMsg.deletedAt) {
        existingRealMsg.deletedAt = tempMsg.deletedAt;
        existingRealMsg.deletedBy = tempMsg.deletedBy;
      }
      if (tempMsg.retractedAt && !existingRealMsg.retractedAt) {
        existingRealMsg.retractedAt = tempMsg.retractedAt;
        existingRealMsg.retractedBy = tempMsg.retractedBy;
      }
      if (tempMsg.deliveredAt && !existingRealMsg.deliveredAt) {
        existingRealMsg.deliveredAt = tempMsg.deliveredAt;
      }
      if (
        tempMsg.decryptFailed !== undefined &&
        existingRealMsg.decryptFailed === undefined
      ) {
        existingRealMsg.decryptFailed = tempMsg.decryptFailed;
      }
      if (
        tempMsg.decryptErrorCode !== undefined &&
        existingRealMsg.decryptErrorCode === undefined
      ) {
        existingRealMsg.decryptErrorCode = tempMsg.decryptErrorCode;
      }

      if (existingRealMsg.status !== "FAILED") {
        delete existingRealMsg.sendErrorCode;
        delete existingRealMsg.sendErrorMessage;
      }

      await msgStore.put(existingRealMsg);
    } else {
      const incomingStatus = status ?? tempMsg.status;
      const finalStatus =
        STATUS_RANK[incomingStatus] >= STATUS_RANK[tempMsg.status]
          ? incomingStatus
          : tempMsg.status;
      const newMsg: MessageRecord = {
        ...tempMsg,
        id: messageId,
        clientMsgId: tempMsg.clientMsgId ?? clientMsgId,
        createdAt: createdAt ?? tempMsg.createdAt,
        status: finalStatus,
      };
      if (finalStatus !== "FAILED") {
        delete newMsg.sendErrorCode;
        delete newMsg.sendErrorMessage;
      }
      await msgStore.put(newMsg);
    }

    for (const v of tempVersions) {
      await verStore.delete([clientMsgId, v.versionNo]);
      const existingVersion = await verStore.get([messageId, v.versionNo]);
      if (!existingVersion) {
        await verStore.put({
          ...v,
          messageId,
        });
      }
    }

    await tx.done;
  }

  async markDeleted(
    id: string,
    details?: { at?: string; by?: string },
  ): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(
      ["messages", "versions", "failedEnvelopes", "pendingEdits"],
      "readwrite",
    );
    const msgStore = tx.objectStore("messages");
    const verStore = tx.objectStore("versions");
    const failedStore = tx.objectStore("failedEnvelopes");
    const pendingStore = tx.objectStore("pendingEdits");

    const msg = await msgStore.get(id);
    if (msg) {
      msg.deletedAt = details?.at ?? msg.deletedAt ?? new Date().toISOString();
      if (details?.by !== undefined) {
        msg.deletedBy = details.by;
      }
      await msgStore.put(msg);
    }

    const versions = await verStore.index("byMessage").getAll(id);
    for (const v of versions) {
      if (v.plaintext !== "") {
        v.plaintext = "";
        await verStore.put(v);
      }
    }

    await failedStore.delete(id);
    await pendingStore.delete(id);

    await tx.done;
  }

  async markRetracted(
    id: string,
    details?: { at?: string; by?: string },
  ): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction("messages", "readwrite");
    const msg = await tx.store.get(id);
    if (msg) {
      msg.retractedAt =
        details?.at ?? msg.retractedAt ?? new Date().toISOString();
      if (details?.by !== undefined) {
        msg.retractedBy = details.by;
      }
      await tx.store.put(msg);
    }
    await tx.done;
  }

  async markDecryptFailed(
    id: string,
    failed: boolean,
    code?: DecryptErrorCode,
  ): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction("messages", "readwrite");
    const msg = await tx.store.get(id);
    if (msg) {
      msg.decryptFailed = failed;
      if (failed) {
        if (code !== undefined) {
          msg.decryptErrorCode = code;
        }
      } else {
        delete msg.decryptErrorCode;
      }
      await tx.store.put(msg);
    }
    await tx.done;
  }

  async saveFailedEnvelope(rec: FailedEnvelopeRecord): Promise<void> {
    const db = await this.getDb();
    await db.put("failedEnvelopes", rec);
  }

  async getFailedEnvelope(
    messageId: string,
  ): Promise<FailedEnvelopeRecord | undefined> {
    const db = await this.getDb();
    return db.get("failedEnvelopes", messageId);
  }

  async listFailedEnvelopes(
    filter?: { senderId?: string; conversationId?: string },
  ): Promise<FailedEnvelopeRecord[]> {
    const db = await this.getDb();
    let records: FailedEnvelopeRecord[];
    if (filter?.senderId) {
      records = await db.getAllFromIndex(
        "failedEnvelopes",
        "bySenderId",
        filter.senderId,
      );
      if (filter.conversationId) {
        records = records.filter(
          (r) => r.conversationId === filter.conversationId,
        );
      }
    } else if (filter?.conversationId) {
      records = await db.getAllFromIndex(
        "failedEnvelopes",
        "byConversationId",
        filter.conversationId,
      );
    } else {
      records = await db.getAll("failedEnvelopes");
    }

    records.sort((a, b) => {
      if (a.receivedAt !== b.receivedAt) {
        return a.receivedAt.localeCompare(b.receivedAt);
      }
      return a.messageId.localeCompare(b.messageId);
    });

    return records;
  }

  async incrementFailedAttempts(
    messageId: string,
    code: DecryptErrorCode,
  ): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction("failedEnvelopes", "readwrite");
    const rec = await tx.store.get(messageId);
    if (rec) {
      rec.attempts += 1;
      rec.lastErrorCode = code;
      await tx.store.put(rec);
    }
    await tx.done;
  }

  async deleteFailedEnvelope(messageId: string): Promise<void> {
    const db = await this.getDb();
    await db.delete("failedEnvelopes", messageId);
  }

  /**
   * Atomically persists a single unconfirmed edit for a message along with its
   * optimistic temp version. Rejects if an unconfirmed edit already exists.
   */
  async savePendingEdit(
    input: Omit<PendingEditRecord, "tempVersionNo">,
  ): Promise<PendingEditRecord> {
    const db = await this.getDb();
    const tx = db.transaction(["versions", "messages", "pendingEdits"], "readwrite");
    try {
      const pendingStore = tx.objectStore("pendingEdits");
      const existingPending = await pendingStore.get(input.messageId);
      if (existingPending) {
        void tx.done.catch(() => {});
        tx.abort();
        throw new Error("pending_edit_exists");
      }

      const verStore = tx.objectStore("versions");
      const msgStore = tx.objectStore("messages");
      const existingVersions = await verStore.index("byMessage").getAll(input.messageId);
      const maxVer = existingVersions.reduce((max, v) => Math.max(max, v.versionNo), 0);
      const tempVersionNo = maxVer + 1;

      const msg = await msgStore.get(input.messageId);
      await verStore.put({
        messageId: input.messageId,
        versionNo: tempVersionNo,
        plaintext: msg?.deletedAt ? "" : input.plaintext,
        action: "EDIT",
        createdAt: input.sentAt,
      });

      if (msg && (msg.currentVersion === undefined || tempVersionNo > msg.currentVersion)) {
        msg.currentVersion = tempVersionNo;
        await msgStore.put(msg);
      }

      const record: PendingEditRecord = {
        ...input,
        tempVersionNo,
      };
      await pendingStore.put(record);
      await tx.done;
      return record;
    } catch (err) {
      try {
        tx.abort();
      } catch {
        // Transaction may already be aborted.
      }
      throw err;
    }
  }

  async getPendingEdit(messageId: string): Promise<PendingEditRecord | undefined> {
    const db = await this.getDb();
    return db.get("pendingEdits", messageId);
  }

  async listPendingEdits(conversationId?: string): Promise<PendingEditRecord[]> {
    const db = await this.getDb();
    const all = await db.getAll("pendingEdits");
    if (conversationId) {
      return all.filter((rec) => rec.conversationId === conversationId);
    }
    return all;
  }

  /**
   * Confirms a pending edit using the server-assigned version_no and timestamp.
   * Removes the temporary version if its number differs from the server's.
   */
  async confirmPendingEdit(
    messageId: string,
    serverVersionNo: number,
    serverCreatedAt: string,
  ): Promise<boolean> {
    const db = await this.getDb();
    const tx = db.transaction(["versions", "messages", "pendingEdits"], "readwrite");
    const pendingStore = tx.objectStore("pendingEdits");
    const pending = await pendingStore.get(messageId);
    if (!pending) {
      await tx.done;
      return false;
    }

    const verStore = tx.objectStore("versions");
    const msgStore = tx.objectStore("messages");
    const msg = await msgStore.get(messageId);

    if (pending.tempVersionNo !== serverVersionNo && pending.tempVersionNo >= 2) {
      await verStore.delete([messageId, pending.tempVersionNo]);
    }

    await verStore.put({
      messageId,
      versionNo: serverVersionNo,
      plaintext: msg?.deletedAt ? "" : pending.plaintext,
      action: "EDIT",
      createdAt: serverCreatedAt,
    });

    if (msg) {
      const remaining = await verStore.index("byMessage").getAll(messageId);
      msg.currentVersion = remaining.reduce((max, v) => Math.max(max, v.versionNo), 0);
      await msgStore.put(msg);
    }

    await pendingStore.delete(messageId);
    await tx.done;
    return true;
  }

  /**
   * Removes a pending edit and its temporary version, restoring currentVersion
   * to the highest remaining version. Never removes version 1 (CREATE).
   */
  async rejectPendingEdit(messageId: string): Promise<PendingEditRecord | undefined> {
    const db = await this.getDb();
    const tx = db.transaction(["versions", "messages", "pendingEdits"], "readwrite");
    const pendingStore = tx.objectStore("pendingEdits");
    const pending = await pendingStore.get(messageId);
    if (!pending) {
      await tx.done;
      return undefined;
    }

    const verStore = tx.objectStore("versions");
    const msgStore = tx.objectStore("messages");

    if (pending.tempVersionNo >= 2) {
      await verStore.delete([messageId, pending.tempVersionNo]);
    }

    const msg = await msgStore.get(messageId);
    if (msg) {
      const remaining = await verStore.index("byMessage").getAll(messageId);
      msg.currentVersion = remaining.reduce((max, v) => Math.max(max, v.versionNo), 0);
      await msgStore.put(msg);
    }

    await pendingStore.delete(messageId);
    await tx.done;
    return pending;
  }

  /**
   * Returns the server id of the oldest confirmed message strictly newer than
   * `messageId` in `conversationId`, or null if `messageId` is the newest confirmed.
   */
  async getNextNewerConfirmedId(
    conversationId: string,
    messageId: string,
  ): Promise<string | null> {
    const db = await this.getDb();
    const tx = db.transaction("messages", "readonly");
    const msg = await tx.store.get(messageId);
    if (!msg || msg.conversationId !== conversationId) {
      await tx.done;
      return null;
    }

    const index = tx.store.index("byConversationTime");
    const range = IDBKeyRange.bound(
      [conversationId, msg.createdAt, msg.id],
      [conversationId, []],
      true,
      false,
    );
    let cursor = await index.openCursor(range, "next");
    while (cursor) {
      const rec = cursor.value;
      if (rec.conversationId !== conversationId) {
        break;
      }
      const isUnconfirmed =
        rec.status === "SENDING" ||
        rec.status === "FAILED" ||
        (rec.clientMsgId !== undefined && rec.id === rec.clientMsgId);
      if (!isUnconfirmed) {
        await tx.done;
        return rec.id;
      }
      cursor = await cursor.continue();
    }
    await tx.done;
    return null;
  }

  async getHistoryState(
    conversationId: string,
  ): Promise<ConversationMetaRecord | undefined> {
    const db = await this.getDb();
    return db.get("meta", conversationId);
  }

  async setHistoryState(
    conversationId: string,
    state:
      | Omit<ConversationMetaRecord, "conversationId">
      | ConversationMetaRecord,
  ): Promise<void> {
    const db = await this.getDb();
    const record: ConversationMetaRecord = {
      conversationId,
      oldest: state.oldest,
      historyComplete: state.historyComplete,
    };
    await db.put("meta", record);
  }

  async exportSnapshot(): Promise<MessageStoreSnapshot> {
    const db = await this.getDb();
    const tx = db.transaction(["messages", "versions", "meta", "pendingEdits"], "readonly");
    const [rawMessages, rawVersions, meta, pendingEdits] = await Promise.all([
      tx.objectStore("messages").getAll(),
      tx.objectStore("versions").getAll(),
      tx.objectStore("meta").getAll(),
      tx.objectStore("pendingEdits").getAll(),
    ]);
    await tx.done;

    if (pendingEdits.length === 0) {
      return { messages: rawMessages, versions: rawVersions, meta };
    }

    const pendingTempByMsg = new Map<string, number>();
    for (const p of pendingEdits) {
      pendingTempByMsg.set(p.messageId, p.tempVersionNo);
    }

    const versions = rawVersions.filter(
      (v) => pendingTempByMsg.get(v.messageId) !== v.versionNo,
    );

    const maxVerByMsg = new Map<string, number>();
    for (const v of versions) {
      const prev = maxVerByMsg.get(v.messageId) ?? 0;
      if (v.versionNo > prev) {
        maxVerByMsg.set(v.messageId, v.versionNo);
      }
    }

    const messages = rawMessages.map((msg) => {
      const pendingTemp = pendingTempByMsg.get(msg.id);
      if (pendingTemp === undefined) {
        return msg;
      }
      const nextCurrent = maxVerByMsg.get(msg.id) ?? Math.max(1, pendingTemp - 1);
      return {
        ...msg,
        currentVersion: nextCurrent,
      };
    });

    return { messages, versions, meta };
  }

  async restoreSnapshot(snapshot: MessageStoreSnapshot): Promise<void> {
    const db = await this.getDb();
    const tx = db.transaction(["messages", "versions", "meta", "pendingEdits"], "readwrite");
    try {
      const msgStore = tx.objectStore("messages");
      const verStore = tx.objectStore("versions");
      const metaStore = tx.objectStore("meta");
      const pendingStore = tx.objectStore("pendingEdits");
      await Promise.all([
        msgStore.clear(),
        verStore.clear(),
        metaStore.clear(),
        pendingStore.clear(),
      ]);
      for (const msg of snapshot.messages) {
        await msgStore.put(msg);
      }
      for (const ver of snapshot.versions) {
        await verStore.put(ver);
      }
      for (const m of snapshot.meta) {
        await metaStore.put(m);
      }
      await tx.done;
    } catch (err) {
      try {
        tx.abort();
      } catch {
        // Transaction may already be aborted.
      }
      throw err;
    }
  }
}
