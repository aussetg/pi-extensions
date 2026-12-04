import fs from "node:fs";
import { inferenceFailure, InferenceFailure } from "./inference-diagnostic.js";
import { toolPreview } from "./tool-preview.js";
import path from "node:path";
import {
  CURRENT_SESSION_VERSION,
  createAgentSession,
  DefaultResourceLoader,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
  type ResourceLoader,
  type SessionEntry,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { JsonValue } from "../types.js";
import {
  zeroUsage,
  type AgentFinishRecord,
  type ArtifactRef,
  type UsageMeasurement,
} from "../runtime/durable-types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  MISSING_RECEIPT_REMINDER,
  type AgentEvent,
  type AgentExecutionRequest,
  type AgentExecutionResult,
  type AgentWorkerExecutionRequest,
} from "./executor.js";
import type { AgentWorkerProtocol } from "./sdk-protocol.js";
import { createSdkSemanticTools } from "./sdk-semantic-tools.js";
import { createAgentTerminalTools } from "./sdk-tools.js";
import { createCredentialFreeSdkRuntime, type SdkWorkerInference } from "./sdk-inference.js";
import {
  AGENT_RESOURCE_CAPSULE_MOUNT,
  agentResourceCapsuleId,
  snapshotAgentResourceModel,
  verifyAgentResourceCapsule,
} from "./resource-capsule.js";

const TERMINAL_TOOL_NAMES = ["finish_work", "report_progress", "log_result", "publish_artifact"] as const;
const BUILTIN_TOOL_NAMES = new Set([
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);
const FORBIDDEN_WORKER_TOOLS = new Set(["workflow", "workflow_draft"]);
const SESSION_HEADER_BYTES = 16 * 1024;
const transcriptFailures = new WeakMap<SessionManager, AgentTranscriptStorageLimitError>();

type SdkModel = NonNullable<CreateAgentSessionOptions["model"]>;

export interface SdkAgentWorkerConfig {
  runDir: string;
  request: AgentWorkerExecutionRequest;
}

export interface SdkAgentWorkerDependencies {
  /** Trusted transport only; never a worker-config field or credential fallback. */
  inference: SdkWorkerInference;
  protocol: AgentWorkerProtocol;
}

/**
 * Verify the model-only capsule. No extension code is loaded or admitted.
 */
export async function createWorkerResourceLoader(input: {
  cwd: string;
  capsuleRoot: string;
  capsuleHash: string;
  systemPrompt: string;
}): Promise<ResourceLoader> {
  if (!input.systemPrompt.trim()) {
    throw new TypeError("Agent system prompt is empty");
  }
  const cwd = path.resolve(input.cwd);
  const capsuleRoot = path.resolve(input.capsuleRoot);
  const manifest = await verifyAgentResourceCapsule(
    capsuleRoot,
    input.capsuleHash,
  );
  const settings = SettingsManager.inMemory({}, {
    projectTrusted: false,
  });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: path.join(capsuleRoot, ".pi"),
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: input.systemPrompt,
  });
  await loader.reload();
  const result = loader.getExtensions();
  if (result.errors.length > 0) {
    throw new Error(
      `Agent capsule extension load failed: ${
        result.errors.slice(0, 8).map(error =>
          `${error.path}: ${error.error}`).join("; ")
      }`,
    );
  }
  const expected = manifest.extensions.map(extension =>
    path.join(capsuleRoot, extension.entrypoint));
  const actual = result.extensions.map(extension =>
    path.resolve(extension.resolvedPath));
  if (stableJson(actual) !== stableJson(expected)) {
    throw new Error("Agent capsule extension loader changed its exact surface");
  }
  return loader;
}

