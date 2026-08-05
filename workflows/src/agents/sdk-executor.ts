import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { zeroUsage } from "../runtime/durable-types.js";
import { toResourceMeasurement, type CgroupMetrics } from "../systemd/cgroup-metrics.js";
import {
  SystemdUserUnitLauncher,
  workflowUnitName,
  type WorkflowUnitHandle,
} from "../systemd/launcher.js";
import {
  proposalProviderUnitPropertyAssignments,
  unitResourcePolicy,
} from "../systemd/unit-properties.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type {
  AgentCancellationReason,
  AgentEventSink,
  AgentExecutionHandle,
  AgentExecutionRequest,
  AgentExecutionResult,
  AgentExecutor,
  AgentExecutorDescriptor,
} from "./executor.js";
import { agentWorkerEntryPath } from "./entry-paths.js";
import { sdkAgentWorkerDescriptor } from "./sdk-descriptor.js";
import type { SdkAgentWorkerConfig } from "./sdk-worker.js";
import {
  AgentSessionSupervisor,
  type AgentSupervisionStore,
  type AgentWorkerCycleExecutor,
} from "./supervisor.js";
import {
  normalizeProposalWriterLaunchPlan,
  type WorkflowProposalWriterLaunchPlan,
} from "../systemd/proposal-writer-lifecycle.js";

const MAX_WORKER_RESULT_BYTES = 1024 * 1024;
const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PACKAGE_ROOT = path.basename(MODULE_ROOT) === "dist" ? path.dirname(MODULE_ROOT) : MODULE_ROOT;

export interface SdkAgentWorkerExecutorOptions {
  nodePath?: string;
  entryPath?: string;
  agentDir?: string;
  launcher?: SystemdUserUnitLauncher;
  maximumInfrastructureFailures?: number;
  backoffMs?: readonly number[];
  supervisionStore?: (request: AgentExecutionRequest) => AgentSupervisionStore;
  /** Focused tests can replace only the physical-cycle boundary. */
  cycleExecutor?: AgentWorkerCycleExecutor;
}

/** The production executor is one supervised logical Pi session. */
export class SdkAgentWorkerExecutor implements AgentExecutor {
  private readonly descriptor = sdkAgentWorkerDescriptor();
  private readonly cycleExecutor: AgentWorkerCycleExecutor;
  private readonly maximumInfrastructureFailures?: number;
  private readonly backoffMs?: readonly number[];
  private readonly supervisionStore?: SdkAgentWorkerExecutorOptions["supervisionStore"];

  constructor(options: SdkAgentWorkerExecutorOptions = {}) {
    this.cycleExecutor = options.cycleExecutor ?? new SystemdSdkCycleExecutor(options);
    this.maximumInfrastructureFailures = options.maximumInfrastructureFailures;
    this.backoffMs = options.backoffMs;
    this.supervisionStore = options.supervisionStore;
  }

  describe(): AgentExecutorDescriptor { return structuredClone(this.descriptor); }

  async start(request: AgentExecutionRequest, sink: AgentEventSink): Promise<AgentExecutionHandle> {
    validateLogicalRequest(request);
    return new AgentSessionSupervisor({
      cycleExecutor: this.cycleExecutor,
      request,
      sink,
      ...(this.supervisionStore ? { store: this.supervisionStore(request) } : {}),
      ...(this.maximumInfrastructureFailures !== undefined
        ? { maximumInfrastructureFailures: this.maximumInfrastructureFailures }
        : {}),
      ...(this.backoffMs ? { backoffMs: this.backoffMs } : {}),
    });
  }
}

export interface AgentSystemdLaunch {
  config: SdkAgentWorkerConfig;
  configPath: string;
  resultPath: string;
  unitId: string;
  argv: string[];
  workingDirectory: string;
  sandbox: {
    network: "host";
    inaccessiblePaths: string[];
    readOnlyPaths: string[];
    readWritePaths: string[];
  };
}

