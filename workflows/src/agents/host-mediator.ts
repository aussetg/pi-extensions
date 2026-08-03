import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
} from "@earendil-works/pi-coding-agent";
import { resolveCommandExecutionLimits } from "../commands/run-safety.js";
import {
  SystemdUserUnitLauncher,
  workflowUnitName,
  type WorkflowUnitHandle,
} from "../systemd/launcher.js";
import { unitResourcePolicy } from "../systemd/unit-properties.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import type {
  AgentMediatedToolCancellation,
  AgentMediatedToolExecutor,
  AgentMediatedToolRequest,
} from "./mediation.js";
import { toStableJsonValue } from "../utils/stable-json.js";
import type {
  DurableWorkflowProposalWriter,
} from "../systemd/proposal-writer.js";

export interface AgentWebMediator {
  search(input: { query: string; maxResults: number }, signal: AbortSignal): Promise<JsonValue>;
  fetch(input: { url: string; maxBytes: number }, signal: AbortSignal): Promise<JsonValue>;
}

export interface HostAgentMediatedToolExecutorOptions {
  web?: AgentWebMediator;
  launcher?: SystemdUserUnitLauncher;
  maximumCommandOutputBytes?: number;
  proposalWriter?: () => DurableWorkflowProposalWriter | undefined;
}

/** Coordinator-side implementation. Raw argv runs in its own networkless unit. */
export class HostAgentMediatedToolExecutor implements AgentMediatedToolExecutor {
  private readonly web?: AgentWebMediator;
  private readonly launcher: SystemdUserUnitLauncher;
  private readonly maximumCommandOutputBytes: number;
  private readonly proposalWriter?:
    () => DurableWorkflowProposalWriter | undefined;

  constructor(options: HostAgentMediatedToolExecutorOptions = {}) {
    this.web = options.web;
    this.launcher = options.launcher ?? new SystemdUserUnitLauncher();
    this.maximumCommandOutputBytes = options.maximumCommandOutputBytes ?? 1024 * 1024;
    this.proposalWriter = options.proposalWriter;
    if (!Number.isSafeInteger(this.maximumCommandOutputBytes)
      || this.maximumCommandOutputBytes < 1_024
      || this.maximumCommandOutputBytes > 8 * 1024 * 1024) {
      throw new TypeError("Mediated command output limit is invalid");
    }
  }

  async execute(request: AgentMediatedToolRequest): Promise<JsonValue> {
    request.signal.throwIfAborted();
    const writer = this.proposalWriter?.();
    const proposal = writer?.owns(request.workspace) === true;
    if (proposal) {
      await writer.validateAuthority(request.workspace, request.signal);
    }
    if (
      request.toolName === "workspace_command"
      && proposal
    ) {
      return await writer.executeTool({
        workspace: request.workspace,
        executionId: request.executionId,
        attemptId: request.attemptId,
        toolCallId: request.toolCallId,
        toolName: "workspace_command",
        payload: request.payload,
        signal: request.signal,
      });
    }
    if (request.toolName === "workspace_command") {
      return await this.workspaceCommand(request);
    }
    if (["edit", "write", "delete_file"].includes(request.toolName)) {
      if (request.workspace.mode !== "proposal") {
        throw new Error(`${request.toolName} requires mutable proposal authority`);
      }
      if (proposal) {
        return await writer.executeTool({
          workspace: request.workspace,
          executionId: request.executionId,
          attemptId: request.attemptId,
          toolCallId: request.toolCallId,
          toolName: request.toolName as "edit" | "write" | "delete_file",
          payload: request.payload,
          signal: request.signal,
        });
      }
      throw new Error(`${request.toolName} requires the proposal writer authority`);
    }
    if (["read", "grep", "find", "ls"].includes(request.toolName)) {
      return await this.filesystemRead(request);
    }
    if (!this.web) throw new Error(`${request.toolName} has no configured host mediator`);
    const payload = request.payload as JsonObject;
    if (request.toolName === "web_search") {
      return await this.web.search({
        query: String(payload.query),
        maxResults: typeof payload.maxResults === "number" ? payload.maxResults : 10,
      }, request.signal);
    }
    return await this.web.fetch({
      url: String(payload.url),
      maxBytes: typeof payload.maxBytes === "number" ? payload.maxBytes : 512 * 1024,
    }, request.signal);
  }