export async function runSdkAgentWorker(
  config: SdkAgentWorkerConfig,
  dependencies: SdkAgentWorkerDependencies,
): Promise<AgentExecutionResult> {
  if (process.geteuid?.() === 0) throw new Error("SDK execution must run unprivileged");
  if (typeof dependencies?.inference !== "function" || !dependencies.protocol) {
    throw new Error("SDK execution requires an issued inference transport and tool protocol");
  }
  const runDir = await validateWorkerRequest(config);
  const request = hydrateWorkerExecutionRequest(config.request);
  const capsuleRoot = path.resolve(request.resources.root);
  if (
    (capsuleRoot !== AGENT_RESOURCE_CAPSULE_MOUNT
      && capsuleRoot !== `${AGENT_RESOURCE_CAPSULE_MOUNT}/${agentResourceCapsuleId(request.resources.capsuleHash)}`)
    || request.resources.manifestPath
      !== `${capsuleRoot}/manifest.json`
  ) {
    throw new Error("Agent resource capsule mount contract changed");
  }
  const now = () => new Date();
  const protocol = dependencies.protocol;
  const terminal = createAgentTerminalTools(protocol, request.outputSchema);
  const startedAt = performance.now();
  let session: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  const usage = zeroUsage();
  const events = new WorkerEventStream(request, protocol, now, usage);
  try {
    const semanticTools = exactSemanticTools(
      request,
      createSdkSemanticTools(protocol, request),
    );
    const resourceLoader = await createWorkerResourceLoader({
      cwd: request.workspace.cwd,
      capsuleRoot,
      capsuleHash: request.resources.capsuleHash,
      systemPrompt: buildSystemPrompt(request),
    });
    const admittedToolNames = workerAdmittedToolNames(
      request,
      resourceLoader,
    );
    if (admittedToolNames.includes("workflow")) throw new Error("The workflow tool is never available to an SDK agent worker");
    const settingsManager = SettingsManager.inMemory({
      // Compaction requests go through the same budgeted transport. Retries
      // stay off: a failed request ends this inference scope.
      compaction: { enabled: true },
      retry: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      enableSkillCommands: false,
    });
    const sessionManager = await openPinnedAgentSession(runDir, request);
    if (request.instruction.kind === "resume") rewindRetryableAssistantFailure(sessionManager);
    const inference = await createCredentialFreeSdkRuntime(
      request.resources.model, request.route.thinking, dependencies.inference,
      () => terminal.committedFinish() !== undefined,
      request.safety.inferenceRequestsPerAgent,
    );
    const modelRuntime = inference.runtime;
    const model = resolvePinnedModel(request, modelRuntime);
    const created = await createAgentSession({
      cwd: request.workspace.cwd,
      agentDir: path.join(capsuleRoot, ".pi"),
      model,
      thinkingLevel: request.route.thinking,
      modelRuntime,
      resourceLoader,
      settingsManager,
      sessionManager,
      tools: admittedToolNames,
      customTools: [...semanticTools, ...terminal.tools],
    });
    session = created.session;
    if (created.extensionsResult.errors.length > 0) {
      throw new Error(
        "Pi SDK reported an extension load error after session creation",
      );
    }
    const expectedExtensionCount =
      resourceLoader.getExtensions().extensions.length;
    if (
      created.extensionsResult.extensions.length
        !== expectedExtensionCount
    ) {
      throw new Error(
        "Pi SDK changed the exact capsule extension count",
      );
    }
    session.setActiveToolsByName(admittedToolNames);
    await session.bindExtensions({
      mode: "print",
      onError() { throw new Error("Worker extensions are unsupported"); },
    });
    const activeToolNames = assertAdmittedActiveTools(
      session,
      admittedToolNames,
      request,
    );
    pinExactActiveTools(session, activeToolNames);
    assertExactRoute(session, request);
    unsubscribe = session.subscribe((event) => events.observe(event, terminal.committedFinish()));
    await events.emit({ type: "execution-start", pid: process.pid });
    await events.emit({ type: "session-open", agentSessionId: request.session.agentSessionId, resumed: request.session.resume });

    await dispatchSdkAgentInstruction(session, request.instruction, () =>
      !terminal.committedFinish()
      && !inference.failure()
      && !transcriptFailures.get(sessionManager)
      && !lastAssistantFailure(session!.messages));
    const inferenceFailure = inference.failure();
    const transcriptFailure = transcriptFailures.get(sessionManager);
    if (inferenceFailure) {
      const failure = inferenceFailureForWorker(inferenceFailure);
      throw transcriptFailure
        ? new AggregateError([failure, transcriptFailure], "SDK inference and transcript publication failed")
        : failure;
    }
    if (transcriptFailure) throw transcriptFailure;
    await events.drain();

    const providerFailure = lastAssistantFailure(session.messages);
    if (providerFailure) {
      usage.elapsedMs = elapsedSince(startedAt);
      usage.complete = false;
      const reason = {
        category: "provider" as const,
        code: "provider-failed",
        summary: bounded(providerFailure, 2_000),
        retryable: true,
        operationId: request.operationId,
      };
      await events.emit({ type: "termination", outcome: "failed", reason });
      await events.drain();
      return {
        outcome: "failed",
        reason,
        meaningfulProgress: events.meaningfulProgress,
        usage,
        transcriptComplete: events.complete,
      };
    }
    const finish = terminal.committedFinish();
    if (finish) {
      usage.elapsedMs = elapsedSince(startedAt);
      await events.emit({ type: "termination", outcome: "finished" });
      await events.drain();
      return { outcome: "finished", finish, usage, transcriptComplete: events.complete };
    }
    const reason = {
      category: "agent-protocol" as const,
      code: "missing-finish-work",
      summary: "Agent ended without an acknowledged finish_work call after its bounded reminder",
      retryable: false,
      operationId: request.operationId,
    };
    await events.emit({ type: "termination", outcome: "failed", reason });
    await events.drain();
    usage.elapsedMs = elapsedSince(startedAt);
    return {
      outcome: "failed",
      reason,
      meaningfulProgress: events.meaningfulProgress,
      usage,
      transcriptComplete: events.complete,
    };
  } catch (error) {
    usage.elapsedMs = elapsedSince(startedAt);
    usage.complete = false;
    await events.drain().catch(() => undefined);
    const transcriptLimited = error instanceof AgentTranscriptStorageLimitError;
    const reason = {
      category: transcriptLimited ? "safety" as const : "infrastructure" as const,
      code: transcriptLimited ? "agent-transcript-limit" : "sdk-worker-failed",
      summary: bounded(error instanceof Error ? error.message : String(error), 2_000),
      retryable: !transcriptLimited,
      operationId: request.operationId,
      ...(error instanceof InferenceFailure ? { details: { inference: { ...error.diagnostic } } } : {}),
    };
    await events.emit({ type: "termination", outcome: "failed", reason }).catch(() => undefined);
    await events.drain().catch(() => undefined);
    return {
      outcome: "failed",
      reason,
      meaningfulProgress: events.meaningfulProgress,
      usage,
      transcriptComplete: false,
    };
  } finally {
    unsubscribe?.();
    session?.dispose();
  }
}

