import { KeyHelper } from "@privacyresearch/libsignal-protocol-typescript";
import { IndexedDBSignalStore } from "./IndexedDBSignalStore";
import {
  generateSignedPreKey,
  generateOneTimePreKeys,
  isUsableRegistrationId,
  newRegistrationId,
} from "./keys";
import { toBase64, type PublicPreKeyBundle } from "./bundle";
import { PrekeyState } from "./prekeyMaintenance";

export const SIGNED_PREKEY_ID_START = 1;
export const ONE_TIME_PREKEY_BATCH = 100;

export interface ProvisionResult {
  created: boolean;
  registrationId: number;
  bundle: PublicPreKeyBundle;
}

export async function countOneTimePreKeys(store: IndexedDBSignalStore): Promise<number> {
  const ids = await store.listPreKeyIds();
  return ids.length;
}

export async function provisionKeys(
  userId: string,
  store?: IndexedDBSignalStore,
): Promise<ProvisionResult> {
  const signalStore = store ?? new IndexedDBSignalStore(userId);

  // 1. Identity key pair and registration ID
  let created = false;
  let identityKeyPair = await signalStore.getIdentityKeyPair();
  let registrationId = await signalStore.getLocalRegistrationId();

  if (!identityKeyPair || registrationId === undefined) {
    identityKeyPair = await KeyHelper.generateIdentityKeyPair();
    registrationId = newRegistrationId();
    await Promise.all([
      signalStore.setIdentityKeyPair(identityKeyPair),
      signalStore.setLocalRegistrationId(registrationId),
    ]);
    created = true;
  } else if (!isUsableRegistrationId(registrationId)) {
    // Repair a device that already stored an id the server rejects; the identity key stays.
    registrationId = newRegistrationId();
    await signalStore.setLocalRegistrationId(registrationId);
  }

  // 2. Ensure signed prekey exists
  let signedPreKeyIds = await signalStore.getSignedPreKeyIds();
  if (signedPreKeyIds.length === 0) {
    await generateSignedPreKey(signalStore, identityKeyPair, SIGNED_PREKEY_ID_START);
    signedPreKeyIds = await signalStore.getSignedPreKeyIds();
  }

  const activeSignedPreKeyId = signedPreKeyIds[signedPreKeyIds.length - 1];
  const signedPreKey = await signalStore.loadSignedPreKey(activeSignedPreKeyId);
  if (!signedPreKey || !signedPreKey.signature) {
    throw new Error(`Signed prekey ${activeSignedPreKeyId} is missing or has no signature attached`);
  }

  // 3. Ensure at least ONE_TIME_PREKEY_BATCH one-time prekeys exist
  const existingPreKeyIds = await signalStore.listPreKeyIds();
  const shortfall = Math.max(0, ONE_TIME_PREKEY_BATCH - existingPreKeyIds.length);
  if (shortfall > 0) {
    const prekeyState = new PrekeyState(userId);
    const state = await prekeyState.get();
    let startId: number;
    if (state && typeof state.nextPreKeyId === "number") {
      startId = state.nextPreKeyId;
    } else {
      const highestId =
        existingPreKeyIds.length > 0 ? existingPreKeyIds[existingPreKeyIds.length - 1] : 0;
      startId = highestId + 1;
    }
    await generateOneTimePreKeys(signalStore, startId, shortfall);
    const nextPreKeyId = startId + shortfall;
    await prekeyState.save({
      nextPreKeyId,
      activeSignedPreKeyId: state?.activeSignedPreKeyId ?? null,
      lastRotatedAt: state?.lastRotatedAt ?? null,
    });
    prekeyState.close();
  }

  // 4. Build public prekey bundle (never include private keys)
  const allPreKeyIds = await signalStore.listPreKeyIds();
  const oneTimePreKeys: Array<{ keyId: number; publicKey: string }> = [];
  for (const id of allPreKeyIds) {
    const preKey = await signalStore.loadPreKey(id);
    if (preKey) {
      oneTimePreKeys.push({
        keyId: id,
        publicKey: toBase64(preKey.pubKey),
      });
    }
  }

  const bundle: PublicPreKeyBundle = {
    userId,
    registrationId,
    identityKey: toBase64(identityKeyPair.pubKey),
    signedPreKey: {
      keyId: activeSignedPreKeyId,
      publicKey: toBase64(signedPreKey.pubKey),
      signature: toBase64(signedPreKey.signature),
    },
    oneTimePreKeys,
    createdAt: new Date().toISOString(),
  };

  return {
    created,
    registrationId,
    bundle,
  };
}
