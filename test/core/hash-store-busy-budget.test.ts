import { beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { loadHashStore, openDatabaseAtPath, shutdownHashStore } from "../../src/hash-store.js";
import {
  busyBackoffMs,
  busyBudgetMs,
  resolveBusyBudget,
  withBusyRetry,
  type BusyBudget,
} from "../../src/store-retry.js";
import { HASH_STORE_BUSY_TIMEOUT } from "../../src/constants.js";
import { hashStorePath } from "../../src/store-tenancy.js";
import { _resetConfigCache } from "../../src/store-config.js";
import { initHasher } from "../../src/hashline/hash-assign.js";
import { getWritableTempRoot } from "../support/fixtures.js";

beforeAll(async () => {
  await initHasher();
});

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(await getWritableTempRoot(), "busy-budget-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("DSH_HOME", join(home, ".dsh"));
  vi.stubEnv("XDG_CONFIG_HOME", "");
  _resetConfigCache();
  try {
    await run(home);
  } finally {
    shutdownHashStore();
    _resetConfigCache();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
}

async function withLockedStore(run: (rival: DatabaseSync) => Promise<void>): Promise<void> {
  shutdownHashStore();
  await loadHashStore();
  const db = openDatabaseAtPath(hashStorePath())!;
  db.prepare("DELETE FROM meta WHERE key = 'version'").run();
  shutdownHashStore();
  const rival = new DatabaseSync(hashStorePath(), { timeout: 0 });
  rival.exec("BEGIN IMMEDIATE");
  try {
    await run(rival);
  } finally {
    shutdownHashStore();
    rival.close();
  }
}

describe("hash store busy wiring", () => {
  it("configures the SQLite busy handler that PRAGMA busy_timeout reads back", async () => {
    await withTempHome(async () => {
      await loadHashStore();
      const db = openDatabaseAtPath(hashStorePath())!;
      const row = db.prepare("PRAGMA busy_timeout").get() as { timeout: number };
      expect(row.timeout).toBe(HASH_STORE_BUSY_TIMEOUT);
      expect(row.timeout).toBe(1000);
      expect(row.timeout).toBeGreaterThan(0);
    });
  });

  it("spends a bounded, explicitly stated budget on a lock no attempt can outwait", async () => {
    await withTempHome(async () => {
      await withLockedStore(async (rival) => {
        let draws = 0;
        const frozen = 0;
        const budget: BusyBudget = {
          timeoutMs: 25,
          maxAttempts: 4,
          backoffBaseMs: 10,
          backoffCapMs: 20,
          backoffJitterMs: 0,
          now: () => frozen,
          random: () => {
            draws++;
            return 0;
          },
        };
        expect(busyBudgetMs(budget)).toBe(150);
        let error: unknown;
        try {
          await loadHashStore(undefined, budget);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/busy|locked/i);
        expect((error as { errcode?: number }).errcode).toBe(5);
        expect(draws + 1).toBe(budget.maxAttempts);
        expect(rival.isOpen).toBe(true);
      });
    });
  });

  it("ends the episode at the deadline when the clock says the budget is spent", async () => {
    await withTempHome(async () => {
      await withLockedStore(async (rival) => {
        let draws = 0;
        const jump = 500;
        const readings = [0, 0, jump];
        const budget: BusyBudget = {
          timeoutMs: 25,
          maxAttempts: 4,
          backoffBaseMs: 50,
          backoffCapMs: 200,
          backoffJitterMs: 0,
          now: () => readings.shift() ?? jump,
          random: () => {
            draws++;
            return 0;
          },
        };
        expect(busyBudgetMs(budget)).toBe(450);
        let error: unknown;
        try {
          await loadHashStore(undefined, budget);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/busy|locked/i);
        expect((error as { errcode?: number }).errcode).toBe(5);
        expect(draws + 1).toBe(2);
        expect(draws).toBe(1);
        expect(rival.isOpen).toBe(true);
      });
    });
  });

  it("builds the deadline from the full model, backoff sum included", async () => {
    await withTempHome(async () => {
      await withLockedStore(async (rival) => {
        let draws = 0;
        const timeoutMs = 25;
        const maxAttempts = 4;
        const jump = 300;
        const readings = [0, 0, jump];
        const budget: BusyBudget = {
          timeoutMs,
          maxAttempts,
          backoffBaseMs: 50,
          backoffCapMs: 200,
          backoffJitterMs: 0,
          now: () => readings.shift() ?? jump,
          random: () => {
            draws++;
            return 0;
          },
        };
        const model = busyBudgetMs(budget);
        expect(model).toBe(450);
        expect(timeoutMs * maxAttempts).toBe(100);
        expect(jump).toBeGreaterThan(timeoutMs * maxAttempts);
        expect(jump).toBeLessThan(model);
        let error: unknown;
        try {
          await loadHashStore(undefined, budget);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/busy|locked/i);
        expect((error as { errcode?: number }).errcode).toBe(5);
        expect(draws + 1).toBe(maxAttempts);
        expect(rival.isOpen).toBe(true);
      });
    });
  });

  it("spends the production budget on a held lock, in at most maxAttempts attempts", async () => {
    await withTempHome(async () => {
      await withLockedStore(async (rival) => {
        let draws = 0;
        const random = vi.spyOn(Math, "random").mockImplementation(() => {
          draws++;
          return 0.5;
        });
        const started = Date.now();
        let error: unknown;
        try {
          await loadHashStore();
        } catch (caught) {
          error = caught;
        }
        const elapsed = Date.now() - started;
        random.mockRestore();
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/busy|locked/i);
        expect((error as { errcode?: number }).errcode).toBe(5);
        expect(draws + 1).toBeLessThanOrEqual(resolveBusyBudget().maxAttempts);
        expect(elapsed).toBeLessThan(10_000);
        expect(rival.isOpen).toBe(true);
      });
    });
  }, 30_000);

  it("recovers through the retry loop when a rival releases past the internal wait", async () => {
    await withTempHome(async () => {
      await withLockedStore(async (rival) => {
        let draws = 0;
        const budget: BusyBudget = {
          timeoutMs: 25,
          maxAttempts: 40,
          backoffBaseMs: 10,
          backoffCapMs: 40,
          backoffJitterMs: 0,
          random: () => {
            draws++;
            rival.exec("COMMIT");
            return 0;
          },
        };
        const store = await loadHashStore(undefined, budget);
        expect(store).toBeDefined();
        expect(openDatabaseAtPath(hashStorePath())).toBeDefined();
        expect(draws).toBe(1);
      });
    });
  });
});

describe("busyBackoffMs", () => {
  const schedule: BusyBudget = {
    backoffBaseMs: 50,
    backoffCapMs: 400,
    backoffJitterMs: 50,
  };
  const draw = (value: number): BusyBudget => ({ ...schedule, random: () => value });

  it("grows exponentially from the base up to the hard cap", () => {
    const waits = [0, 1, 2, 3, 4, 5].map((attempt) => busyBackoffMs(attempt, draw(0)));
    expect(waits).toEqual([50, 100, 200, 400, 400, 400]);
  });

  it("keeps every draw inside [BASE, CAP + JITTER)", () => {
    expect(busyBackoffMs(3, draw(0))).toBe(400);
    expect(busyBackoffMs(3, draw(1))).toBe(450);
    for (let attempt = 0; attempt < 6; attempt++) {
      const wait = busyBackoffMs(attempt, draw(0.999));
      expect(wait).toBeGreaterThanOrEqual(50);
      expect(wait).toBeLessThanOrEqual(450);
    }
  });

  it("differs between consecutive attempts for one fixed draw, so lockstep writers spread", () => {
    const waits = [0, 1, 2, 3, 4].map((attempt) => busyBackoffMs(attempt, draw(0.5)));
    expect(waits).toEqual([75, 125, 225, 425, 425]);
    for (let i = 1; i < waits.length; i++) expect(waits[i]).toBeGreaterThanOrEqual(waits[i - 1]);
    expect(new Set(waits.slice(0, 4)).size).toBe(4);
  });

  it("keeps the production budget inside the harness ceilings", () => {
    expect(busyBudgetMs()).toBe(4300);
    expect(busyBudgetMs() * 3).toBeLessThan(20_000);
  });

  it("fills the unspecified budget fields from the production constants", () => {
    expect(busyBudgetMs({ timeoutMs: 25, maxAttempts: 4 })).toBe(400);
    expect(resolveBusyBudget().now).toBe(Date.now);
  });

  it("reads the jitter from ONE channel: the budget's `random`, else Math.random", () => {
    const injected = vi.fn(() => 1);
    const mathRandom = vi.spyOn(Math, "random").mockReturnValue(0.5);
    expect(busyBackoffMs(0, { ...schedule, random: injected })).toBe(100);
    expect(injected).toHaveBeenCalledTimes(1);
    expect(mathRandom).not.toHaveBeenCalled();
    expect(busyBackoffMs(0, schedule)).toBe(75);
    expect(mathRandom).toHaveBeenCalledTimes(1);
    mathRandom.mockRestore();
  });
});

describe("withBusyRetry fast path", () => {
  const busyError = (): Error => Object.assign(new Error("database is locked"), { errcode: 5 });

  it("runs fn once on the contention-free default path without drawing jitter or re-reading the clock", () => {
    const mathRandom = vi.spyOn(Math, "random");
    const dateNow = vi.spyOn(Date, "now");
    let calls = 0;
    try {
      const result = withBusyRetry(() => {
        calls++;
        return "ok";
      });
      expect(result).toBe("ok");
      expect(calls).toBe(1);
      expect(mathRandom).not.toHaveBeenCalled();
      expect(dateNow).toHaveBeenCalledTimes(1);
    } finally {
      mathRandom.mockRestore();
      dateNow.mockRestore();
    }
  });

  it("retries busy failures on the default path, then returns the value", () => {
    let calls = 0;
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      const result = withBusyRetry(() => {
        calls++;
        if (calls < 3) throw busyError();
        return "recovered";
      });
      expect(result).toBe("recovered");
      expect(calls).toBe(3);
    } finally {
      random.mockRestore();
    }
  });

  it("rethrows a non-busy failure immediately and unchanged on both paths", () => {
    const failure = new Error("boom");
    let defaultCalls = 0;
    let overrideCalls = 0;
    let defaultCaught: unknown;
    let overrideCaught: unknown;
    try {
      withBusyRetry(() => {
        defaultCalls++;
        throw failure;
      });
    } catch (error) {
      defaultCaught = error;
    }
    try {
      withBusyRetry(
        () => {
          overrideCalls++;
          throw failure;
        },
        { maxAttempts: 4, backoffBaseMs: 1, backoffCapMs: 1, backoffJitterMs: 0 },
      );
    } catch (error) {
      overrideCaught = error;
    }
    expect(defaultCaught).toBe(failure);
    expect(overrideCaught).toBe(failure);
    expect(defaultCalls).toBe(1);
    expect(overrideCalls).toBe(1);
  });

  it("keeps the override path deterministic: frozen clock ends at maxAttempts, original error kept", () => {
    const failure = busyError();
    let calls = 0;
    let caught: unknown;
    try {
      withBusyRetry(
        () => {
          calls++;
          throw failure;
        },
        {
          timeoutMs: 25,
          maxAttempts: 3,
          backoffBaseMs: 1,
          backoffCapMs: 1,
          backoffJitterMs: 0,
          random: () => 0,
          now: () => 0,
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(calls).toBe(3);
    expect(caught).toBe(failure);
  });

  it("keeps the override deadline deterministic: a jumped clock ends the episode between attempts", () => {
    const readings = [0, 0, 1_000];
    let calls = 0;
    expect(() =>
      withBusyRetry(
        () => {
          calls++;
          throw busyError();
        },
        {
          timeoutMs: 25,
          maxAttempts: 4,
          backoffBaseMs: 10,
          backoffCapMs: 20,
          backoffJitterMs: 0,
          random: () => 0,
          now: () => readings.shift() ?? 1_000,
        },
      ),
    ).toThrow(/locked/);
    expect(calls).toBe(2);
  });
});
