// Run after compiling with `node --expose-gc benchmark/read-retention.mjs`.
import assert from "node:assert/strict";
import { buildReadTool } from "../lib/tool-read.js";

assert(global.gc, "Run with --expose-gc");
const mib = 1024 * 1024;
const pageCount = 8;
const rows = 138000;
const line = "x".repeat(118);
const tool = buildReadTool({
  resolve: async (path) => path,
  // Each page must have its own source string, just like a fresh disk read.
  readText: async () => `${line}\n`.repeat(rows),
  emitObserved: async () => {},
});
const exec = {
  agent: { session: { id: "read-retention", header: { cwd: process.cwd() } } },
  signal: new AbortController().signal,
};
const retained = [];
const samples = [];
for (let i = 0; i < pageCount; i++) {
  const offset = 1 + i * 1500;
  const result = await tool.execute(
    { path: "demo.log", mode: "verbatim", offset, limit: 4000 },
    exec,
  );
  retained.push(result);
  assert.deepEqual(result.presentation.lines[0], { number: offset, text: line });
  global.gc();
  samples.push(Math.round(process.memoryUsage().heapUsed / mib));
}
console.log("Post-GC heap (MiB)", samples.join(", "));
// Keep every result reachable across the final collection.
assert(retained.every((page) => page.presentation.lines.length > 0));
const growth = samples.at(-1) - samples[0];
const sourceBytes = rows * (line.length + 1);
assert(growth * mib < 2 * sourceBytes, `Retained previews grew by ${growth} MiB`);
