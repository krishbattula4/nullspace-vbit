/**
 * Installs a MessageChannel-backed `setImmediate` in browsers when missing so
 * `@privacyresearch/libsignal-protocol-typescript`'s internal `msrcrypto`
 * `FingerprintGenerator` does not fall back to 4ms-clamped nested `setTimeout`s.
 */
if (
  typeof globalThis.setImmediate === "undefined" &&
  typeof MessageChannel === "function"
) {
  const channel = new MessageChannel();
  const queue = new Map<number, () => void>();
  let nextHandle = 1;

  channel.port1.onmessage = (event: MessageEvent<number>) => {
    const id = event.data;
    const task = queue.get(id);
    if (task) {
      queue.delete(id);
      task();
    }
  };

  (globalThis as Record<string, unknown>).setImmediate = (
    fn: (...args: unknown[]) => void,
    ...args: unknown[]
  ): number => {
    const id = nextHandle++;
    queue.set(id, () => fn(...args));
    channel.port2.postMessage(id);
    return id;
  };

  if (typeof globalThis.clearImmediate === "undefined") {
    (globalThis as Record<string, unknown>).clearImmediate = (id: number): void => {
      queue.delete(id);
    };
  }
}