export interface ProposalProviderSystemdLaunch {
  format: "pi-workflow-proposal-provider-launch";
  unitId: string;
  argv: string[];
  workingDirectory: string;
  workspaceMount: {
    source: string;
    destination: "/workspace";
    readOnly: true;
    mountReceiptRequired: true;
  };
  unitProperties: readonly string[];
  writerPlanHash: string;
  launchHash: string;
}

/**
 * Proposal provider shape. This plan has one system service and never names
 * raw W. A reviewed system-service
 * launcher consumes it after revalidating the exact provider idmapped mount.
 */
export function buildProposalProviderSystemdLaunch(
  request: AgentExecutionRequest,
  writerPlanInput: WorkflowProposalWriterLaunchPlan,
  options: {
    nodePath?: string;
    entryPath?: string;
    configPath: string;
  },
): ProposalProviderSystemdLaunch {
  validateLogicalRequest(request);
  const writerPlan = normalizeProposalWriterLaunchPlan(writerPlanInput);
  if (
    request.workspace.mode !== "proposal"
    || path.resolve(request.workspace.root) !== writerPlan.providerViewPath
  ) {
    throw new Error(
      "Proposal provider launch requires the exact read-only W view",
    );
  }
  const nodePath = path.resolve(options.nodePath ?? "/usr/bin/node");
  const entryPath = path.resolve(
    options.entryPath ?? agentWorkerEntryPath(),
  );
  const configPath = path.resolve(options.configPath);
  const relativeCwd = containedRelative(
    request.workspace.root,
    request.workspace.cwd,
    "proposal provider cwd",
  );
  const workingDirectory = relativeCwd
    ? `/workspace/${portable(relativeCwd)}`
    : "/workspace";
  const unitId = agentUnitIdentity(request.runId, request.executionId);
  const unitProperties = proposalProviderUnitPropertyAssignments({
    uid: 1_000,
    gid: 1_000,
  });
  const body = {
    format: "pi-workflow-proposal-provider-launch" as const,
    unitId,
    argv: [
      nodePath,
      "--experimental-transform-types",
      entryPath,
      "--config",
      configPath,
    ],
    workingDirectory,
    workspaceMount: {
      source: writerPlan.providerViewPath,
      destination: "/workspace" as const,
      readOnly: true as const,
      mountReceiptRequired: true as const,
    },
    unitProperties,
    writerPlanHash: writerPlan.planHash,
  };
  return {
    ...body,
    launchHash: stableHash(body),
  };
}

