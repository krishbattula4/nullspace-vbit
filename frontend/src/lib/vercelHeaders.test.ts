import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("frontend/vercel.json voice headers (P6.8)", () => {
  it("allows microphone=(self) and media-src 'self' blob:", () => {
    const raw = readFileSync(resolve(process.cwd(), "vercel.json"), "utf8");
    const config = JSON.parse(raw) as {
      headers: Array<{ headers: Array<{ key: string; value: string }> }>;
    };
    const headers = config.headers[0]?.headers ?? [];
    const csp = headers.find((h) => h.key === "Content-Security-Policy")?.value ?? "";
    const perms = headers.find((h) => h.key === "Permissions-Policy")?.value ?? "";

    expect(perms).toContain("microphone=(self)");
    expect(csp).toContain("media-src 'self' blob:");
  });
});
