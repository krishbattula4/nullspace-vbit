import s01 from "../assets/stickers/s01.svg";
import s02 from "../assets/stickers/s02.svg";
import s03 from "../assets/stickers/s03.svg";
import s04 from "../assets/stickers/s04.svg";
import s05 from "../assets/stickers/s05.svg";
import s06 from "../assets/stickers/s06.svg";
import s07 from "../assets/stickers/s07.svg";
import s08 from "../assets/stickers/s08.svg";
import s09 from "../assets/stickers/s09.svg";
import s10 from "../assets/stickers/s10.svg";
import s11 from "../assets/stickers/s11.svg";
import s12 from "../assets/stickers/s12.svg";

export interface StickerDef {
  readonly id: string;
  readonly name: string;
  readonly src: string;
}

export const STICKERS: readonly StickerDef[] = [
  { id: "s01", name: "Hello", src: s01 },
  { id: "s02", name: "Thanks", src: s02 },
  { id: "s03", name: "Haha", src: s03 },
  { id: "s04", name: "Love", src: s04 },
  { id: "s05", name: "OK", src: s05 },
  { id: "s06", name: "Wow", src: s06 },
  { id: "s07", name: "Sad", src: s07 },
  { id: "s08", name: "Angry", src: s08 },
  { id: "s09", name: "Sleepy", src: s09 },
  { id: "s10", name: "Party", src: s10 },
  { id: "s11", name: "Thinking", src: s11 },
  { id: "s12", name: "Secret", src: s12 },
];

// Use a Map (never a plain object) so prototype keys like "constructor" or "__proto__" return null.
const STICKER_BY_ID: ReadonlyMap<string, StickerDef> = new Map(
  STICKERS.map((sticker) => [sticker.id, sticker]),
);

export function getStickerById(id: string): StickerDef | null {
  return STICKER_BY_ID.get(id) ?? null;
}

export function isKnownStickerId(id: string): boolean {
  return STICKER_BY_ID.has(id);
}
