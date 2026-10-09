import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import path from "node:path";
import {
  createBashTool,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { conservativeShellAnalysis } from "../shell-analysis/analyze.ts";
import { canUseColorPty } from "../shell-analysis/policy.ts";
import {
  cachedShellAnalysis,
  requestShellAnalysis,
  shellAnalysisEnvironmentsMatch,
} from "../shell-analysis/service.ts";
import type { ShellAnalysis } from "../shell-analysis/types.ts";
import {
  beginBashCoalescingAssistantMessage,
  clearBashCoalescingState,
  endBashCoalescingRun,
  rememberBashAnsiOutput,
  rememberToolExecutionEnd,
  rememberToolExecutionStart,
  markBashPatchOperations,
  renderBashCall,
  renderBashResult,
  restoreBashCoalescingGroupsFromMessages,
  startBashCoalescingRun,
  syncBashCoalescingAssistantMessage,
  withRecordedBashDuration,
} from "./bash-render.ts";
import { captureWriteSnapshot } from "./payloads.ts";
import {
  renderEditCall,
  renderEditResult,
  renderReadCall,
  renderReadResult,
  renderWriteCall,
  renderWriteResult,
} from "./render.ts";
import {
  bashModelContextText,
  withInferredSuccessfulBashExitCode,
} from "./bash-model-output.ts";
import { hasAnsiEscapes } from "./shell-ansi.ts";
import { DEFAULT_BASH_TIMEOUT_SECONDS } from "./bash-timeout.ts";
import {
  cleanShellFullOutputFile,
  contextShellText,
} from "./shell-full-output.ts";
import { isRecord, type ShellContextLike, type ThemeLike, type ToolResultLike } from "./util.ts";
import { registerPatchBridge } from "../patch-bridge/extension.ts";
import { createEditToolDefinition } from "../edit-tool.ts";
import { hasPatchChildren } from "../patch-bridge/records.ts";

type RenderOptions = { expanded: boolean; isPartial: boolean };
const DEFAULT_BASH = "/bin/bash";
const preparedBashExecution = new AsyncLocalStorage<PreparedBashExecution>();

export function registerRichToolRenderers(pi: ExtensionAPI): void {
  registerDelegatingBuiltInToolOverrides(pi);
  registerWriteSnapshotCapture(pi);
  registerBashAnsiSanitizer(pi);
  registerBashCoalescing(pi);
}

function registerDelegatingBuiltInToolOverrides(pi: ExtensionAPI): void {
  const cwd = process.cwd();
  const patchBridge = registerPatchBridge(pi);

  // Preserve Pi's preparation/execution metadata. The optional local patch
  // bridge wraps this existing shell backend, including PTY and timeout policy.

  const bash = createBashTool(cwd, {
    spawnHook(context: BashSpawnContextLike): BashSpawnContextLike {
      const useColorPty = shouldUseColorPty(context);
      return {
        ...context,
        command: useColorPty ? colorPtyCommand(context.command) : bashShellCommand(context.command),
        env: patchBridge.environment(useColorPty ? colorShellEnv(context.env) : plainShellEnv(context.env)),
      };
    },
  }) as DelegatingToolDefinition;
  const executeBash = bash.execute;
  pi.registerTool({
    ...bash,
    promptSnippet: "Run shell commands.",
    description:
      `${bash.description} Commands time out after ${DEFAULT_BASH_TIMEOUT_SECONDS} seconds when timeout is omitted.`,
    parameters: bashParametersWithDefaultTimeout(bash.parameters),
    async execute(toolCallId: unknown, params: unknown, ...rest: unknown[]) {
      const prepared = await prepareBashExecution(
        params,
        contextCwd(rest[2]) ?? cwd,
        asAbortSignal(rest[0]),
      );
      return patchBridge.run(
        toolCallId as string, withDefaultBashTimeout(params), asAbortSignal(rest[0]),
        rest[1] as Parameters<typeof patchBridge.run>[3],
        rest[2] as Parameters<typeof patchBridge.run>[4],
        async (signal, update) => preparedBashExecution.run(prepared, () =>
          executeBash.call(bash, toolCallId, withDefaultBashTimeout(params), signal, update, ...rest.slice(2)),
        ),
      );
    },
    renderShell: "self",
    renderCall(args: unknown, theme: ThemeLike, context?: ShellContextLike) {
      return renderBashCall(args, theme, context);
    },
    renderResult(result: ToolResultLike, options: RenderOptions, theme: ThemeLike, context?: ShellContextLike) {
      return renderBashResult(result, options, theme, context);
    },
  });

  const read = createReadToolDefinition(cwd) as DelegatingToolDefinition;
  pi.registerTool({
    ...read,
    renderShell: "self",
    renderCall(args: unknown, theme: ThemeLike, context?: ShellContextLike) {
      return renderReadCall(args, theme, context);
    },
    renderResult(result: ToolResultLike, options: RenderOptions, theme: ThemeLike, context?: ShellContextLike) {
      return renderReadResult(result, options, theme, context);
    },
  });

  const write = createWriteToolDefinition(cwd) as DelegatingToolDefinition;
  pi.registerTool({
    ...write,
    renderShell: "self",
    renderCall(args: unknown, theme: ThemeLike, context?: ShellContextLike) {
      return renderWriteCall(args, theme, context);
    },
    renderResult(result: ToolResultLike, options: RenderOptions, theme: ThemeLike, context?: ShellContextLike) {
      return renderWriteResult(result, options, theme, context);
    },
  });

  // Owned implementation (replaceAll, expectedCount, located failures); same details shape as Pi's.
  const edit = createEditToolDefinition(cwd);
  pi.registerTool({
    ...edit,
    renderShell: "self",
    renderCall(args: unknown, theme: ThemeLike, context?: ShellContextLike) {
      return renderEditCall(args, theme, context);
    },
    renderResult(result: ToolResultLike, options: RenderOptions, theme: ThemeLike, context?: ShellContextLike) {
      return renderEditResult(result, options, theme, context);
    },
  });
}

function registerWriteSnapshotCapture(pi: ExtensionAPI): void {
  pi.on?.("tool_call", async (event: unknown, ctx: { cwd?: string } = {}) => {
    if (!isToolCallEvent(event, "write")) return;
    if (!isWriteParams(event.input)) return;

    await captureWriteSnapshot({
      toolCallId: event.toolCallId,
      cwd: ctx.cwd,
      path: event.input.path,
      nextContent: event.input.content,
    });
  });
}

function registerBashAnsiSanitizer(pi: ExtensionAPI): void {
  pi.on?.("tool_result", async (event: unknown) => {
    if (!isToolResultEvent(event, "bash")) return;

    const details = withRecordedBashDuration(
      event.toolCallId,
      withInferredSuccessfulBashExitCode(event.details, event.isError),
    );
    const rawText = firstTextContent(event.content);
    if (rawText === undefined) {
      rememberBashAnsiOutput(event.toolCallId, undefined);
      await cleanShellFullOutputFile(details);
      const modelText = bashModelContextText("", details);
      if (modelText.length === 0) {
        return details === event.details ? undefined : { details };
      }
      return {
        content: replaceFirstTextContent(event.content, modelText),
        details,
      };
    }

    if (hasAnsiEscapes(rawText)) rememberBashAnsiOutput(event.toolCallId, rawText);
    else rememberBashAnsiOutput(event.toolCallId, undefined);

    await cleanShellFullOutputFile(details);

    const cleanedText = bashModelContextText(contextShellText(rawText), details);
    if (cleanedText === rawText && details === event.details) return;

    return {
      content: replaceFirstTextContent(event.content, cleanedText),
      details,
    };
  });
}

function registerBashCoalescing(pi: ExtensionAPI): void {
  const restore = (_event: unknown, ctx: unknown) => {
    clearBashCoalescingState();
    return restoreBashCoalescingGroupsFromMessages(
      sessionMessages(ctx),
      contextCwd(ctx),
    );
  };
  for (const event of ["session_start", "session_tree", "session_compact"] as const) pi.on?.(event, restore);

  pi.on?.("agent_start", () => {
    startBashCoalescingRun();
  });

  pi.on?.("agent_end", () => {
    endBashCoalescingRun();
  });

  pi.on?.("message_start", (event: unknown) => {
    if (isAssistantMessageEvent(event)) beginBashCoalescingAssistantMessage();
  });

  pi.on?.("message_update", (event: unknown, ctx: unknown) => {
    if (isAssistantMessageEvent(event)) {
      return syncBashCoalescingAssistantMessage(
        event.message,
        false,
        contextCwd(ctx),
      );
    }
  });

  pi.on?.("message_end", (event: unknown, ctx: unknown) => {
    if (isAssistantMessageEvent(event)) {
      return syncBashCoalescingAssistantMessage(
        event.message,
        true,
        contextCwd(ctx),
      );
    }
  });

  pi.on?.("tool_execution_start", (event: unknown, ctx: unknown) => {
    if (!isToolExecutionStartEvent(event)) return;
    return rememberToolExecutionStart(
      event.toolName,
      event.toolCallId,
      event.args,
      contextCwd(ctx),
    );
  });

  pi.on?.("tool_execution_end", (event: unknown) => {
    if (!isToolExecutionEndEvent(event)) return;
    rememberToolExecutionEnd(event.toolName, event.toolCallId, event.isError === true);
  });
  pi.on?.("tool_execution_update", (event: unknown) => {
    if (!isRecord(event) || event.toolName !== "bash" || typeof event.toolCallId !== "string" ||
      !isRecord(event.partialResult)) return;
    if (hasPatchChildren(event.partialResult.details)) markBashPatchOperations(event.toolCallId);
  });
}

function sessionMessages(ctx: unknown): unknown[] {
  if (!isRecord(ctx)) return [];
  const manager = ctx.sessionManager;
  if (!isRecord(manager)) return [];

  const buildSessionContext = manager.buildSessionContext;
  if (typeof buildSessionContext === "function") {
    const sessionContext = buildSessionContext.call(manager);
    if (isRecord(sessionContext) && Array.isArray(sessionContext.messages)) return sessionContext.messages;
  }

  const getBranch = manager.getBranch;
  if (typeof getBranch !== "function") return [];
  const branch = getBranch.call(manager);
  if (!Array.isArray(branch)) return [];
  return branch.flatMap((entry) => (isRecord(entry) && entry.type === "message" && "message" in entry ? [entry.message] : []));
}

function contextCwd(ctx: unknown): string | undefined {
  return isRecord(ctx) && typeof ctx.cwd === "string" ? ctx.cwd : undefined;
}

type ToolRendererRegistration = {
  renderShell?: "default" | "self";
  renderCall?: (args: unknown, theme: ThemeLike, context?: ShellContextLike) => unknown;
  renderResult?: (
    result: ToolResultLike,
    options: RenderOptions,
    theme: ThemeLike,
    context?: ShellContextLike,
  ) => unknown;
};

type DelegatingToolDefinition = {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute: (...args: unknown[]) => unknown;
  renderShell?: "default" | "self";
  renderCall?: ToolRendererRegistration["renderCall"];
  renderResult?: ToolRendererRegistration["renderResult"];
  [key: string]: unknown;
};

type BashSpawnContextLike = {
  command: string;
  cwd: string;
  env: Record<string, string | undefined>;
};

type PreparedBashExecution = {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  analysis: ShellAnalysis;
};

function withDefaultBashTimeout(params: unknown): unknown {
  if (!isRecord(params) || params.timeout !== undefined) return params;
  return { ...params, timeout: DEFAULT_BASH_TIMEOUT_SECONDS };
}

function bashParametersWithDefaultTimeout(parameters: unknown): unknown {
  if (!isRecord(parameters) || !isRecord(parameters.properties)) return parameters;
  const timeout = parameters.properties.timeout;
  if (!isRecord(timeout)) return parameters;

  return {
    ...parameters,
    properties: {
      ...parameters.properties,
      timeout: {
        ...timeout,
        description:
          `Timeout in seconds (optional, defaults to ${DEFAULT_BASH_TIMEOUT_SECONDS})`,
      },
    },
  };
}

function colorPtyCommand(command: string): string {
  const forcedBashCommand = bashShellCommand(command);
  if (process.env.PI_RICH_TOOLS_DISABLE_COLOR_PTY === "1") return forcedBashCommand;
  if (!existsSync("/usr/bin/script")) return forcedBashCommand;
  return `/usr/bin/script -qefc ${shellSingleQuote(forcedBashCommand)} /dev/null`;
}

function shouldUseColorPty(context: BashSpawnContextLike): boolean {
  const mode = process.env.PI_RICH_TOOLS_COLOR_PTY;
  if (process.env.PI_RICH_TOOLS_DISABLE_COLOR_PTY === "1" || mode === "never") return false;
  if (mode === "always") return existsSync("/usr/bin/script");
  if (!existsSync("/usr/bin/script")) return false;

  const prepared = preparedBashExecution.getStore();
  const analysis = prepared &&
      prepared.command === context.command &&
      prepared.cwd === path.resolve(context.cwd) &&
      shellAnalysisEnvironmentsMatch(context.command, prepared.env, context.env)
    ? prepared.analysis
    : cachedShellAnalysis(context.command, {
      cwd: context.cwd,
      env: context.env,
    });
  if (!analysis) return false;
  return canUseColorPty(analysis);
}

async function prepareBashExecution(
  params: unknown,
  cwd: string,
  signal?: AbortSignal,
): Promise<PreparedBashExecution> {
  const command = isRecord(params) && typeof params.command === "string"
    ? params.command
    : "";
  const resolvedCwd = path.resolve(cwd);
  const env = { ...process.env };
  const analysis = await requestShellAnalysisUntilAbort(
    command,
    { cwd: resolvedCwd, env },
    signal,
  );
  return { command, cwd: resolvedCwd, env, analysis };
}

function requestShellAnalysisUntilAbort(
  command: string,
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
  },
  signal: AbortSignal | undefined,
): Promise<ShellAnalysis> {
  if (signal?.aborted) {
    return Promise.resolve(conservativeShellAnalysis(command));
  }

  const request = requestShellAnalysis(command, options);
  if (!signal) return request;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (analysis: ShellAnalysis) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(analysis);
    };
    const onAbort = () => finish(conservativeShellAnalysis(command));

    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();

    // Analysis requests may be shared by renderers or another execution. Let
    // the worker finish and populate its cache even when this caller aborts.
    void request.then(
      finish,
      () => finish(conservativeShellAnalysis(command)),
    );
  });
}

