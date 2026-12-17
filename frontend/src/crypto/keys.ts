import {
  KeyHelper,
  type DeviceType,
  type KeyPairType,
  type PreKeyType,
  type SignedPublicPreKeyType,
  type StorageType,
} from "@privacyresearch/libsignal-protocol-typescript";

export interface IdentityData {
  identityKeyPair: KeyPairType<ArrayBuffer>;
  registrationId: number;
}

export interface SignalStoreIdentityOperations extends StorageType {
  getIdentityKeyPair(): Promise<KeyPairType<ArrayBuffer> | undefined>;
  setIdentityKeyPair(keyPair: KeyPairType<ArrayBuffer>): Promise<void>;
  getLocalRegistrationId(): Promise<number | undefined>;
  setLocalRegistrationId(id: number): Promise<void>;
}

export interface SignalStoreSignedPreKeyOperations extends StorageType {
  loadSignedPreKey(
    keyId: number | string,
  ): Promise<(KeyPairType<ArrayBuffer> & { signature?: ArrayBuffer }) | undefined>;
  storeSignedPreKey(
    keyId: number | string,
    keyPair: KeyPairType<ArrayBuffer>,
    signature?: ArrayBuffer,
  ): Promise<void>;
}

/** The range the key directory accepts (see backend/app/api/key_schemas.py). */
export const MIN_REGISTRATION_ID = 1;
export const MAX_REGISTRATION_ID = 16380;

export function isUsableRegistrationId(id: number): boolean {
  return Number.isInteger(id) && id >= MIN_REGISTRATION_ID && id <= MAX_REGISTRATION_ID;
}

/**
 * The library draws from 0 to 16383, but the server rejects 0 and 16381 to 16383. A user who
 * kept one of those could never publish keys, so draw again until the value is usable.
 */
export function newRegistrationId(): number {
  let id = KeyHelper.generateRegistrationId();
  while (!isUsableRegistrationId(id)) {
    id = KeyHelper.generateRegistrationId();
  }
  return id;
}

export async function ensureIdentity(store: SignalStoreIdentityOperations): Promise<IdentityData> {
  let [identityKeyPair, registrationId] = await Promise.all([
    store.getIdentityKeyPair(),
    store.getLocalRegistrationId(),
  ]);

  if (!identityKeyPair || registrationId === undefined) {
    identityKeyPair = await KeyHelper.generateIdentityKeyPair();
    registrationId = newRegistrationId();
    await Promise.all([
      store.setIdentityKeyPair(identityKeyPair),
      store.setLocalRegistrationId(registrationId),
    ]);
  } else if (!isUsableRegistrationId(registrationId)) {
    // Repair a device that already stored an unusable id; the identity key is unchanged.
    registrationId = newRegistrationId();
    await store.setLocalRegistrationId(registrationId);
  }

  return {
    identityKeyPair,
    registrationId,
  };
}

export async function generateSignedPreKey(
  store: SignalStoreSignedPreKeyOperations,
  identityKeyPair: KeyPairType<ArrayBuffer>,
  keyId: number,
): Promise<SignedPublicPreKeyType<ArrayBuffer>> {
  const signedPreKey = await KeyHelper.generateSignedPreKey(identityKeyPair, keyId);
  await store.storeSignedPreKey(keyId, signedPreKey.keyPair, signedPreKey.signature);
  return {
    keyId: signedPreKey.keyId,
    publicKey: signedPreKey.keyPair.pubKey,
    signature: signedPreKey.signature,
  };
}

export async function generateOneTimePreKeys(
  store: StorageType,
  startId: number,
  count: number,
): Promise<PreKeyType<ArrayBuffer>[]> {
  const publicPreKeys: PreKeyType<ArrayBuffer>[] = [];
  for (let i = 0; i < count; i++) {
    const keyId = startId + i;
    const preKey = await KeyHelper.generatePreKey(keyId);
    await store.storePreKey(keyId, preKey.keyPair);
    publicPreKeys.push({
      keyId: preKey.keyId,
      publicKey: preKey.keyPair.pubKey,
    });
  }
  return publicPreKeys;
}

export async function buildPreKeyBundle(
  store: SignalStoreSignedPreKeyOperations,
  signedPreKeyId: number,
  oneTimePreKeyId?: number,
): Promise<DeviceType<ArrayBuffer>> {
  const [identityKeyPair, registrationId, signedPreKey] = await Promise.all([
    store.getIdentityKeyPair(),
    store.getLocalRegistrationId(),
    store.loadSignedPreKey(signedPreKeyId),
  ]);

  if (!identityKeyPair) {
    throw new Error("Identity key pair not found in store");
  }
  if (registrationId === undefined) {
    throw new Error("Registration ID not found in store");
  }
  if (!signedPreKey) {
    throw new Error(`Signed prekey ${signedPreKeyId} not found in store`);
  }

  const signature = signedPreKey.signature;
  if (!signature) {
    throw new Error(`Signed prekey ${signedPreKeyId} has no signature attached`);
  }

  let preKey: PreKeyType<ArrayBuffer> | undefined;
  if (oneTimePreKeyId !== undefined) {
    const loadedPreKey = await store.loadPreKey(oneTimePreKeyId);
    if (!loadedPreKey) {
      throw new Error(`One-time prekey ${oneTimePreKeyId} not found in store`);
    }
    preKey = {
      keyId: Number(oneTimePreKeyId),
      publicKey: loadedPreKey.pubKey,
    };
  }

  return {
    identityKey: identityKeyPair.pubKey,
    registrationId,
    signedPreKey: {
      keyId: Number(signedPreKeyId),
      publicKey: signedPreKey.pubKey,
      signature,
    },
    preKey,
  };
}
