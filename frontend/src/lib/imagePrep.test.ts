// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { MAX_MEDIA_BYTES } from "../crypto/media";
import {
  fitWithinMaxDimension,
  ImagePrepError,
  MAX_ORIGINAL_MEDIA_BYTES,
  prepareImage,
  type DecodedImageSource,
} from "./imagePrep";

const TINY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const TINY_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0xff, 0xd9]);
const TINY_GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x3b]);
const TINY_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);

// Minimal JPEG containing an APP1 EXIF segment with "GPS" marker bytes.
const JPEG_WITH_GPS_EXIF = new Uint8Array([
  0xff, 0xd8,
  0xff, 0xe1, 0x00, 0x16,
  0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
  0x47, 0x50, 0x53, 0x5f, 0x4c, 0x41, 0x54, 0x3d, 0x31, 0x37, 0x2e, 0x34,
  0xff, 0xd9,
]);

function fakeDecoded(width: number, height: number): DecodedImageSource & { closed: boolean } {
  const source = {
    width,
    height,
    closed: false,
    drawTo: vi.fn(),
    close() {
      source.closed = true;
    },
  };
  return source;
}

describe("imagePrep", () => {
  it("refuses unsupported types (including HEIC), empty files, and originals over 25 MB", async () => {
    const heic = new File([new Uint8Array([1, 2, 3])], "photo.heic", { type: "image/heic" });
    await expect(prepareImage(heic)).rejects.toMatchObject({
      name: "ImagePrepError",
      code: "unsupported_type",
    });

    const empty = new File([], "empty.jpg", { type: "image/jpeg" });
    await expect(prepareImage(empty)).rejects.toMatchObject({ code: "empty_file" });

    const huge = {
      type: "image/jpeg",
      size: MAX_ORIGINAL_MEDIA_BYTES + 1,
      arrayBuffer: async () => new ArrayBuffer(0),
    } as File;
    await expect(prepareImage(huge)).rejects.toMatchObject({ code: "original_too_large" });
  });

  it("passes GIF bytes through unchanged and refuses GIFs over MAX_MEDIA_BYTES", async () => {
    const gifFile = new File([TINY_GIF], "anim.gif", { type: "image/gif" });
    const prepared = await prepareImage(gifFile);
    expect(prepared.mime).toBe("image/gif");
    expect(Array.from(prepared.bytes)).toEqual(Array.from(TINY_GIF));

    const badGif = new File([new Uint8Array([1, 2, 3, 4])], "fake.gif", { type: "image/gif" });
    await expect(prepareImage(badGif)).rejects.toMatchObject({ code: "unreadable" });

    const oversizedGif = new Uint8Array(MAX_MEDIA_BYTES + 1);
    oversizedGif.set(TINY_GIF);
    await expect(
      prepareImage(new File([oversizedGif], "big.gif", { type: "image/gif" })),
    ).rejects.toMatchObject({ code: "still_too_large" });
  });

  it("re-encodes JPEG containing GPS EXIF so metadata bytes are absent and shrinks to <= 2048px", async () => {
    const source = fakeDecoded(4000, 3000);
    const encode = vi.fn().mockResolvedValue(new Blob([TINY_JPEG], { type: "image/jpeg" }));
    const file = new File([JPEG_WITH_GPS_EXIF], "gps.jpg", { type: "image/jpeg" });

    const prepared = await prepareImage(file, {
      deps: { decode: async () => source, encode },
    });

    expect(source.closed).toBe(true);
    expect(encode).toHaveBeenCalledWith(source, 2048, 1536, "image/jpeg", 0.9);
    expect(prepared.mime).toBe("image/jpeg");
    expect(new TextDecoder().decode(prepared.bytes)).not.toContain("GPS_LAT");
  });

  it("respects returned blob.type when Safari toBlob(image/webp) returns PNG and shrinks 1600 then 1280", async () => {
    const source = fakeDecoded(3000, 2000);
    const bigPng = new Blob([new Uint8Array(MAX_MEDIA_BYTES + 10)], { type: "image/png" });
    const smallPng = new Blob([TINY_PNG], { type: "image/png" });
    const widths: number[] = [];

    const encode = vi.fn(async (_s: DecodedImageSource, w: number) => {
      widths.push(w);
      if (w >= 1600) {
        // Simulate Safari returning PNG even when asked for image/webp
        return bigPng;
      }
      return smallPng;
    });

    const pngFile = new File([TINY_PNG], "big.png", { type: "image/png" });
    const prepared = await prepareImage(pngFile, {
      deps: { decode: async () => source, encode },
    });

    expect(widths).toEqual([2048, 2048, 1600, 1280]);
    // MUST trust returned blob.type (image/png), never the requested image/webp.
    expect(prepared.mime).toBe("image/png");
    expect(source.closed).toBe(true);
  });

  it("respects returned PNG when WebP input is encoded by a browser without WebP support", async () => {
    const source = fakeDecoded(1000, 800);
    const encode = vi.fn().mockResolvedValue(new Blob([TINY_PNG], { type: "image/png" }));
    const webpFile = new File([TINY_WEBP], "pic.webp", { type: "image/webp" });

    const prepared = await prepareImage(webpFile, {
      deps: { decode: async () => source, encode },
    });
    expect(prepared.mime).toBe("image/png");
  });

  it("aborts cleanly when signal is cancelled", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      prepareImage(new File([TINY_JPEG], "a.jpg", { type: "image/jpeg" }), {
        signal: ac.signal,
      }),
    ).rejects.toBeInstanceOf(ImagePrepError);
    expect(fitWithinMaxDimension(800, 600, 2048)).toEqual({ width: 800, height: 600 });
    expect(() => fitWithinMaxDimension(0, 100, 2048)).toThrow(ImagePrepError);
  });

  it("covers WebP quality retries, PNG fallback to WebP, Safari PNG fallback, JPEG still_too_large, and magic-byte errors", async () => {
    const bigWebp = new Blob([new Uint8Array(MAX_MEDIA_BYTES + 10)], { type: "image/webp" });
    const smallWebp = new Blob([TINY_WEBP], { type: "image/webp" });
    const bigPng = new Blob([new Uint8Array(MAX_MEDIA_BYTES + 10)], { type: "image/png" });
    const smallPng = new Blob([TINY_PNG], { type: "image/png" });
    const bigJpeg = new Blob([new Uint8Array(MAX_MEDIA_BYTES + 10)], { type: "image/jpeg" });

    // WebP shrinks quality until <= MAX_MEDIA_BYTES and keeps image/webp
    const s1 = fakeDecoded(2400, 1600);
    let wCalls = 0;
    const webpRes = await prepareImage(new File([TINY_WEBP], "a.webp", { type: "image/webp" }), {
      deps: {
        decode: async () => s1,
        encode: async () => {
          wCalls += 1;
          return wCalls < 3 ? bigWebp : smallWebp;
        },
      },
    });
    expect(webpRes.mime).toBe("image/webp");
    expect(wCalls).toBe(3);

    // WebP returned as oversized PNG jumps straight to 1600 -> 1280 PNG downscale, and throws still_too_large if all fail
    const s2 = fakeDecoded(3000, 2000);
    const dimsTried: number[] = [];
    await expect(
      prepareImage(new File([TINY_WEBP], "b.webp", { type: "image/webp" }), {
        deps: {
          decode: async () => s2,
          encode: async (_s, w) => {
            dimsTried.push(w);
            return bigPng;
          },
        },
      }),
    ).rejects.toMatchObject({ code: "still_too_large" });
    expect(dimsTried).toEqual([2048, 1600, 1280]);

    // PNG too big -> browser supports WebP -> succeeds at 1600px WebP
    const s3 = fakeDecoded(3000, 2000);
    const pngToWebp = await prepareImage(new File([TINY_PNG], "c.png", { type: "image/png" }), {
      deps: {
        decode: async () => s3,
        encode: async (_s, w, _h, mime) => {
          if (mime === "image/png") return bigPng;
          if (w === 2048) return bigWebp;
          return smallWebp;
        },
      },
    });
    expect(pngToWebp.mime).toBe("image/webp");
    expect(pngToWebp.width).toBe(1600);

    // PNG too big -> Safari returns small PNG on first WebP attempt -> returns image/png immediately
    const s4 = fakeDecoded(2048, 2048);
    let safariCall = 0;
    const safariSmallPng = await prepareImage(new File([TINY_PNG], "d.png", { type: "image/png" }), {
      deps: {
        decode: async () => s4,
        encode: async () => {
          safariCall += 1;
          return safariCall === 1 ? bigPng : smallPng;
        },
      },
    });
    expect(safariSmallPng.mime).toBe("image/png");
    expect(safariCall).toBe(2);

    // PNG still_too_large after all WebP & downscale attempts
    const s5 = fakeDecoded(3000, 2000);
    await expect(
      prepareImage(new File([TINY_PNG], "e.png", { type: "image/png" }), {
        deps: { decode: async () => s5, encode: async () => bigWebp },
      }),
    ).rejects.toMatchObject({ code: "still_too_large" });

    // JPEG still_too_large after all quality steps
    const s6 = fakeDecoded(2000, 1500);
    const jQualities: Array<number | undefined> = [];
    await expect(
      prepareImage(new File([TINY_JPEG], "f.jpg", { type: "image/jpeg" }), {
        deps: {
          decode: async () => s6,
          encode: async (_s, _w, _h, _m, q) => {
            jQualities.push(q);
            return bigJpeg;
          },
        },
      }),
    ).rejects.toMatchObject({ code: "still_too_large" });
    expect(jQualities).toEqual([0.9, 0.82, 0.72, 0.6]);

    // Non-ImagePrepError thrown by decode is wrapped as unreadable; bad magic bytes rejected
    await expect(
      prepareImage(new File([TINY_JPEG], "g.jpg", { type: "image/jpeg" }), {
        deps: {
          decode: async () => {
            throw new Error("corrupt header");
          },
        },
      }),
    ).rejects.toMatchObject({ code: "unreadable" });

    const s7 = fakeDecoded(100, 100);
    await expect(
      prepareImage(new File([TINY_JPEG], "h.jpg", { type: "image/jpeg" }), {
        deps: {
          decode: async () => s7,
          encode: async () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/jpeg" }),
        },
      }),
    ).rejects.toMatchObject({ code: "unreadable" });
  });

  it("covers default createImageBitmap decoder, HTMLImageElement fallback (success/error/abort), default canvas encoder, and FileReader fallback", async () => {
    const origCIB = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToBlob = HTMLCanvasElement.prototype.toBlob;
    const origImage = globalThis.Image;

    try {
      // 1. defaultDecodeImage via createImageBitmap + defaultEncodeImage success
      const closeSpy = vi.fn();
      const drawImageSpy = vi.fn();
      const clearRectSpy = vi.fn();
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn(async () => ({
        width: 800,
        height: 600,
        close: closeSpy,
      }));
      HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
        clearRect: clearRectSpy,
        drawImage: drawImageSpy,
      })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.toBlob = vi.fn(function (cb: BlobCallback) {
        cb(new Blob([TINY_JPEG], { type: "image/jpeg" }));
      });

      const okRes = await prepareImage(new File([TINY_JPEG], "ok.jpg", { type: "image/jpeg" }));
      expect(okRes.mime).toBe("image/jpeg");
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(drawImageSpy).toHaveBeenCalledTimes(1);
      expect(clearRectSpy).toHaveBeenCalledTimes(1);

      // 2. defaultEncodeImage getContext returns null -> unreadable
      HTMLCanvasElement.prototype.getContext = vi.fn(() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
      await expect(prepareImage(new File([TINY_JPEG], "noctx.jpg", { type: "image/jpeg" }))).rejects.toMatchObject({
        code: "unreadable",
      });

      // 3. defaultEncodeImage toBlob returns null -> unreadable
      HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
        clearRect: clearRectSpy,
        drawImage: drawImageSpy,
      })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.toBlob = vi.fn(function (cb: BlobCallback) {
        cb(null);
      });
      await expect(prepareImage(new File([TINY_JPEG], "noblob.jpg", { type: "image/jpeg" }))).rejects.toMatchObject({
        code: "unreadable",
      });

      // Restore working canvas encoder for HTMLImageElement decoder tests
      HTMLCanvasElement.prototype.toBlob = vi.fn(function (cb: BlobCallback) {
        cb(new Blob([TINY_JPEG], { type: "image/jpeg" }));
      });

      // 4. HTMLImageElement fallback when createImageBitmap throws (success, onerror, abort)
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = vi.fn(async () => {
        throw new Error("CIB unsupported");
      });
      URL.createObjectURL = vi.fn(() => "blob:decode-1");
      URL.revokeObjectURL = vi.fn();

      let mode: "load" | "error" | "abort" = "load";
      let acRef: AbortController | null = null;
      globalThis.Image = class {
        naturalWidth = 640;
        naturalHeight = 480;
        width = 640;
        height = 480;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_v: string) {
          if (!_v) return;
          queueMicrotask(() => {
            if (mode === "load") this.onload?.();
            else if (mode === "error") this.onerror?.();
            else acRef?.abort();
          });
        }
      } as unknown as typeof Image;

      const fbOk = await prepareImage(new File([TINY_JPEG], "fb.jpg", { type: "image/jpeg" }));
      expect(fbOk.mime).toBe("image/jpeg");
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:decode-1");

      mode = "error";
      await expect(prepareImage(new File([TINY_JPEG], "fberr.jpg", { type: "image/jpeg" }))).rejects.toMatchObject({
        code: "unreadable",
      });

      mode = "abort";
      acRef = new AbortController();
      await expect(
        prepareImage(new File([TINY_JPEG], "fbabort.jpg", { type: "image/jpeg" }), { signal: acRef.signal }),
      ).rejects.toMatchObject({ code: "aborted" });

      // 5. FileReader fallback when blob.arrayBuffer is undefined
      const noArrayBufferGif = {
        type: "image/gif",
        size: TINY_GIF.byteLength,
        arrayBuffer: undefined,
        slice: (...args: Parameters<Blob["slice"]>) => new Blob([TINY_GIF]).slice(...args),
      } as unknown as Blob;
      const realFileReader = globalThis.FileReader;
      globalThis.FileReader = class {
        result: ArrayBuffer | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsArrayBuffer() {
          queueMicrotask(() => {
            this.result = TINY_GIF.slice().buffer;
            this.onload?.();
          });
        }
      } as unknown as typeof FileReader;
      try {
        const frGif = await prepareImage(noArrayBufferGif);
        expect(frGif.mime).toBe("image/gif");
        expect(Array.from(frGif.bytes)).toEqual(Array.from(TINY_GIF));
      } finally {
        globalThis.FileReader = realFileReader;
      }
    } finally {
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCIB;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      HTMLCanvasElement.prototype.getContext = origGetContext;
      HTMLCanvasElement.prototype.toBlob = origToBlob;
      globalThis.Image = origImage;
    }
  });
});
