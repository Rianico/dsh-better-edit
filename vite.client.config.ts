import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "lib",
    emptyOutDir: false,
    minify: false,
    lib: {
      entry: "src/client/index.ts",
      formats: ["cjs"],
      fileName: () => "client-body.js",
    },
    rollupOptions: {
      external: ["react", "react/jsx-runtime", "@deepseek-ai/dsh-client-ui-primitives"],
    },
  },
});