/** Build one systemd-native agent service without a second sandbox runtime. */
export async function buildAgentSystemdLaunch(
  request: AgentExecutionRequest,
  options: {
    nodePath?: string;
    entryPath?: string;
    agentDir?: string;
  } = {},
): Promise<AgentSystemdLaunch> {
  validateLogicalRequest(request);
  const nodePath = path.resolve(options.nodePath ?? "/usr/bin/node");
  const entryPath = path.resolve(options.entryPath ?? agentWorkerEntryPath());
  const agentDir = path.resolve(options.agentDir ?? process.env.PI_CODING_AGENT_DIR
    ?? path.join(process.env.HOME ?? "/", ".pi", "agent"));
  const runDir = runDirectory(request);
  const sessionRoot = path.join(runDir, "sessions", request.executionId);
  const outputRoot = path.join(runDir, "outputs", request.executionId);
  const inputRoot = path.resolve(request.inputs.root);
  await Promise.all([
    realDirectory(runDir, "run"),
    realDirectory(request.workspace.root, "workspace"),
    ensureRealDirectory(sessionRoot),
    ensureRealDirectory(outputRoot),
    ensureRealDirectory(inputRoot),
    fs.promises.access(nodePath, fs.constants.X_OK),
    fs.promises.access(entryPath, fs.constants.R_OK),
  ]);

  containedRelative(
    request.workspace.root,
    request.workspace.cwd,
    "workspace cwd",
  );
  const configPath = path.join(sessionRoot, "worker-config.json");
  const resultPath = path.join(sessionRoot, "worker-result.json");
  const config: SdkAgentWorkerConfig = {
    runDir,
    agentDir,
    credentialMode: "read-only-snapshot",
    resultPath,
    request,
  };
  const home = path.join(sessionRoot, "home");
  await ensureRealDirectory(home);
  const providerEnvironment = operationalProviderEnvironment();
  const nodeCompileCache = await admittedNodeCompileCache();
  const protectedGit = path.join(request.workspace.root, ".git");

  const argv = [
    "/usr/bin/env",
    "-i",
    `HOME=${home}`,
    "PATH=/usr/local/sbin:/usr/local/bin:/usr/bin:/bin",
    "LANG=C.UTF-8",
    "LC_ALL=C.UTF-8",
    `PI_CODING_AGENT_DIR=${agentDir}`,
    "NODE_NO_WARNINGS=1",
    ...(nodeCompileCache
      ? [`NODE_COMPILE_CACHE=${nodeCompileCache}`]
      : []),
    ...Object.entries(providerEnvironment).map(([name, value]) =>
      `${name}=${value}`
    ),
    nodePath,
    "--experimental-transform-types",
    entryPath,
    "--config",
    configPath,
  ];
  return {
    config,
    configPath,
    resultPath,
    unitId: agentUnitIdentity(request.runId, request.executionId),
    argv,
    workingDirectory: request.workspace.cwd,
    sandbox: {
      network: "host",
      inaccessiblePaths: await exists(protectedGit)
        ? [protectedGit]
        : [],
      readOnlyPaths: [
        request.workspace.root,
        inputRoot,
        agentDir,
        PACKAGE_ROOT,
        ...(nodeCompileCache ? [nodeCompileCache] : []),
      ],
      readWritePaths: [sessionRoot, outputRoot],
    },
  };
}

async function admittedNodeCompileCache(): Promise<string | undefined> {
  const releaseHash = process.env.PI_WORKFLOW_RELEASE_HASH;
  if (!releaseHash || !/^sha256:[a-f0-9]{64}$/u.test(releaseHash)) {
    return undefined;
  }
  const target = path.join(
    "/var/cache/pi-workflows/node",
    releaseHash.slice("sha256:".length),
  );
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    real !== target
    || !status.isDirectory()
    || status.isSymbolicLink()
    || status.uid !== 0
    || status.gid !== 0
    || (status.mode & 0o022) !== 0
  ) {
    throw new Error("Workflow Node compile cache has unsafe custody");
  }
  return target;
}

export class SystemdSdkCycleExecutor implements AgentWorkerCycleExecutor {
  private readonly launcher: SystemdUserUnitLauncher;
  private readonly paths: Pick<
    SdkAgentWorkerExecutorOptions,
    "nodePath" | "entryPath" | "agentDir"
  >;

  constructor(options: SdkAgentWorkerExecutorOptions = {}) {
    this.launcher = options.launcher ?? new SystemdUserUnitLauncher(
      (process.geteuid?.() ?? -1) === 0
        ? { systemServiceOwner: { uid: 1_000, gid: 1_000 } }
        : {},
    );
    this.paths = {
      nodePath: options.nodePath,
      entryPath: options.entryPath,
      agentDir: options.agentDir,
    };
  }

