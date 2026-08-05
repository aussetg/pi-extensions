import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sdkAgentWorkerDescriptor } from "../src/agents/sdk-descriptor.js";
import { sandboxedCommandExecutorDescriptor } from "../src/commands/executor-descriptor.js";
import { HostMeasurementEnvironmentProvider } from "../src/measurements/environment.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
} from "../src/persistence/run-database.js";
import {
  readWorkflowInvocationSnapshot,
  type WorkflowLaunchAuthority,
} from "../src/persistence/workflow-invocation.js";
import { readWorkflowRunProjection } from "../src/projection/run-projection.js";
import { WorkflowRegistry } from "../src/registry/structured-workflows.js";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";
import { prepareWorkflowLaunchTemplate } from "../src/runtime/workflow-launch-template.js";
import {
  DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
  materializeWorkflowRun,
} from "../src/runtime/workflow-run-materializer.js";
import {
  assertProposalAgentFinishReady,
  executePreparedWorkflowRun,
} from "../src/runtime/prepared-workflow-run.js";
import { stableHash } from "../src/utils/hashes.js";
import { stableJson } from "../src/utils/stable-json.js";
import {
  normalizeWorkflowProposalRunContext,
} from "../src/proposals/run-context.js";
import {
  prepareWorkflowPrivilegedRun,
} from "../src/runtime/privileged-run-binding.js";
import {
  verifyWorkflowRelease,
} from "../src/runtime/release-manifest.js";
import {
  createWorkflowTestSubvolume,
  removeWorkflowTestTree,
} from "./workflow-btrfs-fixture.js";
import {
  WORKFLOW_AUXILIARY_ROOTS_FILE,
  createWorkflowAuxiliaryRootsDeclaration,
} from "../src/workspaces/auxiliary-roots.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    removeWorkflowTestTree(root)));
});

