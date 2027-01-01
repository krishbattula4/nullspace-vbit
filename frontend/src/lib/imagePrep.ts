import { ALLOWED_MEDIA_TYPES, MAX_MEDIA_BYTES, type AllowedMediaType } from "../crypto/media";

export const MAX_ORIGINAL_MEDIA_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_IMAGE_DIMENSION = 2048;
const PNG_FALLBACK_DIMENSIONS = [2048, 1600, 1280] as const;
const JPEG_QUALITIES = [0.9, 0.82, 0.72, 0.6] as const;
const WEBP_QUALITIES = [0.92, 0.82, 0.72, 0.6] as const;

export type ImagePrepErrorCode =
  | "unsupported_type"
  | "original_too_large"
  | "empty_file"
  | "unreadable"
  | "still_too_large"
  | "aborted";

export class ImagePrepError extends Error {
  readonly code: ImagePrepErrorCode;

  constructor(message: string, code: ImagePrepErrorCode) {
    super(message);
    this.name = "ImagePrepError";
    this.code = code;
    Object.setPrototypeOf(this, ImagePrepError.prototype);
  }
}

export interface PreparedImage {
  bytes: Uint8Array;
  blob: Blob;
  mime: AllowedMediaType;
  width?: number;
  height?: number;
}

export interface DecodedImageSource {
  width: number;
  height: number;
  drawTo(ctx: CanvasRenderingContext2D, targetWidth: number, targetHeight: number): void;
  close(): void;
}

export interface ImagePrepDeps {
  decode?: (file: Blob, signal?: AbortSignal) => Promise<DecodedImageSource>;
  encode?: (
    source: DecodedImageSource,
    width: number,
    height: number,
    requestedMime: AllowedMediaType,
    quality?: number,
  ) => Promise<Blob>;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ImagePrepError("Photo preparation cancelled.", "aborted");
  }
}

function isAllowedMime(mime: string): mime is AllowedMediaType {
  return (ALLOWED_MEDIA_TYPES as readonly string[]).includes(mime);
}

function matchesMagicBytes(bytes: Uint8Array, mime: AllowedMediaType): boolean {
  if (mime === "image/png") {
    return (
      bytes.byteLength >= 4 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47
    );
  }
  if (mime === "image/jpeg") {
    return (
      bytes.byteLength >= 3 &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff
    );
  }
  if (mime === "image/gif") {
    return (
      bytes.byteLength >= 4 &&
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x38
    );
  }
  if (mime === "image/webp") {
    return (
      bytes.byteLength >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

export function fitWithinMaxDimension(
  width: number,
  height: number,
  maxDimension: number,
): { width: number; height: number } {
  if (width <= 0 || height <= 0) {
    throw new ImagePrepError("This image couldn't be read.", "unreadable");
  }
  const longest = Math.max(width, height);
  if (longest <= maxDimension) {
    return { width: Math.round(width), height: Math.round(height) };
  }
  const scale = maxDimension / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

async function defaultDecodeImage(
  file: Blob,
  signal?: AbortSignal,
): Promise<DecodedImageSource> {
  throwIfAborted(signal);
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, {
        imageOrientation: "from-image",
      });
      return {
        width: bitmap.width,
        height: bitmap.height,
        drawTo: (ctx, targetWidth, targetHeight) => {
          ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
        },
        close: () => {
          bitmap.close();
        },
      };
    } catch {
      throwIfAborted(signal);
      // Fall through to HTMLImageElement fallback.
    }
  }

  if (typeof Image === "undefined" || typeof URL === "undefined") {
    throw new ImagePrepError(
      "This browser can't process this image.",
      "unreadable",
    );
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const onAbort = () => {
        el.src = "";
        reject(new ImagePrepError("Photo preparation cancelled.", "aborted"));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      el.onload = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(el);
      };
      el.onerror = () => {
        signal?.removeEventListener("abort", onAbort);
        reject(
          new ImagePrepError(
            "This photo couldn't be read. Try a JPEG, PNG, WebP, or GIF image.",
            "unreadable",
          ),
        );
      };
      el.src = objectUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    return {
      width,
      height,
      drawTo: (ctx, targetWidth, targetHeight) => {
        ctx.drawImage(img, 0, 0, targetWidth, targetHeight);
      },
      close: () => {
        img.src = "";
      },
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function defaultEncodeImage(
  source: DecodedImageSource,
  width: number,
  height: number,
  requestedMime: AllowedMediaType,
  quality?: number,
): Promise<Blob> {
  if (typeof document === "undefined") {
    throw new ImagePrepError("Canvas is not available in this environment.", "unreadable");
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new ImagePrepError("Couldn't prepare this image.", "unreadable");
  }
  ctx.clearRect(0, 0, width, height);
  source.drawTo(ctx, width, height);

  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, requestedMime, quality);
  });
  // Release canvas memory promptly on mobile browsers.
  canvas.width = 0;
  canvas.height = 0;

  if (!blob) {
    throw new ImagePrepError("Couldn't encode this image.", "unreadable");
  }
  return blob;
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () =>
      reject(new ImagePrepError("This photo couldn't be read.", "unreadable"));
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buffer);
}

