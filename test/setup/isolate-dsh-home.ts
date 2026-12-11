/**
 * Isolate `$DSH_HOME` before any test module loads. `test/setup/isolate-dsh-home.ts` owns the seam
 * and records why it must run first (#194). The network is refused here for the same reason: the
 * grammar host's fetch must only ever see committed fixture bytes injected through its own seam.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.DSH_HOME?.trim()) {
  process.env.DSH_HOME = mkdtempSync(join(tmpdir(), "dsh-test-home-"));
}

globalThis.fetch = (() =>
  Promise.reject(new Error("network disabled in tests"))) as unknown as typeof fetch;
