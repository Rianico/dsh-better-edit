import { defineConfig } from "vitest/config";

/**
 * The soak lane (#363): the four size-bound files at their full counts, outside
 * `verify`/`test:coverage`/`test`. `DSH_SOAK_FULL=1` is the only place full counts
 * run; the fast lane keeps the same files at reduced counts.
 */
export default defineConfig({
  test: {
    setupFiles: ["./test/setup/isolate-dsh-home.ts"],
    include: [
      "test/core/hashline-fuzz-autofix.test.ts",
      "test/core/hashline-stress.test.ts",
      "test/core/hashline-property.test.ts",
      "test/core/anchor-reservation.test.ts",
    ],
    env: { DSH_SOAK_FULL: "1" },
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
