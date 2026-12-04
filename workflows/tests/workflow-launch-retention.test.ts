import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { WorkflowRunCatalog, workflowRunPaths } from "../src/persistence/run-catalog.js";
import { WorkflowRunDatabaseReader } from "../src/persistence/run-database.js";
import type { WorkflowRunRecord } from "../src/persistence/run-database-types.js";
import type { WorkflowRegistry } from "../src/registry/structured-workflows.js";
import {
  WorkflowCoordinatorAlreadyRunningError,
  type WorkflowCoordinatorRuntime,
} from "../src/runtime/coordinator-service.js";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";
import { materializeWorkflowRun } from "../src/runtime/workflow-run-materializer.js";

vi.mock("../src/runtime/workflow-launch-template.js", () => ({
  prepareWorkflowLaunchTemplate: vi.fn(async () => ({
    invocation: { launch: { projectTrusted: true } },
  })),
}));
vi.mock("../src/runtime/workflow-run-materializer.js", () => ({
  DEFAULT_WORKFLOW_SAFETY_CONFIGURATION: {},
  materializeWorkflowRun: vi.fn(),
}));

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
});

describe("published workflow launch retention", () => {
  it.each(["ordinary", "project-reading"] as const)(
    "retains %s authority when the launch acknowledgment is lost",
    async kind => {
      const failure = new Error("launch acknowledgment lost");
      const fixture = await preparedLaunch(kind);
      fixture.launch.mockImplementation(async () => {
        await fs.promises.writeFile(
          path.join(fixture.paths.root, "coordinator-started"),
          "execution may already be running",
        );
        throw failure;
      });

      const error = await fixture.invoke().then(
        () => { throw new Error("Expected launch rejection"); },
        error => error as Error,
      );
      await fixture.assertRetained();
      expect(error).toMatchObject({ cause: failure });
      expect(error.message).toContain(`retained ${fixture.paths.root}`);
      expect(await fs.promises.readFile(
        path.join(fixture.paths.root, "coordinator-started"), "utf8",
      )).toBe("execution may already be running");
    },
  );

  it("retains published authority when startup rejects before acknowledgment", async () => {
    const fixture = await preparedLaunch("ordinary");
    fixture.launch.mockRejectedValue(new Error("coordinator unavailable"));
    await expect(fixture.invoke()).rejects.toThrow("retained");
    await fixture.assertRetained();
  });

  it("retains published authority when readback fails after launch", async () => {
    const fixture = await preparedLaunch("project-reading");
    vi.spyOn(WorkflowRunDatabaseReader, "open").mockImplementation(() => {
      throw new Error("readback unavailable");
    });
    await expect(fixture.invoke()).rejects.toThrow("retained");
    await fixture.assertRetained();
  });

  it.each([false, true])("returns the run on normal/already-running launch (%s)", async alreadyRunning => {
    const fixture = await preparedLaunch("ordinary");
    if (alreadyRunning) {
      fixture.launch.mockRejectedValue(
        new WorkflowCoordinatorAlreadyRunningError(fixture.run.runId, "test.service"),
      );
    }
    const close = vi.fn();
    vi.spyOn(WorkflowRunDatabaseReader, "open").mockReturnValue({
      readRun: () => fixture.run,
      close,
    } as unknown as WorkflowRunDatabaseReader);
    const list = vi.spyOn(WorkflowRunCatalog.prototype, "list");
    const result = await fixture.invoke();
    expect(result).toMatchObject({ run: fixture.run });
    expect(close).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
    await fixture.assertRetained();
  });
});

async function preparedLaunch(kind: "ordinary" | "project-reading") {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "workflow-launch-retention-"));
  directories.push(root);
  const runId = `flow_${"a".repeat(32)}`;
  const paths = workflowRunPaths(root, runId);
  await fs.promises.mkdir(path.join(paths.root, "resources"), { recursive: true });
  await fs.promises.mkdir(path.join(paths.root, "context"));
  const files = {
    "run.sqlite": "durable run database",
    "context/invocation.json": "exact invocation",
    "resources/capsule": "sealed capsule",
    ...(kind === "project-reading" ? { "context/project.json": "human project root" } : {}),
  };
  for (const [name, value] of Object.entries(files)) {
    await fs.promises.writeFile(path.join(paths.root, name), value, { mode: 0o444 });
  }
  const sessionFile = path.join(root, "session.jsonl");
  await fs.promises.writeFile(sessionFile, "saved session fixture\n");
  const run = {
    runId,
    status: "queued",
    workflow: { id: "user:test", name: "test" },
    revision: 1,
    createdAt: "2026-09-08T00:00:00.000Z",
    updatedAt: "2026-09-08T00:00:00.000Z",
    origin: {
      kind: "interactive",
      authority: "user",
      mode: "async",
      sessionId: "session",
      projectRoot: root,
    },
  } as unknown as WorkflowRunRecord;
  const entry = { runId, paths, run };
  vi.mocked(materializeWorkflowRun).mockResolvedValue(entry);
  const launch = vi.fn(async (_runDir: string) => {});
  const service = new WorkflowNamedService({
    getThinkingLevel: () => "low",
    appendEntry: vi.fn(),
  } as unknown as ExtensionAPI, {
    registry: { resolve: () => ({ id: "user:test" }) } as unknown as WorkflowRegistry,
    catalog: new WorkflowRunCatalog(root),
    coordinator: { launch } as unknown as WorkflowCoordinatorRuntime,
  });
  const ctx = {
    cwd: root,
    isProjectTrusted: () => true,
    modelRegistry: { getAvailable: () => [] },
    sessionManager: { getSessionId: () => "session", getSessionFile: () => sessionFile,
      getLeafId: () => "launch", getBranch: () => [{ id: "launch" }] },
  } as unknown as ExtensionContext;
  service.bindContext(ctx);
  const internal = service as unknown as {
    launch(
      definition: { id: string }, args: {}, authority: "user",
      mode: "async", ctx: ExtensionContext,
    ): Promise<unknown>;
  };
  return {
    paths, run, launch,
    invoke: () => internal.launch({ id: "user:test" }, {}, "user", "async", ctx),
    async assertRetained() {
      for (const [name, value] of Object.entries(files)) {
        const file = path.join(paths.root, name);
        expect(await fs.promises.readFile(file, "utf8")).toBe(value);
        expect((await fs.promises.stat(file)).mode & 0o777).toBe(0o444);
      }
    },
  };
}
