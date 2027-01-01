import { isAllowedAudioMime, normalizeMediaMime, type MediaPayload } from "../crypto/media";

export type MediaKind = "photo" | "voice";

export interface MediaKindCandidate {
  mediaPayload?: MediaPayload;
  mediaMime?: string;
  localPreviewUrl?: string;
  isDeleted?: boolean;
  isRetracted?: boolean;
}

/**
 * Single source of truth for distinguishing photo vs voice vs plain text messages.
 */
export function getMessageMediaKind(msg: MediaKindCandidate): MediaKind | null {
  if (msg.isDeleted || msg.isRetracted) {
    return null;
  }
  if (msg.mediaPayload) {
    return msg.mediaPayload.type === "AUDIO" ? "voice" : "photo";
  }
  if (msg.mediaMime) {
    return isAllowedAudioMime(normalizeMediaMime(msg.mediaMime)) ? "voice" : "photo";
  }
  if (msg.localPreviewUrl) {
    return "photo";
  }
  return null;
}
