import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  WorkflowRunCatalog,
  workflowRunPaths,
  type WorkflowRunCatalogEntry,
} from "../src/persistence/run-catalog.js";
import {
  WorkflowRunDatabaseReader,
} from "../src/persistence/run-database.js";
import type {
  WorkflowNamedClient,
  WorkflowRunSummary,
} from "../src/runtime/named-workflow-types.js";
import {
  WorkflowConsoleActionDispatcher,
} from "../src/ui/workflow-console-actions.js";
import type {
  WorkflowRunRecord,
} from "../src/persistence/run-database-types.js";
import {
  WorkflowConsoleComponent,
  type WorkflowConsoleRunSummary,
  type WorkflowConsoleSnapshot,
  type WorkflowConsoleTheme,
  type WorkflowConsoleViewState,
} from "../src/ui/workflow-console.js";
import {
  WorkflowConsoleReadModel,
} from "../src/ui/workflow-console-read-model.js";

const temporaryDirectories: string[] = [];
const HASH = `sha256:${"0".repeat(64)}`;
const THEME: WorkflowConsoleTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: text => text,
};

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.promises.rm(directory, { recursive: true, force: true })));
});

describe("workflow console lazy run details", () => {
  it("builds the run list without reading invocation snapshots", async () => {
    const projectRoot = await temporaryDirectory();
    const run = completedRun(projectRoot);
    const catalog = new StaticCatalog([{
      runId: run.runId,
      paths: workflowRunPaths(path.join(projectRoot, "missing-runs"), run.runId),
      run,
    }]);
    const reader = new WorkflowConsoleReadModel({
      catalog,
      registry: {
        list: () => [],
        listInvalid: () => [],
      },
    });

    const snapshot = await reader.read({
      projectRoot,
      projectTrusted: true,
    });

    expect(snapshot.runs).toEqual([expect.objectContaining({
      runId: run.runId,
      status: "completed",
      summary: "Completed",
    })]);
    expect(snapshot.coverage.runs.included).toBe(1);
    expect(snapshot.coverage.runs.unreadable).toBe(0);
    await expect(reader.readRunDetail(
      { projectRoot, projectTrusted: true },
      run.runId,
    )).rejects.toThrow();
  });

  it("requests details only for the selected run and shows loading failures", () => {
    const first = runSummary("1", 1);
    const second = runSummary("2", 4);
    const selected: WorkflowConsoleRunSummary[] = [];
    const component = new WorkflowConsoleComponent({
      snapshot: consoleSnapshot([first, second]),
      theme: THEME,
      viewportRows: 24,
      onRunSelection: run => selected.push(run),
    });

    expect(component.selectedRunForDetail()).toBe(first);
    expect(component.render(120).join("\n")).toContain(
      "Loading run details…",
    );

    component.handleInput("j");

    expect(component.selectedRunForDetail()).toBe(second);
    expect(selected).toEqual([second]);

    component.setRunDetailError(
      second.runId,
      second.revision,
      second.databaseVersion,
      "broken",
    );
    expect(component.render(120).join("\n")).toContain(
      "Unable to load run details.",
    );

    const changed = { ...second, revision: second.revision + 1 };
    component.setSnapshot(consoleSnapshot([first, changed]));
    expect(selected.at(-1)).toEqual(changed);
    expect(component.render(120).join("\n")).toContain(
      "Loading run details…",
    );

    const databaseChanged = {
      ...changed,
      databaseVersion: changed.databaseVersion + 1,
    };
    component.setSnapshot(consoleSnapshot([first, databaseChanged]));
    expect(selected.at(-1)).toEqual(databaseChanged);
  });

  it("restores navigation by stable identity after a dialog", () => {
    const first = runSummary("1", 1);
    const second = runSummary("2", 2);
    const inserted = runSummary("3", 3);
    const initialState: WorkflowConsoleViewState = {
      section: "runs",
      focus: "list",
      narrowDetail: true,
      selectedKeys: { runs: second.runId },
      detailOffset: 7,
    };
    const component = new WorkflowConsoleComponent({
      snapshot: consoleSnapshot([inserted, first, second]),
      theme: THEME,
      viewportRows: 24,
      initialState,
    });

    expect(component.selectedRunForDetail()).toBe(second);
    expect(component.captureViewState()).toEqual(initialState);
  });

  it("does not perform a duplicate refresh after a committed action", async () => {
    const run = { ...runSummary("1", 1), status: "running" as const };
    const snapshot = consoleSnapshot([run]);
    const readSnapshot = vi.fn().mockResolvedValue(snapshot);
    const pause = vi.fn().mockResolvedValue(namedSummary(run, "paused"));
    const notify = vi.fn();
    const dispatcher = new WorkflowConsoleActionDispatcher({
      workflows: { pause } as unknown as WorkflowNamedClient,
      context: { ui: { notify } } as unknown as ExtensionContext,
      readSnapshot,
    });

    const outcome = await dispatcher.dispatch({
      kind: "pause",
      runId: run.runId,
    });

    expect(outcome.status).toBe("committed");
    expect(readSnapshot).toHaveBeenCalledOnce();
    expect(pause).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("Pause committed"),
      "info",
    );
  });

  it("releases the hidden console only after stop confirmation, before the backend finishes", async () => {
    const run = { ...runSummary("1", 1), status: "running" as const, privateExecution: true as const };
    let confirm!: (value: boolean) => void, complete!: (value: WorkflowRunSummary) => void;
    const pending = vi.fn(), stop = vi.fn(() => new Promise<WorkflowRunSummary>(resolve => { complete = resolve; }));
    const dispatcher = new WorkflowConsoleActionDispatcher({
      workflows: { stop } as unknown as WorkflowNamedClient,
      context: { ui: { confirm: () => new Promise<boolean>(resolve => { confirm = resolve; }), notify: vi.fn() } } as unknown as ExtensionContext,
      readSnapshot: async () => consoleSnapshot([run]),
      onActionPending: pending,
    });
    const action = dispatcher.dispatch({ kind: "stop", runId: run.runId });
    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"));
    expect(pending).not.toHaveBeenCalled();
    confirm(true);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(pending).toHaveBeenCalledOnce();
    complete(namedSummary(run, "stopped"));
    expect(await action).toMatchObject({ status: "committed" });
  });

  it("reuses unchanged summaries and invalidates them on a SQLite data version change", async () => {
    const projectRoot = await temporaryDirectory();
    const run = completedRun(projectRoot);
    const catalog = new StaticCatalog([{
      runId: run.runId,
      paths: workflowRunPaths(path.join(projectRoot, "runs"), run.runId),
      run,
    }]);
    let dataVersion = 17;
    const database = {
      dataVersion: () => dataVersion,
      close: vi.fn(),
    };
    const open = vi.spyOn(WorkflowRunDatabaseReader, "open")
      .mockReturnValue(database as unknown as WorkflowRunDatabaseReader);
    const reader = new WorkflowConsoleReadModel({
      catalog,
      registry: {
        list: () => [],
        listInvalid: () => [],
      },
    });

    try {
      const request = { projectRoot, projectTrusted: true };
      const first = await reader.read(request);
      const unchanged = await reader.read(request);

      expect(unchanged.runs[0]).toBe(first.runs[0]);
      expect(unchanged.runs[0]?.databaseVersion).toBe(1);

      dataVersion++;
      const changed = await reader.read(request);

      expect(changed.runs[0]).not.toBe(first.runs[0]);
      expect(changed.runs[0]?.revision).toBe(first.runs[0]?.revision);
      expect(changed.runs[0]?.databaseVersion).toBe(2);
    } finally {
      reader.close();
      open.mockRestore();
    }
    expect(database.close).toHaveBeenCalledOnce();
  });

  it("emits change edges for watched run databases", async () => {
    const projectRoot = await temporaryDirectory();
    const run = completedRun(projectRoot);
    const paths = workflowRunPaths(
      path.join(projectRoot, "runs"),
      run.runId,
    );
    await fs.promises.mkdir(paths.root, { recursive: true });
    await fs.promises.writeFile(paths.database, "");
    const catalog = new StaticCatalog([{ runId: run.runId, paths, run }]);
    const database = {
      dataVersion: () => 1,
      close: vi.fn(),
    };
    const open = vi.spyOn(WorkflowRunDatabaseReader, "open")
      .mockReturnValue(database as unknown as WorkflowRunDatabaseReader);
    const reader = new WorkflowConsoleReadModel({
      catalog,
      registry: {
        list: () => [],
        listInvalid: () => [],
      },
    });

    try {
      await reader.read({ projectRoot, projectTrusted: true });
      const changed = new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("Workflow console change edge timed out")),
          2_000,
        );
        const unsubscribe = reader.subscribeChanges(() => {
          clearTimeout(timeout);
          unsubscribe();
          resolve();
        });
      });

      await fs.promises.writeFile(`${paths.database}-wal`, "commit");
      await changed;
    } finally {
      reader.close();
      open.mockRestore();
    }
    expect(database.close).toHaveBeenCalledOnce();
  });
});

