import { Buffer } from "node:buffer";
import { webcrypto } from "node:crypto";

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  );
}

function toNodeBytes(source: unknown): Uint8Array {
  if (isArrayBufferLike(source)) {
    return Buffer.from(new Uint8Array(source));
  }
  if (ArrayBuffer.isView(source)) {
    return Buffer.from(
      new Uint8Array(source.buffer, source.byteOffset, source.byteLength),
    );
  }
  throw new TypeError("Expected ArrayBuffer or ArrayBufferView");
}

function normalizeCipherAlgorithm(algorithm: AlgorithmIdentifier | AesGcmParams | AesCbcParams) {
  if (typeof algorithm === "object" && algorithm !== null && "iv" in algorithm && algorithm.iv) {
    return {
      ...algorithm,
      iv: toNodeBytes(algorithm.iv),
    };
  }
  return algorithm;
}

/**
 * Wraps Node `webcrypto` so BufferSource inputs created inside jsdom's realm
 * are copied into Node-realm `Buffer` instances accepted by `SubtleCrypto`.
 */
export function createJsdomWebCrypto(): Crypto {
  const realSubtle = webcrypto.subtle as unknown as SubtleCrypto;

  const subtle = {
    importKey(
      format: KeyFormat,
      keyData: BufferSource | JsonWebKey,
      algorithm: AlgorithmIdentifier | HmacImportParams | EcKeyImportParams | AesKeyAlgorithm,
      extractable: boolean,
      keyUsages: KeyUsage[],
    ) {
      if (format === "jwk") {
        return realSubtle.importKey(format, keyData as JsonWebKey, algorithm, extractable, keyUsages);
      }
      return realSubtle.importKey(
        format,
        toNodeBytes(keyData) as unknown as BufferSource,
        algorithm,
        extractable,
        keyUsages,
      );
    },
    sign(
      algorithm: AlgorithmIdentifier | RsaPssParams | EcdsaParams,
      key: CryptoKey,
      data: BufferSource,
    ) {
      return realSubtle.sign(algorithm, key, toNodeBytes(data) as unknown as BufferSource);
    },
    verify(
      algorithm: AlgorithmIdentifier | RsaPssParams | EcdsaParams,
      key: CryptoKey,
      signature: BufferSource,
      data: BufferSource,
    ) {
      return realSubtle.verify(
        algorithm,
        key,
        toNodeBytes(signature) as unknown as BufferSource,
        toNodeBytes(data) as unknown as BufferSource,
      );
    },
    encrypt(
      algorithm: AlgorithmIdentifier | RsaOaepParams | AesCtrParams | AesCbcParams | AesGcmParams,
      key: CryptoKey,
      data: BufferSource,
    ) {
      return realSubtle.encrypt(
        normalizeCipherAlgorithm(algorithm as AesGcmParams) as AlgorithmIdentifier,
        key,
        toNodeBytes(data) as unknown as BufferSource,
      );
    },
    decrypt(
      algorithm: AlgorithmIdentifier | RsaOaepParams | AesCtrParams | AesCbcParams | AesGcmParams,
      key: CryptoKey,
      data: BufferSource,
    ) {
      return realSubtle.decrypt(
        normalizeCipherAlgorithm(algorithm as AesGcmParams) as AlgorithmIdentifier,
        key,
        toNodeBytes(data) as unknown as BufferSource,
      );
    },
    digest(algorithm: AlgorithmIdentifier, data: BufferSource) {
      return realSubtle.digest(algorithm, toNodeBytes(data) as unknown as BufferSource);
    },
    deriveBits: realSubtle.deriveBits.bind(realSubtle),
    deriveKey: realSubtle.deriveKey.bind(realSubtle),
    exportKey: realSubtle.exportKey.bind(realSubtle),
    generateKey: realSubtle.generateKey.bind(realSubtle),
    unwrapKey: realSubtle.unwrapKey.bind(realSubtle),
    wrapKey: realSubtle.wrapKey.bind(realSubtle),
  } as SubtleCrypto;

  return {
    get subtle() {
      return subtle;
    },
    randomUUID() {
      return webcrypto.randomUUID();
    },
    getRandomValues<T extends ArrayBufferView | null>(array: T): T {
      if (array === null) return array;
      const tmp = Buffer.allocUnsafe(array.byteLength);
      webcrypto.getRandomValues(tmp);
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(tmp);
      return array;
    },
  } as Crypto;
}
