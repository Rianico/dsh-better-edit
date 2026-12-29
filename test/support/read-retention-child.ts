import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`missing ${name}`);
  return value;
}

const home = required("READ_RETENTION_HOME");
process.env.HOME = home;
process.env.DSH_HOME = join(home, ".dsh");
delete process.env.DSH_BETTER_EDIT_STORE_DIR;

const gc = (globalThis as { gc?: () => void }).gc;
assert(gc !== undefined, "Run with --expose-gc");
const collect = (): number => {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
};

const SRC = join(import.meta.dirname, "..", "..", "src");
const toolRead = (await import(
  pathToFileURL(join(SRC, "tool-read.ts")).href
)) as typeof import("../../src/tool-read.js");
const hashAssign = (await import(
  pathToFileURL(join(SRC, "hashline/hash-assign.ts")).href
)) as typeof import("../../src/hashline/hash-assign.js");
const presentationMeta = (await import(
  pathToFileURL(join(SRC, "presentation-meta.ts")).href
)) as typeof import("../../src/presentation-meta.js");

const lone = "a\uD83D\uDE00\uD83D x\uDE00é";
assert.equal(presentationMeta.detachString(lone), lone);
assert.equal(presentationMeta.detachString(""), "");

await hashAssign.initHasher();

const PAGE_COUNT = 6;
const ROWS = 20000;
const LINE = "x".repeat(354);
const ROW_BYTES = LINE.length + 1;
const SOURCE_BYTES = ROWS * ROW_BYTES;
const PAGE_ROWS = 667;
const provider = {
  enclosingChain: () => null,
  outline: async () =>
    Array.from({ length: ROWS / 10 }, (_, index) => ({
      name: `s${index}`,
      kind: "function" as const,
      line: index * 10 + 1,
    })),
};
type ReadResult = {
  text: string;
  presentation: { lines: { number: number; text: string }[] };
};
const tool = toolRead.buildReadTool(
  {
    resolve: async (path: string) => path,
    readText: async () => `${LINE}\n`.repeat(ROWS),
    emitObserved: async () => {},
  } as never,
  { spanProvider: provider as never },
) as unknown as {
  execute(args: unknown, exec: unknown): Promise<ReadResult>;
};
const exec = {
  agent: { session: { id: "read-retention", header: { cwd: process.cwd() } } },
  signal: new AbortController().signal,
};

async function measurePhase(mode: "verbatim" | "served" | "outline"): Promise<number> {
  let retained: ReadResult[] = [];
  const samples: number[] = [];
  for (let page = 0; page < PAGE_COUNT; page++) {
    const offset = 1 + page * PAGE_ROWS;
    const args =
      mode === "outline"
        ? { path: "demo.log", mode, limit: PAGE_ROWS }
        : { path: "demo.log", mode, offset, limit: PAGE_ROWS };
    const result = await tool.execute(args, exec);
    retained.push(result);
    const first = result.presentation.lines[0]!;
    assert.equal(first.number, mode === "outline" ? 1 : offset);
    assert(first.text.endsWith(LINE), `${mode} first row carries the source line`);
    samples.push(collect());
  }
  assert(retained.every((page) => page.presentation.lines.length > 0));
  const growth = samples.at(-1)! - samples[0]!;
  retained = [];
  collect();
  return growth;
}

const growths: Record<string, number> = {};
for (const mode of ["verbatim", "served", "outline"] as const) {
  growths[mode] = await measurePhase(mode);
}

console.log(
  JSON.stringify({
    ok: true,
    sourceBytes: SOURCE_BYTES,
    growths,
  }),
);
