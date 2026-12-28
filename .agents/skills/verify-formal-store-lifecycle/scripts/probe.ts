// Conformance probe: exercises the REAL exported slot code in
// src/store-lifecycle-slot.ts (via tsx, no build) against the guards the
// TLA+ model in ../model/StoreLifecycle.tla claims. If a guard is removed
// or reordered in the real code, a named check below FAILs and the runner
// exits nonzero. Sync commit: 16e32bb9a60658cfec9c733af25643e4fdaa7b08.
import {
  attachStore,
  configureStoreLifecycle,
  detachAgent,
  inFlightCount,
  isStoreRebuildExclusive,
  ownerCount,
  releaseStore,
  tryRunStoreRebuild,
  withStoreScope,
} from "../../../../src/store-lifecycle-slot.js";

const PATH = "/probe/ws-store.sqlite";
let failures = 0;

function check(name: string, ok: boolean, detail: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${detail}`);
  if (!ok) failures += 1;
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 10));

function fresh(): { closes: string[] } {
  const closes: string[] = [];
  let open = true;
  configureStoreLifecycle({
    isOpen: () => open,
    close: (p) => {
      closes.push(p);
      open = false;
    },
  });
  return { closes };
}

async function main(): Promise<void> {
  // 1. close-under-scope guard: a detach's close waits for the counted scope.
  {
    const { closes } = fresh();
    attachStore(PATH, "a");
    const gate = deferred();
    const scope = withStoreScope(PATH, async () => {
      await gate.promise;
    });
    await tick();
    const detach = detachAgent("a");
    await tick();
    check(
      "no-close-under-scope",
      closes.length === 0 && inFlightCount(PATH) === 1,
      `closes=${closes.length} inFlight=${inFlightCount(PATH)} while scope held`,
    );
    gate.resolve();
    await Promise.all([scope, detach]);
    check(
      "close-after-scope-exit",
      closes.length === 1,
      `closes=${closes.length} after scope settled`,
    );
  }

  // 2. foreign-scope guard: rebuild refuses while a foreign scope is in flight
  //    (Slot.runRebuildExclusive: #inFlight > ownDepth). THE scratch-break target.
  {
    const { closes } = fresh();
    attachStore(PATH, "a");
    const gate = deferred();
    const foreign = withStoreScope(PATH, async () => {
      await gate.promise;
    });
    await tick();
    let ranInside = false;
    const attempt = await tryRunStoreRebuild(PATH, async () => {
      ranInside = true;
      return 42;
    });
    check(
      "rebuild-refuses-foreign-scope",
      attempt.ran === false &&
        (attempt as { reason?: string }).reason === "foreign-scope" &&
        !ranInside,
      `attempt=${JSON.stringify(attempt)} ranInside=${ranInside}`,
    );
    gate.resolve();
    await foreign;
    const after = await tryRunStoreRebuild(PATH, async () => 7);
    check(
      "rebuild-runs-when-idle",
      after.ran === true && after.value === 7 && closes.length === 0,
      `attempt=${JSON.stringify(after)} closes=${closes.length}`,
    );
  }

  // 3. exclusive-hold guard: a counted descendant entered during the hold keeps
  //    a drain waiting after the hold ends (stale counted continuation), and
  //    isStoreRebuildExclusive turns false once the hold ends.
  {
    const { closes } = fresh();
    attachStore(PATH, "a");
    let liveInsideHold = false;
    let liveInStaleDescendant = true;
    const gate2 = deferred();
    let descendant!: Promise<unknown>;
    // The descendant scope is entered (and counted) during the hold but not
    // awaited by it, so it outlives the hold as a stale counted continuation.
    await tryRunStoreRebuild(PATH, async () => {
      liveInsideHold = isStoreRebuildExclusive(PATH);
      descendant = withStoreScope(PATH, async () => {
        await gate2.promise;
        liveInStaleDescendant = isStoreRebuildExclusive(PATH);
      });
    });
    await tick();
    check(
      "exclusive-live-inside-hold-only",
      liveInsideHold === true && isStoreRebuildExclusive(PATH) === false,
      `liveInside=${liveInsideHold} liveOutside=${isStoreRebuildExclusive(PATH)}`,
    );
    const detach = detachAgent("a");
    await tick();
    check(
      "no-close-while-stale-descendant-running",
      closes.length === 0 && inFlightCount(PATH) === 1,
      `closes=${closes.length} inFlight=${inFlightCount(PATH)}`,
    );
    gate2.resolve();
    await Promise.all([descendant, detach]);
    check(
      "stale-descendant-not-live-exclusive",
      liveInStaleDescendant === false,
      `isStoreRebuildExclusive in stale descendant=${liveInStaleDescendant}`,
    );
    check("close-once-after-exclusive-descendant", closes.length === 1, `closes=${closes.length}`);
  }

  // 4. forced-drain guard: a forced release is not cancelled by a 0 -> 1
  //    re-attach; it still closes exactly once and reports true.
  {
    const { closes } = fresh();
    attachStore(PATH, "a");
    const gate = deferred();
    const scope = withStoreScope(PATH, async () => {
      await gate.promise;
    });
    await tick();
    const forced = releaseStore(PATH, { force: true });
    await tick();
    attachStore(PATH, "b");
    check(
      "forced-release-clears-owners",
      ownerCount(PATH) === 1,
      `owners=${ownerCount(PATH)} after forced release + re-attach of b`,
    );
    gate.resolve();
    const [reported] = await Promise.all([forced, scope]);
    check(
      "forced-drain-survives-reattach",
      reported === true && closes.length === 1,
      `reported=${reported} closes=${closes.length} owners=${ownerCount(PATH)}`,
    );
  }

  console.log(
    failures === 0
      ? "PROBE OK: all real-code conformance checks passed"
      : `PROBE FAIL: ${failures} check(s) failed`,
  );
  if (failures > 0) process.exit(1);
}

await main();