  async start(request: AgentExecutionRequest, _sink: AgentEventSink): Promise<AgentExecutionHandle> {
    const launch = await buildAgentSystemdLaunch(request, this.paths);
    await this.launcher.preflight();
    const unit = workflowUnitName("agent", launch.unitId);
    const state = await this.launcher.inspect(unit);
    if (active(state.activeState)) {
      return new ExistingSystemdCycle(this.launcher, unit, request, launch.resultPath);
    }
    if (state.loadState !== "not-found") await this.launcher.collect(unit);
    if (await exists(launch.resultPath)) {
      return new SettledCycle(request, launch.resultPath);
    }
    await writeConfig(launch.configPath, launch.config);
    if ((process.geteuid?.() ?? -1) === 0) {
      await Promise.all([
        chownTree(
          path.dirname(launch.configPath),
          { uid: 1_000, gid: 1_000 },
        ),
        chownTree(
          path.join(runDirectory(request), "outputs", request.executionId),
          { uid: 1_000, gid: 1_000 },
        ),
        chownTree(
          request.inputs.root,
          { uid: 1_000, gid: 1_000 },
        ),
      ]);
    }
    await fs.promises.rm(launch.resultPath, { force: true });
    const service = await this.launcher.launch({
      kind: "agent",
      id: launch.unitId,
      argv: launch.argv,
      workingDirectory: launch.workingDirectory,
      resourcePolicy: unitResourcePolicy("agent", request.safety),
      sandbox: launch.sandbox,
    });
    return new LaunchedSystemdCycle(service, request, launch.resultPath);
  }
}

export interface ProposalSystemdSdkCycleExecutorOptions {
  writerPlan: () => WorkflowProposalWriterLaunchPlan | undefined;
  nodePath?: string;
  entryPath?: string;
  agentDir?: string;
  systemdRunPath?: string;
  systemctlPath?: string;
}

/**
 * Proposal provider cycle. Producer model execution is a system service under
 * the storage UID with only the exact read-only provider view. Receiver and
 * read-only cycles use the same systemd-native executor with their immutable
 * workspace authority.
 */
export class ProposalSystemdSdkCycleExecutor
implements AgentWorkerCycleExecutor {
  private readonly standardCycle: AgentWorkerCycleExecutor;

  constructor(readonly options: ProposalSystemdSdkCycleExecutorOptions) {
    this.standardCycle = new SystemdSdkCycleExecutor(options);
  }

  async start(
    request: AgentExecutionRequest,
    sink: AgentEventSink,
  ): Promise<AgentExecutionHandle> {
    const planInput = this.options.writerPlan();
    if (
      !planInput
      || request.workspace.mode !== "proposal"
      || request.workspace.workspace.objectId
        !== planInput.writableObjectId
    ) {
      return await this.standardCycle.start(request, sink);
    }
    if (
      (process.geteuid?.() ?? -1) !== 1_000
      || (process.getegid?.() ?? -1) !== 1_000
    ) {
      throw new Error(
        "Proposal provider requires the admitted semantic coordinator",
      );
    }
    const plan = normalizeProposalWriterLaunchPlan(planInput);
    if (
      path.resolve(request.workspace.root) !== plan.providerViewPath
      || request.workspace.authorityHash
        !== plan.writableAuthorityHash
    ) {
      throw new Error("Proposal provider request changed writer authority");
    }
    return await this.standardCycle.start(request, sink);
  }
}

abstract class SystemdCycle implements AgentExecutionHandle {
  protected cancelled = false;
  protected settled?: AgentExecutionResult;

  constructor(
    protected readonly request: AgentExecutionRequest,
    protected readonly resultPath: string,
  ) {}

  abstract wait(): Promise<AgentExecutionResult>;
  abstract cancel(reason: AgentCancellationReason): Promise<void>;

  async dispose(): Promise<void> {
    await fs.promises.rm(this.resultPath, { force: true }).catch(() => undefined);
  }

  protected async resultOrFailure(
    summary: string,
    metrics?: CgroupMetrics,
  ): Promise<AgentExecutionResult> {
    if (this.settled) return this.settled;
    const reported = await readWorkerResult(this.resultPath);
    const result = reconcileWorkerResult(this.request, reported, this.cancelled, summary);
    this.settled = metrics
      ? { ...result, resources: toResourceMeasurement(metrics) }
      : result;
    return this.settled;
  }
}

