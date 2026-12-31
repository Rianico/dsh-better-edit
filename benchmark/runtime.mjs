// Runtime performance baseline for the hashline read/edit/store paths.
// Run after `pnpm run build`: `node benchmark/runtime.mjs [--out result.json]`.
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { hostname, release, tmpdir, version } from "node:os";
import { join, relative } from "node:path";
import { statSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { buildReadTool } from "../lib/tool-read.js";
import { buildEditTool } from "../lib/tool-edit.js";
import { localIO } from "../lib/fs-bridge.js";
import { FsSandboxController } from "../lib/sandbox.js";
import { initHasher, lineHashesPure, anchorSeedForPath } from "../lib/hashline/hash-assign.js";
import { lineHashes } from "../lib/hashline/hash.js";
import { pairSnapshots } from "../lib/snapshot-store/pairing.js";
import { hashStorePath } from "../lib/store-tenancy.js";
import { HASH_STORE_VERSION } from "../lib/constants.js";
import { openDatabaseAtPath, loadHashStore, shutdownHashStore } from "../lib/hash-store.js";
import { encodeSnapshotLineageColumns } from "../lib/snapshot-lineage.js";

const iterations = Number(process.env.BENCH_ITERATIONS ?? 5);
const outArgIndex = process.argv.indexOf("--out");
const outPath = outArgIndex >= 0 ? process.argv[outArgIndex + 1] : undefined;
const scriptPath = process.argv[1] ?? "benchmark/runtime.mjs";
const scriptArg = relative(process.cwd(), scriptPath) || scriptPath;
const command = ["node", scriptArg, ...process.argv.slice(2)]
  .map((token) => (/[\s"'\\]/.test(token) ? JSON.stringify(token) : token))
  .join(" ");

function commandOutput(binary, args) {
  try {
    return execFileSync(binary, args, {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function timed(fn) {
  const started = performance.now();
  const value = fn();
  return { value, ms: performance.now() - started };
}

async function timedAsync(fn) {
  const started = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - started };
}

function resultText(result) {
  if (typeof result === "string") return result;
  if (result && typeof result === "object" && typeof result.text === "string") return result.text;
  throw new Error("tool result carried no text");
}

function parseServedRows(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    const sep = line.indexOf("│");
    if (sep !== 4) continue;
    rows.push({ hash: line.slice(0, sep), content: line.slice(sep + 1) });
  }
  return rows;
}

function dbPageBytes(cwd) {
  const path = hashStorePath(cwd);
  const db = openDatabaseAtPath(path);
  const sizeOrZero = (file) => {
    try {
      return statSync(file).size;
    } catch {
      return 0;
    }
  };
  const mainBytes = sizeOrZero(path);
  const walBytes = sizeOrZero(`${path}-wal`);
  const fileBytes = mainBytes + walBytes;
  if (db === undefined) {
    return { path, pageCount: 0, pageSize: 0, pageBytes: 0, mainBytes, walBytes, fileBytes };
  }
  const pageCount = Number(Object.values(db.prepare("PRAGMA page_count").get())[0]);
  const pageSize = Number(Object.values(db.prepare("PRAGMA page_size").get())[0]);
  return {
    path,
    pageCount,
    pageSize,
    pageBytes: pageCount * pageSize,
    mainBytes,
    walBytes,
    fileBytes,
  };
}

function rssMiB() {
  return Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
}

const workRoot = await mkdtemp(join(tmpdir(), "dsh-better-edit-runtime-bench-"));
const cwd = join(workRoot, "workspace");
await mkdir(cwd, { recursive: true });
process.env.HOME = workRoot;
process.env.DSH_HOME = join(workRoot, ".dsh");

await initHasher();
const io = localIO();
const sandbox = new FsSandboxController({ fs: { sandboxMode: undefined }, get: () => undefined });
const readTool = buildReadTool(io);
const editTool = buildEditTool(io, sandbox);
const exec = {
  signal: new AbortController().signal,
  agent: { id: "runtime-bench", session: { id: "runtime-bench", header: { cwd } } },
};
const runRead = (params) => readTool.execute(params, exec);
const runEdit = (params) => editTool.execute(params, exec);

const results = {
  meta: {
    capturedAt: new Date().toISOString(),
    hostname: hostname(),
    platform: process.platform,
    arch: process.arch,
    osRelease: release(),
    osVersion: version(),
    node: process.version,
    pnpm: commandOutput("pnpm", ["--version"]),
    commit: commandOutput("git", ["rev-parse", "HEAD"]),
    command,
    iterations,
    heapStoreVersion: HASH_STORE_VERSION,
  },
  scenarios: {},
};

// 1. Warm read: one cold read materializes the snapshot, then repeated served reads.
const warmLines = Array.from({ length: 1000 }, (_, i) => `warm line ${i} ${"x".repeat(20)}`);
const warmContent = `${warmLines.join("\n")}\n`;
await writeFile(join(cwd, "warm.txt"), warmContent, "utf-8");
const coldRead = await timedAsync(() => runRead({ path: "warm.txt" }));
if (!resultText(coldRead.value).includes("warm line 0")) throw new Error("cold read failed");
const warmSamples = [];
for (let i = 0; i < iterations; i++) {
  const { ms } = await timedAsync(() => runRead({ path: "warm.txt" }));
  warmSamples.push(ms);
}
results.scenarios.warmRead = {
  lines: warmLines.length,
  contentBytes: Buffer.byteLength(warmContent),
  coldMs: Number(coldRead.ms.toFixed(3)),
  warmMsSamples: warmSamples.map((ms) => Number(ms.toFixed(3))),
  warmMsMedian: Number(median(warmSamples).toFixed(3)),
  rssMiB: rssMiB(),
};

// 1b. Warm page read: materialize a 20k-line file in one session, then page reads in a fresh
// session so each page rides the stat-identity window path (#463a).
const windowLines = Array.from({ length: 20_000 }, (_, i) => `window line ${i} ${"w".repeat(16)}`);
const windowContent = `${windowLines.join("\n")}\n`;
await writeFile(join(cwd, "warm-window.txt"), windowContent, "utf-8");
const pageExec = {
  signal: new AbortController().signal,
  agent: {
    id: "runtime-bench-page",
    session: { id: "runtime-bench-page", header: { cwd } },
  },
};
const runPageRead = (params) => readTool.execute(params, pageExec);
const windowCold = await timedAsync(() => runRead({ path: "warm-window.txt" }));
if (!resultText(windowCold.value).includes("window line 0"))
  throw new Error("page seed read failed");
const pageRequest = { path: "warm-window.txt", offset: 10_000, limit: 200 };
const windowReadSamples = [];
for (let i = 0; i < iterations; i++) {
  const { value, ms } = await timedAsync(() => runPageRead(pageRequest));
  if (!resultText(value).includes("window line 9999")) throw new Error("page read failed");
  windowReadSamples.push(ms);
}
results.scenarios.warmWindowRead = {
  lines: windowLines.length,
  contentBytes: Buffer.byteLength(windowContent),
  pageOffset: pageRequest.offset,
  pageLimit: pageRequest.limit,
  coldMs: Number(windowCold.ms.toFixed(3)),
  warmMsSamples: windowReadSamples.map((ms) => Number(ms.toFixed(3))),
  warmMsMedian: Number(median(windowReadSamples).toFixed(3)),
  rssMiB: rssMiB(),
};

// 2. Large edit: replace a 100-line middle block of a ~1200-line file using served anchors.
const editSamples = [];
for (let round = 0; round < iterations; round++) {
  const lines = Array.from(
    { length: 1200 },
    (_, i) => `large edit line ${i} ${String(round)} ${"y".repeat(16)}`,
  );
  const name = `large-${round}.txt`;
  await writeFile(join(cwd, name), `${lines.join("\n")}\n`, "utf-8");
  const readResult = await runRead({ path: name });
  const rows = parseServedRows(resultText(readResult));
  const from = rows[400];
  const to = rows[499];
  if (from === undefined || to === undefined) throw new Error("large edit anchors missing");
  const replacement = Array.from({ length: 100 }, (_, i) => `replacement row ${round}-${i}`).join(
    "\n",
  );
  const { value, ms } = await timedAsync(() =>
    runEdit({
      file: name,
      edits: [{ anchor_from: from.hash, anchor_to: to.hash, text: replacement }],
    }),
  );
  if (!resultText(value).includes("Successfully edited")) {
    throw new Error(`large edit failed: ${resultText(value).slice(0, 200)}`);
  }
  editSamples.push(ms);
}
results.scenarios.largeEdit = {
  fileLines: 1200,
  replacedLines: 100,
  editMsSamples: editSamples.map((ms) => Number(ms.toFixed(3))),
  editMsMedian: Number(median(editSamples).toFixed(3)),
  rssMiB: rssMiB(),
};

// 3. Pairing: one-line change in a 20k-line file, default vs trim:false.
const pairLines = Array.from({ length: 20_000 }, (_, i) => `pair-unique-${i}`);
const pairChanged = [...pairLines.slice(0, 10_000), "pair-changed", ...pairLines.slice(10_001)];
const prevDescs = pairLines.map((canonHash, i) => ({ lineNumber: i + 1, canonHash }));
const currDescs = pairChanged.map((canonHash, i) => ({ lineNumber: i + 1, canonHash }));
const pairingDefault = [];
const pairingUntrimmed = [];
for (let i = 0; i < iterations; i++) {
  pairingDefault.push(timed(() => pairSnapshots(prevDescs, currDescs)).ms);
  pairingUntrimmed.push(timed(() => pairSnapshots(prevDescs, currDescs, { trim: false })).ms);
}
function pairingKey(pairing) {
  return [...pairing.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([p, c]) => `${p}:${c}`)
    .join(",");
}
const pairingIdentical =
  pairingKey(pairSnapshots(prevDescs, currDescs)) ===
  pairingKey(pairSnapshots(prevDescs, currDescs, { trim: false }));
results.scenarios.pairing = {
  lines: pairLines.length,
  changedLines: 1,
  defaultMsSamples: pairingDefault.map((ms) => Number(ms.toFixed(3))),
  defaultMsMedian: Number(median(pairingDefault).toFixed(3)),
  trimOffMsSamples: pairingUntrimmed.map((ms) => Number(ms.toFixed(3))),
  trimOffMsMedian: Number(median(pairingUntrimmed).toFixed(3)),
  identical: pairingIdentical,
  rssMiB: rssMiB(),
};

// 4. Hashing: pure line-anchor allocation over 20k lines (seed fixed by a virtual path).
const hashContent = `${Array.from({ length: 20_000 }, (_, i) => `hash line ${i} ${"z".repeat(16)}`).join("\n")}\n`;
const hashSeed = anchorSeedForPath("/bench/runtime/hash.txt");
const hashSamples = [];
for (let i = 0; i < iterations; i++) {
  hashSamples.push(timed(() => lineHashesPure(hashContent, new Set(), 0, 0, hashSeed)).ms);
}
const fullHashTimed = await timedAsync(() => lineHashes(hashContent, undefined));
if (fullHashTimed.value.length !== 20_000) throw new Error("hashing produced wrong row count");
results.scenarios.hashing = {
  lines: 20_000,
  contentBytes: Buffer.byteLength(hashContent),
  pureMsSamples: hashSamples.map((ms) => Number(ms.toFixed(3))),
  pureMsMedian: Number(median(hashSamples).toFixed(3)),
  lineHashesMs: Number(fullHashTimed.ms.toFixed(3)),
  rssMiB: rssMiB(),
};

// 5. Vacuum: seed 14 un-vacuumed versions across 4 paths (200 lines each), then sweep.
const vacCwd = join(workRoot, "vacuum-workspace");
await mkdir(vacCwd, { recursive: true });
const vacStore = await loadHashStore(vacCwd);
const vacDb = openDatabaseAtPath(hashStorePath(vacCwd));
const insertSnapshot = vacDb.prepare(
  "INSERT INTO file_snapshots (path, snapshot_hash, line_count, created_at, committed, lineage) VALUES (?, ?, ?, ?, 1, ?)",
);
const vacBaseTime = Date.now();
const vacAnchors = Array.from({ length: 200 }, () => "AAAA");
vacDb.exec("BEGIN");
for (let pathIndex = 0; pathIndex < 4; pathIndex++) {
  for (let version = 0; version < 14; version++) {
    const lineIds = [];
    const canonHashes = [];
    const rawHashes = [];
    for (let line = 1; line <= 200; line++) {
      lineIds.push(pathIndex * 1_000_000 + version * 1000 + line);
      canonHashes.push((line * 2654435761) >>> 0);
      rawHashes.push((line * 40503) >>> 0);
    }
    const lineage = encodeSnapshotLineageColumns(vacAnchors, lineIds, canonHashes, rawHashes);
    insertSnapshot.run(
      `/bench/vacuum-${pathIndex}.txt`,
      `vac-${pathIndex}-${version}`,
      200,
      vacBaseTime + version,
      lineage,
    );
  }
}
vacDb.exec("COMMIT");
const pagesBefore = dbPageBytes(vacCwd);
const vacuumRun = timed(() => vacStore.vacuumSnapshots());
const pagesAfter = dbPageBytes(vacCwd);
results.scenarios.vacuum = {
  paths: 4,
  versionsPerPath: 14,
  snapshotsSeeded: 56,
  evicted: vacuumRun.value.evicted,
  ms: Number(vacuumRun.ms.toFixed(3)),
  totalBytesAfter: vacuumRun.value.totalBytes,
  pinnedBytes: vacuumRun.value.pinnedBytes,
  pageBytesBefore: pagesBefore.pageBytes,
  pageBytesAfter: pagesAfter.pageBytes,
  fileBytesBefore: pagesBefore.fileBytes,
  fileBytesAfter: pagesAfter.fileBytes,
  rssMiB: rssMiB(),
};

results.store = dbPageBytes(cwd);

await shutdownHashStore();
await rm(workRoot, { recursive: true, force: true });

const output = `${JSON.stringify(results, null, 2)}\n`;
if (outPath !== undefined) {
  await writeFile(outPath, output, "utf-8");
}
process.stdout.write(output);