function asAbortSignal(value: unknown): AbortSignal | undefined {
  if (
    !isRecord(value) ||
    typeof value.aborted !== "boolean" ||
    typeof value.addEventListener !== "function" ||
    typeof value.removeEventListener !== "function"
  ) {
    return undefined;
  }
  return value as unknown as AbortSignal;
}

function colorShellEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return {
    ...env,
    SHELL: DEFAULT_BASH,
    TERM: env.TERM && env.TERM !== "dumb" ? env.TERM : "xterm-256color",
    PAGER: "cat",
    GIT_PAGER: "cat",
    DELTA_PAGER: "cat",
    BAT_PAGER: "cat",
    GH_PAGER: "cat",
    SYSTEMD_PAGER: "cat",
    MANPAGER: "cat",
    LESS: "-FRX",
    COLORTERM: env.COLORTERM ?? "truecolor",
    FORCE_COLOR: env.FORCE_COLOR ?? "3",
    CLICOLOR_FORCE: env.CLICOLOR_FORCE ?? "1",
    npm_config_color: env.npm_config_color ?? "always",
    PY_COLORS: env.PY_COLORS ?? "1",
    NO_COLOR: undefined,
  };
}

function plainShellEnv(env: Record<string, string | undefined>): Record<string, string | undefined> {
  return {
    ...env,
    SHELL: DEFAULT_BASH,
    TERM: "dumb",
    PAGER: "cat",
    GIT_PAGER: "cat",
    DELTA_PAGER: "cat",
    BAT_PAGER: "cat",
    GH_PAGER: "cat",
    SYSTEMD_PAGER: "cat",
    MANPAGER: "cat",
    LESS: "-FRX",
    CI: env.CI ?? "1",
    NO_COLOR: env.NO_COLOR ?? "1",
    FORCE_COLOR: "0",
    CLICOLOR_FORCE: "0",
    npm_config_color: "false",
    PY_COLORS: "0",
  };
}

