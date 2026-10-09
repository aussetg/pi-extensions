import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PatchBridgeServer, type BridgeInvocation } from "./server.ts";
import { PATCH_FEEDBACK_EVENT, type PatchFeedbackDiscovery } from "../patch-feedback.ts";
import { BIN_ENV, CAPABILITY_ENV, SOCKET_ENV, boundedText } from "./protocol.ts";
import { effectiveBashTimeoutSeconds } from "../rich-tools/bash-timeout.ts";
import { PATCH_RECORD_TYPE, PatchHistory, readPatchRecord } from "./records.ts";
import { renderPatchRecords } from "./render.ts";
import type { BridgeKind, PatchOperationRecord } from "../patch-operation-contract.ts";
import type { Component } from "@earendil-works/pi-tui";

interface Update {
  content: Array<{ type: "text"; text: string }>;
  details?: unknown;
}
type OnUpdate = (update: Update) => void;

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

export function registerPatchBridge(pi: ExtensionAPI) {
  const server = new PatchBridgeServer();
  let shuttingDown = false;
  const current = new AsyncLocalStorage<BridgeInvocation>();
  const finished = new Map<string, BridgeInvocation>();
  const history = new PatchHistory();
  const restore = (ctx: ExtensionContext) =>
    history.restore(ctx.sessionManager.getBranch(), ctx.sessionManager.buildContextEntries());
  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_compact", (_event, ctx) => restore(ctx));
  pi.on("agent_end", (_event, ctx) => restore(ctx));
  pi.registerEntryRenderer?.(PATCH_RECORD_TYPE, (entry, { expanded }, theme) => {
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
          component = renderPatchRecords(group, expanded, theme);
          previous = group;
        }
        return component.render(width);
      },
      invalidate() { component?.invalidate(); component = undefined; },
    };
  });
  const enabled = () => pi.getFlag?.("patch-bridge") === true && pi.getFlag?.("no-patch-bridge") !== true;
  // Each executable follows its native tool: apply_patch ↔ apply_patch, apply_edit ↔ edit.
  const toolActive = (kind?: BridgeKind) => {
    const active = pi.getActiveTools();
    return kind === "patch" ? active.includes("apply_patch")
      : kind === "edit" ? active.includes("edit")
        : active.includes("apply_patch") || active.includes("edit");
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
    const tools = [toolActive("patch") ? "apply_patch" : "", toolActive("edit") ? "apply_edit" : ""].filter(Boolean);
    return {
      systemPrompt: `${event.systemPrompt}\n\n` +
        (toolActive("patch")
          ? "The local bash tool provides an apply_patch executable for programmatically generated patches. " +
            "Use one patch argument or stdin; it shares native patch execution and configured feedback. "
          : "") +
        (toolActive("edit")
          ? "The local bash tool provides an apply_edit executable for script-computed exact replacements. " +
            "Pass JSON as one argument or on stdin: " +
            '[{"path":"src/a.rs","edits":[{"oldText":"…","newText":"…","replaceAll":true,"expectedCount":3}]}]. ' +
            "Paths are relative to the process cwd. It uses the edit tool's matching rules and failure messages, " +
            "validates every file before writing, and writes nothing if any entry fails. " +
            "Prefer it to sed or ad hoc Python replacement scripts; run apply_edit --help for details. "
          : "") +
        `${tools.join(" and ")} ${tools.length > 1 ? "return" : "returns"} after formatting settles; only fully applied changes return zero. ` +
        "Formatting, diagnostics, and the shell exit status are separate outcomes; inspect their feedback. " +
        "It is a trusted local invocation capability, not a sandbox-preserving service. " +
        "Do not forward its PI_PATCH_BRIDGE_* environment to workers, remote processes, or sandboxes. " +
        "Authority ends with the originating Bash call; abort, timeout, parent exit, and reload revoke admission and drain accepted work. " +
        "Bridge operations do not dispatch arbitrary extensions' native tool_call/tool_result hooks. " +
        "A lost reply may follow a committed edit: inspect receipts and files before considering another patch. " +
        "No standalone fallback or automatic retry. " +
        `Prefer the native ${tools.length > 1 ? "apply_patch and edit tools" : toolActive("patch") ? "apply_patch tool" : "edit tool"} for directly authored changes.`,
    };
  });
  pi.on("tool_result", (event) => {
    if (event.toolName !== "bash") return;
    const inv = finished.get(event.toolCallId);
    finished.delete(event.toolCallId);
    history.finishParent(event.toolCallId);
    if (!inv?.receipts.length) return;
    history.deliver(inv.receipts);
    const summary = boundedText(inv.receipts.map((receipt) =>
      `${receipt.kind === "edit" ? "apply_edit " : ""}${receipt.operationId}: ${receipt.mutation.outcome}; formatting ${receipt.formatting.status}; diagnostics ${receipt.diagnostics.status}` +
      (receipt.interruptedBy ? `; interrupted by ${receipt.interruptedBy}` : "") +
      `\n  ${receipt.mutation.results.slice(0, 8).map((entry) => `${entry.status}: ${entry.path}`).join("; ")}` +
      (receipt.mutation.results.length > 8 ? "; additional operations in receipt" : "") +
      (receipt.mutation.explanation ? `\n  ${receipt.mutation.explanation}` : "") +
      (receipt.warnings.length ? `\n  ${receipt.warnings.slice(0, 2).join("\n  ")}` : ""),
    ).join("\n"), 8192);
    return {
      content: [...event.content, { type: "text", text: `Patch operations:\n${summary}` }],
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
    async run(
      id: string, params: unknown, signal: AbortSignal | undefined, update: OnUpdate | undefined,
      ctx: ExtensionContext,
      execute: (signal: AbortSignal | undefined, update: OnUpdate | undefined) => Promise<unknown>,
    ): Promise<unknown> {
      if (shuttingDown) throw new Error("Patch bridge session is shutting down.");
      if (!enabled() || !toolActive() || !ctx.isProjectTrusted()) {
        return execute(signal, update);
      }
      const seconds = effectiveBashTimeoutSeconds(params);
      if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0 || seconds * 1000 > 2_147_483_647) {
        throw new Error("Invalid Bash timeout for patch bridge invocation.");
      }
      if (signal?.aborted) throw new Error("Command aborted");
      let shell: Update = { content: [] };
      const running = new Map<string, { operationId: string; cwd: string; progress: string; kind?: BridgeKind }>();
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
      const inv = await server.open({
        id,
        allowed: (kind) => enabled() && toolActive(kind) && ctx.isProjectTrusted(),
        feedback: () => {
          const discovery: PatchFeedbackDiscovery = { isProjectTrusted: () => ctx.isProjectTrusted() };
          pi.events.emit(PATCH_FEEDBACK_EVENT, discovery);
          return discovery.participant;
        },
        record: (record) => {
          // No mutation may start if appending its start record throws.
          pi.appendEntry(PATCH_RECORD_TYPE, record);
          history.observe(record);
          hasOperations = true;
          if (record.phase === "started") running.set(record.identity.operationId, {
            operationId: record.identity.operationId, cwd: record.identity.cwd, kind: record.identity.kind,
            progress: record.identity.kind === "edit" ? "Queued for edit execution" : "Queued for patch execution",
          });
          else running.delete(record.receipt.operationId);
          emit();
        },
        progress: (message, operationId) => {
          const item = operationId && running.get(operationId);
          if (!item) return;
          item.progress = message;
          const wait = Math.max(0, 40 - (Date.now() - lastUpdate));
          if (wait === 0) emit();
          else updateTimer ??= setTimeout(emit, wait);
        },
      });
      history.beginParent(id);
      const abort = () => server.cancel(inv, "abort");
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      const timer = setTimeout(() => server.cancel(inv, "deadline"), seconds * 1000);
      try {
        return await current.run(inv, () => execute(inv.controller.signal, (value) => {
          shell = value;
          emit();
        }));
      } catch (error) {
        if (inv.interruptedBy === "deadline") {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\nCommand timed out after ${seconds} seconds`);
        }
        throw error;
      } finally {
        // A builtin timeout, normal shell exit, and Pi abort all close admission
        // and drain server-side operations before the tool result hook can run.
        await server.finish(inv);
        if (updateTimer) clearTimeout(updateTimer);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (!shuttingDown && inv.receipts.length) finished.set(id, inv);
        else history.finishParent(id);
      }
    },
  };
}