/** Preserve only branded/closed metadata from the transport; never expose an
 * arbitrary underlying exception or provider response in a run summary. */
export function inferenceFailureForWorker(error: unknown): InferenceFailure {
  return inferenceFailure("transport", "failed", error);
}

function hydrateWorkerExecutionRequest(
  request: AgentWorkerExecutionRequest,
): AgentExecutionRequest {
  return {
    ...request,
    workspace: {
      ...request.workspace,
      hostRoot: request.workspace.root,
      hostCwd: request.workspace.cwd,
    },
    evidence: {
      ...request.evidence,
      hostRoot: request.evidence.root,
      hostCurrentNotes: request.evidence.currentNotes,
      workspaceMounts: [],
    },
    resources: {
      ...request.resources,
      hostRoot: request.resources.root,
    },
    protocol: {
      ...request.protocol,
      hostSocketPath: request.protocol.socketPath,
    },
  } as AgentExecutionRequest;
}

export class AgentTranscriptStorageLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentTranscriptStorageLimitError";
  }
}

export async function openPinnedAgentSession(
  runDirInput: string,
  request: AgentExecutionRequest,
  maximumBytes = DEFINITION_LIMITS.agentTranscriptBytes,
): Promise<SessionManager> {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1
    || maximumBytes > DEFINITION_LIMITS.agentTranscriptBytes) {
    throw new TypeError("Agent transcript byte limit is invalid");
  }
  const runDir = path.resolve(runDirInput);
  const expectedRelative = `sessions/${request.executionId}/session.jsonl`;
  if (request.session.piSessionPath !== expectedRelative) {
    throw new Error(`Pi session path must be ${expectedRelative}`);
  }
  const target = path.join(runDir, ...expectedRelative.split("/"));
  const directory = path.dirname(target);
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  await assertContainedRealDirectories(runDir, directory);
  if (request.session.resume) {
    const stat = await fs.promises.lstat(target);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Persisted Pi session is unsafe");
    if (stat.size > maximumBytes) throw transcriptLimit(maximumBytes);
    const persistedBytes = await recoverSessionTail(target, stat, maximumBytes);
    await assertPinnedSessionHeader(
      target,
      request.session.agentSessionId,
      request.workspace.cwd,
    );
    return boundSessionPersistence(
      SessionManager.open(target, directory, request.workspace.cwd),
      persistedBytes,
      maximumBytes,
    );
  }
  try { await fs.promises.lstat(target); throw new Error("New Pi session path already exists"); }
  catch (error: any) { if (error?.code !== "ENOENT") throw error; }
  const created = SessionManager.create(request.workspace.cwd, directory, {
    id: request.session.agentSessionId,
  });
  const generated = created.getSessionFile();
  if (!generated || path.dirname(generated) !== directory) throw new Error("Pi SDK created its session outside the execution directory");
  const header = created.getHeader();
  if (!header) throw new Error("Pi SDK did not create a session header");
  if (header.version !== CURRENT_SESSION_VERSION || header.parentSession !== undefined) {
    throw new Error("Pi SDK created a forked or legacy workflow session");
  }
  const serializedHeader = `${JSON.stringify(header)}\n`;
  if (Buffer.byteLength(serializedHeader, "utf8") > maximumBytes) {
    throw transcriptLimit(maximumBytes);
  }
  const handle = await fs.promises.open(target, "wx", 0o600);
  try {
    await handle.writeFile(serializedHeader, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rm(generated, { force: true });
  const directoryHandle = await fs.promises.open(directory, "r");
  try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
  return boundSessionPersistence(
    SessionManager.open(target, directory, request.workspace.cwd),
    Buffer.byteLength(serializedHeader, "utf8"),
    maximumBytes,
  );
}

/**
 * Pi writes one JSON value and its newline in a synchronous append. A killed
 * worker or full filesystem can still leave only the last line torn. Preserve
 * a complete final value by adding its newline; otherwise discard only that
 * invalid tail before reopening the append-only log.
 */
async function recoverSessionTail(
  filePath: string,
  expected: fs.Stats,
  maximumBytes: number,
): Promise<number> {
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
  );
  try {
    const opened = await handle.stat();
    if (!opened.isFile()
      || opened.dev !== expected.dev
      || opened.ino !== expected.ino
      || opened.size !== expected.size) {
      throw new Error("Persisted Pi session changed while opening");
    }
    if (opened.size === 0) throw new Error("Persisted Pi session is empty");
    const finalByte = Buffer.allocUnsafe(1);
    if ((await handle.read(finalByte, 0, 1, opened.size - 1)).bytesRead !== 1) {
      throw new Error("Persisted Pi session tail could not be read");
    }
    if (finalByte[0] === 0x0a) return opened.size;

    const newline = await findPreviousNewline(handle, opened.size);
    const tailStart = newline + 1;
    const tail = Buffer.allocUnsafe(opened.size - tailStart);
    await readExact(handle, tail, tailStart);
    let parsed: unknown;
    try {
      const text = tail.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(tail)) throw new Error("invalid UTF-8");
      parsed = JSON.parse(text);
    } catch {
      if (newline < 0) throw new Error("Workflow Pi session header is incomplete");
      await handle.truncate(tailStart);
      await handle.sync();
      return tailStart;
    }
    const entry = plainObject(parsed);
    if (!entry || typeof entry.type !== "string"
      || (tailStart > 0 && (entry.type === "session" || typeof entry.id !== "string"))) {
      throw new Error("Workflow Pi session tail is not a valid entry");
    }
    if (opened.size + 1 > maximumBytes) throw transcriptLimit(maximumBytes);
    await handle.write(Buffer.from("\n"), 0, 1, opened.size);
    await handle.sync();
    return opened.size + 1;
  } finally {
    await handle.close();
  }
}