class LaunchedSystemdCycle extends SystemdCycle {
  constructor(
    private readonly service: WorkflowUnitHandle,
    request: AgentExecutionRequest,
    resultPath: string,
  ) { super(request, resultPath); }

  async wait(): Promise<AgentExecutionResult> {
    if (this.settled) return this.settled;
    const completion = await this.service.wait();
    const result = await this.resultOrFailure(
      `SDK worker unit ended with ${completion.outcome}`,
      completion.metrics,
    );
    await this.service.collect().catch(() => undefined);
    return result;
  }

  async cancel(_reason: AgentCancellationReason): Promise<void> {
    if (this.settled || this.cancelled) return;
    this.cancelled = true;
    await this.service.stop(1_000).catch(() => undefined);
  }
}

class ExistingSystemdCycle extends SystemdCycle {
  constructor(
    private readonly launcher: SystemdUserUnitLauncher,
    private readonly unit: string,
    request: AgentExecutionRequest,
    resultPath: string,
  ) { super(request, resultPath); }

  async wait(): Promise<AgentExecutionResult> {
    while (active((await this.launcher.inspect(this.unit)).activeState)) await delay(50);
    const cleanup = await this.launcher.collect(this.unit).catch(() => undefined);
    const result = await this.resultOrFailure(
      "Recovered SDK worker unit emitted no result receipt",
      cleanup?.metrics,
    );
    return result;
  }

  async cancel(_reason: AgentCancellationReason): Promise<void> {
    if (this.settled || this.cancelled) return;
    this.cancelled = true;
    await this.launcher.stop(this.unit, 1_000).catch(() => undefined);
  }
}

class SettledCycle extends SystemdCycle {
  wait(): Promise<AgentExecutionResult> {
    return this.resultOrFailure("Persisted SDK worker result is invalid");
  }
  async cancel(_reason: AgentCancellationReason): Promise<void> { this.cancelled = true; }
}

function validateLogicalRequest(request: AgentExecutionRequest): void {
  if (!request || typeof request !== "object") throw new TypeError("SDK worker request is missing");
  const socketPath = path.resolve(request.protocol.socketPath);
  if (path.basename(socketPath) !== "agent-protocol.sock") throw new Error("SDK worker protocol socket is not canonical");
  const runDir = path.dirname(socketPath);
  if (path.basename(runDir) !== request.runId || !/^flow_[a-f0-9]{32}$/.test(request.runId)) {
    throw new Error("SDK worker request and run directory differ");
  }
  const expectedSession = `sessions/${request.executionId}/session.jsonl`;
  if (request.session.piSessionPath !== expectedSession) throw new Error(`Pi session path must be ${expectedSession}`);
  if (request.workspace.mode === "read-only" && request.tools.some((tool) => tool.mutatesWorkspace)) {
    throw new Error("Read-only SDK agent received a mutating tool");
  }
  if (request.network === "none" && request.tools.some((tool) => tool.usesMediatedNetwork)) {
    throw new Error("Networkless SDK agent received a mediated network tool");
  }
}

function runDirectory(request: AgentExecutionRequest): string {
  return path.dirname(path.resolve(request.protocol.socketPath));
}

function agentUnitIdentity(runId: string, executionId: string): string {
  if (/^agent_[a-f0-9]{32}$/.test(executionId)) return executionId;
  return `agent_${stableHash({ runId, executionId }).slice(7, 39)}`;
}

export function agentWorkerUnitName(runId: string, executionId: string): string {
  return workflowUnitName("agent", agentUnitIdentity(runId, executionId));
}