class StaticCatalog extends WorkflowRunCatalog {
  constructor(private readonly entries: WorkflowRunCatalogEntry[]) {
    super(path.dirname(entries[0]?.paths.root ?? os.tmpdir()));
  }

  override async list(): Promise<WorkflowRunCatalogEntry[]> {
    return this.entries;
  }
}

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-console-"),
  );
  temporaryDirectories.push(directory);
  return await fs.promises.realpath(directory);
}

function completedRun(projectRoot: string): WorkflowRunRecord {
  const at = "2026-04-01T00:00:00.000Z";
  return {
    runId: `flow_${"a".repeat(32)}`,
    revision: 3,
    workflow: {
      id: "builtin:coding",
      name: "coding",
      sourceHash: HASH,
      definitionHash: HASH,
      snapshotHash: HASH,
      runtimeApiHash: HASH,
    },
    invocationHash: HASH,
    resourcesHash: HASH,
    projectBindingHash: HASH,
    routeSnapshotHash: HASH,
    staticResourcesHash: HASH,
    contextIdentityHash: HASH,
    storagePolicyHash: HASH,
    launch: {
      authority: "user",
      exposure: "model",
      policyHash: HASH,
      projectTrusted: true,
    },
    origin: {
      kind: "interactive",
      authority: "user",
      mode: "async",
      sessionId: "session",
      projectRoot,
    },
    capabilities: [],
    safety: {
      concurrency: 1,
      maximumAgentLaunches: 1,
      memoryBytes: 1,
      tasks: 1,
      cpuQuotaPercent: 1,
      cpuWeight: 1,
      outputBytes: 1,
      commandTimeoutMs: 1,
      runWallClockMs: 1,
      agentWallClockMs: 1,
      inferenceRequestsPerAgent: 1,
      inferenceCostStopCents: 1,
      inferenceTimeoutMs: 1,
    },
    status: "completed",
    rootScopeId: "scope_root",
    createdAt: at,
    startedAt: at,
    updatedAt: at,
    endedAt: at,
  };
}

function runSummary(suffix: string, revision: number): WorkflowConsoleRunSummary {
  const at = "2026-04-01T00:00:00.000Z";
  return {
    runId: `flow_${suffix.repeat(32)}`,
    shortRunId: suffix.repeat(8),
    workflowId: "builtin:coding",
    workflowName: "coding",
    revision,
    databaseVersion: revision,
    status: "completed",
    summary: "Completed",
    requiresAttention: false,
    createdAt: at,
    startedAt: at,
    updatedAt: at,
    endedAt: at,
  };
}

function namedSummary(
  run: WorkflowConsoleRunSummary,
  status: WorkflowRunSummary["status"],
): WorkflowRunSummary {
  return {
    runId: run.runId,
    shortRunId: run.shortRunId,
    workflowId: run.workflowId,
    workflowName: run.workflowName,
    status,
    revision: run.revision + 1,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

function consoleSnapshot(
  runs: readonly WorkflowConsoleRunSummary[],
): WorkflowConsoleSnapshot {
  return {
    projectLabel: "project",
    observedAt: "2026-04-01T00:00:00.000Z",
    runs,
    definitions: [],
    attention: [],
  };
}
