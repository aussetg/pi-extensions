import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import path from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PatchBridgeServer, type BridgeInvocation } from "./server.ts";
import { discoverPatchFeedback } from "../patch-feedback.ts";
import { addPromptSection } from "../prompt-section.ts";
import { BIN_ENV, BRIDGE_TOOLS, CAPABILITY_ENV, SOCKET_ENV, TOOL_GATES, boundedText } from "./protocol.ts";
import { BashDeadline, bashTimeoutMessage, effectiveBashTimeoutSeconds, withBashDeadline } from "../rich-tools/bash-timeout.ts";
import {
  buildPatchReceipt, PATCH_RECORD_TYPE, PatchHistory, readPatchRecord,
} from "./records.ts";
import { renderPatchRecords } from "./render.ts";
import type {
  BridgeTool, ChildTool, PatchOperationIdentity, PatchOperationReceipt, PatchOperationRecord, PatchOperationResult,
} from "../patch-operation-contract.ts";
import { declaredFiles, observeDeclaredFiles, type DeclaredFiles } from "../declared-files.ts";
import type { Component } from "@earendil-works/pi-tui";

type Update = AgentToolResult<unknown>;
type OnUpdate = AgentToolUpdateCallback<unknown>;

/** Never propagate a nested Pi session's inherited parent capability. */
export function cleanBridgeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  const inheritedBin = clean[BIN_ENV];
  if (inheritedBin && clean.PATH) clean.PATH = clean.PATH.split(":").filter((entry) => entry !== inheritedBin).join(":");
  delete clean[BIN_ENV];
  delete clean[SOCKET_ENV];
  delete clean[CAPABILITY_ENV];
  return clean;
}

const PROMPTS: Record<BridgeTool, string> = {
  apply_patch: "The local bash tool provides an apply_patch executable for programmatically generated patches. " +
    "Use one patch argument or stdin; it shares native patch execution and configured feedback. ",
  apply_edit: "The local bash tool provides an apply_edit executable for script-computed exact replacements. " +
    "Pass JSON as one argument or on stdin: " +
    '[{"path":"src/a.rs","edits":[{"oldText":"…","newText":"…","replaceAll":true,"expectedCount":3}]}]. ' +
    "Paths are relative to the process cwd. It uses the edit tool's matching rules and failure messages, " +
    "validates every file before writing, and writes nothing if any entry fails or a file changed meanwhile. " +
    "Entries for the same file are merged. Prefer it to sed or ad hoc Python replacement scripts; run apply_edit --help for details. ",
};