async function findPreviousNewline(
  handle: fs.promises.FileHandle,
  size: number,
): Promise<number> {
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, size));
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - buffer.length);
    const length = end - start;
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    if (bytesRead !== length) throw new Error("Persisted Pi session tail changed while read");
    const index = buffer.subarray(0, length).lastIndexOf(0x0a);
    if (index >= 0) return start + index;
    end = start;
  }
  return -1;
}

async function readExact(
  handle: fs.promises.FileHandle,
  buffer: Buffer,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesRead === 0) throw new Error("Persisted Pi session tail changed while read");
    offset += bytesRead;
  }
}

async function assertPinnedSessionHeader(
  filePath: string,
  expectedId: string,
  expectedCwd: string,
): Promise<void> {
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const buffer = Buffer.allocUnsafe(SESSION_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (newline < 1) throw new Error("Workflow Pi session header is missing or too large");
    let header: unknown;
    try { header = JSON.parse(buffer.subarray(0, newline).toString("utf8")); }
    catch { throw new Error("Workflow Pi session header is invalid JSON"); }
    const value = plainObject(header);
    if (value?.type !== "session"
      || value.version !== CURRENT_SESSION_VERSION
      || value.id !== expectedId
      || value.cwd !== expectedCwd
      || value.parentSession !== undefined) {
      throw new Error("Workflow Pi sessions must be current, local, and parentless");
    }
  } finally {
    await handle.close();
  }
}

function boundSessionPersistence(
  sessionManager: SessionManager,
  initialBytes: number,
  maximumBytes: number,
): SessionManager {
  let persistedBytes = initialBytes;
  const internal = sessionManager as unknown as {
    _appendEntry(entry: SessionEntry): void;
  };
  if (typeof internal._appendEntry !== "function") {
    throw new Error("Pi SDK session append boundary is unavailable");
  }
  const append = internal._appendEntry.bind(sessionManager);
  internal._appendEntry = entry => {
    const priorFailure = transcriptFailures.get(sessionManager);
    if (priorFailure) throw priorFailure;
    const entryBytes = Buffer.byteLength(`${JSON.stringify(entry)}\n`, "utf8");
    if (persistedBytes + entryBytes > maximumBytes) {
      const failure = transcriptLimit(maximumBytes);
      transcriptFailures.set(sessionManager, failure);
      throw failure;
    }
    append(entry);
    persistedBytes += entryBytes;
  };
  return sessionManager;
}

