import { defineConfig } from "vitest/config";
import { fileURLToPath, URL } from "node:url";

// Integration check only (see scripts/integration_check.py). Not used by `npm test`.
// Needs Node 22 or newer, which has a built-in WebSocket client.
export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    environment: "node",
    include: ["src/integration/**/*.itest.ts"],
    setupFiles: ["./src/test/setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    sequence: { concurrent: false },
    bail: 0,
  },
});
