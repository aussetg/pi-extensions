import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { conservativeShellAnalysis } from "../shell-analysis/analyze.ts";
import { canUseColorPty } from "../shell-analysis/policy.ts";
import {
  cachedShellAnalysis,
  requestShellAnalysis,
  shellAnalysisEnvironmentsMatch,
} from "../shell-analysis/service.ts";
import type { Shell, ShellAnalysis } from "../shell-analysis/types.ts";
import {
  beginBashCoalescingAssistantMessage,
  clearBashCoalescingState,
  endBashCoalescingRun,
  rememberBashAnsiOutput,
  rememberBashCdOutcome,
  rememberEmptySearch,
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
import {
  bashCommandEnv,
  bashRunnerCommand,
  DEFAULT_BASH,
  FAILED_EDIT_GUIDANCE,
  INSTALLED_SHELLS,
  SHELL_GUIDANCE,
  shellArg,
} from "./bash-command.ts";
import { DEFAULT_BASH_TIMEOUT_SECONDS, explainBashTimeout } from "./bash-timeout.ts";
import {
  cleanShellFullOutputFile,
  contextShellText,
  plainShellText,
} from "./shell-full-output.ts";
import { isRecord, type ShellContextLike, type ThemeLike, type ToolResultLike } from "./util.ts";
import { registerPatchBridge } from "../patch-bridge/extension.ts";
import { registerPinentry } from "../pinentry/extension.ts";
import { createEditToolDefinition } from "../edit-tool.ts";
import { hasPatchChildren } from "../patch-bridge/records.ts";
import { MAX_DECLARED_FILES } from "../declared-files.ts";
import { registerNestedViews } from "../nested-tools.ts";

type RenderOptions = { expanded: boolean; isPartial: boolean };
const preparedBashExecution = new AsyncLocalStorage<PreparedBashExecution & { toolCallId: string }>();

export function registerRichToolRenderers(pi: ExtensionAPI): void {
  registerDelegatingBuiltInToolOverrides(pi);
  registerWriteSnapshotCapture(pi);
  registerBashAnsiSanitizer(pi);
  registerBashCoalescing(pi);
  registerNestedViews(pi);
}

function registerDelegatingBuiltInToolOverrides(pi: ExtensionAPI): void {
  const cwd = process.cwd();
  const patchBridge = registerPatchBridge(pi);
  const pinentry = registerPinentry(pi);

  // Preserve Pi's preparation/execution metadata. The optional local patch
  // bridge wraps this existing shell backend, including PTY and timeout policy.

  const bash = createBashToolDefinition(cwd, {
    spawnHook(context: BashSpawnContextLike): BashSpawnContextLike {
      const shell = preparedBashExecution.getStore()?.shell ?? "bash";
      const useColorPty = shouldUseColorPty(context);
      return {
        ...context,
        command: useColorPty ? colorPtyCommand(shell) : bashRunnerCommand(shell),
        env: {
          ...patchBridge.environment(useColorPty ? colorShellEnv(context.env) : plainShellEnv(context.env)),
          ...pinentry.environment(preparedBashExecution.getStore()?.toolCallId),
          ...bashCommandEnv(context.command, shell),
        },
      };
    },
  });
  pi.registerTool({
    ...bash,
    promptSnippet: "Run shell commands; declare `files` when a command edits files the user should review.",
    description:
      `${bash.description} Commands time out after ${DEFAULT_BASH_TIMEOUT_SECONDS} seconds when timeout is omitted. ` +
      "Start servers and other jobs that must outlive the call with `setsid -f COMMAND > LOG 2>&1`: a timeout kills " +
      "other background jobs, and a job without a redirect loses its output pipe when the call returns. " +
      FAILED_EDIT_GUIDANCE +
      "When Git signs, the user may be asked for a PIN; that wait does not count toward the timeout. If signing fails or is " +
      "cancelled, say so instead of committing unsigned. " +
      "`files` is for changes the user should review: when a command edits project files (ast-grep -U, comby -i, sed -i, " +
      "scripts, generators, cargo fmt), declare them. Leave out throwaway files, logs, caches and build output, and omit " +
      "`files` when nothing else changes. Files in /tmp are usually throwaway; declare them when their diff is worth " +
      "reviewing, such as test code. " +
      "Pi snapshots them, then shows the user the net diff, formats the changed files unless `format` is false, " +
      "and reports their diagnostics, even if the command fails, times out or is aborted. Limits: writes to undeclared " +
      "files are not captured; other programs writing declared files during the call are attributed to it; " +
      `if the declaration matches more than ${MAX_DECLARED_FILES} files, nothing runs; native edits to declared files ` +
      "wait until the command ends; there is no rollback.",
    parameters: bashParameters(bash.parameters),
    outputSchema: bashOutputSchema(bash.outputSchema),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const prepared = await prepareBashExecution(params, contextCwd(ctx) ?? cwd, asAbortSignal(signal));
      // The bridge reads files/format; Pi's own Bash only sees its parameters.
      return patchBridge.run(
        toolCallId, params, asAbortSignal(signal), onUpdate, ctx,
        async (signal, update) => preparedBashExecution.run({ ...prepared, toolCallId }, () =>
          bash.execute(toolCallId, shellParams(params), signal, update, ctx),
        ),
      ).catch((error: unknown) => { throw explainBashTimeout(error); });
    },
    renderShell: "self",
    renderCall(args: unknown, theme: ThemeLike, context?: ShellContextLike) {
      return renderBashCall(args, theme, context);
    },
    renderResult(result: ToolResultLike, options: RenderOptions, theme: ThemeLike, context?: ShellContextLike) {
      return renderBashResult(result, options, theme, context);
    },
  });

  const read = createReadToolDefinition(cwd);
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

  const write = createWriteToolDefinition(cwd);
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

  // Owned implementation over the shared edit engine; details keep Pi's diff/patch shape.
  const edit = createEditToolDefinition(cwd, pi);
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
  pi.on?.("tool_result", async (event): Promise<ToolResultEventResult | undefined> => {
    if (event.toolName !== "bash") return;

    const details = withRecordedBashDuration(
      event.toolCallId,
      withInferredSuccessfulBashExitCode(event.details, event.isError),
    );
    // Replacing content drops structuredContent (what codemode scripts get)
    // unless it is passed on; its output is cleaned like the model text.
    const output = isRecord(event.structuredContent) ? event.structuredContent.output : undefined;
    const cleanOutput = typeof output === "string" ? plainShellText(output) : undefined;
    const structured = !isRecord(event.structuredContent) ? {}
      : { structuredContent: cleanOutput === undefined ? event.structuredContent : { ...event.structuredContent, output: cleanOutput } };
    const rawText = firstTextContent(event.content);
    rememberEmptySearch(event.toolCallId, rawText ?? "", event.details);
    rememberBashCdOutcome(event.toolCallId, rawText ?? "", event.details);
    if (rawText === undefined) {
      rememberBashAnsiOutput(event.toolCallId, undefined);
      await cleanShellFullOutputFile(details);
      const modelText = bashModelContextText("", details);
      if (modelText.length === 0) {
        return details === event.details ? undefined : { details };
      }
      return {
        content: replaceFirstTextContent(event.content, modelText),
        ...structured,
        details,
      };
    }

    if (hasAnsiEscapes(rawText)) rememberBashAnsiOutput(event.toolCallId, rawText);
    else rememberBashAnsiOutput(event.toolCallId, undefined);

    await cleanShellFullOutputFile(details);

    const cleanedText = bashModelContextText(contextShellText(rawText), details);
    if (cleanedText === rawText && details === event.details && cleanOutput === output) return;

    return {
      content: replaceFirstTextContent(event.content, cleanedText),
      ...structured,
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
  pi.on?.("session_start", restore);
  pi.on?.("session_tree", restore);
  pi.on?.("session_compact", restore);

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

type BashSpawnContextLike = {
  command: string;
  cwd: string;
  env: Record<string, string | undefined>;
};

type PreparedBashExecution = {
  shell: Shell;
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  analysis: ShellAnalysis;
};

/** Pi's Bash gets only what it knows: shell, declared files and timeout are handled around it. */
function shellParams<T>(params: T): T {
  if (!isRecord(params)) return params;
  const { files: _files, format: _format, timeout: _timeout, shell: _shell, ...rest } = params;
  return rest as T;
}

/** Nothing to choose when only Bash is installed. */
const SHELL_PARAMETER = INSTALLED_SHELLS.length === 1 ? {} : {
  shell: Type.Unsafe<Shell>({ type: "string", enum: [...INSTALLED_SHELLS], description: SHELL_GUIDANCE }),
};

const DECLARED_FILES_PARAMETERS = {
  files: Type.Array(Type.String(), {
    description: "Files whose changes the user should review, rather than throwaway files or logs: those this command may " +
      "create, change or delete, as paths or globs relative to the working directory " +
      "(globs follow .gitignore like `rg --files -g`, include hidden files, and `!glob` excludes; a directory means its " +
      "non-ignored files; a path that does not exist yet is a file the command may create). Their net changes are " +
      "shown, formatted and diagnosed.",
  }),
  format: Type.Boolean({
    description: "With files: run the project formatter on changed files (default true). " +
      "Set false for generated output or fixtures that must stay byte-exact.",
  }),
};

const DECLARED_FILES_OUTPUT = Type.Object({
  compared: Type.Number({ description: "Declared paths compared, before and after the command" }),
  changed: Type.Array(Type.Object({
    path: Type.String(),
    change: Type.Union([Type.Literal("create"), Type.Literal("update"), Type.Literal("delete")]),
  })),
  complete: Type.Boolean({ description: "False when some declared paths could not be compared (see report)" }),
  formatting: Type.String({ description: "completed, skipped or failed" }),
  diagnostics: Type.String({ description: "completed, skipped, failed or pending" }),
  report: Type.String({ description: "The changes, formatter results and diagnostics, as the model reads them" }),
}, { description: "Only with files: what happened to the declared files" });

/** Pi's Bash output, plus what happened to the declared files. */
function bashOutputSchema<T>(schema: T): T {
  if (!isRecord(schema) || !isRecord(schema.properties)) return schema;
  return { ...schema, properties: { ...schema.properties, declared_files: DECLARED_FILES_OUTPUT } };
}

/**
 * Pi's Bash parameters, with the shell, our default timeout and the declared-files mode.
 * The static type stays Pi's: ours are read from the raw params only. The shell comes
 * first: a streamed command is then drawn in the right syntax from the start.
 */
function bashParameters<T>(parameters: T): T {
  if (!isRecord(parameters) || !isRecord(parameters.properties)) return parameters;
  const timeout = parameters.properties.timeout;
  if (!isRecord(timeout)) return parameters;

  return {
    ...parameters,
    properties: {
      ...SHELL_PARAMETER,
      ...parameters.properties,
      timeout: {
        ...timeout,
        description:
          `Timeout in seconds (optional, defaults to ${DEFAULT_BASH_TIMEOUT_SECONDS})`,
      },
      ...DECLARED_FILES_PARAMETERS,
    },
  };
}

/** Only called when shouldUseColorPty found script(1). */
function colorPtyCommand(shell: Shell): string {
  return `/usr/bin/script -qefc ${shellSingleQuote(bashRunnerCommand(shell))} /dev/null`;
}

function shouldUseColorPty(context: BashSpawnContextLike): boolean {
  const mode = process.env.PI_RICH_TOOLS_COLOR_PTY;
  if (process.env.PI_RICH_TOOLS_DISABLE_COLOR_PTY === "1" || mode === "never") return false;
  if (mode === "always") return existsSync("/usr/bin/script");
  if (!existsSync("/usr/bin/script")) return false;

  const prepared = preparedBashExecution.getStore();
  // On a terminal without a size, nu refuses to draw its tables.
  if (prepared?.shell === "nu") return false;
  const analysis = prepared &&
      prepared.command === context.command &&
      prepared.cwd === path.resolve(context.cwd) &&
      shellAnalysisEnvironmentsMatch(context.command, prepared.env, context.env)
    ? prepared.analysis
    : cachedShellAnalysis(context.command, {
      cwd: context.cwd,
      env: context.env,
      shell: prepared?.shell,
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
  const shell = shellArg(params);
  if (!shell || !INSTALLED_SHELLS.includes(shell)) {
    throw new Error(`Shell not available. Installed: ${INSTALLED_SHELLS.join(", ")}.`);
  }
  const resolvedCwd = path.resolve(cwd);
  const env = { ...process.env };
  const analysis = await requestShellAnalysisUntilAbort(
    command,
    { cwd: resolvedCwd, env, shell },
    signal,
  );
  return { shell, command, cwd: resolvedCwd, env, analysis };
}

function requestShellAnalysisUntilAbort(
  command: string,
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: Shell;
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

function replaceFirstTextContent(content: readonly (TextContent | ImageContent)[], text: string): (TextContent | ImageContent)[] {
  let replaced = false;
  const next = content.map((item) => {
    if (!replaced && item.type === "text") {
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