function transcriptLimit(maximumBytes: number): AgentTranscriptStorageLimitError {
  return new AgentTranscriptStorageLimitError(
    `Agent transcript reached its hard ${maximumBytes}-byte append limit`,
  );
}

/** Keep failed or interrupted assistant output as evidence while retrying from its exact parent context. */
export function rewindRetryableAssistantFailure(sessionManager: SessionManager): boolean {
  const branch = sessionManager.getBranch();
  const leaf = branch.at(-1);
  if (!leaf || leaf.type !== "message" || leaf.message.role !== "assistant") return false;
  const message = leaf.message as { stopReason?: unknown; content?: unknown };
  const incompleteToolTurn = message.stopReason === "toolUse"
    && Array.isArray(message.content)
    && message.content.some((entry: any) => entry?.type === "toolCall");
  if ((message.stopReason !== "error" && !incompleteToolTurn) || typeof leaf.parentId !== "string") return false;
  sessionManager.branch(leaf.parentId);
  return true;
}

class WorkerEventStream {
  private sequence = 0;
  private turn = 0;
  private chain: Promise<void> = Promise.resolve();
  private failure?: unknown;
  private readonly toolInputs = new Map<string, JsonValue>();
  meaningfulProgress = false;
  private readonly request: AgentExecutionRequest;
  private readonly protocol: AgentWorkerProtocol;
  private readonly now: () => Date;
  private readonly usage: UsageMeasurement;

  constructor(
    request: AgentExecutionRequest,
    protocol: AgentWorkerProtocol,
    now: () => Date,
    usage: UsageMeasurement,
  ) {
    this.request = request;
    this.protocol = protocol;
    this.now = now;
    this.usage = usage;
  }

  get complete(): boolean { return this.failure === undefined; }

  observe(event: AgentSessionEvent, finish?: AgentFinishRecord): void {
    switch (event.type) {
      case "turn_start":
        this.turn += 1;
        this.enqueue({ type: "model-start", model: this.request.route.model, turn: this.turn });
        break;
      case "turn_end":
        addAssistantUsage(this.usage, event.message);
        const stopReason = assistantStopReason(event.message);
        this.enqueue({
          type: "model-end",
          turn: this.turn,
          usage: usageFromAssistant(event.message),
          ...(stopReason ? { stopReason } : {}),
        });
        break;
      case "message_update":
      case "tool_execution_update":
        break;
      case "tool_execution_start":
        if (event.toolName === "report_progress" || event.toolName === "log_result") {
          this.toolInputs.set(event.toolCallId, safeJson(event.args));
        }
        {
          const preview = toolPreview(event.toolName, event.args);
          this.enqueue({ type: "tool-start", toolCallId: event.toolCallId, toolName: event.toolName, ...(preview ? { preview } : {}) });
        }
        if (event.toolName === "finish_work") this.enqueue({ type: "finish-requested", toolCallId: event.toolCallId });
        break;
      case "tool_execution_end": {
        this.enqueue({ type: "tool-end", toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError });
        const input = this.toolInputs.get(event.toolCallId);
        this.toolInputs.delete(event.toolCallId);
        if (!event.isError) this.semanticToolEvent(event.toolName, input, event.result);
        this.meaningfulProgress ||= !event.isError && event.toolName !== "finish_work" && event.toolName !== "report_progress";
        if (event.toolName === "finish_work" && finish) this.enqueue({ type: "finish-committed", finish });
        break;
      }
      case "compaction_start":
        this.enqueue({ type: "compaction-start" });
        break;
      case "compaction_end":
        this.enqueue({ type: "compaction-end", summaryBytes: Buffer.byteLength(JSON.stringify(event.result ?? "")) });
        break;
      case "auto_retry_start":
        this.enqueue({ type: "provider-retry", delayMs: event.delayMs, message: bounded(event.errorMessage, 2_000) });
        break;
      default:
        break;
    }
  }

  async emit(event: EventPayload): Promise<void> {
    this.enqueue(event);
    await this.drain();
  }

  async drain(): Promise<void> {
    await this.chain;
    if (this.failure) throw this.failure;
  }

  private enqueue(payload: EventPayload): void {
    const event = {
      ...payload,
      executionId: this.request.executionId,
      operationId: this.request.operationId,
      attemptId: this.request.attemptId,
      sequence: ++this.sequence,
      at: this.timestamp(),
    } as AgentEvent;
    this.chain = this.chain.then(() => this.protocol.emit(event)).catch((error) => {
      this.failure ??= error;
    });
  }

