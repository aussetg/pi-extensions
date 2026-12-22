import { fork, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeShellCommand,
  conservativeShellAnalysis,
  resolveShellAnalysisLimits,
} from "./analyze.ts";
import { restoreShellAnalysisEventCwds } from "./normalize.ts";
import type {
  Shell,
  ShellAnalysis,
  ShellAnalysisLimits,
  ShellAnalysisOptions,
} from "./types.ts";

type TimerHandle = ReturnType<typeof setTimeout> & {
  unref?: () => void;
};

type NormalizedShellAnalysisOptions = {
  shell: Shell;
  cwd: string;
  env: Record<string, string>;
  limits: ShellAnalysisLimits;
};

type ShellAnalysisInput = {
  command: string;
  options?: ShellAnalysisOptions;
};

type WorkerJob = {
  command: string;
  options: NormalizedShellAnalysisOptions;
};

type WorkerResponse = {
  id?: number;
  analyses?: ShellAnalysis[];
  /** Per-analysis event cwds; the cwd side table does not survive IPC. */
  eventCwds?: unknown[];
  error?: string;
};

type WorkerBatchResult = {
  analyses: ShellAnalysis[];
  cacheable: boolean;
};

type PendingBatch = {
  jobs: WorkerJob[];
  resolve: (result: WorkerBatchResult) => void;
  timeout: TimerHandle;
};

type WorkerClient = {
  child: ChildProcess;
  nextId: number;
  pending: Map<number, PendingBatch>;
  retired: boolean;
};

type ShellAnalysisServiceState = {
  client?: WorkerClient;
  analyses: Map<string, ShellAnalysis>;
  requests: Map<string, Promise<ShellAnalysis>>;
  generation: number;
  synchronousForTests: boolean;
  workerStarts: number;
  workerBatches: number;
  workerJobs: number;
  cacheHits: number;
  workerRestarts: number;
  workerTimeouts: number;
  workerCrashes: number;
  transportFallbackBatches: number;
  transportFallbackJobs: number;
};

type WorkerRestartReason = "reset" | "timeout" | "transport_failure" | "crash";

const analysisWorkerPath = fileURLToPath(
  new URL("./analysis-worker.mjs", import.meta.url),
);
const DEFAULT_WORKER_TIMEOUT_MS = 5_000;
const SHELL_ANALYSIS_CACHE_MAX_ENTRIES = 512;
const GLOBAL_SHELL_ANALYSIS_STATE_KEY = "__piRichToolsShellAnalysisServiceState";

/**
 * Return a settled analysis without starting work.
 *
 * Renderers use this synchronous view only after extension event handlers have
 * awaited the worker. A miss must remain conservative: rendering is not
 * allowed to turn an asynchronous cache miss back into main-thread parsing.
 */
export function cachedShellAnalysis(
  command: string,
  options: ShellAnalysisOptions = {},
): ShellAnalysis | undefined {
  const normalized = normalizeOptions(options);
  const key = analysisKey(command, normalized);
  const state = serviceState();
  const cached = state.analyses.get(key);
  if (cached) {
    state.cacheHits += 1;
    touchAnalysis(state, key, cached);
    return cached;
  }

  if (!state.synchronousForTests) return undefined;

  const analysis = analyzeShellCommand(command, normalized);
  rememberAnalysis(state, key, analysis);
  return analysis;
}

export async function requestShellAnalysis(
  command: string,
  options: ShellAnalysisOptions = {},
): Promise<ShellAnalysis> {
  const analyses = await requestShellAnalyses([{ command, options }]);
  return analyses[0] ?? conservativeShellAnalysis(command);
}

/**
 * Analyze a set of commands in one IPC round-trip.
 *
 * Session restoration uses this to avoid one child-process message per
 * historical tool call. Duplicate and already-settled requests are folded
 * before the batch reaches the worker.
 */