describe("workflow launch pipeline", () => {
  it("allows pre-proposal agents to finish before lifecycle initialization", () => {
    const lifecycle = {
      producerHandoffCommitted: vi.fn(() => false),
      state: vi.fn(() => {
        throw new Error("Proposal coding lifecycle is not initialized");
      }),
    };

    expect(() => assertProposalAgentFinishReady(
      lifecycle,
      "builtin:researcher",
    )).not.toThrow();
    expect(lifecycle.producerHandoffCommitted).not.toHaveBeenCalled();
    expect(lifecycle.state).not.toHaveBeenCalled();

    expect(() => assertProposalAgentFinishReady(
      lifecycle,
      "builtin:proposal-producer",
    )).toThrow("Commit producer_handoff before finish_work");
    expect(lifecycle.state).not.toHaveBeenCalled();
  });

  it("prepares exact launch authority without retaining a Pi context", async () => {
    const fixture = await launchFixture();
    const template = await prepare(fixture);

    expect(Object.isFrozen(template)).toBe(true);
    expect(Object.isFrozen(template.invocation)).toBe(true);
    expect(Object.isFrozen(template.staticResources)).toBe(true);
    expect(template.invocation).toMatchObject({
      workflowId: "user:fixture",
      input: { value: "prepared" },
      launch: {
        authority: "user",
        projectTrusted: false,
      },
    });
    expect(template.staticResources.definitionHash).toBe(fixture.definition.definitionHash);
    expect(template.contextIdentityHash).toBe(stableHash({
      definitionHash: fixture.definition.definitionHash,
      staticResourcesHash: template.staticResources.hash,
      routeSnapshotHash: template.routeSnapshotHash,
    }));
    expect(JSON.stringify(template)).not.toContain("sessionManager");
  });

  it("materializes and atomically publishes an ordinary queued run", async () => {
    const fixture = await launchFixture();
    const template = await prepare(fixture);
    const catalog = new WorkflowRunCatalog(path.join(fixture.root, "runs"));
    const createdAt = "2026-08-01T10:15:00.000Z";
    const materialized = await materializeWorkflowRun({
      catalog,
      template,
      cwd: fixture.project,
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "async",
        sessionId: "session-launch-test",
      },
      safety: DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      replay: {
        sourceRunId: `flow_${"a".repeat(32)}`,
        sourceRunDir: path.join(fixture.root, `flow_${"a".repeat(32)}`),
        fresh: false,
      },
      createdAt,
    });

    expect(materialized.run).toMatchObject({
      runId: materialized.runId,
      status: "queued",
      createdAt,
      projectBindingHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      routeSnapshotHash: template.routeSnapshotHash,
      staticResourcesHash: template.staticResources.hash,
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "async",
        sessionId: "session-launch-test",
        projectRoot: await fs.promises.realpath(fixture.project),
      },
    });
    expect(await readWorkflowInvocationSnapshot(materialized.paths.root))
      .toEqual(template.invocation);
    expect(JSON.parse(await fs.promises.readFile(
      materialized.paths.staticResources,
      "utf8",
    ))).toEqual(template.staticResources);
    const wal = await fs.promises.stat(
      `${materialized.paths.database}-wal`,
    ).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    });
    expect(wal?.size ?? 0).toBe(0);
    const replayPath = path.join(materialized.paths.context, "replay.json");
    const replaySource = await fs.promises.readFile(replayPath, "utf8");
    expect(replaySource).toBe(`${stableJson(JSON.parse(replaySource))}\n`);
    const reader = WorkflowRunDatabaseReader.open(materialized.paths.database);
    try {
      const binding = reader.readProjectBinding()!;
      const launch = reader.readSubvolumeObject(binding.launchObjectId)!;
      expect(await fs.promises.readFile(
        path.join(materialized.paths.trees, launch.storageName, "README.md"),
        "utf8",
      )).toBe("launch pipeline fixture\n");
      expect(reader.listEvents({ limit: 1 })[0]).toMatchObject({
        type: "run-created",
        payload: {
          origin: {
            kind: "interactive",
            authority: "user",
            mode: "async",
            sessionId: "session-launch-test",
            projectRoot: await fs.promises.realpath(fixture.project),
          },
        },
      });
    } finally {
      reader.close();
    }
    expect((await fs.promises.readdir(catalog.root))
      .filter(name => name.startsWith(".launch-"))).toEqual([]);
  });

  it("materializes coding from managed accepted Q when the host project is an ordinary directory", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.homedir(), ".wfp-"),
    );
    roots.push(root);
    const project = path.join(root, "ordinary-project");
    const cwd = path.join(project, "src");
    const agentDir = path.join(root, "agent");
    await Promise.all([
      fs.promises.mkdir(cwd, { recursive: true }),
      fs.promises.mkdir(path.join(project, "cache"), {
        recursive: true,
      }),
      fs.promises.mkdir(path.join(project, ".git"), {
        recursive: true,
      }),
    ]);
    await Promise.all([
      fs.promises.writeFile(
        path.join(cwd, "index.ts"),
        "export const value = 1;\n",
      ),
      fs.promises.writeFile(
        path.join(project, "package.json"),
        JSON.stringify({
          name: "proposal-launch-fixture",
          scripts: {
            test: "true",
            typecheck: "true",
          },
        }) + "\n",
      ),
      fs.promises.writeFile(
        path.join(project, WORKFLOW_AUXILIARY_ROOTS_FILE),
        `${stableJson(
          createWorkflowAuxiliaryRootsDeclaration(["cache"]),
        )}\n`,
      ),
    ]);
    const registry = new WorkflowRegistry();
    await registry.refresh(project, {
      builtinDir: path.resolve("src/builtins"),
      userDir: path.join(root, "empty-user"),
      includeProject: false,
    });
    const definition = registry.resolve("builtin:coding");
    const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    let template;
    try {
      template = await prepareWorkflowLaunchTemplate({
        definition,
        input: { objective: "Update the exported value." },
        authority: "user",
        cwd,
        projectTrusted: false,
        availableModels: ["test/model"],
        defaultModel: "test/model",
        thinking: "off",
        agentExecutor: sdkAgentWorkerDescriptor(),
        commandExecutor: sandboxedCommandExecutorDescriptor(),
        measurementEnvironment:
          new HostMeasurementEnvironmentProvider().describe(),
      });
    } finally {
      if (priorAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = priorAgentDir;
      }
    }
    const catalog = new WorkflowRunCatalog(
      path.join(agentDir, "workflow-runs"),
    );
    const materialized = await materializeWorkflowRun({
      catalog,
      template,
      cwd,
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "async",
        sessionId: "session-proposal-launch",
      },
      safety: DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      proposalAgentDir: agentDir,
      createdAt: "2026-08-02T12:00:00.000Z",
    });
    const proposal = normalizeWorkflowProposalRunContext(JSON.parse(
      await fs.promises.readFile(
        path.join(
          materialized.paths.context,
          "proposal-project.json",
        ),
        "utf8",
      ),
    ));
    expect(proposal).toMatchObject({
      hostProjectRoot: project,
      hostProjectCwd: cwd,
      databasePath: path.join(materialized.paths.root, "proposal.sqlite"),
      evidenceRoot: path.join(
        materialized.paths.root,
        "proposal-evidence",
      ),
      auxiliaryRoots: ["cache"],
    });
    const reader = WorkflowRunDatabaseReader.open(
      materialized.paths.database,
    );
    try {
      const binding = reader.readProjectBinding()!;
      expect(binding.bootstrapFormat).toBe("pi-workflow-ancestor-source");
      expect(binding.canonicalRoot).not.toBe(project);
      expect(await fs.promises.readdir(materialized.paths.trees))
        .toEqual([]);
    } finally {
      reader.close();
    }
    const release = await verifyWorkflowRelease(path.resolve("dist"));
    const releaseRoot = path.join(
      root,
      "releases",
      release.manifest.releaseHash.slice(7),
    );
    const bindingRoot = path.join(root, "bindings");
    await Promise.all([
      fs.promises.mkdir(path.dirname(releaseRoot), { recursive: true }),
      fs.promises.mkdir(bindingRoot, { mode: 0o700 }),
    ]);
    await fs.promises.cp(release.root, releaseRoot, { recursive: true });
    const privileged = await prepareWorkflowPrivilegedRun(
      materialized.runId,
      {
        releaseRoot,
        releaseHash: release.manifest.releaseHash,
        releaseAttestationPath: path.join(root, "release-attestation.json"),
        runRoot: catalog.root,
        bindingRoot,
        agentDir,
        userHome: os.homedir(),
        admission: "guest",
        storageUid: 1000,
        storageGid: 1000,
        writerUid: 2000,
        writerGid: 2000,
      },
      {
        requireRoot: false,
        requireRootOwnership: false,
        now: () => new Date("2026-08-02T12:00:01.000Z"),
      },
    );
    expect(privileged).toMatchObject({
      existing: false,
      run: {
        runId: materialized.runId,
        workflow: { id: "builtin:coding" },
      },
      binding: {
        productionAdmission: false,
        testAdmission: "guest",
        runId: materialized.runId,
        releaseHash: release.manifest.releaseHash,
        proposalContextHash: proposal.contextHash,
      },
    });
    await expect(prepareWorkflowPrivilegedRun(
      materialized.runId,
      privileged.policy,
      {
        requireRoot: false,
        requireRootOwnership: false,
      },
    )).resolves.toMatchObject({
      existing: true,
      binding: {
        bindingHash: privileged.binding.bindingHash,
      },
    });
    const executablePath = path.join(
      materialized.paths.context,
      "executable.js",
    );
    const executable = await fs.promises.readFile(executablePath, "utf8");
    await fs.promises.writeFile(
      executablePath,
      `${executable}\n`,
    );
    await expect(prepareWorkflowPrivilegedRun(
      materialized.runId,
      privileged.policy,
      {
        requireRoot: false,
        requireRootOwnership: false,
      },
    )).rejects.toThrow(
      /failed context validation/iu,
    );
    await fs.promises.writeFile(executablePath, executable);
    const database = WorkflowRunDatabase.open(materialized.paths.database);
    const previousBindingRoot =
      process.env.PI_WORKFLOW_PRIVILEGED_BINDING_ROOT;
    process.env.PI_WORKFLOW_PRIVILEGED_BINDING_ROOT = bindingRoot;
    try {
      await expect(executePreparedWorkflowRun(
        materialized.paths.root,
        database,
        new AbortController().signal,
      )).rejects.toThrow(/source snapshot .* unavailable/iu);
    } finally {
      database.close();
      if (previousBindingRoot === undefined) {
        delete process.env.PI_WORKFLOW_PRIVILEGED_BINDING_ROOT;
      } else {
        process.env.PI_WORKFLOW_PRIVILEGED_BINDING_ROOT =
          previousBindingRoot;
      }
    }
  }, 30_000);

  it("removes all temporary evidence when materialization is rejected", async () => {
    const fixture = await launchFixture();
    const template = await prepare(fixture);
    const catalog = new WorkflowRunCatalog(path.join(fixture.root, "runs"));

    await expect(materializeWorkflowRun({
      catalog,
      template,
      cwd: fixture.project,
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "await",
        sessionId: "session-launch-test",
      },
      safety: { ...DEFAULT_WORKFLOW_SAFETY_CONFIGURATION, concurrency: 0 },
    })).rejects.toThrow("safety concurrency");

    expect(await fs.promises.readdir(catalog.root)).toEqual([]);
    expect(await catalog.list()).toEqual([]);

    await expect(materializeWorkflowRun({
      catalog,
      template,
      cwd: fixture.project,
      origin: {
        kind: "schedule",
        authority: "schedule",
        scheduleId: `schedule_${"a".repeat(32)}`,
        scheduleDefinitionHash: stableHash("schedule-definition"),
        occurrenceId: `occurrence_${"b".repeat(32)}`,
        triggeredAt: "2026-08-01T10:15:00.000Z",
      },
      safety: DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
    })).rejects.toThrow(
      "Workflow launch origin authority differs from its launch template",
    );
    expect(await fs.promises.readdir(catalog.root)).toEqual([]);
  });

  it("persists a self-describing scheduled launch origin without a session binding", async () => {
    const fixture = await launchFixture();
    const template = await prepare(fixture, "schedule");
    const catalog = new WorkflowRunCatalog(path.join(fixture.root, "runs"));
    const origin = {
      kind: "schedule",
      authority: "schedule",
      scheduleId: `schedule_${"a".repeat(32)}`,
      scheduleDefinitionHash: stableHash("schedule-definition"),
      occurrenceId: `occurrence_${"b".repeat(32)}`,
      triggeredAt: "2026-08-01T10:15:00.000Z",
      nominalTriggerAt: "2026-08-01T10:00:00.000Z",
    } as const;
    const materialized = await materializeWorkflowRun({
      catalog,
      template,
      cwd: fixture.project,
      origin,
      safety: DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      createdAt: origin.triggeredAt,
    });

    expect(materialized.run.origin).toEqual(origin);
    expect("sessionId" in materialized.run.origin).toBe(false);
    expect(materialized.run).toMatchObject({
      launch: { authority: "schedule" },
      origin,
    });
    expect((await readWorkflowInvocationSnapshot(materialized.paths.root))
      .launch.authority).toBe("schedule");

    const reader = WorkflowRunDatabaseReader.open(materialized.paths.database);
    try {
      expect(reader.listEvents({ limit: 1 })[0]).toMatchObject({
        type: "run-created",
        payload: { origin },
      });
      expect(readWorkflowRunProjection(reader, template.invocation).origin)
        .toEqual(origin);
      reader.validateIntegrity();
    } finally {
      reader.close();
    }
  });

  it("keeps the named service as a thin prepare, materialize, and launch client", async () => {
    const fixture = await launchFixture();
    const catalog = new WorkflowRunCatalog(path.join(fixture.root, "runs"));
    const registry = new WorkflowRegistry();
    await registry.refresh(fixture.project, {
      builtinDir: path.join(fixture.root, "empty-builtins"),
      userDir: path.join(fixture.root, "registry"),
      includeProject: false,
    });
    vi.spyOn(registry, "refresh").mockResolvedValue();
    const launch = vi.fn().mockResolvedValue(undefined);
    const service = new WorkflowNamedService({
      getThinkingLevel: () => "off",
      sendMessage: vi.fn(),
      appendEntry: vi.fn(),
    } as never, {
      registry,
      catalog,
      coordinator: { launch, inspect: vi.fn() } as never,
    });
    const context = {
      cwd: fixture.project,
      mode: "tui",
      signal: new AbortController().signal,
      isProjectTrusted: () => false,
      modelRegistry: { getAvailable: () => [] },
      model: undefined,
      sessionManager: {
        getSessionId: () => "session-named-service",
        getHeader: () => ({ id: "session-named-service" }),
        getEntries: () => [],
      },
      ui: { notify: vi.fn(), setStatus: vi.fn(), setWidget: vi.fn() },
    };

    try {
      const onStarted = vi.fn(() => {
        throw new Error("presentation unavailable");
      });
      const result = await service.invoke({
        name: "user:fixture",
        args: { value: "through-service" },
        mode: "async",
      }, "user", context as never, { onStarted });
      expect(result).toMatchObject({
        status: "queued",
        summary: {
          workflowId: "user:fixture",
          status: "queued",
        },
      });
      expect(onStarted).toHaveBeenCalledWith(expect.objectContaining({
        runId: result.runId,
        status: "queued",
      }));
      expect(launch).toHaveBeenCalledOnce();
      expect(launch).toHaveBeenCalledWith(path.join(catalog.root, result.runId));
      expect((await catalog.list()).map(entry => entry.runId)).toEqual([result.runId]);
    } finally {
      service.detachContext();
    }
  });
});

