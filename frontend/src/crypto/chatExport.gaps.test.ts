import { describe, expect, it } from "vitest";
import {
  decryptPassphraseContainer,
  encryptPassphraseContainer,
  MAX_KDF_ITERATIONS,
  validateExportConversations,
} from "./chatExport";

const PASS = "Export-Validation-Passphrase-2026!";
const FORMAT = "nullspace-export";
const PREFIX = "NULLSPACE-EXPORT";

async function makeValidContainerObj(): Promise<Record<string, unknown>> {
  const bytes = await encryptPassphraseContainer({
    format: FORMAT,
    headerPrefix: PREFIX,
    version: 1,
    passphrase: PASS,
    payload: { hello: "world" },
    kdfIterations: 1000,
  });
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

function encodeJson(obj: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(obj));
}

describe("chatExport container validation and error paths", () => {
  it("rejects truncated/invalid UTF-8 JSON and non-object containers", async () => {
    const truncated = new Uint8Array([0x7b, 0x22, 0xff, 0xfe]);
    await expect(
      decryptPassphraseContainer({
        file: truncated,
        format: FORMAT,
        headerPrefix: PREFIX,
        passphrase: PASS,
        minKdfIterations: 1000,
      }),
    ).rejects.toMatchObject({ code: "wrong_passphrase_or_corrupted" });

    for (const nonObj of [null, [], "str", 42]) {
      await expect(
        decryptPassphraseContainer({
          file: encodeJson(nonObj),
          format: FORMAT,
          headerPrefix: PREFIX,
          passphrase: PASS,
          minKdfIterations: 1000,
        }),
      ).rejects.toMatchObject({ code: "wrong_passphrase_or_corrupted" });
    }
  });

  it("rejects wrong format, wrong version, and unexpected top-level keys", async () => {
    const base = await makeValidContainerObj();

    await expect(
      decryptPassphraseContainer({
        file: encodeJson({ ...base, format: "other-app" }),
        format: FORMAT,
        headerPrefix: PREFIX,
        passphrase: PASS,
        minKdfIterations: 1000,
      }),
    ).rejects.toMatchObject({ code: "unsupported_format" });

    await expect(
      decryptPassphraseContainer({
        file: encodeJson({ ...base, version: 2 }),
        format: FORMAT,
        headerPrefix: PREFIX,
        passphrase: PASS,
        minKdfIterations: 1000,
      }),
    ).rejects.toMatchObject({ code: "unsupported_version" });

    await expect(
      decryptPassphraseContainer({
        file: encodeJson({ ...base, extra: true }),
        format: FORMAT,
        headerPrefix: PREFIX,
        passphrase: PASS,
        minKdfIterations: 1000,
      }),
    ).rejects.toMatchObject({ code: "wrong_passphrase_or_corrupted" });
  });

  it("rejects invalid KDF parameters, weak/excessive iterations, and malformed salt", async () => {
    const base = await makeValidContainerObj();
    const kdf = base.kdf as Record<string, unknown>;

    const badKdfs: Array<{ kdf: unknown; code: string }> = [
      { kdf: null, code: "wrong_passphrase_or_corrupted" },
      { kdf: { ...kdf, name: "SCRYPT" }, code: "unsupported_format" },
      { kdf: { ...kdf, iterations: 1000.5 }, code: "wrong_passphrase_or_corrupted" },
      { kdf: { ...kdf, iterations: 500 }, code: "kdf_too_weak" },
      { kdf: { ...kdf, iterations: MAX_KDF_ITERATIONS + 1 }, code: "kdf_too_strong" },
      { kdf: { ...kdf, salt: "!!!bad!!!" }, code: "wrong_passphrase_or_corrupted" },
      { kdf: { ...kdf, salt: btoa("short") }, code: "wrong_passphrase_or_corrupted" },
    ];

    for (const c of badKdfs) {
      await expect(
        decryptPassphraseContainer({
          file: encodeJson({ ...base, kdf: c.kdf }),
          format: FORMAT,
          headerPrefix: PREFIX,
          passphrase: PASS,
          minKdfIterations: 1000,
        }),
      ).rejects.toMatchObject({ code: c.code });
    }
  });

  it("rejects invalid cipher parameters, malformed IV, and malformed ciphertext base64", async () => {
    const base = await makeValidContainerObj();
    const cipher = base.cipher as Record<string, unknown>;

    const badCases: Array<{ patch: Record<string, unknown>; code: string }> = [
      { patch: { cipher: [] }, code: "wrong_passphrase_or_corrupted" },
      { patch: { cipher: { ...cipher, name: "CHACHA20" } }, code: "unsupported_format" },
      { patch: { cipher: { ...cipher, iv: "!!!bad!!!" } }, code: "wrong_passphrase_or_corrupted" },
      { patch: { cipher: { ...cipher, iv: btoa("1234") } }, code: "wrong_passphrase_or_corrupted" },
      { patch: { data: "!!!bad!!!" }, code: "wrong_passphrase_or_corrupted" },
    ];

    for (const c of badCases) {
      await expect(
        decryptPassphraseContainer({
          file: encodeJson({ ...base, ...c.patch }),
          format: FORMAT,
          headerPrefix: PREFIX,
          passphrase: PASS,
          minKdfIterations: 1000,
        }),
      ).rejects.toMatchObject({ code: c.code });
    }
  });

  it("validateExportConversations rejects non-arrays and malformed conversation objects", () => {
    expect(() => validateExportConversations(null)).toThrow();
    expect(() => validateExportConversations([null])).toThrow();
    expect(() =>
      validateExportConversations([{ id: "not-uuid", peerId: "bob", peerName: null, messages: [] }]),
    ).toThrow();
    expect(() =>
      validateExportConversations([
        {
          id: "33333333-3333-4333-8333-333333333333",
          peerId: "bob",
          peerName: null,
          messages: "bad",
        },
      ]),
    ).toThrow();
  });
});