  private async filesystemRead(
    request: AgentMediatedToolRequest,
  ): Promise<JsonValue> {
    const payload = request.payload as Record<string, unknown>;
    const requestedPath = payload.path === undefined ? "." : payload.path;
    if (typeof requestedPath !== "string") {
      throw new TypeError(`${request.toolName} path must be a string`);
    }
    const safePath = await resolveMediatedWorkspacePath(
      request.workspace.root,
      request.workspace.cwd,
      requestedPath,
    );
    const tool = request.toolName === "read"
      ? createReadTool(request.workspace.cwd)
      : request.toolName === "grep"
        ? createGrepTool(request.workspace.cwd)
        : request.toolName === "find"
          ? createFindTool(request.workspace.cwd)
          : createLsTool(request.workspace.cwd, {
              operations: {
                exists: async target => {
                  try {
                    await fs.promises.access(target);
                    return true;
                  } catch {
                    return false;
                  }
                },
                stat: async target => await fs.promises.stat(target),
                readdir: async target =>
                  (await fs.promises.readdir(target))
                    .filter(entry => entry !== ".git"),
              },
            });
    const result = await tool.execute(
      request.toolCallId,
      { ...payload, path: safePath } as any,
      request.signal,
      undefined,
    );
    return toStableJsonValue(result);
  }

  async cancel(request: AgentMediatedToolCancellation): Promise<void> {
    if (request.toolName !== "workspace_command") return;
    // Proposal commands are descendants of the one writer cgroup. Handoff or
    // run cancellation stops that complete cgroup through the physical
    // lifecycle; this path owns only disposable commands.
    if (this.proposalWriter?.()) return;
    const grace = unitResourcePolicy("command", request.safety).timeoutStopMs;
    await this.launcher.stop(workflowUnitName("command", workspaceCommandId(request)), grace);
  }