export async function requestShellAnalyses(
  inputs: ShellAnalysisInput[],
): Promise<ShellAnalysis[]> {
  if (inputs.length === 0) return [];

  const state = serviceState();
  const prepared = inputs.map((input) => {
    const options = normalizeOptions(input.options ?? {});
    return {
      command: input.command,
      options,
      key: analysisKey(input.command, options),
    };
  });

  const promisesByKey = new Map<string, Promise<ShellAnalysis>>();
  const fresh: Array<WorkerJob & { key: string }> = [];
  const freshKeys = new Set<string>();

  for (const input of prepared) {
    if (promisesByKey.has(input.key)) continue;

    const cached = state.analyses.get(input.key);
    if (cached) {
      state.cacheHits += 1;
      touchAnalysis(state, input.key, cached);
      promisesByKey.set(input.key, Promise.resolve(cached));
      continue;
    }

    const pending = state.requests.get(input.key);
    if (pending) {
      promisesByKey.set(input.key, pending);
      continue;
    }

    if (state.synchronousForTests) {
      const analysis = analyzeShellCommand(input.command, input.options);
      rememberAnalysis(state, input.key, analysis);
      promisesByKey.set(input.key, Promise.resolve(analysis));
      continue;
    }

    if (!freshKeys.has(input.key)) {
      freshKeys.add(input.key);
      fresh.push(input);
    }
  }

  if (fresh.length > 0) {
    const generation = state.generation;
    const batch = requestFromWorker(
      fresh.map(({ command, options }) => ({ command, options })),
    );

    for (let index = 0; index < fresh.length; index += 1) {
      const input = fresh[index]!;
      const outcome = batch.then((result) => ({
        analysis: result.analyses[index] ??
          conservativeShellAnalysis(input.command),
        cacheable:
          result.cacheable &&
          result.analyses[index] !== undefined,
      }));
      const request = outcome.then(({ analysis }) => analysis);
      state.requests.set(input.key, request);
      promisesByKey.set(input.key, request);

      const settle = (analysis: ShellAnalysis, cacheable: boolean) => {
        if (state.generation !== generation) return;
        if (state.requests.get(input.key) === request) {
          state.requests.delete(input.key);
        }
        if (cacheable) rememberAnalysis(state, input.key, analysis);
      };
      void outcome.then(
        ({ analysis, cacheable }) => settle(analysis, cacheable),
        () => settle(conservativeShellAnalysis(input.command), false),
      );
    }
  }

  return Promise.all(
    prepared.map((input) =>
      promisesByKey.get(input.key) ??
      Promise.resolve(conservativeShellAnalysis(input.command))
    ),
  );
}

/**
 * A prepared execution analysis may be reused with the actual spawn
 * environment only when every shell variable that can affect this command has
 * the same value. Extra Pi session variables are irrelevant unless referenced.
 */
export function shellAnalysisEnvironmentsMatch(
  command: string,
  prepared: Readonly<Record<string, string | undefined>>,
  actual: Readonly<Record<string, string | undefined>>,
): boolean {
  for (const name of shellEnvironmentDependencies(command)) {
    if (prepared[name] !== actual[name]) return false;
  }
  return true;
}

export function useSynchronousShellAnalysisForTests(): void {
  serviceState().synchronousForTests = true;
}

/**
 * Drop runtime-owned state when extensions reload so a persistent child never
 * keeps executing an older on-disk analyzer.
 */
export function resetShellAnalysisService(): void {
  const state = serviceState();
  state.generation += 1;
  state.analyses.clear();
  state.requests.clear();
  if (state.client) restartWorker(state.client, "reset");
}

/**
 * Snapshot worker activity and failures.
 *
 * Failure-initiated restarts are counted when the current worker is retired;
 * its replacement starts lazily on the next request. Explicit service resets
 * and abort-local conservative analyses are not transport failures.
 */
export function shellAnalysisServiceStats(): {
  workerStarts: number;
  workerBatches: number;
  workerJobs: number;
  cacheHits: number;
  workerRestarts: number;
  workerTimeouts: number;
  workerCrashes: number;
  transportFallbackBatches: number;
  transportFallbackJobs: number;
  cachedAnalyses: number;
  pendingRequests: number;
} {
  const state = serviceState();
  return {
    workerStarts: state.workerStarts,
    workerBatches: state.workerBatches,
    workerJobs: state.workerJobs,
    cacheHits: state.cacheHits,
    workerRestarts: state.workerRestarts,
    workerTimeouts: state.workerTimeouts,
    workerCrashes: state.workerCrashes,
    transportFallbackBatches: state.transportFallbackBatches,
    transportFallbackJobs: state.transportFallbackJobs,
    cachedAnalyses: state.analyses.size,
    pendingRequests: state.requests.size,
  };
}

