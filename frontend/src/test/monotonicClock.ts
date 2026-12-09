/**
 * Strictly increasing timestamps with microsecond precision (6 fraction digits), like the real
 * server produces. Test relays use this instead of `new Date().toISOString()`: two relay
 * messages created within the same millisecond would otherwise tie and sort by random id.
 */
let lastMicros = 0;

export function monotonicIso(): string {
  const micros = Math.max(Date.now() * 1000, lastMicros + 1);
  lastMicros = micros;
  const iso = new Date(Math.floor(micros / 1000)).toISOString();
  return `${iso.slice(0, 23)}${String(micros % 1000).padStart(3, "0")}Z`;
}
