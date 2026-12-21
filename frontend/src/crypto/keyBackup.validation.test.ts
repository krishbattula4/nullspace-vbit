import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexedDBSignalStore } from "./IndexedDBSignalStore";
import { ensureIdentity, generateOneTimePreKeys, generateSignedPreKey } from "./keys";
import { toBase64 } from "./bundle";
import { encryptPassphraseContainer } from "./chatExport";
import {
  BACKUP_FORMAT,
  BACKUP_HEADER_PREFIX,
  BACKUP_VERSION,
  BackupError,
  createBackup,
  restoreBackup,
} from "./keyBackup";
import { PrekeyState } from "./prekeyMaintenance";
import { VerificationStore } from "./verification";
import { MessageStore } from "../store/messageStore";

const TEST_PASS = "Backup-Validation-Passphrase-2026!";
const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CONV_ID = "33333333-3333-4333-8333-333333333333";
const MSG_ID = "44444444-4444-4444-8444-444444444444";

const openStores: Array<{ wipe: () => Promise<void>; close: () => void }> = [];

async function makeStoreSet(suffix: string) {
  const userId = `${ALICE_ID.slice(0, 24)}${suffix.padStart(12, "0")}`;
  const signalStore = new IndexedDBSignalStore(userId);
  const messageStore = new MessageStore(userId);
  const verificationStore = new VerificationStore(userId);
  const prekeyState = new PrekeyState(userId);
  openStores.push(signalStore, messageStore, verificationStore, prekeyState);
  return { userId, signalStore, messageStore, verificationStore, prekeyState };
}

function b64Bytes(len: number, fill = 0x05): string {
  return toBase64(new Uint8Array(len).fill(fill).buffer);
}

function makeValidPayload(userId: string): Record<string, unknown> {
  return {
    schema: 1,
    userId,
    exportedAt: "2026-12-19T10:00:00.000Z",
    signal: {
      identityKeyPair: {
        pubKey: b64Bytes(33, 0x05),
        privKey: b64Bytes(32, 0x07),
      },
      registrationId: 1234,
      signedPreKeys: [
        {
          keyId: 1,
          pubKey: b64Bytes(33, 0x05),
          privKey: b64Bytes(32, 0x08),
          signature: b64Bytes(64, 0x09),
        },
      ],
      preKeys: [
        {
          keyId: 10,
          pubKey: b64Bytes(33, 0x05),
          privKey: b64Bytes(32, 0x0a),
        },
      ],
      trustedIdentities: {
        [`${BOB_ID}.1`]: b64Bytes(33, 0x05),
      },
      sessions: {
        [`${BOB_ID}.1`]: "session-record-data",
      },
    },
    trust: [
      {
        peerId: BOB_ID,
        identityKey: b64Bytes(33, 0x05),
        state: "VERIFIED",
        verifiedAt: "2026-12-19T09:00:00.000Z",
      },
    ],
    prekeyState: {
      nextPreKeyId: 11,
      activeSignedPreKeyId: 1,
      lastRotatedAt: "2026-12-19T08:00:00.000Z",
    },
    history: {
      conversations: [],
      meta: [
        {
          conversationId: CONV_ID,
          oldest: { createdAt: "2026-12-19T08:00:00.000Z", id: MSG_ID },
          historyComplete: true,
        },
      ],
    },
  };
}

async function sealPayload(payload: unknown): Promise<Uint8Array> {
  return encryptPassphraseContainer({
    format: BACKUP_FORMAT,
    headerPrefix: BACKUP_HEADER_PREFIX,
    version: BACKUP_VERSION,
    passphrase: TEST_PASS,
    payload,
    kdfIterations: 1000,
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openStores.length > 0) {
    const s = openStores.pop()!;
    await s.wipe();
  }
});

