import { getStickerById } from "../lib/stickers";

export interface StickerBubbleProps {
  stickerId: string;
  isOwn: boolean;
  peerDisplayName: string;
  timeLabel?: string;
}

export function StickerBubble({
  stickerId,
  isOwn,
  peerDisplayName,
  timeLabel,
}: StickerBubbleProps) {
  const sticker = getStickerById(stickerId);

  if (!sticker) {
    return (
      <div
        className="sticker-bubble sticker-bubble-unknown"
        role="img"
        aria-label="Sticker not available"
      >
        Sticker not available
      </div>
    );
  }

  const label = isOwn
    ? timeLabel
      ? `Your sticker: ${sticker.name}, ${timeLabel}`
      : `Your sticker: ${sticker.name}`
    : timeLabel
      ? `Sticker from ${peerDisplayName}: ${sticker.name}, ${timeLabel}`
      : `Sticker from ${peerDisplayName}: ${sticker.name}`;

  return (
    <div className="sticker-bubble">
      <img
        src={sticker.src}
        alt={label}
        width={128}
        height={128}
        className="sticker-bubble-img"
        draggable={false}
      />
    </div>
  );
}