async function writeConfig(filePath: string, config: SdkAgentWorkerConfig): Promise<void> {
  const temporary = `${filePath}.tmp-${process.pid}`;
  await fs.promises.rm(temporary, { force: true });
  const handle = await fs.promises.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(stableJson(config), "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.rename(temporary, filePath);
  const directory = await fs.promises.open(path.dirname(filePath), "r");
  try { await directory.sync(); } finally { await directory.close(); }
}

async function readWorkerResult(resultPath: string): Promise<AgentExecutionResult | undefined> {
  try {
    const stat = await fs.promises.lstat(resultPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 2 || stat.size > MAX_WORKER_RESULT_BYTES) return undefined;
    const source = await fs.promises.readFile(resultPath, "utf8");
    const lines = source.trim().split("\n");
    if (lines.length !== 1) return undefined;
    return parseWorkerResult(JSON.parse(lines[0]!));
  } catch (error: any) {
    if (error?.code === "ENOENT") return undefined;
    return undefined;
  }
}

function parseWorkerResult(value: unknown): AgentExecutionResult {
  if (!value || typeof value !== "object"
    || !["finished", "yielded", "failed", "paused", "stopped"].includes((value as any).outcome)) {
    throw new Error("SDK worker result is malformed");
  }
  return value as AgentExecutionResult;
}

function reconcileWorkerResult(
  request: AgentExecutionRequest,
  reported: AgentExecutionResult | undefined,
  cancelled: boolean,
  summary: string,
): AgentExecutionResult {
  if (reported?.outcome === "finished") return reported;
  if (reported) return reported;
  if (cancelled) return { outcome: "stopped", usage: zeroUsage(false), transcriptComplete: false };
  return failed(request, summary);
}

function failed(request: AgentExecutionRequest, summary: string): AgentExecutionResult {
  return {
    outcome: "failed",
    reason: {
      category: "infrastructure",
      code: "sdk-worker-process-failed",
      summary: Array.from(summary).slice(0, 2_000).join("") || "SDK worker process failed",
      retryable: true,
      operationId: request.operationId,
    },
    usage: zeroUsage(false),
    transcriptComplete: false,
  };
}

async function ensureRealDirectory(directory: string): Promise<void> {
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  await realDirectory(directory, "persistent mount");
}

async function chownTree(
  target: string,
  owner: { uid: number; gid: number },
): Promise<void> {
  const status = await fs.promises.lstat(target);
  if (status.isDirectory()) {
    for (const entry of await fs.promises.readdir(target)) {
      await chownTree(path.join(target, entry), owner);
    }
  } else if (!status.isFile() && !status.isSymbolicLink()) {
    throw new Error("Systemd-native SDK staging has an unsafe entry");
  }
  await fs.promises.lchown(target, owner.uid, owner.gid);
}

async function realDirectory(directory: string, label: string): Promise<void> {
  const absolute = path.resolve(directory);
  const [stat, real] = await Promise.all([fs.promises.lstat(absolute), fs.promises.realpath(absolute)]);
  if (!stat.isDirectory() || stat.isSymbolicLink() || real !== absolute) throw new Error(`SDK worker ${label} must be a real directory`);
}

/** Exact credential values are process input only and are absent from config, descriptors, and call keys. */
function operationalProviderEnvironment(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "MISTRAL_API_KEY",
    "GROQ_API_KEY",
    "XAI_API_KEY",
    "OPENROUTER_API_KEY",
    "AZURE_OPENAI_API_KEY",
  ]) {
    const value = process.env[name];
    if (value && value.length <= 16_384 && !/[\u0000\r\n]/.test(value)) result[name] = value;
  }
  return result;
}

function containedRelative(rootInput: string, targetInput: string, label: string): string {
  const root = path.resolve(rootInput);
  const target = path.resolve(targetInput);
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes its root`);
  }
  return relative === "." ? "" : relative;
}

function portable(value: string): string { return value.split(path.sep).join("/"); }
function active(state: string): boolean { return ["active", "activating", "deactivating", "reloading"].includes(state); }
async function exists(filePath: string): Promise<boolean> { try { await fs.promises.access(filePath); return true; } catch { return false; } }
function delay(milliseconds: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, milliseconds)); }