export function resetShellAnalysisServiceForTests(): void {
  const state = serviceState();
  state.generation += 1;
  state.synchronousForTests = false;
  state.analyses.clear();
  state.requests.clear();
  state.workerStarts = 0;
  state.workerBatches = 0;
  state.workerJobs = 0;
  state.cacheHits = 0;
  state.workerRestarts = 0;
  state.workerTimeouts = 0;
  state.workerCrashes = 0;
  state.transportFallbackBatches = 0;
  state.transportFallbackJobs = 0;
  if (state.client) restartWorker(state.client, "reset");
}

function requestFromWorker(jobs: WorkerJob[]): Promise<WorkerBatchResult> {
  const state = serviceState();
  const client = getWorkerClient();
  const requestId = client.nextId++;
  state.workerBatches += 1;
  state.workerJobs += jobs.length;

  refWorker(client);
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      const pending = client.pending.get(requestId);
      if (!pending) return;
      client.pending.delete(requestId);
      resolveTransportFallback(pending);
      restartWorker(client, "timeout");
    }, workerTimeoutMs()) as TimerHandle;
    timeout.unref?.();

    client.pending.set(requestId, { jobs, resolve, timeout });
    try {
      client.child.send?.(
        { id: requestId, jobs },
        (error: Error | null) => {
          if (error) restartWorker(client, "transport_failure");
        },
      );
    } catch {
      restartWorker(client, "transport_failure");
    }
  });
}

