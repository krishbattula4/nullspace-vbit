// Shared single-active-audio coordinator across AudioBubble and MessageComposer preview.
let activeAudioStopper: (() => void) | null = null;

export function claimActiveAudio(stop: () => void): void {
  if (activeAudioStopper && activeAudioStopper !== stop) {
    const prev = activeAudioStopper;
    activeAudioStopper = null;
    prev();
  }
  activeAudioStopper = stop;
}

export function releaseActiveAudio(stop: () => void): void {
  if (activeAudioStopper === stop) {
    activeAudioStopper = null;
  }
}

export function stopActiveAudioPlayback(): void {
  if (activeAudioStopper) {
    const prev = activeAudioStopper;
    activeAudioStopper = null;
    prev();
  }
}
