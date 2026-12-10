import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";

import { agentCwd } from "../../src/workspace-context.js";
import { createReadSpanProvider } from "../../src/selection-note/read-provider.js";

const created: string[] = [];

function dirWith(files: readonly string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-cwd-"));
  created.push(dir);
  for (const file of files) writeFileSync(join(dir, file), "");
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("agentCwd — the working-directory service owns the effective path", () => {
  it("prefetches the service path's languages, not the created directory's", async () => {
    const headerDir = dirWith(["script.py"]);
    const serviceDir = dirWith(["app.ts"]);
    const agent = {
      id: "agent-1",
      session: { id: "session-1", header: { cwd: headerDir } },
      ctx: {
        get(name: string) {
          return name === "workingDirectory" ? { get: () => serviceDir } : undefined;
        },
      },
    } as unknown as ToolExecution["agent"];

    expect(agentCwd(agent)).toBe(serviceDir);

    const urls: string[] = [];
    const provider = createReadSpanProvider({
      cacheRoot: dirWith([]),
      runtimeAvailable: async () => true,
      fetchImpl: async (url) => {
        urls.push(String(url));
        return new Response("nope", { status: 500 });
      },
    });
    await provider.prefetch?.(agentCwd(agent));

    expect(urls.some((url) => url.includes("tree-sitter-typescript"))).toBe(true);
    expect(urls.some((url) => url.includes("tree-sitter-python"))).toBe(false);
  });

  it("falls back to the session header when the service is absent", () => {
    const headerDir = dirWith(["app.ts"]);
    const agent = {
      id: "agent-2",
      session: { id: "session-2", header: { cwd: headerDir } },
      ctx: { get: () => undefined },
    } as unknown as ToolExecution["agent"];

    expect(agentCwd(agent)).toBe(headerDir);
  });
});