  private semanticToolEvent(toolName: string, input: JsonValue | undefined, result: unknown): void {
    if (toolName === "report_progress") {
      const value = plainObject(input);
      if (!value || typeof value.message !== "string") return;
      const metrics = Array.isArray(value.metrics)
        ? value.metrics.flatMap(metric => {
            const item = plainObject(metric);
            return item && typeof item.name === "string" && typeof item.value === "number"
              ? [{
                  name: item.name,
                  value: item.value,
                  ...(typeof item.unit === "string" ? { unit: item.unit } : {}),
                }]
              : [];
          })
        : [];
      this.enqueue({
        type: "progress",
        progress: {
          message: value.message,
          ...(Number.isSafeInteger(value.current) && (value.current as number) >= 0
            ? { current: value.current as number }
            : {}),
          ...(Number.isSafeInteger(value.total) && (value.total as number) >= 0
            ? { total: value.total as number }
            : {}),
          metrics,
        },
      });
      return;
    }
    if (toolName === "log_result") {
      const value = plainObject(input);
      if (value && typeof value.message === "string") {
        this.enqueue({ type: "result-log", message: value.message });
      }
      return;
    }
    if (toolName === "publish_artifact") {
      const artifact = publishedArtifact(result);
      if (artifact) this.enqueue({
        type: "artifact-published",
        artifact,
        ...(artifact.name ? { name: artifact.name } : {}),
      });
    }
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) throw new Error("SDK worker clock returned an invalid date");
    return value.toISOString();
  }
}

function publishedArtifact(value: unknown): (ArtifactRef & { name?: string }) | undefined {
  const result = plainObject(value);
  const details = plainObject(result?.details);
  const artifact = plainObject(details?.artifact);
  if (!artifact
    || typeof artifact.digest !== "string"
    || typeof artifact.kind !== "string"
    || typeof artifact.mediaType !== "string"
    || typeof artifact.bytes !== "number") return undefined;
  return {
    digest: artifact.digest,
    kind: artifact.kind,
    mediaType: artifact.mediaType as ArtifactRef["mediaType"],
    bytes: artifact.bytes,
    ...(typeof artifact.name === "string" ? { name: artifact.name } : {}),
  };
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

type EventPayload = AgentEvent extends infer Event
  ? Event extends AgentEvent ? Omit<Event, "executionId" | "operationId" | "attemptId" | "sequence" | "at"> : never
  : never;

function exactSemanticTools(request: AgentExecutionRequest, supplied: ToolDefinition[]): ToolDefinition[] {
  const suppliedByName = new Map(supplied.map((tool) => [tool.name, tool]));
  if (suppliedByName.size !== supplied.length) throw new Error("Duplicate SDK semantic tool definition");
  const selected: ToolDefinition[] = [];
  for (const descriptor of request.tools) {
    if (TERMINAL_TOOL_NAMES.includes(descriptor.name as typeof TERMINAL_TOOL_NAMES[number]) || descriptor.name === "workflow") {
      throw new Error(`Semantic authority may not override reserved tool ${descriptor.name}`);
    }
    if (BUILTIN_TOOL_NAMES.has(descriptor.name)) continue;
    const custom = suppliedByName.get(descriptor.name);
    if (!custom) throw new Error(`SDK worker has no exact implementation for semantic tool ${descriptor.name}`);
    selected.push(custom);
  }
  const unexpected = selected.filter((tool) => !request.tools.some((descriptor) => descriptor.name === tool.name));
  if (unexpected.length) throw new Error(`SDK worker received unrequested semantic tools: ${unexpected.map((tool) => tool.name).join(", ")}`);
  return selected;
}

function workerInitialToolNames(
  request: AgentExecutionRequest,
): string[] {
  return [...new Set([
    ...request.tools.map(tool => tool.name),
    ...TERMINAL_TOOL_NAMES,
  ])];
}

function workerAdmittedToolNames(
  request: AgentExecutionRequest,
  resourceLoader: ResourceLoader,
): string[] {
  if (resourceLoader.getExtensions().extensions.length) {
    throw new Error("Worker extensions are unsupported");
  }
  return workerInitialToolNames(request);
}


function pinExactActiveTools(
  session: AgentSession,
  expected: string[],
): void {
  if (typeof session.setActiveToolsByName !== "function") {
    throw new Error("Pi SDK active-tool authority is unavailable");
  }
  const wanted = [...new Set(expected)];
  const wantedHash = stableHash([...wanted].sort());
  const setActiveTools = session.setActiveToolsByName.bind(session);
  setActiveTools(wanted);
  session.setActiveToolsByName = requested => {
    if (stableHash([...new Set(requested)].sort()) !== wantedHash) {
      throw new Error(
        "SDK session cannot change admitted active tools",
      );
    }
    setActiveTools(wanted);
  };
}

function assertAdmittedActiveTools(
  session: AgentSession,
  admitted: string[],
  request: AgentExecutionRequest,
): string[] {
  const active = [...session.getActiveToolNames()].sort();
  const admittedNames = new Set(admitted);
  const unexpected = active.filter(name => !admittedNames.has(name));
  const missing = admitted.filter(name =>
    !active.includes(name));
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      unexpected.length > 0
        ? `Pi SDK activated unadmitted tools: ${unexpected.join(", ")}`
        : `Pi SDK deactivated admitted tools: ${missing.join(", ")}`,
    );
  }
  if (active.some(name => FORBIDDEN_WORKER_TOOLS.has(name))) {
    throw new Error("Pi SDK exposed forbidden workflow authority");
  }
  const catalog = new Map(session.getAllTools().map((tool) => [tool.name, tool]));
  if ([...FORBIDDEN_WORKER_TOOLS].some(name => catalog.has(name))) {
    throw new Error("Pi SDK registered forbidden workflow authority");
  }
  for (const descriptor of request.tools) {
    const tool = catalog.get(descriptor.name);
    if (!tool) throw new Error(`Pi SDK omitted admitted tool ${descriptor.name}`);
    const schemaHash = stableHash(tool.parameters).slice(7);
    if (schemaHash !== descriptor.schemaHash) throw new Error(`Pi SDK schema for ${descriptor.name} differs from admitted authority`);
  }
  return active;
}