function bashShellCommand(command: string): string {
  return `${DEFAULT_BASH} -c ${shellSingleQuote(command)}`;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function firstTextContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") return item.text;
  }
  return undefined;
}

function replaceFirstTextContent(content: unknown, text: string): unknown {
  if (!Array.isArray(content)) return [{ type: "text", text }];
  let replaced = false;
  const next = content.map((item) => {
    if (!replaced && isRecord(item) && item.type === "text" && typeof item.text === "string") {
      replaced = true;
      return { ...item, text };
    }
    return item;
  });
  return replaced ? next : [{ type: "text", text }, ...next];
}

function isWriteParams(value: unknown): value is { path: string; content: string } {
  return isRecord(value) && typeof value.path === "string" && typeof value.content === "string";
}

function isToolCallEvent(
  value: unknown,
  toolName: string,
): value is { toolName: string; toolCallId: string; input: unknown } {
  return (
    isRecord(value) &&
    value.toolName === toolName &&
    typeof value.toolCallId === "string" &&
    "input" in value
  );
}

function isToolResultEvent(
  value: unknown,
  toolName: string,
): value is { toolName: string; toolCallId: string; content: unknown; details?: unknown; isError?: boolean } {
  return (
    isRecord(value) &&
    value.toolName === toolName &&
    typeof value.toolCallId === "string" &&
    "content" in value
  );
}

function isAssistantMessageEvent(value: unknown): value is { message: unknown } {
  if (!isRecord(value)) return false;
  const message = value.message;
  return isRecord(message) && message.role === "assistant";
}

function isToolExecutionStartEvent(
  value: unknown,
): value is { toolName: string; toolCallId: string; args: unknown } {
  return (
    isRecord(value) &&
    typeof value.toolName === "string" &&
    typeof value.toolCallId === "string" &&
    "args" in value
  );
}

function isToolExecutionEndEvent(
  value: unknown,
): value is { toolName: string; toolCallId: string; isError?: boolean } {
  return (
    isRecord(value) &&
    typeof value.toolName === "string" &&
    typeof value.toolCallId === "string"
  );
}
