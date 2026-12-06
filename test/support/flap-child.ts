/**
 * A second real build of the production store, used by the subprocess flap test.
 *
 * The parent copies `src/`, rewrites exactly the `HASH_STORE_VERSION` line in the copy, and
 * spawns this script with `node --import tsx`. The child imports the copied sources (never the
 * repo's) and performs one `seed` or `read` on the shared workspace, printing one JSON line.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new Error(`missing ${name}`);
  return value;
}

const source = required("FLAP_SRC");
const action = required("FLAP_ACTION");
const home = required("FLAP_HOME");
const workspace = required("FLAP_WORKSPACE");
const file = required("FLAP_FILE");
const session = required("FLAP_SESSION");

process.env.HOME = home;
process.env.DSH_HOME = join(home, ".dsh");
delete process.env.DSH_BETTER_EDIT_STORE_DIR;

const hashStore = await import(pathToFileURL(join(source, "hash-store.ts")).href);
const tenancy = await import(pathToFileURL(join(source, "store-tenancy.ts")).href);

const store = await hashStore.loadHashStore(workspace);
const result: Record<string, unknown> = {
  ok: true,
  action,
  dir: tenancy.hashStoreDir(workspace),
  path: tenancy.hashStorePath(workspace),
};

if (action === "seed") {
  store.writeUndo(file, {
    content: "a\n",
    bom: "",
    ending: "\n",
    hashes: ["a001"],
    resultContent: "b\n",
    snapshotHash: null,
    sessionId: session,
  });
  const served = await hashStore.loadServedStore(workspace);
  served.upsertServed(session, file, JSON.stringify(["a001"]));
} else {
  result.undo = store.getFileUndo(file, session)?.content ?? null;
  const served = await hashStore.loadServedStore(workspace);
  result.served = served.getServed(session, file);
}

hashStore.shutdownHashStore();
console.log(JSON.stringify(result));