function getWorkerClient(): WorkerClient {
  const state = serviceState();
  if (state.client) return state.client;

  const child = fork(analysisWorkerPath, [], {
    execPath: workerNodePath(),
    execArgv: [],
    env: {
      ...process.env,
      PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER: "1",
    },
    serialization: "json",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const client: WorkerClient = {
    child,
    nextId: 1,
    pending: new Map(),
    retired: false,
  };
  state.client = client;
  state.workerStarts += 1;

  child.on("message", (message: unknown) => {
    const response = normalizeWorkerResponse(message);
    if (!response || typeof response.id !== "number") return;
    const pending = client.pending.get(response.id);
    if (!pending) return;

    clearTimeout(pending.timeout);
    client.pending.delete(response.id);
    if (response.error || response.analyses?.length !== pending.jobs.length) {
      resolveTransportFallback(pending);
    } else {
      response.analyses.forEach((analysis, index) =>
        restoreShellAnalysisEventCwds(analysis, response.eventCwds?.[index])
      );
      pending.resolve({ analyses: response.analyses, cacheable: true });
    }
    maybeUnrefWorker(client);
  });
  child.on("exit", () => {
    if (!client.retired) restartWorker(client, "crash");
  });
  child.on("error", () => restartWorker(client, "crash"));

  maybeUnrefWorker(client);
  return client;
}

function normalizeWorkerResponse(message: unknown): WorkerResponse | undefined {
  if (!message || typeof message !== "object") return undefined;
  const response = message as WorkerResponse;
  if (typeof response.id !== "number") return undefined;
  if (response.analyses !== undefined && !Array.isArray(response.analyses)) {
    return undefined;
  }
  return response;
}

function restartWorker(
  client: WorkerClient,
  reason: WorkerRestartReason,
): void {
  if (client.retired) return;
  client.retired = true;

  const state = serviceState();
  if (state.client === client) state.client = undefined;
  if (reason !== "reset") state.workerRestarts += 1;
  if (reason === "timeout") state.workerTimeouts += 1;
  if (reason === "crash") state.workerCrashes += 1;

  settleAllRequests(client, reason !== "reset");
  if (client.child.exitCode === null && client.child.signalCode === null) {
    client.child.kill();
  }
}

function settleAllRequests(
  client: WorkerClient,
  countTransportFallbacks: boolean,
): void {
  for (const pending of client.pending.values()) {
    clearTimeout(pending.timeout);
    if (countTransportFallbacks) {
      resolveTransportFallback(pending);
    } else {
      pending.resolve(fallbackBatchResult(pending.jobs));
    }
  }
  client.pending.clear();
}

function resolveTransportFallback(pending: PendingBatch): void {
  const state = serviceState();
  state.transportFallbackBatches += 1;
  state.transportFallbackJobs += pending.jobs.length;
  pending.resolve(fallbackBatchResult(pending.jobs));
}

function fallbackBatchResult(jobs: WorkerJob[]): WorkerBatchResult {
  return {
    analyses: jobs.map((job) => conservativeShellAnalysis(job.command)),
    cacheable: false,
  };
}

function refWorker(client: WorkerClient): void {
  client.child.ref?.();
  client.child.channel?.ref?.();
}

function maybeUnrefWorker(client: WorkerClient): void {
  if (client.pending.size > 0) return;
  client.child.unref?.();
  client.child.channel?.unref?.();
}

function workerNodePath(): string {
  return process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_NODE?.trim() || "node";
}

function workerTimeoutMs(): number {
  const parsed = Number.parseInt(
    process.env.PI_RICH_TOOLS_SHELL_ANALYSIS_WORKER_TIMEOUT_MS ?? "",
    10,
  );
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_WORKER_TIMEOUT_MS;
}

function normalizeOptions(
  options: ShellAnalysisOptions,
): NormalizedShellAnalysisOptions {
  const source = options.env ?? process.env;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (typeof value === "string") env[name] = value;
  }

  return {
    shell: options.shell ?? "bash",
    cwd: path.resolve(options.cwd ?? process.cwd()),
    env,
    limits: resolveShellAnalysisLimits(options.limits),
  };
}

function analysisKey(
  command: string,
  options: NormalizedShellAnalysisOptions,
): string {
  const env = Object.entries(options.env).sort(([left], [right]) =>
    left.localeCompare(right)
  );
  return JSON.stringify([
    command,
    options.shell,
    options.cwd,
    options.limits.maxCommandChars,
    options.limits.maxAstNodes,
    options.limits.maxPipelineStages,
    options.limits.maxExpandedWords,
    options.limits.maxEvents,
    env,
  ]);
}

function rememberAnalysis(
  state: ShellAnalysisServiceState,
  key: string,
  analysis: ShellAnalysis,
): void {
  touchAnalysis(state, key, analysis);
  while (state.analyses.size > SHELL_ANALYSIS_CACHE_MAX_ENTRIES) {
    const oldest = state.analyses.keys().next().value;
    if (typeof oldest !== "string") break;
    state.analyses.delete(oldest);
  }
}

function touchAnalysis(
  state: ShellAnalysisServiceState,
  key: string,
  analysis: ShellAnalysis,
): void {
  state.analyses.delete(key);
  state.analyses.set(key, analysis);
}

function serviceState(): ShellAnalysisServiceState {
  const scope = globalThis as typeof globalThis & {
    [GLOBAL_SHELL_ANALYSIS_STATE_KEY]?: ShellAnalysisServiceState;
  };
  scope[GLOBAL_SHELL_ANALYSIS_STATE_KEY] ??= {
    analyses: new Map(),
    requests: new Map(),
    generation: 0,
    synchronousForTests: false,
    workerStarts: 0,
    workerBatches: 0,
    workerJobs: 0,
    cacheHits: 0,
    workerRestarts: 0,
    workerTimeouts: 0,
    workerCrashes: 0,
    transportFallbackBatches: 0,
    transportFallbackJobs: 0,
  };
  const state = scope[GLOBAL_SHELL_ANALYSIS_STATE_KEY];
  state.analyses ??= new Map();
  state.requests ??= new Map();
  state.generation ??= 0;
  state.synchronousForTests ??= false;
  state.workerStarts ??= 0;
  state.workerBatches ??= 0;
  state.workerJobs ??= 0;
  state.cacheHits ??= 0;
  state.workerRestarts ??= 0;
  state.workerTimeouts ??= 0;
  state.workerCrashes ??= 0;
  state.transportFallbackBatches ??= 0;
  state.transportFallbackJobs ??= 0;
  return state;
}

function shellEnvironmentDependencies(command: string): Set<string> {
  const names = new Set(["HOME", "OLDPWD", "CDPATH", "IFS"]);
  for (const match of command.matchAll(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|(?:env\.)?([A-Za-z_][A-Za-z0-9_]*))/g,
  )) {
    const name = match[1] ?? match[2];
    if (name) names.add(name);
  }
  return names;
}
