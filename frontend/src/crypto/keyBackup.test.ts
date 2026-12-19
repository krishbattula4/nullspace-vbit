import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexedDBSignalStore, areArrayBuffersEqual } from "./IndexedDBSignalStore";
import { InMemoryBundleProvider } from "./bundleProvider";
import {
  BackupError,
  BACKUP_FORMAT,
  createBackup,
  MAX_FILE_BYTES,
  restoreBackup,
} from "./keyBackup";
import { toBase64 } from "./media";
import { encodeMessagePayload } from "./messagePayload";
import { PrekeyState } from "./prekeyMaintenance";
import { provisionKeys } from "./provision";
import { SessionManager } from "./session";
import { VerificationStore } from "./verification";
import { MessageStore } from "../store/messageStore";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";
const CONV_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MSG_1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
const MSG_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
const VALID_PASS = "correct-horse-battery-staple";

const TEST_KDF = { kdfIterations: 1000 };
const TEST_MIN_KDF = { minKdfIterations: 1000 };

function makeAuditFetch(identityKeyB64: string | null) {
  return vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/me/audit") {
      return new Response(
        JSON.stringify({
          identity: { identity_key: identityKeyB64, registration_id: 1234 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (path === "/keys/count") {
      return new Response(
        JSON.stringify({ one_time_prekeys: 50, signed_prekey_id: 1 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (path === "/keys/bundle" && init?.method === "PUT") {
      return new Response(JSON.stringify({ identity_changed: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ detail: "not_found" }), { status: 404 });
  });
}

async function setupUsers(prefix: string) {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const aKey = `${prefix}-a-${suffix}`;
  const bKey = `${prefix}-b-${suffix}`;

  const aSignal = new IndexedDBSignalStore(aKey);
  const bSignal = new IndexedDBSignalStore(bKey);
  const aMsgs = new MessageStore(aKey);
  const aTrust = new VerificationStore(aKey);
  const aPrekeyState = new PrekeyState(aKey);

  const aProv = await provisionKeys(ALICE_ID, aSignal);
  const bProv = await provisionKeys(BOB_ID, bSignal);
  const aIdPair = (await aSignal.getIdentityKeyPair())!;
  const bIdPair = (await bSignal.getIdentityKeyPair())!;

  const bundles = new InMemoryBundleProvider();
  bundles.register(aProv.bundle);
  bundles.register(bProv.bundle);

  const aSessions = new SessionManager(ALICE_ID, aSignal, bundles);
  const bSessions = new SessionManager(BOB_ID, bSignal, bundles);

  // Establish session and exchange two messages
  const env1 = await aSessions.encrypt(BOB_ID, "hello from alice");
  const dec1 = await bSessions.decrypt(ALICE_ID, env1);
  expect(dec1).toBe("hello from alice");

  const env2 = await bSessions.encrypt(ALICE_ID, "hello from bob");
  const dec2 = await aSessions.decrypt(BOB_ID, env2);
  expect(dec2).toBe("hello from bob");

  // Save trust record (VERIFIED) and messages locally for Alice
  await aTrust.recordFirstUse(BOB_ID, bIdPair.pubKey);
  await aTrust.markVerified(BOB_ID);

  await aMsgs.putMessage({
    id: MSG_1,
    conversationId: CONV_ID,
    senderId: ALICE_ID,
    createdAt: "2026-12-19T10:00:00.000Z",
    status: "READ",
    currentVersion: 1,
  });
  await aMsgs.addVersion({
    messageId: MSG_1,
    versionNo: 1,
    plaintext: encodeMessagePayload({ type: "TEXT", text: "hello from alice" }),
    action: "CREATE",
    createdAt: "2026-12-19T10:00:00.000Z",
  });
  await aMsgs.putMessage({
    id: MSG_2,
    conversationId: CONV_ID,
    senderId: BOB_ID,
    createdAt: "2026-12-19T10:01:00.000Z",
    status: "READ",
    currentVersion: 1,
  });
  await aMsgs.addVersion({
    messageId: MSG_2,
    versionNo: 1,
    plaintext: encodeMessagePayload({ type: "TEXT", text: "hello from bob" }),
    action: "CREATE",
    createdAt: "2026-12-19T10:01:00.000Z",
  });

  await aPrekeyState.save({
    nextPreKeyId: 105,
    activeSignedPreKeyId: 1,
    lastRotatedAt: "2026-12-19T09:00:00.000Z",
  });

  return {
    aKey,
    bKey,
    aSignal,
    bSignal,
    aMsgs,
    aTrust,
    aPrekeyState,
    aProv,
    bProv,
    aIdPair,
    bIdPair,
    bundles,
    aSessions,
    bSessions,
  };
}

describe("P3.12 keyBackup", () => {
  const cleanStores: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanStores.length > 0) {
      const fn = cleanStores.pop()!;
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
    vi.restoreAllMocks();
    if (typeof localStorage !== "undefined") localStorage.clear();
  });

  it("performs a full encrypted round trip: same identity, restored history/trust/prekeyState, send and receive continue", async () => {
    const s = await setupUsers("rt");
    cleanStores.push(
      () => s.aSignal.wipe(),
      () => s.bSignal.wipe(),
      () => s.aMsgs.wipe(),
      () => s.aTrust.wipe(),
      () => s.aPrekeyState.wipe(),
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const origPubB64 = toBase64(new Uint8Array(s.aIdPair.pubKey));
    const origPrivB64 = toBase64(new Uint8Array(s.aIdPair.privKey));

    const backup = await createBackup({
      userId: ALICE_ID,
      signalStore: s.aSignal,
      messageStore: s.aMsgs,
      verificationStore: s.aTrust,
      prekeyState: s.aPrekeyState,
      conversations: [{ id: CONV_ID, peerId: BOB_ID, peerName: "Bob" }],
      passphrase: VALID_PASS,
      now: () => new Date("2026-12-19T11:00:00.000Z"),
      testOverrides: TEST_KDF,
    });

    expect(backup.filename).toBe("nullspace-backup-2026-12-19.json");
    expect(backup.filename).not.toContain("alice");

    const parsedContainer = JSON.parse(new TextDecoder().decode(backup.bytes));
    expect(parsedContainer.format).toBe(BACKUP_FORMAT);
    expect(parsedContainer.version).toBe(1);
    expect(parsedContainer.kdf.name).toBe("PBKDF2-SHA256");
    expect(parsedContainer.cipher.name).toBe("AES-256-GCM");

    // Wipe Alice's stores completely (simulating cleared browser storage).
    await s.aSignal.wipe();
    await s.aMsgs.wipe();
    await s.aTrust.wipe();
    await s.aPrekeyState.wipe();

    const auditFetch = makeAuditFetch(origPubB64);
    const restored = await restoreBackup({
      file: backup.bytes,
      passphrase: VALID_PASS,
      expectedUserId: ALICE_ID,
      signalStore: s.aSignal,
      messageStore: s.aMsgs,
      verificationStore: s.aTrust,
      prekeyState: s.aPrekeyState,
      authFetch: auditFetch,
      testOverrides: TEST_MIN_KDF,
    });

    expect(restored.counts.messages).toBe(2);
    expect(restored.counts.trustRecords).toBe(1);
    expect(restored.publishResult?.status).toBe("ok");
    expect(auditFetch).toHaveBeenCalledWith("/me/audit", { method: "GET" });

    // Restored identity public key matches identically.
    const restoredId = await s.aSignal.getIdentityKeyPair();
    expect(restoredId).toBeDefined();
    expect(areArrayBuffersEqual(restoredId!.pubKey, s.aIdPair.pubKey)).toBe(true);

    // Restored history and trust state (still VERIFIED) are present.
    expect((await s.aMsgs.getVersions(MSG_1))[0].plaintext).toContain("hello from alice");
    expect((await s.aMsgs.getVersions(MSG_2))[0].plaintext).toContain("hello from bob");
    expect((await s.aTrust.get(BOB_ID))?.state).toBe("VERIFIED");
    expect((await s.aPrekeyState.get())?.nextPreKeyId).toBe(105);

    // Stale backup case (i): no activity between backup and restore -> bidirectional continues.
    const fromBobAfter = await s.bSessions.encrypt(ALICE_ID, "after restore from bob");
    const aliceReads = await s.aSessions.decrypt(BOB_ID, fromBobAfter);
    expect(aliceReads).toBe("after restore from bob");

    const fromAliceAfter = await s.aSessions.encrypt(BOB_ID, "after restore from alice");
    const bobReads = await s.bSessions.decrypt(ALICE_ID, fromAliceAfter);
    expect(bobReads).toBe("after restore from alice");

    // Passphrase and key bytes never appear in console or localStorage.
    const allLogs = [
      ...logSpy.mock.calls,
      ...infoSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...errSpy.mock.calls,
    ].flat().map(String).join("\n");
    expect(allLogs).not.toContain(VALID_PASS);
    expect(allLogs).not.toContain(origPrivB64);
    if (typeof localStorage !== "undefined") {
      expect(JSON.stringify(Object.entries(localStorage))).not.toContain(VALID_PASS);
      expect(JSON.stringify(Object.entries(localStorage))).not.toContain(origPrivB64);
    }
  });

  it("rejects wrong passphrase, flipped byte, weak passphrase, wrong account, oversized file, malformed JSON, existing keys, and server mismatch", async () => {
    const s = await setupUsers("err");
    cleanStores.push(
      () => s.aSignal.wipe(),
      () => s.bSignal.wipe(),
      () => s.aMsgs.wipe(),
      () => s.aTrust.wipe(),
      () => s.aPrekeyState.wipe(),
    );

    await expect(
      createBackup({
        userId: ALICE_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        conversations: [],
        passphrase: "short",
        testOverrides: TEST_KDF,
      }),
    ).rejects.toMatchObject({ code: "weak_passphrase" });

    const backup = await createBackup({
      userId: ALICE_ID,
      signalStore: s.aSignal,
      messageStore: s.aMsgs,
      verificationStore: s.aTrust,
      prekeyState: s.aPrekeyState,
      conversations: [{ id: CONV_ID, peerId: BOB_ID, peerName: "Bob" }],
      passphrase: VALID_PASS,
      testOverrides: TEST_KDF,
    });

    // Existing local keys refused.
    await expect(
      restoreBackup({
        file: backup.bytes,
        passphrase: VALID_PASS,
        expectedUserId: ALICE_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        testOverrides: TEST_MIN_KDF,
      }),
    ).rejects.toMatchObject({
      code: "keys_already_present",
      message: "This browser already has your keys.",
    });

    // Wipe so restore can attempt checks.
    await s.aSignal.wipe();
    await s.aMsgs.wipe();
    await s.aTrust.wipe();
    await s.aPrekeyState.wipe();

    // Wrong passphrase -> uniform error & stores stay empty.
    let wrongErr: unknown;
    try {
      await restoreBackup({
        file: backup.bytes,
        passphrase: "wrong-passphrase-value-1234",
        expectedUserId: ALICE_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        testOverrides: TEST_MIN_KDF,
      });
    } catch (e) {
      wrongErr = e;
    }
    expect(wrongErr).toBeInstanceOf(BackupError);
    expect((wrongErr as BackupError).code).toBe("wrong_passphrase_or_corrupted");
    expect((wrongErr as BackupError).message).toBe("Wrong passphrase or damaged file.");
    expect(await s.aSignal.getIdentityKeyPair()).toBeUndefined();

    // Single flipped byte in ciphertext -> exact same error code and message.
    const tamperedJson = JSON.parse(new TextDecoder().decode(backup.bytes));
    const mid = Math.floor(tamperedJson.data.length / 2);
    tamperedJson.data =
      tamperedJson.data.slice(0, mid) +
      (tamperedJson.data[mid] === "A" ? "B" : "A") +
      tamperedJson.data.slice(mid + 1);
    const tamperedBytes = new TextEncoder().encode(JSON.stringify(tamperedJson));

    await expect(
      restoreBackup({
        file: tamperedBytes,
        passphrase: VALID_PASS,
        expectedUserId: ALICE_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        testOverrides: TEST_MIN_KDF,
      }),
    ).rejects.toMatchObject({
      code: "wrong_passphrase_or_corrupted",
      message: "Wrong passphrase or damaged file.",
    });

    // Malformed JSON -> same uniform error.
    await expect(
      restoreBackup({
        file: new TextEncoder().encode("{broken json"),
        passphrase: VALID_PASS,
        expectedUserId: ALICE_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        testOverrides: TEST_MIN_KDF,
      }),
    ).rejects.toMatchObject({
      code: "wrong_passphrase_or_corrupted",
      message: "Wrong passphrase or damaged file.",
    });

    // Oversized file rejected.
    await expect(
      restoreBackup({
        file: new Uint8Array(10),
        passphrase: VALID_PASS,
        expectedUserId: ALICE_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        maxFileBytes: 5,
        testOverrides: TEST_MIN_KDF,
      }),
    ).rejects.toMatchObject({ code: "file_too_large" });
    expect(MAX_FILE_BYTES).toBe(50 * 1024 * 1024);

    // Wrong account refused.
    await expect(
      restoreBackup({
        file: backup.bytes,
        passphrase: VALID_PASS,
        expectedUserId: BOB_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        testOverrides: TEST_MIN_KDF,
      }),
    ).rejects.toMatchObject({ code: "wrong_account" });
    expect(await s.aSignal.getIdentityKeyPair()).toBeUndefined();

    // Server identity mismatch rolls back ALL stores completely.
    const wrongServerKey = toBase64(new Uint8Array(s.bIdPair.pubKey));
    await expect(
      restoreBackup({
        file: backup.bytes,
        passphrase: VALID_PASS,
        expectedUserId: ALICE_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        authFetch: makeAuditFetch(wrongServerKey),
        testOverrides: TEST_MIN_KDF,
      }),
    ).rejects.toMatchObject({ code: "identity_mismatch" });

    expect(await s.aSignal.getIdentityKeyPair()).toBeUndefined();
    expect((await s.aMsgs.exportSnapshot()).messages).toHaveLength(0);
    expect(await s.aTrust.list()).toHaveLength(0);
    expect(await s.aPrekeyState.get()).toBeNull();
  });

  it("rolls back all IndexedDB stores completely if a failure occurs mid-write", async () => {
    const s = await setupUsers("rb");
    cleanStores.push(
      () => s.aSignal.wipe(),
      () => s.bSignal.wipe(),
      () => s.aMsgs.wipe(),
      () => s.aTrust.wipe(),
      () => s.aPrekeyState.wipe(),
    );

    const backup = await createBackup({
      userId: ALICE_ID,
      signalStore: s.aSignal,
      messageStore: s.aMsgs,
      verificationStore: s.aTrust,
      prekeyState: s.aPrekeyState,
      conversations: [{ id: CONV_ID, peerId: BOB_ID, peerName: "Bob" }],
      passphrase: VALID_PASS,
      testOverrides: TEST_KDF,
    });

    await s.aSignal.wipe();
    await s.aMsgs.wipe();
    await s.aTrust.wipe();
    await s.aPrekeyState.wipe();

    await expect(
      restoreBackup({
        file: backup.bytes,
        passphrase: VALID_PASS,
        expectedUserId: ALICE_ID,
        signalStore: s.aSignal,
        messageStore: s.aMsgs,
        verificationStore: s.aTrust,
        prekeyState: s.aPrekeyState,
        testOverrides: TEST_MIN_KDF,
        onBeforeWrite: (step) => {
          if (step === "trust") {
            throw new Error("Simulated mid-write storage failure");
          }
        },
      }),
    ).rejects.toThrow("Simulated mid-write storage failure");

    // Signal store and message store wrote before "trust" threw — verify rollback wiped both.
    expect(await s.aSignal.getIdentityKeyPair()).toBeUndefined();
    expect((await s.aSignal.exportSnapshot()).sessions).toEqual({});
    expect((await s.aMsgs.exportSnapshot()).messages).toHaveLength(0);
    expect(await s.aTrust.list()).toHaveLength(0);
    expect(await s.aPrekeyState.get()).toBeNull();
  });

  it("tests stale-backup scenarios (ii) peer sent after backup and (iii) we sent after backup", async () => {
    const s = await setupUsers("stale");
    cleanStores.push(
      () => s.aSignal.wipe(),
      () => s.bSignal.wipe(),
      () => s.aMsgs.wipe(),
      () => s.aTrust.wipe(),
      () => s.aPrekeyState.wipe(),
    );

    const backup = await createBackup({
      userId: ALICE_ID,
      signalStore: s.aSignal,
      messageStore: s.aMsgs,
      verificationStore: s.aTrust,
      prekeyState: s.aPrekeyState,
      conversations: [{ id: CONV_ID, peerId: BOB_ID, peerName: "Bob" }],
      passphrase: VALID_PASS,
      testOverrides: TEST_KDF,
    });

    // Case (ii): Bob sends two messages after Alice took the backup.
    const bobPost1 = await s.bSessions.encrypt(ALICE_ID, "bob post-backup 1");
    const bobPost2 = await s.bSessions.encrypt(ALICE_ID, "bob post-backup 2");

    // Case (iii): Alice also sent a message from the pre-wipe session after backup.
    const alicePost1 = await s.aSessions.encrypt(BOB_ID, "alice post-backup 1");
    expect(await s.bSessions.decrypt(ALICE_ID, alicePost1)).toBe(
      "alice post-backup 1",
    );

    // Wipe and restore Alice's stale backup.
    await s.aSignal.wipe();
    await s.aMsgs.wipe();
    await s.aTrust.wipe();
    await s.aPrekeyState.wipe();

    await restoreBackup({
      file: backup.bytes,
      passphrase: VALID_PASS,
      expectedUserId: ALICE_ID,
      signalStore: s.aSignal,
      messageStore: s.aMsgs,
      verificationStore: s.aTrust,
      prekeyState: s.aPrekeyState,
      testOverrides: TEST_MIN_KDF,
    });

    // Case (ii) verification: restored Alice receives Bob's messages sent after the backup.
    expect(await s.aSessions.decrypt(BOB_ID, bobPost1)).toBe(
      "bob post-backup 1",
    );
    expect(await s.aSessions.decrypt(BOB_ID, bobPost2)).toBe(
      "bob post-backup 2",
    );

    // Case (iii) verification: restored Alice sends from behind sending ratchet (reusing counter 0/1) —
    // Bob detects replayed/old message key or decrypts cleanly depending on ratchet turn.
    const aliceRetryAfterRestore = await s.aSessions.encrypt(BOB_ID, "alice after stale restore");
    let case3Outcome: string;
    try {
      const bobRead = await s.bSessions.decrypt(ALICE_ID, aliceRetryAfterRestore);
      case3Outcome = `decrypted:${bobRead}`;
    } catch (err) {
      case3Outcome = `error:${err instanceof Error ? err.name : String(err)}`;
    }
    // Outcome must never silently corrupt state; either valid decrypt or explicit decrypt error.
    expect(
      case3Outcome === "decrypted:alice after stale restore" ||
        case3Outcome.startsWith("error:"),
    ).toBe(true);
    process.stdout.write(`[STALE-BACKUP-CASE-3] ${case3Outcome}\n`);
  });
});