function assertExactRoute(session: AgentSession, request: AgentExecutionRequest): void {
  const prefix = `${request.route.provider}/`;
  const modelId = request.route.model.startsWith(prefix) ? request.route.model.slice(prefix.length) : "";
  if (!session.model || session.model.provider !== request.route.provider || session.model.id !== modelId) {
    throw new Error(`Pi SDK did not preserve exact pinned model ${request.route.model}`);
  }
  if (session.thinkingLevel !== request.route.thinking) {
    throw new Error(`Pi SDK clamped pinned thinking ${request.route.thinking} to ${session.thinkingLevel}`);
  }
}

function resolvePinnedModel(request: AgentExecutionRequest, modelRuntime: ModelRuntime): SdkModel {
  const prefix = `${request.route.provider}/`;
  if (!request.route.model.startsWith(prefix) || request.route.model.length === prefix.length) {
    throw new Error(`Pinned route model ${request.route.model} does not belong to ${request.route.provider}`);
  }
  const model = modelRuntime.getModel(request.route.provider, request.route.model.slice(prefix.length));
  if (!model) throw new Error(`Pinned model ${request.route.model} is unavailable`);
  if (
    stableJson(snapshotAgentResourceModel(model))
      !== stableJson(request.resources.model)
  ) {
    throw new Error(`Pinned model ${request.route.model} changed metadata`);
  }
  return model;
}

function buildSystemPrompt(request: AgentExecutionRequest): string {
  const context = request.context.entries.map((entry) => `## ${entry.id} (${entry.path})\n${entry.text}`).join("\n\n");
  const filesystems = [
    ...request.evidence.inputs.filter(entry => entry.workspacePath).map(entry =>
      `- Agent ${entry.operationId}: ${entry.workspacePath}`),
    ...request.evidence.joinWorkspaces.map(entry =>
      `- Branch ${entry.scopeId} (${entry.outcome}): ${entry.workspacePath}`),
  ];
  return [
    request.profile.instructions,
    request.workspace.mode === "read-write"
        ? "You are working directly in an isolated writable workspace. Never claim to have edited the live project."
        : request.workspace.workspace.kind === "workspace"
          ? "You are inspecting the current scope workspace through a read-only mount. Project writes will fail."
          : "You are inspecting an immutable workspace checkpoint. Project writes will fail.",
    "Use only the active tools and pinned artifact inputs. No ambient skills, prompts, themes, or context exist.",
    `Your exact instruction remains at ${request.evidence.currentInstruction}. The causal evidence index is ${request.evidence.indexPath}. Save durable notes below ${request.evidence.currentNotes}.`,
    "Incoming handoffs are concise indexes. Inspect incoming filesystems and files lazily instead of asking prompts to repeat them.",
    ...(request.evidence.effects ?? []).map(entry =>
      `Committed ${entry.kind} evidence (${entry.operationPath}): result ${entry.resultPath}; exact artifacts ${entry.artifactsPath}.`),
    filesystems.length
      ? `Full immutable filesystem evidence, mounted read-only:\n${filesystems.join("\n")}\nCommitted handoffs are validated guides, not exhaustive lists. These filesystems also expose auxiliary files and unpublished work. Reading them does not accept or apply their changes. Branches have not been merged into your workspace.`
      : "",
    "When an immutable artifact is required, write it below /outputs and call publish_artifact with its relative path.",
    "Assistant final text is evidence only and never completes this task. Call finish_work with the exact requested schema to complete successfully.",
    context ? `# Pinned project guidance\n${context}` : "",
  ].filter(Boolean).join("\n\n");
}

