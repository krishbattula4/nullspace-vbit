import { describe, expect, it } from "vitest";
import { getStickerById, isKnownStickerId, STICKERS } from "./stickers";

describe("stickers registry", () => {
  it("contains 12 unique stickers and uses a Map lookup immune to prototype keys", () => {
    expect(STICKERS).toHaveLength(12);
    const ids = new Set(STICKERS.map((s) => s.id));
    expect(ids.size).toBe(12);

    for (let i = 1; i <= 12; i++) {
      const id = `s${String(i).padStart(2, "0")}`;
      expect(isKnownStickerId(id)).toBe(true);
      const found = getStickerById(id);
      expect(found).not.toBeNull();
      expect(found?.id).toBe(id);
      expect(found?.src.length).toBeGreaterThan(0);
    }

    for (const unknown of ["s99", "s00", "constructor", "__proto__", "toString", "../s01"]) {
      expect(isKnownStickerId(unknown)).toBe(false);
      expect(getStickerById(unknown)).toBeNull();
    }
  });
});
