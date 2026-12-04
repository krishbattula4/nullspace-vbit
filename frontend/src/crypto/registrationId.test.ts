import { afterEach, describe, expect, it, vi } from "vitest";
import { KeyHelper } from "@privacyresearch/libsignal-protocol-typescript";
import { IndexedDBSignalStore } from "./IndexedDBSignalStore";
import { ensureIdentity } from "./keys";
import { provisionKeys } from "./provision";
import { wipePrekeyState } from "./prekeyMaintenance";

// The library returns registration ids from 0 to 16383, but the server accepts only 1 to 16380.
// A user who drew one of the four other values could never publish keys.

describe("registration id stays inside the range the server accepts", () => {
  const stores: IndexedDBSignalStore[] = [];

  function newUser() {
    const userId = crypto.randomUUID();
    const store = new IndexedDBSignalStore(userId);
    stores.push(store);
    return { userId, store };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    while (stores.length > 0) {
      const store = stores.pop();
      if (store) {
        await wipePrekeyState(store.userId);
        await store.wipe();
      }
    }
  });

  it.each([0, 16381, 16382, 16383])("provisionKeys never keeps the library value %i", async (bad) => {
    const spy = vi.spyOn(KeyHelper, "generateRegistrationId");
    spy.mockReturnValueOnce(bad).mockReturnValueOnce(77);
    const { userId, store } = newUser();
    const result = await provisionKeys(userId, store);
    expect(result.registrationId).toBe(77);
    expect(result.bundle.registrationId).toBe(77);
    expect(await store.getLocalRegistrationId()).toBe(77);
  });

  it("ensureIdentity redraws an out-of-range value", async () => {
    vi.spyOn(KeyHelper, "generateRegistrationId").mockReturnValueOnce(0).mockReturnValueOnce(16380);
    const { store } = newUser();
    expect((await ensureIdentity(store)).registrationId).toBe(16380);
  });

  it("repairs a device that already stored an unusable id, keeping its identity key", async () => {
    const { userId, store } = newUser();
    const first = await provisionKeys(userId, store);
    await store.setLocalRegistrationId(16383);

    const second = await provisionKeys(userId, store);
    expect(second.registrationId).toBeGreaterThanOrEqual(1);
    expect(second.registrationId).toBeLessThanOrEqual(16380);
    expect(second.bundle.identityKey).toBe(first.bundle.identityKey);
    expect(await store.getLocalRegistrationId()).toBe(second.registrationId);
  });

  it("leaves a valid stored id alone", async () => {
    const { userId, store } = newUser();
    await provisionKeys(userId, store);
    await store.setLocalRegistrationId(1);
    expect((await provisionKeys(userId, store)).registrationId).toBe(1);
  });
});
