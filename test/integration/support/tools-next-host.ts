/**
 * Shared host fixtures for the real 0.2.2 (`dsh-tools-next`) integration pins.
 *
 * The 0.2.2 tools package is imported through a variable specifier so its
 * `Context.tools` augmentation never joins this project's 0.2.1-typed program.
 * These fixtures cover `ToolsService.resolve` identity re-validation, real
 * dispatch, and (for the self-heal pin) a scoped layer the watcher can read.
 * @module test/integration/support/tools-next-host
 */
import { Context } from "@deepseek-ai/cordis";

const TOOLS_NEXT = "@deepseek-ai/dsh-tools-next";
const PIPELINE_NEXT = "@deepseek-ai/dsh-tools-next/pipeline";

export interface ResolvedSet {
  dispose(): void;
}

export interface ToolOutcome {
  result: {
    isError: boolean;
    error?: { info?: { code?: string } };
    content?: Array<{ text?: string }>;
  };
}

export interface ToolsServiceLike {
  setExecutor(executor: unknown): void;
  restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void;
  register(definition: unknown): () => void;
  resolve(context: unknown): Promise<ResolvedSet>;
  schemas(scope: unknown, set?: ResolvedSet): Array<{ name: string }>;
  execute(input: unknown): Promise<{ results: ToolOutcome[] }>;
  get(name: string, scope?: unknown, set?: ResolvedSet): unknown;
  executable(name: string, scope?: unknown, set?: ResolvedSet): unknown;
  definitions(scope?: unknown, set?: ResolvedSet): readonly unknown[];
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

export const toolsNext = (await import(TOOLS_NEXT)) as ToolsNextModule;
export const pipelineNext = (await import(PIPELINE_NEXT)) as PipelineNextModule;

export interface Host {
  root: Context;
  tools: ToolsServiceLike;
  agent: { id: string };
  signal: AbortSignal;
}

export function definition(name: string): unknown {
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

export function createHost(): Host {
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
export function installOnce(host: Host, names: readonly string[]): Array<() => void> {
  return names.map((name) => host.tools.register(definition(name)));
}

export async function resolveStep(host: Host, agent: unknown = host.agent): Promise<ResolvedSet> {
  return host.tools.resolve({
    agent,
    modelSelection: { provider: "probe", model: "probe" },
    signal: host.signal,
  });
}

export async function dispatch(
  host: Host,
  name: string,
  toolSet?: ResolvedSet,
  agent: unknown = host.agent,
  args: unknown = {},
): Promise<ToolOutcome> {
  const result = await host.tools.execute({
    calls: [{ id: `call-${name}`, name, arguments: JSON.stringify(args) }],
    signal: host.signal,
    agent,
    ...(toolSet === undefined ? {} : { toolSet }),
  });
  return result.results[0]!;
}

/** The scoped tool service the 0.2.2 module exposes; the augmentation stays out of this program. */
export function scopedTools(ctx: Context): ToolsServiceLike {
  return (ctx as unknown as { tools: ToolsServiceLike }).tools;
}

/** The probe host the plugin receives: the real registry plus a bound preset id. */
export function probeHost(host: Host): { get(service: string): object | undefined } {
  return {
    get: (service) =>
      service === "tools"
        ? (host.tools as object)
        : service === "agentPresets"
          ? { composedPreset: () => "standard" }
          : undefined,
  };
}