export function registerPatchBridge(pi: ExtensionAPI) {
  const server = new PatchBridgeServer();
  let shuttingDown = false;
  const current = new AsyncLocalStorage<BridgeInvocation>();
  const finished = new Map<string, BridgeInvocation>();
  // Each Bash call's declared-files outcome, added to its result in tool_result.
  const filesOutcomes = new Map<string, FilesOutcome>();
  const history = new PatchHistory();
  const restore = (ctx: ExtensionContext) =>
    history.restore(ctx.sessionManager.getBranch(), ctx.sessionManager.buildContextEntries());
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_compact", (_event, ctx) => restore(ctx));
  pi.on("agent_end", (_event, ctx) => restore(ctx));
  pi.registerEntryRenderer?.(PATCH_RECORD_TYPE, (entry, { expanded, keyHint, keyText }, theme) => {
    const record = readPatchRecord(entry.data);
    // Pi adds a transcript spacer for every returned component, even one whose
    // render() returns no lines. Suppress hidden entries at the factory boundary.
    if (!record || !history.fallbackGroup(record)) return;
    let component: Component | undefined;
    let previous: PatchOperationRecord[] = [];
    return {
      render(width) {
        const group = history.fallbackGroup(record);
        if (!group) return [];
        if (!component || group.length !== previous.length || group.some((item, i) => item !== previous[i])) {
          component = renderPatchRecords(group, expanded, theme, { keyHint, keyText });
          previous = group;
        }
        return component.render(width);
      },
      invalidate() { component?.invalidate(); component = undefined; },
    };
  });
  const enabled = () => pi.getFlag?.("patch-bridge") === true && pi.getFlag?.("no-patch-bridge") !== true;
  // Each executable follows its native tool (TOOL_GATES). Without a tool: any of them.
  const toolActive = (tool?: BridgeTool) => {
    const active = pi.getActiveTools();
    return (tool ? [tool] : BRIDGE_TOOLS).some((name) => active.includes(TOOL_GATES[name]));
  };
  pi.registerFlag?.("patch-bridge", {
    type: "boolean", default: true,
    description: "Grant trusted local Bash descendants Pi's patch authority (not sandbox-preserving; no arbitrary tool hooks).",
  });
  pi.registerFlag?.("no-patch-bridge", {
    type: "boolean", default: false,
    description: "Disable the default managed apply_patch/apply_edit executables in Bash.",
  });
  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    await server.close();
    finished.clear();
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (!enabled() || !toolActive() || !ctx.isProjectTrusted()) return;
    const tools = BRIDGE_TOOLS.filter((tool) => toolActive(tool));
    addPromptSection(event, "patch_bridge",
      tools.map((tool) => PROMPTS[tool]).join("") +
      `${tools.join(" and ")} ${tools.length > 1 ? "return" : "returns"} after formatting settles; only fully applied changes return zero. ` +
      "Formatting, diagnostics, and the shell exit status are separate outcomes; inspect their feedback. " +
      "It is a trusted local invocation capability, not a sandbox-preserving service. " +
      "Do not forward its PI_PATCH_BRIDGE_* environment to workers, remote processes, or sandboxes. " +
      "Authority ends with the originating Bash call; abort, timeout, parent exit, and reload revoke admission and drain accepted work. " +
      "Bridge operations do not dispatch arbitrary extensions' native tool_call/tool_result hooks. " +
      "A lost reply may follow a committed edit: inspect receipts and files before considering another patch. " +
      "No standalone fallback or automatic retry. " +
      `Prefer the native ${tools.map((tool) => TOOL_GATES[tool]).join(" and ")} ${tools.length > 1 ? "tools" : "tool"} for directly authored changes.`);
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash") return;
    const inv = finished.get(event.toolCallId);
    finished.delete(event.toolCallId);
    history.finishParent(event.toolCallId);
    const files = filesOutcomes.get(event.toolCallId);
    filesOutcomes.delete(event.toolCallId);
    if (!inv?.receipts.length) return;
    history.deliver(inv.receipts);
    const children = inv.receipts.filter((receipt) => receipt.tool !== "bash");
    const summary = boundedText(children.map((receipt) =>
      `${receipt.tool ?? "apply_patch"} ${receipt.mutation.outcome}${phaseStatus(receipt)}` +
      (receipt.interruptedBy ? `; interrupted by ${receipt.interruptedBy}` : "") +
      (receipt.mutation.results.length ? `: ${receipt.mutation.results.slice(0, 8)
        .map((entry) => `${entry.status === "completed" ? "" : `${entry.status} `}${entry.path}`).join(", ")}` : "") +
      (receipt.mutation.results.length > 8 ? `, … ${receipt.mutation.results.length - 8} more` : "") +
      (receipt.mutation.explanation ? `\n  ${receipt.mutation.explanation}` : "") +
      (receipt.warnings.length ? `\n  ${receipt.warnings.slice(0, 2).join("\n  ")}` : ""),
    ).join("\n"), 8192);
    return {
      content: [
        ...event.content,
        ...(children.length ? [{ type: "text" as const, text: `Patch operations:\n${summary}` }] : []),
        ...(files ? [{ type: "text" as const, text: files.declared_files.report }] : []),
      ],
      // Replacing content drops structuredContent unless it is passed on.
      // Scripts (codemode) read the declared files from it, not from content.
      ...(isObject(event.structuredContent) ? {
        structuredContent: { ...event.structuredContent, ...(files ?? {}) },
      } : {}),
      details: {
        ...(event.details && typeof event.details === "object" ? event.details : {}),
        piPatchBridge: { version: 1, hasOperations: true, receipts: inv.receipts },
      },
    };
  });

  return {
    environment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
      const clean = cleanBridgeEnvironment(env);
      const inv = current.getStore();
      if (!inv) return clean;
      const bridge = server.environment(inv);
      return { ...clean, ...bridge, PATH: `${bridge[BIN_ENV]}:${clean.PATH ?? "/usr/bin:/bin"}` };
    },
    async run<T>(
      id: string, params: unknown, signal: AbortSignal | undefined, update: OnUpdate | undefined,
      ctx: ExtensionContext,
      execute: (signal: AbortSignal | undefined, update: OnUpdate | undefined) => Promise<T>,
    ): Promise<T> {
      if (shuttingDown) throw new Error("Patch bridge session is shutting down.");
      // Invalid files/format: a tool error before anything runs.
      const declared = declaredFiles(params);
      const bridged = enabled() && toolActive() && ctx.isProjectTrusted();
      const seconds = effectiveBashTimeoutSeconds(params);
      if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647) {
        throw new Error("Invalid Bash timeout: must be a positive number of seconds.");
      }
      if (!bridged && !declared) return withBashDeadline(id, seconds, signal, (signal) => execute(signal, update));
      if (signal?.aborted) throw new Error("Command aborted");
      let shell: Update = { content: [], details: undefined };
      const running = new Map<string, { operationId: string; cwd: string; progress: string; tool: ChildTool }>();
      let hasOperations = false;
      let updateFailed = false;
      let lastUpdate = 0;
      let updateTimer: ReturnType<typeof setTimeout> | undefined;
      const emit = () => {
        if (updateTimer) clearTimeout(updateTimer);
        updateTimer = undefined;
        if (!update || updateFailed) return;
        lastUpdate = Date.now();
        try {
          update({
            ...shell,
            content: shell.content,
            details: {
              ...(shell.details && typeof shell.details === "object" ? shell.details : {}),
              ...(hasOperations ? { piPatchBridge: {
                version: 1, hasOperations, running: [...running.values()].map((item) => ({ ...item })), receipts: [...inv.receipts],
              } } : {}),
            },
          });
        } catch { updateFailed = true; }
      };
      const record = (record: PatchOperationRecord) => {
        // No mutation may start if appending its start record throws.
        pi.appendEntry(PATCH_RECORD_TYPE, record);
        history.observe(record);
        hasOperations = true;
        if (record.phase === "settled") running.delete(record.receipt.operationId);
        else if (!running.has(record.identity.operationId)) running.set(record.identity.operationId, {
          operationId: record.identity.operationId, cwd: record.identity.cwd, tool: record.identity.tool ?? "apply_patch",
          progress: `Queued for ${record.identity.tool ?? "apply_patch"}`,
        });
        emit();
      };
      const progress = (message: string, operationId?: string) => {
        const item = operationId && running.get(operationId);
        if (!item) return;
        item.progress = message;
        const wait = Math.max(0, 40 - (Date.now() - lastUpdate));
        if (wait === 0) emit();
        else updateTimer ??= setTimeout(emit, wait);
      };
      const options = {
        id, record, progress,
        allowed: (tool?: BridgeTool) => bridged && enabled() && toolActive(tool) && ctx.isProjectTrusted(),
        feedback: () => discoverPatchFeedback(pi, ctx),
      };
      // Without the bridge, the invocation only carries the declared-files receipt.
      const inv = bridged ? await server.open(options) : server.detached(options);
      history.beginParent(id);
      const abort = () => server.cancel(inv, "abort");
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      let deadline: BashDeadline | undefined;
      const runShell = async () => {
        deadline = new BashDeadline(id, seconds, () => server.cancel(inv, "deadline"));
        const command = () => execute(inv.controller.signal, (value) => {
          shell = value;
          emit();
        });
        try {
          return await (bridged ? current.run(inv, command) : command());
        } finally {
          // A builtin timeout, normal shell exit, and Pi abort all close admission
          // and drain server-side operations before files are compared or the
          // tool result hook can run.
          await server.finish(inv);
        }
      };

      /**
       * The command runs inside the declared-files window; its receipt settles
       * after the bridge children it spawned. Returns or rethrows the command's
       * own result, whatever happened to the files.
       */
      const observe = async (declared: DeclaredFiles) => {
        const startedAt = Date.now();
        const identity: PatchOperationIdentity = {
          operationId: `${id}:files`, sessionGeneration: server.generation,
          origin: { kind: "bash", toolCallId: id }, cwd: ctx.cwd, tool: "bash",
          patchHash: `sha256:${createHash("sha256").update(JSON.stringify({
            command: (params as { command?: unknown }).command, files: declared.files, format: declared.format,
          })).digest("hex")}`,
        };
        running.set(identity.operationId, {
          operationId: identity.operationId, cwd: ctx.cwd, tool: "bash", progress: "Expanding declared files...",
        });
        let observation;
        try {
          observation = await observeDeclaredFiles({
            cwd: ctx.cwd, declared, signal, operationId: identity.operationId,
            feedback: discoverPatchFeedback(pi, ctx),
            started: () => record({ version: 1, phase: "started", identity, startedAt }),
            progress: (message) => progress(boundedText(message, 512), identity.operationId),
          }, (lease) => {
            inv.lease = lease;
            return runShell();
          });
        } catch (error) {
          // Nothing ran: no receipt, and the call fails with the reason.
          running.delete(identity.operationId);
          throw error;
        }
        const { command, operation, matched } = observation;
        const failure = command.status === "rejected" ? String((command.reason as Error)?.message ?? command.reason) : "";
        operation.interruptedBy = signal?.aborted || inv.interruptedBy === "abort" ? "abort"
          : inv.interruptedBy === "deadline" || /Command timed out after/.test(failure) ? "deadline" : undefined;
        const exitCode = command.status === "fulfilled" ? commandExitCode(command.value) : undefined;
        const receipt = buildPatchReceipt(operation, identity, startedAt, inv.evidenceBudget);
        receipt.command = { matched, ...(exitCode !== undefined ? { exitCode } : {}) };
        if (!operation.interruptedBy) delete receipt.interruptedBy;
        inv.receipts.push(receipt);
        try { record({ version: 1, phase: "settled", receipt }); }
        catch {
          receipt.warnings.push("Terminal record could not be saved; this result is the only evidence of these changes.");
        }
        filesOutcomes.set(id, filesOutcome(receipt, operation));
        if (command.status === "rejected") throw command.reason;
        return command.value;
      };

      try {
        return declared ? await observe(declared) : await runShell();
      } catch (error) {
        if (inv.interruptedBy === "deadline") {
          throw new Error(bashTimeoutMessage(error, seconds));
        }
        throw error;
      } finally {
        await server.finish(inv);
        if (updateTimer) clearTimeout(updateTimer);
        deadline?.stop();
        signal?.removeEventListener("abort", abort);
        if (!shuttingDown && inv.receipts.length) finished.set(id, inv);
        else history.finishParent(id);
      }
    },
  };
}

