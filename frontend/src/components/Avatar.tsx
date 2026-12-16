import "../pages/chat.css";

export type AvatarSize = "sm" | "md" | "lg";

export interface AvatarColorPair {
  backgroundColor: string;
  color: string;
}

/**
 * High-contrast avatar palette (each background has >= 4.5:1 contrast with #ffffff).
 */
const AVATAR_PALETTE: readonly AvatarColorPair[] = [
  { backgroundColor: "#1d4ed8", color: "#ffffff" },
  { backgroundColor: "#0f766e", color: "#ffffff" },
  { backgroundColor: "#6d28d9", color: "#ffffff" },
  { backgroundColor: "#b45309", color: "#ffffff" },
  { backgroundColor: "#be123c", color: "#ffffff" },
  { backgroundColor: "#0369a1", color: "#ffffff" },
  { backgroundColor: "#4338ca", color: "#ffffff" },
  { backgroundColor: "#15803d", color: "#ffffff" },
  { backgroundColor: "#7e22ce", color: "#ffffff" },
  { backgroundColor: "#c2410c", color: "#ffffff" },
];

/**
 * Derives up to two uppercase initials from a user's display name (or username fallback).
 */
function getAvatarInitials(displayName: string, username = ""): string {
  const source = displayName.trim() || username.trim();
  if (!source) {
    return "?";
  }
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const first = Array.from(parts[0])[0] ?? "";
    const last = Array.from(parts[parts.length - 1])[0] ?? "";
    return `${first}${last}`.toLocaleUpperCase();
  }
  const chars = Array.from(parts[0]);
  return chars.slice(0, 2).join("").toLocaleUpperCase();
}

/**
 * Maps a deterministic seed (typically `user_id`) to a stable colour pair.
 */
function getAvatarColor(seed: string): AvatarColorPair {
  const key = seed.trim() || "default";
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const index = (hash >>> 0) % AVATAR_PALETTE.length;
  return AVATAR_PALETTE[index];
}

export interface AvatarProps {
  seed: string;
  displayName: string;
  username?: string;
  size?: AvatarSize;
  /** Set true when rendered inside an interactive control that already has a full text label. */
  decorative?: boolean;
  className?: string;
}

export function Avatar({
  seed,
  displayName,
  username = "",
  size = "md",
  decorative = false,
  className = "",
}: AvatarProps) {
  const initials = getAvatarInitials(displayName, username);
  const colors = getAvatarColor(seed || displayName || username);
  const accessibleName = `${displayName.trim() || username.trim() || "User"} avatar`;
  const classes = `avatar avatar-${size}${className ? ` ${className}` : ""}`;

  if (decorative) {
    return (
      <span className={classes} style={colors} aria-hidden="true">
        {initials}
      </span>
    );
  }

  return (
    <span className={classes} style={colors} role="img" aria-label={accessibleName}>
      <span aria-hidden="true">{initials}</span>
    </span>
  );
}
