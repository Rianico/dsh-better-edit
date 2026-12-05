import { Context } from "@deepseek-ai/cordis";
import { ToolRuntime, defineTool } from "@deepseek-ai/dsh-tools";
import { describe, expect, it } from "vitest";
import { createPresetGate, presetRefusal } from "../../src/preset-guard.js";

type Body = () => Promise<unknown>;

function definition(name: string, body: Body) {
  return {
    name,
    execute: (_args: never, _exec: never) => body(),
  };
}

async function settled(promise: Promise<unknown>): Promise<unknown> {
  return promise.catch((error: Error) => error);
}

describe("preset tool gate", () => {
  it("rejects a pending claim with the retry text and never runs the body", async () => {
    let ran = 0;
    const gate = createPresetGate();
    const def = gate.guard(
      definition("edit", async () => {
        ran += 1;
        return "ran";
      }),
    );

    expect(gate.claimFor("edit")).toBe("pending");
    const error = (await settled(def.execute(undefined as never, undefined as never))) as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe(presetRefusal("edit", "pending").message);
    expect(error.message).toMatch(/awaiting its preset policy check/);
    expect(ran).toBe(0);
  });

  it("passes through to the original body once claimed", async () => {
    const gate = createPresetGate();
    const def = gate.guard(definition("edit", async () => "ran"));
    gate.allow("edit");

    expect(gate.claimFor("edit")).toBe("claimed");
    await expect(def.execute(undefined as never, undefined as never)).resolves.toBe("ran");
  });

  it("rejects a declined claim with the terminal text and never runs the body", async () => {
    let ran = 0;
    const gate = createPresetGate();
    const def = gate.guard(
      definition("edit", async () => {
        ran += 1;
        return "ran";
      }),
    );
    gate.deny("edit");

    const error = (await settled(def.execute(undefined as never, undefined as never))) as Error;
    expect(error.message).toMatch(/does not include edit/);
    expect(error.message).toMatch(/for this session/);
    expect(error.message).not.toMatch(/retry/i);
    expect(ran).toBe(0);
  });

  it("keeps object identity so self-heal compares the registered definition", () => {
    const gate = createPresetGate();
    const def = definition("edit", async () => "ran");
    expect(gate.guard(def)).toBe(def);
  });

  it("the latest decision wins — deny after allow closes the gate", async () => {
    const gate = createPresetGate();
    const def = gate.guard(definition("edit", async () => "ran"));
    gate.allow("edit");
    gate.deny("edit");

    const error = (await settled(def.execute(undefined as never, undefined as never))) as Error;
    expect(error.message).toMatch(/does not include edit/);
  });

  describe("preset tool gate (host dispatch)", () => {
    it("materializes a refused execute as a structured tool error, never UNKNOWN_TOOL", async () => {
      const ctx = new Context();
      (ctx as unknown as { systemPrompt: unknown }).systemPrompt = {
        tools: () => () => {},
        section: () => () => {},
        getSectionOrder: () => 0,
      };
      const tools = new ToolRuntime(ctx);
      const gate = createPresetGate();
      const def = gate.guard(
        defineTool({
          name: "edit",
          description: "probe",
          parameters: {},
          output: { schema: { type: "object", additionalProperties: true }, render: () => [] },
          async execute() {
            return { ran: true };
          },
        }),
      );
      tools.register(def);

      const pending = await tools.execute(call("pending"));
      expect(pending.isError).toBe(true);
      expect(JSON.stringify(pending.content)).toContain("awaiting its preset policy check");
      expect(pending.error?.info?.code).not.toBe("UNKNOWN_TOOL");

      gate.allow("edit");
      const allowed = await tools.execute(call("allowed"));
      expect(allowed.isError).toBe(false);
    });
  });

  function call(callId: string) {
    return {
      callId: callId as never,
      name: "edit",
      arguments: {},
      agent: undefined,
      signal: new AbortController().signal,
    };
  }
});
