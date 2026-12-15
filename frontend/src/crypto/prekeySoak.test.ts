import { afterEach, describe, expect, it } from "vitest";
import { IndexedDBSignalStore } from "./IndexedDBSignalStore";
import { provisionKeys } from "./provision";
import {
  LOW_WATER_MARK,
  maintainPrekeys,
  REPLENISH_BATCH,
  wipePrekeyState,
} from "./prekeyMaintenance";
import { FakeKeyServer } from "../test/fakeKeyServer";
import { SessionManager } from "./session";
import { InMemoryBundleProvider } from "./bundleProvider";
import type { PublicPreKeyBundle } from "./bundle";

describe("TASK P3.10: Prekey replenishment soak and late decryption", () => {
  const userIdsToClean: string[] = [];

  function createUserId(prefix: string): string {
    const id = `${prefix}-${crypto.randomUUID()}`;
    userIdsToClean.push(id);
    return id;
  }

  async function setupProvisionedUser(prefix: string, server: FakeKeyServer) {
    const userId = createUserId(prefix);
    const store = new IndexedDBSignalStore(userId);
    const { bundle } = await provisionKeys(userId, store);
    expect(bundle.oneTimePreKeys).toHaveLength(100);

    const authFetch = server.createAuthFetch(userId);
    const putRes = await authFetch("/keys/bundle", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bundle),
    });
    expect(putRes.ok).toBe(true);

    return { userId, store, authFetch, bundle };
  }

  async function consumeOneAsSession(
    server: FakeKeyServer,
    userId: string,
  ): Promise<{ bundle: PublicPreKeyBundle; keyId: number }> {
    const bundle = await server.fetchBundle(userId);
    expect(bundle.oneTimePreKeys).toHaveLength(1);
    return { bundle, keyId: bundle.oneTimePreKeys[0].keyId };
  }

  async function assertPrivateKeysRetained(
    store: IndexedDBSignalStore,
    keyIds: Iterable<number>,
  ): Promise<void> {
    for (const keyId of keyIds) {
      const record = await store.loadPreKey(keyId);
      expect(record).toBeDefined();
      expect(record!.pubKey.byteLength).toBeGreaterThan(0);
      expect(record!.privKey.byteLength).toBeGreaterThan(0);
    }
  }

  afterEach(async () => {
    while (userIdsToClean.length > 0) {
      const id = userIdsToClean.pop();
      if (id) {
        await wipePrekeyState(id);
        await new IndexedDBSignalStore(id).wipe();
      }
    }
  });

  it("1. 200 iterations of consume + maintainPrekeys never exhausts, stays >= 20 after maintenance, replenishes at least twice, and never reuses a key id", async () => {
    const server = new FakeKeyServer();
    const { userId, store, authFetch } = await setupProvisionedUser("soak-steady", server);
    expect(server.getUnconsumedCount(userId)).toBe(100);

    const seenKeyIds = new Set<number>();
    let replenishments = 0;

    for (let i = 0; i < 200; i++) {
      const { keyId } = await consumeOneAsSession(server, userId);
      expect(seenKeyIds.has(keyId)).toBe(false);
      seenKeyIds.add(keyId);

      // Momentarily dropping to 19 before maintainPrekeys runs is legal.
      expect(server.getUnconsumedCount(userId)).toBeGreaterThanOrEqual(LOW_WATER_MARK - 1);

      const result = await maintainPrekeys({ store, userId, authFetch });
      expect(result.status).toBe("ok");
      if (result.status === "ok") {
        expect(result.serverCount).toBe(server.getUnconsumedCount(userId));
        if (result.replenished > 0) {
          expect(result.replenished).toBe(REPLENISH_BATCH);
          replenishments++;
        }
      }

      expect(server.getUnconsumedCount(userId)).toBeGreaterThanOrEqual(LOW_WATER_MARK);
    }

    expect(seenKeyIds.size).toBe(200);
    expect(replenishments).toBeGreaterThanOrEqual(2);
    // 1 initial upload + at least 2 replenishment PUTs
    expect(server.putCalls - 1).toBeGreaterThanOrEqual(2);

    await assertPrivateKeysRetained(store, seenKeyIds);
  });

  it("2. Burst case: 200 consumes with maintainPrekeys only after every 10th never exhausts, stays >= 20 after maintenance, replenishes at least twice, and never reuses a key id", async () => {
    const server = new FakeKeyServer();
    const { userId, store, authFetch } = await setupProvisionedUser("soak-burst", server);
    expect(server.getUnconsumedCount(userId)).toBe(100);

    const seenKeyIds = new Set<number>();
    let replenishments = 0;

    for (let i = 1; i <= 200; i++) {
      const { keyId } = await consumeOneAsSession(server, userId);
      expect(seenKeyIds.has(keyId)).toBe(false);
      seenKeyIds.add(keyId);

      if (i % 10 === 0) {
        const result = await maintainPrekeys({ store, userId, authFetch });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
          expect(result.serverCount).toBe(server.getUnconsumedCount(userId));
          if (result.replenished > 0) {
            expect(result.replenished).toBe(REPLENISH_BATCH);
            replenishments++;
          }
        }
        expect(server.getUnconsumedCount(userId)).toBeGreaterThanOrEqual(LOW_WATER_MARK);
      }
    }

    expect(seenKeyIds.size).toBe(200);
    expect(replenishments).toBeGreaterThanOrEqual(2);
    expect(server.putCalls - 1).toBeGreaterThanOrEqual(2);

    await assertPrivateKeysRetained(store, seenKeyIds);
  });

  it("3. Every consumed key id retains its private key in the local store so a late first message can still be decrypted after replenishment", async () => {
    const server = new FakeKeyServer();
    const bob = await setupProvisionedUser("soak-late-bob", server);
    const alice = await setupProvisionedUser("soak-late-alice", server);
    const charlie = await setupProvisionedUser("soak-late-charlie", server);

    const consumedBundles: PublicPreKeyBundle[] = [];
    const consumedKeyIds = new Set<number>();

    for (let i = 0; i < 85; i++) {
      const { bundle, keyId } = await consumeOneAsSession(server, bob.userId);
      expect(consumedKeyIds.has(keyId)).toBe(false);
      consumedKeyIds.add(keyId);
      consumedBundles.push(bundle);
    }
    expect(server.getUnconsumedCount(bob.userId)).toBe(15);

    const maint = await maintainPrekeys({
      store: bob.store,
      userId: bob.userId,
      authFetch: bob.authFetch,
    });
    expect(maint.status).toBe("ok");
    if (maint.status === "ok") {
      expect(maint.replenished).toBe(REPLENISH_BATCH);
    }
    expect(server.getUnconsumedCount(bob.userId)).toBe(115);

    // Every consumed prekey must still have its private key in Bob's local store.
    await assertPrivateKeysRetained(bob.store, consumedKeyIds);

    const bobSessions = new SessionManager(bob.userId, bob.store, server);

    // Peer 1 (Alice) fetched Bob's very first prekey before replenishment and sends late.
    const aliceBundles = new InMemoryBundleProvider();
    aliceBundles.register(consumedBundles[0]);
    const aliceSessions = new SessionManager(alice.userId, alice.store, aliceBundles);

    const lateEnv1 = await aliceSessions.encrypt(
      bob.userId,
      "late first message using earliest consumed prekey",
    );
    expect(lateEnv1.type).toBe(3);
    expect(await bobSessions.decrypt(alice.userId, lateEnv1)).toBe(
      "late first message using earliest consumed prekey",
    );

    // Peer 2 (Charlie) fetched the 85th prekey right before replenishment and sends late.
    const charlieBundles = new InMemoryBundleProvider();
    charlieBundles.register(consumedBundles[84]);
    const charlieSessions = new SessionManager(charlie.userId, charlie.store, charlieBundles);

    const lateEnv2 = await charlieSessions.encrypt(
      bob.userId,
      "late first message using 85th consumed prekey",
    );
    expect(lateEnv2.type).toBe(3);
    expect(await bobSessions.decrypt(charlie.userId, lateEnv2)).toBe(
      "late first message using 85th consumed prekey",
    );

    // Bob's ratcheted reply to Alice also decrypts cleanly.
    const bobReply = await bobSessions.encrypt(alice.userId, "welcome, late alice");
    expect(bobReply.type).toBe(1);
    expect(await aliceSessions.decrypt(bob.userId, bobReply)).toBe("welcome, late alice");
  });
});