describe("keyBackup validation and edge cases", () => {
  it("createBackup rejects missing local keys and auto-includes omitted conversations with trust metadata", async () => {
    const empty = await makeStoreSet("1");
    await expect(
      createBackup({
        userId: empty.userId,
        signalStore: empty.signalStore,
        messageStore: empty.messageStore,
        verificationStore: empty.verificationStore,
        prekeyState: empty.prekeyState,
        conversations: [],
        passphrase: TEST_PASS,
        testOverrides: { kdfIterations: 1000 },
      }),
    ).rejects.toMatchObject({ code: "missing_local_keys" });

    // Seed identity, prekeys, a message omitted from `conversations`, and KEY_CHANGED trust record.
    const { identityKeyPair } = await ensureIdentity(empty.signalStore);
    await generateSignedPreKey(empty.signalStore, identityKeyPair, 1);
    await generateOneTimePreKeys(empty.signalStore, 1, 2);
    await empty.messageStore.putMessage({
      id: MSG_ID,
      conversationId: CONV_ID,
      senderId: BOB_ID,
      createdAt: "2026-12-19T09:00:00.000Z",
      status: "SENT",
      currentVersion: 1,
    });
    await empty.messageStore.addVersion({
      messageId: MSG_ID,
      versionNo: 1,
      plaintext: JSON.stringify({ type: "TEXT", text: "omitted-conv message" }),
      action: "CREATE",
      createdAt: "2026-12-19T09:00:00.000Z",
    });
    await empty.verificationStore.observeIdentity(BOB_ID, new Uint8Array(33).fill(0x01).buffer);
    await empty.verificationStore.observeIdentity(BOB_ID, new Uint8Array(33).fill(0x02).buffer);

    const backup = await createBackup({
      userId: empty.userId,
      signalStore: empty.signalStore,
      messageStore: empty.messageStore,
      verificationStore: empty.verificationStore,
      conversations: [], // omit CONV_ID intentionally
      passphrase: TEST_PASS,
      testOverrides: { kdfIterations: 1000 },
    });

    expect(backup.counts.conversations).toBe(1);
    expect(backup.counts.messages).toBe(1);
    expect(backup.counts.trustRecords).toBe(1);

    // Restore from a Blob into a fresh store set to cover the Blob input path too.
    const target = await makeStoreSet("2");
    const blob = new Blob([backup.bytes], { type: "application/json" });
    const restored = await restoreBackup({
      file: blob,
      passphrase: TEST_PASS,
      expectedUserId: empty.userId,
      signalStore: target.signalStore,
      messageStore: target.messageStore,
      verificationStore: target.verificationStore,
      testOverrides: { minKdfIterations: 1000 },
    });
    expect(restored.counts.messages).toBe(1);
    expect(restored.counts.trustRecords).toBe(1);
    const trustRec = await target.verificationStore.get(BOB_ID);
    expect(trustRec?.state).toBe("KEY_CHANGED");
    expect(trustRec?.previousIdentityKey).toBeDefined();
    expect(trustRec?.changedAt).toBeDefined();
  });

  it("restoreBackup rejects oversized Blob without writing anything", async () => {
    const stores = await makeStoreSet("3");
    const bigBlob = new Blob([new Uint8Array(64)]);
    await expect(
      restoreBackup({
        file: bigBlob,
        passphrase: TEST_PASS,
        expectedUserId: stores.userId,
        signalStore: stores.signalStore,
        messageStore: stores.messageStore,
        verificationStore: stores.verificationStore,
        maxFileBytes: 16,
      }),
    ).rejects.toMatchObject({ code: "file_too_large" });
    expect(await stores.signalStore.getIdentityKeyPair()).toBeUndefined();
  });

  it("restoreBackup rejects every malformed decrypted schema variant as corrupted_or_wrong_passphrase", async () => {
    const stores = await makeStoreSet("4");
    const mutations: Array<{ name: string; build: () => unknown }> = [
      { name: "non-object payload", build: () => "hello" },
      {
        name: "extra top-level key",
        build: () => ({ ...makeValidPayload(stores.userId), extra: true }),
      },
      {
        name: "wrong schema version",
        build: () => ({ ...makeValidPayload(stores.userId), schema: 2 }),
      },
      {
        name: "empty userId",
        build: () => ({ ...makeValidPayload(stores.userId), userId: "" }),
      },
      {
        name: "invalid exportedAt",
        build: () => ({ ...makeValidPayload(stores.userId), exportedAt: "not-a-date" }),
      },
      {
        name: "non-object signal",
        build: () => ({ ...makeValidPayload(stores.userId), signal: null }),
      },
      {
        name: "signal extra key",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).bogus = 1;
          return p;
        },
      },
      {
        name: "identityKeyPair wrong key length",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).identityKeyPair = {
            pubKey: b64Bytes(10),
            privKey: b64Bytes(32),
          };
          return p;
        },
      },
      {
        name: "registrationId out of range",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).registrationId = 16381;
          return p;
        },
      },
      {
        name: "signedPreKeys not array",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).signedPreKeys = {};
          return p;
        },
      },
      {
        name: "signedPreKeys invalid keyId",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).signedPreKeys = [
            { keyId: 0, pubKey: b64Bytes(33), privKey: b64Bytes(32) },
          ];
          return p;
        },
      },
      {
        name: "signedPreKeys duplicate keyId",
        build: () => {
          const p = makeValidPayload(stores.userId);
          const spk = { keyId: 1, pubKey: b64Bytes(33), privKey: b64Bytes(32) };
          (p.signal as Record<string, unknown>).signedPreKeys = [spk, spk];
          return p;
        },
      },
      {
        name: "signedPreKeys extra field",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).signedPreKeys = [
            { keyId: 1, pubKey: b64Bytes(33), privKey: b64Bytes(32), extra: 1 },
          ];
          return p;
        },
      },
      {
        name: "preKeys not array",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).preKeys = null;
          return p;
        },
      },
      {
        name: "preKeys invalid keyId",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).preKeys = [
            { keyId: -1, pubKey: b64Bytes(33), privKey: b64Bytes(32) },
          ];
          return p;
        },
      },
      {
        name: "preKeys duplicate keyId",
        build: () => {
          const p = makeValidPayload(stores.userId);
          const pk = { keyId: 5, pubKey: b64Bytes(33), privKey: b64Bytes(32) };
          (p.signal as Record<string, unknown>).preKeys = [pk, pk];
          return p;
        },
      },
      {
        name: "preKeys extra field",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).preKeys = [
            { keyId: 5, pubKey: b64Bytes(33), privKey: b64Bytes(32), extra: 1 },
          ];
          return p;
        },
      },
      {
        name: "trustedIdentities empty address",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).trustedIdentities = { "": b64Bytes(33) };
          return p;
        },
      },
      {
        name: "sessions non-object",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).sessions = [];
          return p;
        },
      },
      {
        name: "sessions empty record",
        build: () => {
          const p = makeValidPayload(stores.userId);
          (p.signal as Record<string, unknown>).sessions = { [`${BOB_ID}.1`]: "" };
          return p;
        },
      },
      {
        name: "trust not array",
        build: () => ({ ...makeValidPayload(stores.userId), trust: {} }),
      },
      {
        name: "trust duplicate peerId",
        build: () => {
          const p = makeValidPayload(stores.userId);
          const rec = { peerId: BOB_ID, identityKey: b64Bytes(33), state: "UNVERIFIED" };
          p.trust = [rec, rec];
          return p;
        },
      },
      {
        name: "trust invalid state",
        build: () => {
          const p = makeValidPayload(stores.userId);
          p.trust = [{ peerId: BOB_ID, identityKey: b64Bytes(33), state: "TRUSTED" }];
          return p;
        },
      },
      {
        name: "trust invalid verifiedAt",
        build: () => {
          const p = makeValidPayload(stores.userId);
          p.trust = [
            { peerId: BOB_ID, identityKey: b64Bytes(33), state: "VERIFIED", verifiedAt: "bad" },
          ];
          return p;
        },
      },
      {
        name: "trust invalid changedAt",
        build: () => {
          const p = makeValidPayload(stores.userId);
          p.trust = [
            { peerId: BOB_ID, identityKey: b64Bytes(33), state: "KEY_CHANGED", changedAt: "bad" },
          ];
          return p;
        },
      },
      {
        name: "prekeyState invalid nextPreKeyId",
        build: () => ({
          ...makeValidPayload(stores.userId),
          prekeyState: { nextPreKeyId: 0, activeSignedPreKeyId: 1, lastRotatedAt: null },
        }),
      },
      {
        name: "prekeyState invalid activeSignedPreKeyId",
        build: () => ({
          ...makeValidPayload(stores.userId),
          prekeyState: { nextPreKeyId: 1, activeSignedPreKeyId: 0, lastRotatedAt: null },
        }),
      },
      {
        name: "prekeyState invalid lastRotatedAt",
        build: () => ({
          ...makeValidPayload(stores.userId),
          prekeyState: { nextPreKeyId: 1, activeSignedPreKeyId: null, lastRotatedAt: "nope" },
        }),
      },
      {
        name: "history invalid conversations",
        build: () => ({
          ...makeValidPayload(stores.userId),
          history: { conversations: "bad", meta: [] },
        }),
      },
      {
        name: "history meta invalid conversationId",
        build: () => ({
          ...makeValidPayload(stores.userId),
          history: {
            conversations: [],
            meta: [{ conversationId: "not-a-uuid", oldest: null, historyComplete: true }],
          },
        }),
      },
      {
        name: "history meta non-boolean historyComplete",
        build: () => ({
          ...makeValidPayload(stores.userId),
          history: {
            conversations: [],
            meta: [{ conversationId: CONV_ID, oldest: null, historyComplete: "yes" }],
          },
        }),
      },
      {
        name: "history meta invalid oldest",
        build: () => ({
          ...makeValidPayload(stores.userId),
          history: {
            conversations: [],
            meta: [
              {
                conversationId: CONV_ID,
                oldest: { createdAt: "bad", id: MSG_ID },
                historyComplete: false,
              },
            ],
          },
        }),
      },
    ];

    for (const m of mutations) {
      const sealed = await sealPayload(m.build());
      await expect(
        restoreBackup({
          file: sealed,
          passphrase: TEST_PASS,
          expectedUserId: stores.userId,
          signalStore: stores.signalStore,
          messageStore: stores.messageStore,
          verificationStore: stores.verificationStore,
          prekeyState: stores.prekeyState,
          testOverrides: { minKdfIterations: 1000 },
        }),
        `expected ${m.name} to fail`,
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof BackupError && err.code === "wrong_passphrase_or_corrupted",
      );
    }

    expect(await stores.signalStore.getIdentityKeyPair()).toBeUndefined();
  });

  it("rolls back completely when /me/audit returns HTTP 500 or invalid base64 identity key", async () => {
    const stores = await makeStoreSet("5");
    const sealed = await sealPayload({
      ...makeValidPayload(stores.userId),
      prekeyState: null,
    });

    await expect(
      restoreBackup({
        file: sealed,
        passphrase: TEST_PASS,
        expectedUserId: stores.userId,
        signalStore: stores.signalStore,
        messageStore: stores.messageStore,
        verificationStore: stores.verificationStore,
        prekeyState: stores.prekeyState,
        authFetch: async () => new Response("err", { status: 500 }),
        testOverrides: { minKdfIterations: 1000 },
      }),
    ).rejects.toMatchObject({ code: "failed" });
    expect(await stores.signalStore.getIdentityKeyPair()).toBeUndefined();

    await expect(
      restoreBackup({
        file: sealed,
        passphrase: TEST_PASS,
        expectedUserId: stores.userId,
        signalStore: stores.signalStore,
        messageStore: stores.messageStore,
        verificationStore: stores.verificationStore,
        prekeyState: stores.prekeyState,
        authFetch: async () =>
          new Response(JSON.stringify({ identity: { identity_key: "!!!not-base64!!!" } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        testOverrides: { minKdfIterations: 1000 },
      }),
    ).rejects.toMatchObject({ code: "identity_mismatch" });
    expect(await stores.signalStore.getIdentityKeyPair()).toBeUndefined();
  });
});
