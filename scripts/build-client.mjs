import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

export const CLIENT_MODULE_ID = "dsh-better-edit";

export function wrapClientBundle(body) {
  return `window.__ModuleLoader__.load({\n\tid: ${JSON.stringify(CLIENT_MODULE_ID)},\n\tfactory: (require) => {\n\t\tvar module = { exports: {} };\n\t\tvar exports = module.exports;\n${body}\n\t\treturn module.exports;\n\t}\n});\n`;
}

export async function buildClientBundle(outDir) {
  const configFile = fileURLToPath(new URL("../vite.client.config.ts", import.meta.url));
  await build({ configFile, logLevel: "silent", build: { outDir, emptyOutDir: false } });
  const bodyPath = `${outDir}/client-body.js`;
  const bundlePath = `${outDir}/client.js`;
  writeFileSync(bundlePath, wrapClientBundle(readFileSync(bodyPath, "utf8")));
  rmSync(bodyPath);
  return bundlePath;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildClientBundle(process.argv[2] ?? "lib");
}
