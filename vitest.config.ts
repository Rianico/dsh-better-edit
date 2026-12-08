import { defineConfig } from "vitest/config";

/**
 * Isolate `$DSH_HOME` before any test module loads. `test/setup/isolate-dsh-home.ts` owns the
 * seam and records why it must run first (#194).
 */
export default defineConfig({
  test: {
    setupFiles: ["./test/setup/isolate-dsh-home.ts"],
    /**
     * Vitest's 5 s default is sized for pure unit tests. This suite's arch guards walk the tree
     * through real commands: the committed-tree comment-gate test measured 5071 ms on ten busy
     * cores and 6431 ms on sixteen, so a loaded runner failed a correct tree (#323). The slowest
     * guard also declares its own budget; this default keeps the rest of the class from needing
     * one every time the runner gets busy.
     */
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