  private async workspaceCommand(request: AgentMediatedToolRequest): Promise<JsonValue> {
    const payload = request.payload as unknown as { argv: string[]; timeoutMs?: number };
    const argv = [...payload.argv];
    const limits = resolveCommandExecutionLimits(
      "command",
      request.safety,
      payload.timeoutMs ?? 60_000,
      this.maximumCommandOutputBytes,
    );
    await this.launcher.preflight();
    request.signal.throwIfAborted();
    const relativeCwd = path.relative(request.workspace.root, request.workspace.cwd);
    const temporaryRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "pi-workflow-command-"),
    );
    const workspace = path.join(temporaryRoot, "workspace");
    await fs.promises.cp(request.workspace.root, workspace, {
      recursive: true,
      force: false,
      errorOnExist: true,
      dereference: false,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      filter: candidate => path.basename(candidate) !== ".git",
    });
    const cwd = relativeCwd && relativeCwd !== "."
      ? path.join(workspace, relativeCwd)
      : workspace;
    const id = workspaceCommandId(request);
    const serviceArgv = [
      "/usr/bin/env",
      "-i",
      `HOME=${temporaryRoot}`,
      "PATH=/usr/local/sbin:/usr/local/bin:/usr/bin:/bin",
      "LANG=C.UTF-8",
      "LC_ALL=C.UTF-8",
      ...argv,
    ];
    let service!: WorkflowUnitHandle;
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let truncated = false;
    let stopped: "timeout" | "output" | "cancel" | undefined;
    const append = (stream: "stdout" | "stderr", chunk: Buffer) => {
      const used = stdout.length + stderr.length;
      const remaining = Math.max(0, limits.outputBytes - used);
      const retained = chunk.subarray(0, remaining);
      if (stream === "stdout") stdout = Buffer.concat([stdout, retained]);
      else stderr = Buffer.concat([stderr, retained]);
      if (retained.length !== chunk.length) {
        truncated = true;
        stopped ??= "output";
        void service.stop(limits.resourcePolicy.timeoutStopMs);
      }
    };
    try {
      service = await this.launcher.launch({
        kind: "command",
        id,
        argv: serviceArgv,
        workingDirectory: cwd,
        pipe: true,
        resourcePolicy: limits.resourcePolicy,
        sandbox: {
          network: "private",
          readWritePaths: [temporaryRoot],
        },
        onSpawn: (handle) => {
          service = handle;
          handle.stdout!.on("data", (chunk: Buffer) => append("stdout", Buffer.from(chunk)));
          handle.stderr!.on("data", (chunk: Buffer) => append("stderr", Buffer.from(chunk)));
        },
      });
    } catch (error) {
      await fs.promises.rm(temporaryRoot, {
        recursive: true,
        force: true,
      });
      throw error;
    }
    const abort = () => {
      stopped ??= "cancel";
      void service.stop(limits.resourcePolicy.timeoutStopMs);
    };
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    const timer = setTimeout(() => {
      stopped ??= "timeout";
      void service.stop(limits.resourcePolicy.timeoutStopMs);
    }, limits.timeoutMs);
    timer.unref?.();
    let completion: Awaited<ReturnType<WorkflowUnitHandle["wait"]>>;
    let cleanup: Awaited<ReturnType<WorkflowUnitHandle["collect"]>>;
    try {
      completion = await service.wait();
      cleanup = await service.collect();
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", abort);
      await fs.promises.rm(temporaryRoot, {
        recursive: true,
        force: true,
      });
    }
    if (stopped === "cancel") request.signal.throwIfAborted();
    return {
      ok: stopped === undefined && completion.outcome === "success",
      exitCode: completion.exitCode,
      ...(completion.signal ? { signal: completion.signal } : {}),
      stdout: stdout.toString("utf8"),
      stderr: stderr.toString("utf8"),
      truncated,
      timedOut: stopped === "timeout",
      network: "private",
      unit: completion.unit,
      unitCleaned: cleanup.collected,
    } as unknown as JsonValue;
  }
}

export async function assertMediatedWorkspacePath(
  rootInput: string,
  cwdInput: string,
  requested: string,
): Promise<void> {
  await resolveMediatedWorkspacePath(rootInput, cwdInput, requested);
}

async function resolveMediatedWorkspacePath(
  rootInput: string,
  cwdInput: string,
  requested: string,
): Promise<string> {
  if (!requested || Buffer.byteLength(requested, "utf8") > 4_096
    || requested.includes("\0")) {
    throw new TypeError("Mediated workspace path is invalid");
  }
  const root = path.resolve(rootInput);
  const cwd = path.resolve(cwdInput);
  const sandboxRelative = requested === "/workspace"
    ? ""
    : requested.startsWith("/workspace/")
      ? requested.slice("/workspace/".length)
      : undefined;
  const target = sandboxRelative !== undefined
    ? path.resolve(root, sandboxRelative)
    : path.isAbsolute(requested)
      ? path.resolve(requested)
      : path.resolve(cwd, requested);
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)) {
    throw new TypeError("Mediated workspace path escapes its authority");
  }
  const semantic = relative.split(path.sep).join("/");
  if (semantic.split("/").includes(".git")) {
    throw new TypeError("Mediated workspace Git authority is protected");
  }
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const status = await fs.promises.lstat(current);
      if (status.isSymbolicLink()) {
        throw new TypeError(
          "Mediated workspace paths may not traverse symbolic links",
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return target;
      throw error;
    }
  }
  return target;
}

function workspaceCommandId(request: Pick<AgentMediatedToolRequest, "executionId" | "toolCallId">): string {
  return `command_${stableHash({
    executionId: request.executionId,
    toolCallId: request.toolCallId,
  }).slice(7, 39)}`;
}
