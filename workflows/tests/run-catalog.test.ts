import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WorkflowRunCatalog,
  workflowRunPaths,
} from "../src/persistence/run-catalog.js";
import {
  WorkflowRunDatabaseCorruptionError,
  WorkflowRunDatabaseReader,
} from "../src/persistence/run-database.js";
import type {
  WorkflowRunRecord,
} from "../src/persistence/run-database-types.js";

const temporaryDirectories: string[] = [];
const HASH = `sha256:${"0".repeat(64)}`;

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map(async directory => {
    await fs.promises.rm(directory, { recursive: true, force: true });
    await new WorkflowRunCatalog(directory).listIds();
  }));
});

describe("workflow run catalog cache", () => {
  it("shares unchanged entries and invalidates them on durable changes", async () => {
    const { root, paths, run } = await catalogRun();
    let revision = run.revision;
    const close = vi.fn();
    const open = vi.spyOn(WorkflowRunDatabaseReader, "open")
      .mockImplementation(() => ({
        readRun: () => ({ ...run, revision }),
        close,
      }) as unknown as WorkflowRunDatabaseReader);

    const first = await new WorkflowRunCatalog(root).list();
    first[0]!.run!.status = "failed";
    const unchanged = await new WorkflowRunCatalog(root).list();

    expect(open).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(unchanged[0]?.run?.status).toBe("completed");
    expect(unchanged[0]?.run?.revision).toBe(run.revision);

    revision++;
    await fs.promises.writeFile(`${paths.database}-wal`, "commit");
    const changed = await new WorkflowRunCatalog(root).list();

    expect(open).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(changed[0]?.run?.revision).toBe(revision);
  });

  it("caches stable legacy errors but retries transient failures", async () => {
    const { root, paths, run } = await catalogRun();
    const open = vi.spyOn(WorkflowRunDatabaseReader, "open")
      .mockImplementationOnce(() => {
        throw new WorkflowRunDatabaseCorruptionError(
          "Workflow database uses another format",
        );
      })
      .mockImplementationOnce(() => {
        throw new Error("database is temporarily busy");
      })
      .mockImplementation(() => ({
        readRun: () => run,
        close: vi.fn(),
      }) as unknown as WorkflowRunDatabaseReader);
    const catalog = new WorkflowRunCatalog(root);

    const legacy = await catalog.list();
    const cachedLegacy = await catalog.list();

    expect(legacy[0]?.error).toContain("another format");
    expect(cachedLegacy[0]?.error).toContain("another format");
    expect(open).toHaveBeenCalledOnce();

    await fs.promises.appendFile(paths.database, "repair");
    const transient = await catalog.list();
    const recovered = await catalog.list();

    expect(transient[0]?.error).toContain("temporarily busy");
    expect(recovered[0]?.run?.runId).toBe(run.runId);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("keeps a bounded working set through repeated scans of 1,024 runs", async () => {
    const { catalog, open, runs } = await mockCatalog(Array.from({ length: 1024 }, (_, index) =>
      `flow_${index.toString(16).padStart(32, "0")}`));
    const ids = [...runs.keys()];

    expect(await catalog.list()).toHaveLength(1024);
    expect(open).toHaveBeenCalledTimes(1024);
    for (let pass = 0; pass < 2; pass++) {
      open.mockClear();
      expect(await catalog.list()).toHaveLength(1024);
      // Half the history fits. Scans must reuse it rather than reopening
      // every database, and must not grow the cache to fit all 1,024.
      expect(open).toHaveBeenCalledTimes(512);
    }

    const changedId = ids[0]!;
    runs.get(changedId)!.revision++;
    await fs.promises.writeFile(`${workflowRunPaths(catalog.root, changedId).database}-wal`, "commit");
    open.mockClear();
    const changed = await catalog.list();
    expect(changed.find(entry => entry.runId === changedId)?.run?.revision).toBe(4);
    expect(open).toHaveBeenCalledTimes(513);

    // A focused lookup may replace a cached run; a later scan must retain
    // that newly hot entry even though it occurs at the end of the history.
    const focusedId = ids.at(-1)!;
    await catalog.read(focusedId);
    open.mockClear();
    await catalog.list();
    expect(open).toHaveBeenCalledTimes(512);
    open.mockClear();
    await catalog.read(focusedId);
    expect(open).not.toHaveBeenCalled();
  });

  it("does not let a different catalog's scan evict focused reads", async () => {
    const { root, run } = await catalogRun();
    const cached = new WorkflowRunCatalog(root);
    const { catalog, open } = await mockCatalog(Array.from({ length: 640 }, (_, index) =>
      `flow_${index.toString(16).padStart(32, "0")}`));
    const readRun = open.getMockImplementation()!;
    open.mockImplementation(file => file === workflowRunPaths(root, run.runId).database
      ? { readRun: () => run, close() {} } as unknown as WorkflowRunDatabaseReader
      : readRun(file));
    await cached.read(run.runId);
    await catalog.list();
    open.mockClear();
    expect((await cached.read(run.runId)).run?.runId).toBe(run.runId);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("workflow run lookup", () => {
  const first = `flow_${"a".repeat(32)}`;
  const second = `flow_abcd${"0".repeat(28)}`;
  const third = `flow_${"b".repeat(32)}`;

  it.each([first, first.slice(5)])("resolves exact identity %s without enumerating history", async reference => {
    const { catalog, open } = await mockCatalog([first, second, third]);
    const readdir = vi.spyOn(fs.promises, "readdir");

    expect((await catalog.resolve(reference)).runId).toBe(first);
    expect(open.mock.calls.map(([file]) => file)).toEqual([workflowRunPaths(catalog.root, first).database]);
    expect(readdir).not.toHaveBeenCalled();
    expect((await catalog.resolve(reference)).runId).toBe(first);
    expect(open).toHaveBeenCalledOnce();
    await expect(catalog.resolve(`flow_${"f".repeat(32)}`)).rejects.toThrow("Unknown workflow run");
    expect(readdir).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledOnce();
  });

  it("resolves prefixes by name and opens only the unique match", async () => {
    const { catalog, open } = await mockCatalog([first, second, third]);
    await expect(catalog.resolve("ab")).rejects.toThrow("Invalid workflow run reference");
    await expect(catalog.resolve("flow_a")).rejects.toThrow("Invalid workflow run reference");
    await expect(catalog.resolve("ffff")).rejects.toThrow("Unknown workflow run");
    // Add a second 'aaaa' identity so ambiguity is independent of DB contents.
    const fourth = `flow_aaaa${"c".repeat(28)}`;
    await fs.promises.mkdir(workflowRunPaths(catalog.root, fourth).root);
    await expect(catalog.resolve("aaaa")).rejects.toThrow("Ambiguous workflow run");
    expect(open).not.toHaveBeenCalled();

    expect((await catalog.resolve("bbbb")).runId).toBe(third);
    expect(open.mock.calls.map(([file]) => file)).toEqual([workflowRunPaths(catalog.root, third).database]);
  });

  it("keeps a uniquely named corrupt run resolvable", async () => {
    const { catalog, open } = await mockCatalog([first, third]);
    open.mockImplementation(() => { throw new WorkflowRunDatabaseCorruptionError("invalid run database"); });
    expect(await catalog.resolve("aaaa")).toMatchObject({ runId: first, error: "invalid run database" });
    expect(open).toHaveBeenCalledOnce();
  });

  it("does not follow symlinked roots or run directories, or resolve regular files", async () => {
    const { catalog, open } = await mockCatalog([first]);
    const linked = workflowRunPaths(catalog.root, second).root;
    await fs.promises.symlink(workflowRunPaths(catalog.root, first).root, linked);
    await fs.promises.writeFile(workflowRunPaths(catalog.root, third).root, "not a directory");
    for (const reference of [second, second.slice(5), "abcd", third]) {
      await expect(catalog.resolve(reference)).rejects.toThrow("Unknown workflow run");
    }
    const alias = path.join(catalog.root, "alias");
    await fs.promises.symlink(catalog.root, alias);
    for (const root of [alias, workflowRunPaths(catalog.root, third).root]) {
      await expect(new WorkflowRunCatalog(root).resolve(first)).rejects.toThrow("Unsafe workflow run root");
    }
    const missing = new WorkflowRunCatalog(path.join(catalog.root, "missing"));
    await expect(missing.resolve(first)).rejects.toThrow("Unknown workflow run");
    expect(await missing.listIds()).toEqual([]);
    expect(open).not.toHaveBeenCalled();
  });

  it("computes collision-safe short IDs from names without reading runs or private status", async () => {
    const ids = [`flow_12345678${"0".repeat(24)}`, `flow_12345678ab${"0".repeat(22)}`];
    const { catalog, open } = await mockCatalog(ids);
    const present = vi.spyOn(catalog.privateRuns, "present");
    await fs.promises.mkdir(path.join(catalog.root, "unrelated"));
    await fs.promises.writeFile(path.join(catalog.root, `flow_${"f".repeat(32)}`), "not a run directory");

    expect(await catalog.listIds()).toEqual(ids);
    expect(await catalog.shortId(ids[0]!)).toBe("1234567800");
    expect(await catalog.shortId(ids[1]!)).toBe("12345678ab");
    expect(open).not.toHaveBeenCalled();
    expect(present).not.toHaveBeenCalled();
  });

  it("refreshes private presentation on cached exact lookups", async () => {
    const { catalog, open } = await mockCatalog([first, third]);
    let status: WorkflowRunRecord["status"] = "running";
    const present = vi.spyOn(catalog.privateRuns, "present")
      .mockImplementation(async run => ({ ...run, status }));
    expect((await catalog.resolve(first)).run?.status).toBe("running");
    status = "completed";
    expect((await catalog.resolve(first)).run?.status).toBe("completed");
    expect(open).toHaveBeenCalledOnce();
    expect(present).toHaveBeenCalledTimes(2);
  });
});

async function mockCatalog(ids: readonly string[]) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-run-catalog-"));
  temporaryDirectories.push(root);
  for (let offset = 0; offset < ids.length; offset += 32) {
    await Promise.all(ids.slice(offset, offset + 32).map(async runId => {
      const paths = workflowRunPaths(root, runId);
      await fs.promises.mkdir(paths.root);
      await fs.promises.writeFile(paths.database, "database");
    }));
  }
  const runs = new Map(ids.map(runId => [runId, completedRun(runId)]));
  const open = vi.spyOn(WorkflowRunDatabaseReader, "open").mockImplementation(file => ({
    readRun: () => runs.get(path.basename(path.dirname(file)))!,
    close() {},
  }) as unknown as WorkflowRunDatabaseReader);
  return { catalog: new WorkflowRunCatalog(root), open, runs };
}

async function catalogRun(): Promise<{
  root: string;
  paths: ReturnType<typeof workflowRunPaths>;
  run: WorkflowRunRecord;
}> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-run-catalog-"),
  );
  temporaryDirectories.push(root);
  const runId = `flow_${"a".repeat(32)}`;
  const paths = workflowRunPaths(root, runId);
  await fs.promises.mkdir(paths.root, { recursive: true });
  await fs.promises.writeFile(paths.database, "database");
  return {
    root,
    paths,
    run: completedRun(runId),
  };
}

function completedRun(runId: string): WorkflowRunRecord {
  const at = "2026-04-01T00:00:00.000Z";
  return {
    runId,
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
      projectRoot: "/project",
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
