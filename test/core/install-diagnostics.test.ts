import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearInstallDiagnosticsForTests,
  formatInstallDiagnostic,
  installDiagnosticFor,
  installDiagnostics,
  recordInstallDiagnostic,
  type InstallDiagnostic,
} from "../../src/install-diagnostics.js";
import { captureConsoleWarnings, type ConsoleWarnings } from "../support/console-warnings.js";

function recordFor(agent: string): InstallDiagnostic {
  return {
    agent,
    preset: null,
    boundKey: false,
    policy: "shadow",
    probe: null,
    tools: ["read"],
    fallback: null,
    read: true,
  };
}

let consoleWarnings: ConsoleWarnings;

beforeEach(() => {
  clearInstallDiagnosticsForTests();
  consoleWarnings = captureConsoleWarnings();
});

afterEach(() => {
  consoleWarnings.restore();
  vi.unstubAllGlobals();
});

describe("install record announcement (#341)", () => {
  it("emits one visible line while retaining the record as the contract", () => {
    const record = recordFor("agent-1");

    recordInstallDiagnostic(record);

    expect(consoleWarnings.messages).toEqual([formatInstallDiagnostic(record)]);
    expect(installDiagnosticFor("agent-1")).toEqual(record);
  });

  it("emits one line per agent and retains both records", () => {
    const first = recordFor("agent-1");
    const second = recordFor("agent-2");

    recordInstallDiagnostic(first);
    recordInstallDiagnostic(second);

    expect(consoleWarnings.messages).toHaveLength(2);
    expect(installDiagnostics()).toEqual([first, second]);
  });

  it("does not throw when console.warn throws and still retains the record", () => {
    consoleWarnings.restore();
    const throwing = vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("stderr is closed");
    });
    const record = recordFor("agent-1");

    expect(() => recordInstallDiagnostic(record)).not.toThrow();
    expect(installDiagnosticFor("agent-1")).toEqual(record);

    throwing.mockRestore();
  });

  it("does not throw when console.warn is absent and still retains the record", () => {
    vi.stubGlobal("console", {});
    const record = recordFor("agent-1");

    expect(() => recordInstallDiagnostic(record)).not.toThrow();
    expect(installDiagnosticFor("agent-1")).toEqual(record);
  });

  it("keeps the prefix and the JSON shape byte-identical", () => {
    const record = recordFor("agent-1");

    const line = formatInstallDiagnostic(record);

    expect(line.startsWith("dsh-better-edit: tool set ")).toBe(true);
    expect(JSON.parse(line.slice("dsh-better-edit: tool set ".length))).toEqual(record);
  });
});