/** Pi 1.x reports it in structuredContent; older results in details. */
function commandExitCode(result: unknown): number | undefined {
  const value = result as { structuredContent?: { exit_code?: unknown }; details?: { exitCode?: unknown }; isError?: boolean } | undefined;
  const code = value?.structuredContent?.exit_code ?? value?.details?.exitCode;
  return Number.isSafeInteger(code) ? code as number : value?.isError ? undefined : 0;
}

type FilesOutcome = { declared_files: ReturnType<typeof filesOutcome>["declared_files"] };

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The declared files' outcome: `report` is what the model reads after the
 * shell output; the rest is for scripts, beside exit_code and output.
 */
/** Model-facing phase statuses; "skipped" carries no information, so it is left out. */
function phaseStatus(phases: Pick<PatchOperationReceipt, "formatting" | "diagnostics">): string {
  return (["formatting", "diagnostics"] as const)
    .filter((phase) => phases[phase].status !== "skipped")
    .map((phase) => `; ${phase} ${phases[phase].status}`)
    .join("");
}

function filesOutcome(receipt: PatchOperationReceipt, operation: PatchOperationResult) {
  const shown = (file: string) => {
    const relative = path.relative(receipt.cwd, file);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file;
  };
  const results = operation.mutation.results;
  const verbs = { create_file: "create", update_file: "update", delete_file: "delete" } as const;
  const { formatting, diagnostics } = operation.feedback;
  const lines = [
    `Declared files: ${results.length} changed of ${receipt.command?.matched ?? 0} compared` +
      (results.length ? phaseStatus(operation.feedback) : "") + ".",
    ...results.slice(0, 64).map((entry) => `  ${verbs[entry.type]} ${shown(entry.path)}`),
    ...(results.length > 64 ? [`  … ${results.length - 64} more`] : []),
    ...(operation.mutation.explanation ? [operation.mutation.explanation] : []),
    ...(formatting.status === "failed" && formatting.explanation ? [`Formatting failed: ${formatting.explanation}`] : []),
    ...receipt.warnings,
    ...(operation.feedback.content ?? []).map((block) => block.text),
  ];
  return {
    declared_files: {
      compared: receipt.command?.matched ?? 0,
      changed: results.map((entry) => ({ path: shown(entry.path), change: verbs[entry.type] })),
      /** False when some declared paths could not be compared (see report). */
      complete: operation.mutation.outcome === "applied",
      formatting: formatting.status,
      diagnostics: diagnostics.status,
      report: boundedText(lines.join("\n")),
    },
  };
}
