import { describe, expect, it } from "vitest";
import {
  decodeMessagePayload,
  encodeMessagePayload,
  MessagePayloadError,
  type MessagePayload,
} from "./messagePayload";
import { STICKERS } from "../lib/stickers";

describe("STICKER message payload", () => {
  it("encodes and decodes valid sticker payloads and rejects malformed ones", () => {
    expect(decodeMessagePayload(encodeMessagePayload({ type: "STICKER", id: "s01" }))).toEqual({
      type: "STICKER",
      id: "s01",
    });

    // Well-formed unknown IDs (and prototype keys) MUST decode normally, never throwing.
    expect(decodeMessagePayload(JSON.stringify({ type: "STICKER", id: "s99" }))).toEqual({
      type: "STICKER",
      id: "s99",
    });
    expect(decodeMessagePayload(JSON.stringify({ type: "STICKER", id: "constructor" }))).toEqual({
      type: "STICKER",
      id: "constructor",
    });

    // Extra key
    expect(() =>
      decodeMessagePayload(JSON.stringify({ type: "STICKER", id: "s01", extra: 1 })),
    ).toThrow(MessagePayloadError);
    // Missing id
    expect(() => decodeMessagePayload(JSON.stringify({ type: "STICKER" }))).toThrow(
      MessagePayloadError,
    );
    // Wrong id type
    expect(() => decodeMessagePayload(JSON.stringify({ type: "STICKER", id: 123 }))).toThrow(
      MessagePayloadError,
    );
    // Wrong payload type
    expect(() => decodeMessagePayload(JSON.stringify({ type: "GIF", id: "s01" }))).toThrow(
      MessagePayloadError,
    );
    // Bad characters (uppercase, dot, space, slash, empty)
    for (const badId of ["", "S01", "s 1", "../s01", "s01.svg", "a!b"]) {
      expect(() =>
        decodeMessagePayload(JSON.stringify({ type: "STICKER", id: badId })),
      ).toThrow(MessagePayloadError);
      expect(() =>
        encodeMessagePayload({ type: "STICKER", id: badId } as MessagePayload),
      ).toThrow(MessagePayloadError);
    }
    // 32 chars allowed; 33 chars rejected
    expect(
      decodeMessagePayload(JSON.stringify({ type: "STICKER", id: "a".repeat(32) })),
    ).toEqual({ type: "STICKER", id: "a".repeat(32) });
    expect(() =>
      decodeMessagePayload(JSON.stringify({ type: "STICKER", id: "a".repeat(33) })),
    ).toThrow(MessagePayloadError);
  });

  it("produces equal encoded byte lengths for all 12 built-in stickers", () => {
    const encoder = new TextEncoder();
    const lengths = STICKERS.map((sticker) =>
      encoder.encode(encodeMessagePayload({ type: "STICKER", id: sticker.id })).byteLength,
    );
    expect(lengths).toHaveLength(12);
    const first = lengths[0];
    for (const len of lengths) {
      expect(len).toBe(first);
    }
  });
});