async function toPreparedResult(
  blob: Blob,
  fallbackMime: AllowedMediaType,
  width?: number,
  height?: number,
): Promise<PreparedImage> {
  // Always trust the returned blob.type (e.g. Safari/WebKit returns image/png when asked for image/webp).
  const actualMime = isAllowedMime(blob.type) ? blob.type : fallbackMime;
  const bytes = await readBlobBytes(blob);
  if (!matchesMagicBytes(bytes, actualMime)) {
    throw new ImagePrepError(
      "This photo couldn't be read. Try a JPEG, PNG, WebP, or GIF image.",
      "unreadable",
    );
  }
  return {
    bytes,
    blob: blob.type === actualMime ? blob : new Blob([bytes], { type: actualMime }),
    mime: actualMime,
    width,
    height,
  };
}

/**
 * Validates, orients, resizes (max 2048px longest side), and re-encodes a photo in the browser.
 * Re-encoding strips EXIF/GPS metadata for JPEG, PNG, and WebP while keeping transparency.
 * GIFs are passed through unchanged so animations stay intact (metadata is not removed).
 */
export async function prepareImage(
  file: File | Blob,
  options?: { signal?: AbortSignal; deps?: ImagePrepDeps },
): Promise<PreparedImage> {
  const signal = options?.signal;
  throwIfAborted(signal);

  const rawType = file.type;
  if (!isAllowedMime(rawType)) {
    throw new ImagePrepError(
      "Unsupported file type. Choose a JPEG, PNG, WebP, or GIF image.",
      "unsupported_type",
    );
  }
  if (file.size === 0) {
    throw new ImagePrepError("This image file is empty.", "empty_file");
  }
  if (file.size > MAX_ORIGINAL_MEDIA_BYTES) {
    throw new ImagePrepError(
      "This photo is too large (max 25 MB original size).",
      "original_too_large",
    );
  }

  // GIFs stay untouched so animation is preserved (metadata is NOT stripped).
  if (rawType === "image/gif") {
    const bytes = await readBlobBytes(file);
    throwIfAborted(signal);
    if (!matchesMagicBytes(bytes, "image/gif")) {
      throw new ImagePrepError(
        "This file doesn't look like a valid GIF image.",
        "unreadable",
      );
    }
    if (bytes.byteLength > MAX_MEDIA_BYTES) {
      throw new ImagePrepError(
        "This GIF is too large to send (max 5 MB).",
        "still_too_large",
      );
    }
    return {
      bytes,
      blob: new Blob([bytes], { type: "image/gif" }),
      mime: "image/gif",
    };
  }

  const decode = options?.deps?.decode ?? defaultDecodeImage;
  const encode = options?.deps?.encode ?? defaultEncodeImage;

  let source: DecodedImageSource;
  try {
    source = await decode(file, signal);
  } catch (err) {
    if (err instanceof ImagePrepError) throw err;
    throw new ImagePrepError(
      "This photo couldn't be read. Try a JPEG, PNG, WebP, or GIF image.",
      "unreadable",
    );
  }

  try {
    throwIfAborted(signal);
    const initial = fitWithinMaxDimension(
      source.width,
      source.height,
      MAX_IMAGE_DIMENSION,
    );

    if (rawType === "image/jpeg") {
      for (const quality of JPEG_QUALITIES) {
        throwIfAborted(signal);
        const blob = await encode(source, initial.width, initial.height, "image/jpeg", quality);
        if (blob.size <= MAX_MEDIA_BYTES) {
          return await toPreparedResult(blob, "image/jpeg", initial.width, initial.height);
        }
      }
      throw new ImagePrepError(
        "This photo is still too large after shrinking (max 5 MB).",
        "still_too_large",
      );
    }

    if (rawType === "image/webp") {
      for (const quality of WEBP_QUALITIES) {
        throwIfAborted(signal);
        const blob = await encode(source, initial.width, initial.height, "image/webp", quality);
        // Safari/iPhone may silently return PNG when asked for WebP; respect blob.type.
        if (blob.size <= MAX_MEDIA_BYTES) {
          return await toPreparedResult(blob, "image/png", initial.width, initial.height);
        }
        // If encoder returned PNG instead of WebP, jump to progressive downscale below.
        if (blob.type === "image/png") {
          break;
        }
      }
      for (const maxDim of [1600, 1280] as const) {
        throwIfAborted(signal);
        const dims = fitWithinMaxDimension(source.width, source.height, maxDim);
        const blob = await encode(source, dims.width, dims.height, "image/png");
        if (blob.size <= MAX_MEDIA_BYTES) {
          return await toPreparedResult(blob, "image/png", dims.width, dims.height);
        }
      }
      throw new ImagePrepError(
        "This photo is still too large after shrinking (max 5 MB).",
        "still_too_large",
      );
    }

    // PNG: preserve alpha transparency. Try PNG at 2048px first.
    const firstPng = await encode(source, initial.width, initial.height, "image/png");
    if (firstPng.size <= MAX_MEDIA_BYTES) {
      return await toPreparedResult(firstPng, "image/png", initial.width, initial.height);
    }

    // Try WebP (alpha-preserving) if the browser actually supports encoding WebP.
    let webpSupported = true;
    for (const quality of WEBP_QUALITIES) {
      throwIfAborted(signal);
      const webpBlob = await encode(source, initial.width, initial.height, "image/webp", quality);
      if (webpBlob.type !== "image/webp") {
        // Browser silently fell back to PNG (e.g., Safari/WebKit).
        webpSupported = false;
        if (webpBlob.size <= MAX_MEDIA_BYTES) {
          return await toPreparedResult(webpBlob, "image/png", initial.width, initial.height);
        }
        break;
      }
      if (webpBlob.size <= MAX_MEDIA_BYTES) {
        return await toPreparedResult(webpBlob, "image/webp", initial.width, initial.height);
      }
    }

    // If PNG is still too big (especially when WebP isn't supported), shrink further: 1600px, then 1280px.
    for (const maxDim of PNG_FALLBACK_DIMENSIONS.slice(1)) {
      throwIfAborted(signal);
      const dims = fitWithinMaxDimension(source.width, source.height, maxDim);
      if (webpSupported) {
        const webpBlob = await encode(source, dims.width, dims.height, "image/webp", 0.72);
        if (webpBlob.size <= MAX_MEDIA_BYTES) {
          return await toPreparedResult(
            webpBlob,
            webpBlob.type === "image/webp" ? "image/webp" : "image/png",
            dims.width,
            dims.height,
          );
        }
      } else {
        const pngBlob = await encode(source, dims.width, dims.height, "image/png");
        if (pngBlob.size <= MAX_MEDIA_BYTES) {
          return await toPreparedResult(pngBlob, "image/png", dims.width, dims.height);
        }
      }
    }

    throw new ImagePrepError(
      "This photo is still too large after shrinking (max 5 MB).",
      "still_too_large",
    );
  } finally {
    source.close();
  }
}