async function launchFixture() {
  const root = await fs.promises.mkdtemp(path.join(os.homedir(), ".wf-launch-pipeline-"));
  roots.push(root);
  const project = path.join(root, "project");
  const registryRoot = path.join(root, "registry");
  createWorkflowTestSubvolume(project);
  await fs.promises.mkdir(registryRoot);
  await fs.promises.writeFile(
    path.join(project, "README.md"),
    "launch pipeline fixture\n",
    "utf8",
  );
  await fs.promises.writeFile(path.join(registryRoot, "fixture.flow.ts"), `
    import { schema as s, workflow } from "pi/workflows";
    export default workflow({
      description: "Launch pipeline fixture.",
      input: s.object({ value: s.string() }),
      output: s.object({ value: s.string() }),
      async run(_flow, args) { return { value: args.value }; },
    });
  `, "utf8");
  const registry = new WorkflowRegistry();
  await registry.refresh(project, {
    builtinDir: path.join(root, "empty-builtins"),
    userDir: registryRoot,
    includeProject: false,
  });
  return {
    root,
    project,
    definition: registry.resolve("user:fixture"),
  };
}

function prepare(
  fixture: Awaited<ReturnType<typeof launchFixture>>,
  authority: WorkflowLaunchAuthority = "user",
) {
  return prepareWorkflowLaunchTemplate({
    definition: fixture.definition,
    input: { value: "prepared" },
    authority,
    cwd: fixture.project,
    projectTrusted: false,
    availableModels: [],
    thinking: "off",
    agentExecutor: sdkAgentWorkerDescriptor(),
    commandExecutor: sandboxedCommandExecutorDescriptor(),
    measurementEnvironment: new HostMeasurementEnvironmentProvider().describe(),
  });
}