/** One reminder, not an infrastructure retry or a resumable supervisor pause. */
export async function dispatchSdkAgentInstruction(
  session: AgentSession,
  instruction: AgentExecutionRequest["instruction"],
  canRemind: () => boolean,
): Promise<void> {
  if (instruction.kind === "resume") {
    const last = session.messages.at(-1) as { role?: unknown } | undefined;
    if (last?.role === "assistant") {
      await session.prompt(MISSING_RECEIPT_REMINDER, { expandPromptTemplates: false });
    } else {
      await session.agent.continue();
    }
    return;
  }
  await session.prompt(instruction.task, { expandPromptTemplates: false });
  if (canRemind()) {
    await session.prompt(MISSING_RECEIPT_REMINDER, { expandPromptTemplates: false });
  }
}

async function validateWorkerRequest(config: SdkAgentWorkerConfig): Promise<string> {
  if (!config || typeof config !== "object" || !config.request) throw new TypeError("Invalid SDK worker configuration");
  const runDir = path.resolve(config.runDir);
  const [stat, real] = await Promise.all([fs.promises.lstat(runDir), fs.promises.realpath(runDir)]);
  if (!stat.isDirectory() || stat.isSymbolicLink() || real !== runDir) throw new Error("Unsafe SDK worker run directory");
  if (runDir !== "/state") {
    throw new Error("SDK worker state mount is not canonical");
  }
  if (config.request.route.profileId !== config.request.profile.id) throw new Error("SDK worker route and profile identities differ");
  if (config.request.workspace.authorityHash
    !== config.request.workspace.workspace.authorityHash) {
    throw new Error("SDK worker workspace authority is inconsistent");
  }
  if (
    config.request.evidence.root !== "/inputs"
    || config.request.evidence.currentInstruction
      !== "/inputs/current/instruction.md"
    || config.request.evidence.indexPath !== "/inputs/index.json"
    || config.request.evidence.currentNotes !== "/evidence/current/notes"
  ) {
    throw new Error("SDK worker evidence mount contract changed");
  }
  return runDir;
}

async function assertContainedRealDirectories(root: string, target: string): Promise<void> {
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Pi session directory escapes the run");
  let current = root;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.promises.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Pi session path contains an unsafe directory");
  }
}

function addAssistantUsage(total: UsageMeasurement, message: unknown): void {
  const usage = usageFromAssistant(message);
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  total.cacheReadTokens += usage.cacheReadTokens;
  total.cacheWriteTokens += usage.cacheWriteTokens;
  total.providerRequests += usage.providerRequests;
  total.cost += usage.cost;
  total.complete &&= usage.complete;
}

function usageFromAssistant(message: unknown): UsageMeasurement {
  const object = message && typeof message === "object" ? message as Record<string, any> : {};
  const usage = object.usage && typeof object.usage === "object" ? object.usage : {};
  return {
    inputTokens: nonnegativeInteger(usage.input),
    outputTokens: nonnegativeInteger(usage.output),
    cacheReadTokens: nonnegativeInteger(usage.cacheRead),
    cacheWriteTokens: nonnegativeInteger(usage.cacheWrite),
    providerRequests: object.role === "assistant" ? 1 : 0,
    cost: typeof usage.cost?.total === "number" && Number.isFinite(usage.cost.total) && usage.cost.total >= 0 ? usage.cost.total : 0,
    elapsedMs: 0,
    complete: object.role === "assistant" && usage.input !== undefined && usage.output !== undefined,
  };
}

function assistantStopReason(message: unknown): string | undefined {
  return message && typeof message === "object" && typeof (message as any).stopReason === "string"
    ? bounded((message as any).stopReason, 256)
    : undefined;
}

function lastAssistantFailure(messages: unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as any;
    if (message?.role !== "assistant") continue;
    return message.stopReason === "error" || message.stopReason === "aborted"
      ? String(message.errorMessage ?? `Provider stopped with ${message.stopReason}`)
      : undefined;
  }
  return undefined;
}

function safeJson(value: unknown): JsonValue {
  try { return JSON.parse(JSON.stringify(value ?? null)) as JsonValue; }
  catch { return null; }
}

function bounded(value: string, maximum: number): string {
  return Array.from(value.replace(/[\u0000-\u001f\u007f]/g, " ")).slice(0, maximum).join("") || "Agent worker failed";
}

function nonnegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function elapsedSince(startedAt: number): number {
  return Math.max(0, Math.floor(performance.now() - startedAt));
}
