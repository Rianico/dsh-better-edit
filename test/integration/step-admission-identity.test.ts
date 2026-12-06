import { Context } from "@deepseek-ai/cordis";
import { describe, expect, it } from "vitest";

/**
 * WHY this suite runs the published 0.2.2 registry: the plugin's decide-then-register install
 * reduces to one `register` per admitted name after the probe, and only the real registry
 * proves that a post-resolve removal turns an advertised name into `UNKNOWN_TOOL`.
 *
 * The 0.2.2 tools package is imported through a variable specifier so its `Context.tools`
 * augmentation never joins this project's 0.2.1-typed program. This covers `ToolsService.resolve`
 * identity re-validation and dispatch, not peer-level scope/session identity (its 0.2.2 peers
 * resolve to the 0.2.1 baseline), the plugin's `agent/created` wiring, or HMR ordering.
 */
const TOOLS_NEXT = "@deepseek-ai/dsh-tools-next";
const PIPELINE_NEXT = "@deepseek-ai/dsh-tools-next/pipeline";

interface ResolvedSet {
  dispose(): void;
}

interface ToolOutcome {
  result: {
    isError: boolean;
    error?: { info?: { code?: string } };
  };
}

interface ToolsServiceLike {
  setExecutor(executor: unknown): void;
  register(definition: unknown): () => void;
  resolve(context: unknown): Promise<ResolvedSet>;
  schemas(scope: unknown, set: ResolvedSet): Array<{ name: string }>;
  execute(input: unknown): Promise<{ results: ToolOutcome[] }>;
}

interface ToolsNextModule {
  ToolsService: new (ctx: Context) => ToolsServiceLike;
  defineTool(definition: unknown): unknown;
  projectToolSchema(definition: unknown, detach: boolean): unknown;
}

interface PipelineNextModule {
  ToolExecutionPipeline: new (ctx: Context) => unknown;
  executeToolBatch(input: unknown, pipeline: unknown, max: () => number): unknown;
}

const toolsNext = (await import(TOOLS_NEXT)) as ToolsNextModule;
const pipelineNext = (await import(PIPELINE_NEXT)) as PipelineNextModule;

interface Host {
  root: Context;
  tools: ToolsServiceLike;
  agent: { id: string };
  signal: AbortSignal;
}

function definition(name: string): unknown {
  return toolsNext.defineTool({
    name,
    description: `probe ${name}`,
    parameters: {},
    output: {
      schema: { type: "object", additionalProperties: true },
      render: () => [],
    },
    async execute() {
      return { ok: name };
    },
  });
}

function createHost(): Host {
  const root = new Context();
  (root as unknown as { systemPrompt: unknown }).systemPrompt = {
    tools: () => () => {},
    section: () => () => {},
    getSectionOrder: () => 0,
  };
  const tools = new toolsNext.ToolsService(root);
  const pipeline = new pipelineNext.ToolExecutionPipeline(root);
  tools.setExecutor({
    describe: (definitions: readonly unknown[]) => ({
      schemas: definitions.map((tool) => toolsNext.projectToolSchema(tool, true)),
      knownNames: definitions.map((tool) => (tool as { name: string }).name),
    }),
    execute: (input: unknown) => pipelineNext.executeToolBatch(input, pipeline, () => 8),
  });
  return { root, tools, agent: { id: "agent-1" }, signal: new AbortController().signal };
}

/** The decide-then-register install: one registration per admitted name. */
function installOnce(host: Host, names: readonly string[]): Array<() => void> {
  return names.map((name) => host.tools.register(definition(name)));
}

async function resolveStep(host: Host): Promise<ResolvedSet> {
  return host.tools.resolve({
    agent: host.agent,
    modelSelection: { provider: "probe", model: "probe" },
    signal: host.signal,
  });
}

async function dispatch(host: Host, name: string, toolSet?: ResolvedSet): Promise<ToolOutcome> {
  const result = await host.tools.execute({
    calls: [{ id: `call-${name}`, name, arguments: "{}" }],
    signal: host.signal,
    agent: host.agent,
    ...(toolSet === undefined ? {} : { toolSet }),
  });
  return result.results[0]!;
}

describe("0.2.2 identity-pinned step admission", () => {
  it("admits and dispatches every name the install registered exactly once", async () => {
    for (const names of [["read"], ["read", "edit", "undo_last_edit"]] as const) {
      const host = createHost();
      installOnce(host, names);

      let changes = 0;
      host.root.on("tools/change", () => {
        changes += 1;
      });
      const set = await resolveStep(host);
      changes = 0;

      const advertised = host.tools
        .schemas(host.agent, set)
        .map((schema) => schema.name)
        .sort();
      expect(advertised).toEqual([...names].sort());

      for (const name of advertised) {
        const outcome = await dispatch(host, name, set);
        expect(outcome.result.isError, name).toBe(false);
      }
      expect(changes).toBe(0);
      set.dispose();
    }
  });

  it("rejects the old claim-then-reconcile shape with a real UNKNOWN_TOOL", async () => {
    const host = createHost();
    const claimed = installOnce(host, ["read", "edit", "str_replace_editor", "undo_last_edit"]);
    const claimedByName = new Map(
      ["read", "edit", "str_replace_editor", "undo_last_edit"].map((name, index) => [
        name,
        claimed[index]!,
      ]),
    );

    const set = await resolveStep(host);
    expect(host.tools.schemas(host.agent, set).map((schema) => schema.name)).toContain("edit");

    claimedByName.get("edit")!();
    claimedByName.get("str_replace_editor")!();

    const edit = await dispatch(host, "edit", set);
    expect(edit.result.isError).toBe(true);
    expect(edit.result.error?.info?.code).toBe("UNKNOWN_TOOL");
    set.dispose();
  });

  it("proves the admission pin is identity-based, not name-based", async () => {
    const host = createHost();
    const disposeRead = host.tools.register(definition("read"));
    let disposeEdit = host.tools.register(definition("edit"));

    const set = await resolveStep(host);
    expect(
      host.tools
        .schemas(host.agent, set)
        .map((schema) => schema.name)
        .sort(),
    ).toEqual(["edit", "read"]);

    disposeEdit();
    disposeEdit = host.tools.register(definition("edit"));

    expect(host.tools.schemas(host.agent, set).map((schema) => schema.name)).toEqual(["read"]);
    const churned = await dispatch(host, "edit", set);
    expect(churned.result.error?.info?.code).toBe("UNKNOWN_TOOL");

    const liveView = await dispatch(host, "edit");
    expect(liveView.result.isError).toBe(false);

    disposeRead();
    disposeEdit();
    set.dispose();
  });
});
