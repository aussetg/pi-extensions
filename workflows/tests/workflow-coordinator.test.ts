import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SdkAgentWorkerExecutor } from "../src/agents/sdk-executor.js";
import { SandboxedCommandExecutor } from "../src/commands/executor.js";
import { HostMeasurementEnvironmentProvider } from "../src/measurements/environment.js";
import { createWorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseReader,
} from "../src/persistence/run-database.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import { SqliteChangeWaiter } from "../src/persistence/sqlite-change-waiter.js";
import { WorkflowRegistry } from "../src/registry/structured-workflows.js";
import { prepareWorkflowResources } from "../src/runtime/prepare-resources.js";
import {
  PrivilegedProposalCoordinatorService,
  UserWorkflowCoordinatorService,
  WorkflowCoordinatorAlreadyRunningError,
  WorkflowCoordinatorService,
  resolveWorkflowCoordinatorTarget,
  workflowCoordinatorRoute,
} from "../src/runtime/coordinator-service.js";
import {
  assertCoordinatorProcessIdentity,
  coordinatorUnitName,
  proposalCoordinatorUnitName,
} from "../src/runtime/coordinator-identity.js";
import {
  encodeWorkflowPrivilegedLaunchRequest,
  encodeWorkflowPrivilegedLaunchResponse,
  parseWorkflowPrivilegedLaunchRequest,
  parseWorkflowPrivilegedLaunchResponse,
} from "../src/runtime/privileged-launch-contract.js";
import { WorkflowNamedService } from "../src/runtime/named-workflow-service.js";
import { WorkflowRunCoordinator } from "../src/runtime/run-coordinator.js";
import { WorkflowControlClient } from "../src/runtime/workflow-control-client.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  createWorkflowTestSubvolume,
  removeWorkflowTestTree,
} from "./workflow-btrfs-fixture.js";
import { WorkflowScheduleInboxService } from "../src/inbox/service.js";
import { WorkflowScheduleInboxDatabase } from "../src/inbox/database.js";
import {
  DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
  materializeWorkflowRun,
} from "../src/runtime/workflow-run-materializer.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(removeWorkflowTestTree));
});

describe("production workflow coordinator", () => {
  it("uses one exact run-id-only privileged launch protocol", () => {
    const runId = "flow_0123456789abcdef0123456789abcdef";
    const request = encodeWorkflowPrivilegedLaunchRequest(runId);
    expect(Buffer.from(request).toString("ascii"))
      .toBe(`launch-v1 ${runId}\n`);
    expect(parseWorkflowPrivilegedLaunchRequest(request)).toEqual({ runId });
    expect(() => parseWorkflowPrivilegedLaunchRequest(
      Buffer.from(`launch-v1 ${runId} /tmp/run\n`),
    )).toThrow("invalid length");
    expect(() => parseWorkflowPrivilegedLaunchRequest(
      Buffer.from(`launch-v1 ${runId}\r\n`),
    )).toThrow("invalid length");
    expect(() => encodeWorkflowPrivilegedLaunchRequest(
      "flow_0123456789abcdef",
    )).toThrow("Invalid exact workflow run id");

    for (const response of [
      { status: "started" as const },
      { status: "already-active" as const },
      { status: "rejected" as const, code: "run-not-admitted" as const },
    ]) {
      expect(parseWorkflowPrivilegedLaunchResponse(
        encodeWorkflowPrivilegedLaunchResponse(response),
      )).toEqual(response);
    }
    expect(() => parseWorkflowPrivilegedLaunchResponse(
      Buffer.from("error-v1 arbitrary-error\n"),
    )).toThrow("Invalid privileged launch response");
  });

  it("routes only the fixed proposal-native set to privilege", () => {
    for (const workflowId of [
      "builtin:coding",
      "builtin:execute-plan",
      "builtin:goal",
      "builtin:optimize",
    ]) {
      expect(workflowCoordinatorRoute(workflowId))
        .toBe("privileged-proposal");
    }
    for (const workflowId of [
      "builtin:research",
      "builtin:package-audit",
      "user:coding",
      "project:goal",
    ]) {
      expect(workflowCoordinatorRoute(workflowId)).toBe("user");
    }
  });

  it("sends no proposal launch authority except the exact run id", async () => {
    const runId = "flow_0123456789abcdef0123456789abcdef";
    const unit = proposalCoordinatorUnitName(runId);
    const exchange = vi.fn(async (request: Uint8Array) => {
      expect(parseWorkflowPrivilegedLaunchRequest(request)).toEqual({ runId });
      expect(Buffer.from(request).toString("ascii")).not.toContain("/runs/");
      return encodeWorkflowPrivilegedLaunchResponse({ status: "started" });
    });
    const inspect = vi.fn(async (inspectedRunId: string) => ({
      unit: proposalCoordinatorUnitName(inspectedRunId),
      loadState: "loaded",
      activeState: "active",
      subState: "running",
      result: "success",
    }));
    const waitForInactive = vi.fn(async (inspectedRunId: string) => ({
      unit: proposalCoordinatorUnitName(inspectedRunId),
      loadState: "loaded",
      activeState: "inactive",
      subState: "dead",
      result: "success",
    }));
    const service = new PrivilegedProposalCoordinatorService({
      transport: { exchange },
      inspector: { inspect, waitForInactive },
    });
    const target = {
      runId,
      workflowId: "builtin:coding" as const,
      runDirectory: `/private/caller/path/${runId}`,
    };

    await expect(service.launch(target)).resolves.toEqual({
      runId,
      workflowId: "builtin:coding",
      route: "privileged-proposal",
      unit,
    });
    await expect(service.inspect(target)).resolves.toMatchObject({
      runId,
      route: "privileged-proposal",
      unit,
      activeState: "active",
    });
    expect(exchange).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledWith(runId);

    exchange.mockResolvedValueOnce(
      encodeWorkflowPrivilegedLaunchResponse({
        status: "already-active",
      }),
    );
    await expect(service.launch(target))
      .rejects.toBeInstanceOf(WorkflowCoordinatorAlreadyRunningError);

    exchange.mockResolvedValueOnce(
      encodeWorkflowPrivilegedLaunchResponse({
        status: "rejected",
        code: "run-not-admitted",
      }),
    );
    await expect(service.launch(target))
      .rejects.toThrow("run-not-admitted");
  });

  it("routes resolved targets without exposing a backend through callers", async () => {
    const userRunId = "flow_11111111111111111111111111111111";
    const proposalRunId = "flow_22222222222222222222222222222222";
    const user = {
      route: "user" as const,
      launch: vi.fn(async target => ({
        runId: target.runId,
        workflowId: target.workflowId,
        route: "user" as const,
        unit: coordinatorUnitName(target.runId),
      })),
      inspect: vi.fn(),
      waitForInactive: vi.fn(),
    };
    const privileged = {
      route: "privileged-proposal" as const,
      launch: vi.fn(async target => ({
        runId: target.runId,
        workflowId: target.workflowId,
        route: "privileged-proposal" as const,
        unit: proposalCoordinatorUnitName(target.runId),
      })),
      inspect: vi.fn(),
      waitForInactive: vi.fn(),
    };
    const targetResolver = vi.fn(async (runDirectory: string) => {
      const runId = path.basename(runDirectory);
      return {
        runId,
        workflowId: runId === proposalRunId
          ? "builtin:coding" as const
          : "builtin:research" as const,
        runDirectory,
      };
    });
    const service = new WorkflowCoordinatorService({
      user,
      privileged,
      targetResolver,
    });

    await service.launch(`/runs/${userRunId}`);
    await service.launch(`/runs/${proposalRunId}`);

    expect(user.launch).toHaveBeenCalledOnce();
    expect(privileged.launch).toHaveBeenCalledOnce();
    expect(privileged.launch.mock.calls[0]![0]).toEqual({
      runId: proposalRunId,
      workflowId: "builtin:coding",
      runDirectory: `/runs/${proposalRunId}`,
    });
  });

  it("binds proposal coordinator process identity to its separate unit", () => {
    const runId = "flow_0123456789abcdef0123456789abcdef";
    const unit = proposalCoordinatorUnitName(runId);
    expect(assertCoordinatorProcessIdentity(
      runId,
      "builtin:coding",
      {
        expectedUnit: unit,
        invocationId: "a".repeat(32),
        cgroupText: `0::/system.slice/${unit}\n`,
      },
    )).toBe(unit);
    expect(() => assertCoordinatorProcessIdentity(
      runId,
      "builtin:coding",
      {
        expectedUnit: coordinatorUnitName(runId),
        invocationId: "a".repeat(32),
        cgroupText: `0::/system.slice/${coordinatorUnitName(runId)}\n`,
      },
    )).toThrow("expected unit");
  });

  it("executes its exact snapshotted TypeScript and persists the workflow result", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Pure production fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) {
          const suffix: string = "!";
          return { value: args.value + suffix };
        },
      });
    `, { value: "ready" });

    const outcome = await new WorkflowRunCoordinator(fixture.runDir, { processIdentityCheck: false }).run();
    expect(outcome.status).toBe("completed");
    const database = WorkflowRunDatabase.open(fixture.databasePath);
    try {
      expect(database.readRun()).toMatchObject({ status: "completed", result: { value: "ready!" } });
      expect(database.readCoordinatorTelemetry()).toMatchObject({
        state: "settled",
        unit: coordinatorUnitName(fixture.runId),
        pid: process.pid,
        endedAt: expect.any(String),
      });
      database.validateIntegrity();
    } finally { database.close(); }
  });

  it("launches the real coordinator service with exact systemd process identity", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Systemd coordinator fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "systemd" });
    const service = new UserWorkflowCoordinatorService();
    let launched:
      | Awaited<ReturnType<UserWorkflowCoordinatorService["launch"]>>
      | undefined;
    try {
      const target = await resolveWorkflowCoordinatorTarget(fixture.runDir);
      launched = await service.launch(target);
      expect(launched.unit).toBe(coordinatorUnitName(fixture.runId));
      const completion = await launched.handle.wait();
      expect(completion.outcome).toBe("success");
      const database = WorkflowRunDatabase.open(fixture.databasePath);
      try {
        expect(database.readRun()).toMatchObject({
          status: "completed",
          result: { value: "systemd" },
        });
      } finally { database.close(); }
    } finally {
      await launched?.handle.collect().catch(() => undefined);
    }
  }, 30_000);

  it("settles unrecoverable prepared-context failure instead of relaunching forever", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Broken context fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "never" });
    await fs.promises.rm(path.join(fixture.runDir, "context", "static-resources.json"));
    const outcome = await new WorkflowRunCoordinator(fixture.runDir, { processIdentityCheck: false }).run();
    expect(outcome.status).toBe("failed");
    const database = WorkflowRunDatabase.open(fixture.databasePath);
    try { expect(database.readRun().reason).toMatchObject({ code: "coordinator-setup-failed", retryable: false }); }
    finally { database.close(); }
  });

  it("publishes scheduled completion to the durable project inbox", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Scheduled inbox fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "delivered" }, { scheduled: true });
    const inboxRoot = path.join(fixture.root, "inbox");
    const inbox = new WorkflowScheduleInboxService({ root: inboxRoot });

    const outcome = await new WorkflowRunCoordinator(fixture.runDir, {
      processIdentityCheck: false,
      inbox,
    }).run();
    expect(outcome.status).toBe("completed");

    const database = await WorkflowScheduleInboxDatabase.open(inboxRoot);
    try {
      expect(database.list(fixture.project)).toEqual([
        expect.objectContaining({
          kind: "run-completed",
          runId: fixture.runId,
          workflowId: "user:fixture",
        }),
      ]);
    } finally {
      database.close();
    }
  });

  it("publishes scheduled human attention without starting a Pi turn", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Scheduled question fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(flow, args) {
          await flow.ask({ prompt: "Continue?", response: s.string() });
          return { value: args.value };
        },
      });
    `, { value: "waiting" }, { scheduled: true });
    const inboxRoot = path.join(fixture.root, "inbox");
    const inbox = new WorkflowScheduleInboxService({ root: inboxRoot });

    const outcome = await new WorkflowRunCoordinator(fixture.runDir, {
      processIdentityCheck: false,
      inbox,
    }).run();
    expect(outcome.status).toBe("waiting");

    const database = await WorkflowScheduleInboxDatabase.open(inboxRoot);
    try {
      expect(database.list(fixture.project)).toEqual([
        expect.objectContaining({
          kind: "run-waiting-ask",
          runId: fixture.runId,
          interactionId: expect.stringMatching(/^interaction_/u),
        }),
      ]);
    } finally {
      database.close();
    }
  });

  it("fails before control when the immutable launch snapshot tree was tampered", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Tampered project fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "never" });
    const authority = WorkflowRunDatabase.open(fixture.databasePath);
    const binding = authority.readProjectBinding()!;
    const launch = authority.readSubvolumeObject(binding.launchObjectId)!;
    authority.close();
    const launchRoot = path.join(
      fixture.runDir,
      "trees",
      launch.storageName,
    );
    execFileSync(
      "/usr/bin/btrfs",
      ["property", "set", "-ts", launchRoot, "ro", "false"],
      { stdio: "ignore" },
    );
    await fs.promises.writeFile(
      path.join(launchRoot, "README.md"),
      "tampered\n",
    );
    const outcome = await new WorkflowRunCoordinator(fixture.runDir, { processIdentityCheck: false }).run();
    expect(outcome.status).toBe("failed");
    const database = WorkflowRunDatabase.open(fixture.databasePath);
    try {
      expect(database.readRun().reason).toMatchObject({
        code: "coordinator-setup-failed",
        summary: expect.stringMatching(/Btrfs.*(?:authority|read-only)/iu),
      });
      expect(database.listOperations()).toHaveLength(0);
    } finally { database.close(); }
  });

  it("suspends at ask, commits an exact response, and reconstructs ordinary local state", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Human production fixture",
        input: s.object({ prefix: s.string() }),
        output: s.object({ answer: s.string() }),
        async run(flow, args) {
          const before = args.prefix + ":";
          const answer = await flow.ask({ prompt: "Continue?", response: s.string() });
          return { answer: before + answer };
        },
      });
    `, { prefix: "kept" });

    const first = await new WorkflowRunCoordinator(fixture.runDir, { processIdentityCheck: false }).run();
    expect(first.status).toBe("waiting");
    const database = WorkflowRunDatabase.open(fixture.databasePath);
    try {
      const interaction = database.listWaitingHumanInteractions()[0]!;
      database.enqueueControlRequest({
        requestId: "request_invalid_00000000000000001",
        runId: database.readRun().runId,
        kind: "ask-response",
        targetId: interaction.interactionId,
        challengeHash: interaction.challengeHash,
        value: 7,
        actor: "human:test",
        status: "pending",
        requestedAt: new Date().toISOString(),
      });
    } finally { database.close(); }

    const rejected = await new WorkflowRunCoordinator(fixture.runDir, { processIdentityCheck: false }).run();
    expect(rejected.status).toBe("waiting");
    const waiting = WorkflowRunDatabase.open(fixture.databasePath);
    try {
      expect(waiting.readControlRequest("request_invalid_00000000000000001")?.status).toBe("rejected");
      const interaction = waiting.listWaitingHumanInteractions()[0]!;
      waiting.enqueueControlRequest({
        requestId: "request_response_0000000000000001",
        runId: waiting.readRun().runId,
        kind: "ask-response",
        targetId: interaction.interactionId,
        challengeHash: interaction.challengeHash,
        value: "yes",
        actor: "human:test",
        status: "pending",
        requestedAt: new Date().toISOString(),
      });
    } finally { waiting.close(); }
    const second = await new WorkflowRunCoordinator(
      fixture.runDir,
      { processIdentityCheck: false },
    ).run();
    expect(second.status).toBe("completed");
    const settled = WorkflowRunDatabase.open(fixture.databasePath);
    try { expect(settled.readRun().result).toEqual({ answer: "kept:yes" }); }
    finally { settled.close(); }
  });

  it("relaunches after a pending control request outlives a shutting-down coordinator", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Control relaunch fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "paused" });
    const launch = vi.fn(async () => {
      if (launch.mock.calls.length === 1) {
        throw new WorkflowCoordinatorAlreadyRunningError(
          fixture.runId,
          coordinatorUnitName(fixture.runId),
        );
      }
      const database = WorkflowRunDatabase.open(fixture.databasePath);
      try {
        const request = database.listPendingControlRequests(1)[0];
        if (request) database.processControlRequest(request.requestId, new Date().toISOString());
      } finally {
        database.close();
      }
      return {};
    });
    const controls = new WorkflowControlClient(
      new WorkflowRunCatalog(fixture.root),
      {
        launcher: {},
        launch,
        waitForInactive: vi.fn(async () => ({
          unit: coordinatorUnitName(fixture.runId),
          loadState: "loaded",
          activeState: "inactive",
          subState: "dead",
          result: "success",
        })),
      } as never,
    );

    const result = await controls.pause(
      fixture.runId,
      extensionContext("owner", fixture.project, "tui") as never,
    );

    expect(launch).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("paused");
  });

  it("observes external SQLite commits without polling", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "SQLite notification fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "notification" });
    const reader = WorkflowRunDatabaseReader.open(fixture.databasePath);
    const writer = WorkflowRunDatabase.open(fixture.databasePath);
    const changes = new SqliteChangeWaiter(fixture.databasePath);
    try {
      const observed = reader.dataVersion();
      const waiting = changes.waitForCommit(reader, observed, {
        timeoutMs: 2_000,
      });
      writer.enqueueControlRequest({
        requestId: "request_notification_000000000001",
        runId: fixture.runId,
        kind: "pause",
        actor: "human:test",
        status: "pending",
        requestedAt: new Date().toISOString(),
      });
      await expect(waiting).resolves.toMatchObject({
        kind: "changed",
      });
      const ownVersion = writer.dataVersion();
      const ownCommit = changes.waitForCommit(writer, ownVersion, {
        timeoutMs: 75,
      });
      writer.processControlRequest(
        "request_notification_000000000001",
        new Date().toISOString(),
      );
      await expect(ownCommit).resolves.toEqual({ kind: "timeout" });
    } finally {
      changes.close();
      writer.close();
      reader.close();
    }
  });

  it("does not scan SQLite repeatedly while execution is idle", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Idle coordinator fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "idle" });
    const scans = vi.spyOn(
      WorkflowRunDatabase.prototype,
      "listPendingControlRequests",
    );
    try {
      await new WorkflowRunCoordinator(fixture.runDir, {
        processIdentityCheck: false,
        execute: async () => {
          await new Promise(resolve => setTimeout(resolve, 350));
        },
      }).run();
      expect(scans.mock.calls.length).toBeLessThanOrEqual(3);
    } finally {
      scans.mockRestore();
    }
  });

  it("interrupts active execution on an externally committed control request", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Active control notification fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "active" });
    let started!: () => void;
    const executing = new Promise<void>(resolve => {
      started = resolve;
    });
    const coordinator = new WorkflowRunCoordinator(fixture.runDir, {
      processIdentityCheck: false,
      execute: async (_database, signal) => {
        started();
        await new Promise<void>(resolve => {
          signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      },
    });
    const running = coordinator.run();
    await executing;

    const writer = WorkflowRunDatabase.open(fixture.databasePath);
    try {
      writer.enqueueControlRequest({
        requestId: "request_active_pause_000000000001",
        runId: fixture.runId,
        kind: "pause",
        actor: "human:test",
        status: "pending",
        requestedAt: new Date().toISOString(),
      });
    } finally {
      writer.close();
    }

    await expect(running).resolves.toMatchObject({
      status: "paused",
      processed: 1,
    });
  });

  it("rejects cross-project replay and host-incompatible replay modes before launch", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Replay project fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "source" });
    const otherProject = await fs.promises.mkdtemp(path.join(os.homedir(), ".wf-other-project-"));
    roots.push(otherProject);
    const service = new WorkflowNamedService(fakePi() as never, {
      catalog: new WorkflowRunCatalog(fixture.root),
      coordinator: { launcher: {}, launch: vi.fn() } as never,
    });
    const invalidMode = extensionContext("owner", fixture.project, "json");
    await expect(service.replay({
      sourceRunRef: fixture.runId,
      mode: "async",
      fresh: false,
    }, "user", invalidMode as never)).rejects.toThrow("Async workflows are unavailable in json mode");

    const wrongProject = extensionContext("owner", otherProject, "tui");
    await expect(service.replay({
      sourceRunRef: fixture.runId,
      mode: "await",
      fresh: false,
    }, "user", wrongProject as never)).rejects.toThrow("Replay source belongs to another project");
  });

  it("restores async notifications only for the exact launch session and project, once", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Async notification fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(_flow, args) { return { value: args.value }; },
      });
    `, { value: "done" }, {
      launch: { mode: "async", sessionId: "owner" },
    });
    await new WorkflowRunCoordinator(fixture.runDir, { processIdentityCheck: false }).run();
    const pi = fakePi();
    const service = new WorkflowNamedService(pi as never, {
      catalog: new WorkflowRunCatalog(fixture.root),
      coordinator: { launcher: {}, launch: vi.fn() } as never,
    });
    const wrongOwner = extensionContext("other", fixture.project, "tui");
    await service.restoreAsyncNotifications(wrongOwner as never);
    expect(pi.sendMessage).not.toHaveBeenCalled();

    const owner = extensionContext("owner", fixture.project, "tui");
    await service.restoreAsyncNotifications(owner as never);
    await service.restoreAsyncNotifications(owner as never);
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "workflow-completion",
        display: false,
      }),
      { deliverAs: "nextTurn" },
    );
    expect(pi.appendEntry).toHaveBeenCalledTimes(1);
    expect(owner.ui.notify).toHaveBeenCalledTimes(1);
  });

  it("restores and follows an await run handed off for human input", async () => {
    const fixture = await createPreparedRun(`
      import { workflow, schema as s } from "pi/workflows";
      export default workflow({
        description: "Await handoff presentation fixture",
        input: s.object({ value: s.string() }),
        output: s.object({ value: s.string() }),
        async run(flow, args) {
          const answer = await flow.ask({ prompt: "Continue?", response: s.string() });
          return { value: args.value + answer };
        },
      });
    `, { value: "restored:" }, {
      launch: { mode: "await", sessionId: "owner" },
    });
    expect((await new WorkflowRunCoordinator(
      fixture.runDir,
      { processIdentityCheck: false },
    ).run()).status).toBe("waiting");

    const pi = fakePi();
    const service = new WorkflowNamedService(pi as never, {
      catalog: new WorkflowRunCatalog(fixture.root),
      coordinator: { launcher: {}, launch: vi.fn() } as never,
    });
    const statuses: string[] = [];
    service.subscribeProjection(projection => statuses.push(projection.status));
    const owner = extensionContext("owner", fixture.project, "tui");
    await service.restoreAsyncNotifications(owner as never);
    await waitUntil(() => statuses.includes("waiting"));

    const database = WorkflowRunDatabase.open(fixture.databasePath);
    try {
      const interaction = database.listWaitingHumanInteractions()[0]!;
      database.enqueueControlRequest({
        requestId: "request_response_restored_0000001",
        runId: fixture.runId,
        kind: "ask-response",
        targetId: interaction.interactionId,
        challengeHash: interaction.challengeHash,
        value: "done",
        actor: "human:test",
        status: "pending",
        requestedAt: new Date().toISOString(),
      });
    } finally { database.close(); }
    expect((await new WorkflowRunCoordinator(
      fixture.runDir,
      { processIdentityCheck: false },
    ).run()).status).toBe("completed");

    await waitUntil(() =>
      statuses.includes("completed") && pi.sendMessage.mock.calls.length === 1);
    expect(pi.sendMessage).toHaveBeenCalledTimes(1);
    expect(pi.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ display: false }),
      { deliverAs: "nextTurn" },
    );
    service.detachContext();
  });
});

async function createPreparedRun(
  source: string,
  input: Record<string, string>,
  options: {
    launch?: { mode: "await" | "async"; sessionId: string };
    scheduled?: boolean;
  } = {},
) {
  const root = await fs.promises.mkdtemp(path.join(os.homedir(), ".wf-"));
  roots.push(root);
  const registryRoot = path.join(root, "registry");
  const project = path.join(root, "project");
  await fs.promises.mkdir(registryRoot);
  createWorkflowTestSubvolume(project);
  await fs.promises.writeFile(path.join(registryRoot, "fixture.flow.ts"), source, "utf8");
  await fs.promises.writeFile(path.join(project, "README.md"), "production fixture\n", "utf8");
  const registry = new WorkflowRegistry();
  await registry.refresh(project, { builtinDir: path.join(root, "empty"), userDir: registryRoot, includeProject: false });
  const ref = registry.resolve("user:fixture");
  const prepared = await prepareWorkflowResources({
    workflow: ref.parsed,
    definitionHash: ref.definitionHash,
    cwd: project,
    includeProject: false,
    availableModels: [],
    thinking: "off",
    agentExecutor: new SdkAgentWorkerExecutor().describe(),
    commandExecutor: new SandboxedCommandExecutor().describe(),
    measurementEnvironment: new HostMeasurementEnvironmentProvider().describe(),
  });
  const snapshot = createWorkflowInvocationSnapshot(ref, input, {
    authority: options.scheduled ? "schedule" : "user",
    projectTrusted: true,
    measurementProfiles: prepared.measurementProfiles,
  });
  const runId = `flow_${stableHash(root).slice(7, 39)}`;
  const createdAt = new Date().toISOString();
  const materialized = await materializeWorkflowRun({
    catalog: new WorkflowRunCatalog(root),
    template: {
      invocation: snapshot,
      staticResources: prepared.static,
      routeSnapshotHash: prepared.routeSnapshotHash,
      contextIdentityHash: prepared.contextIdentityHash,
    },
    cwd: project,
    runId,
    origin: options.scheduled
      ? {
          kind: "schedule",
          authority: "schedule",
          scheduleId:
            "schedule_0123456789abcdef0123456789abcdef",
          scheduleDefinitionHash: `sha256:${"a".repeat(64)}`,
          occurrenceId:
            "occurrence_0123456789abcdef0123456789abcdef",
          triggeredAt: new Date().toISOString(),
        }
      : {
          kind: "interactive",
          authority: "user",
          mode: options.launch?.mode ?? "await",
          sessionId: options.launch?.sessionId ?? "coordinator-test",
        },
    safety: {
      ...DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      concurrency: 2,
      maximumAgentLaunches: 16,
      memoryBytes: 1024 * 1024 * 1024,
      tasks: 128,
      cpuQuotaPercent: 200,
      outputBytes: 8 * 1024 * 1024,
      commandTimeoutMs: 60_000,
    },
    createdAt,
  });
  return {
    root,
    project,
    runId,
    runDir: materialized.paths.root,
    databasePath: materialized.paths.database,
  };
}
function extensionContext(id: string, cwd: string, mode: "tui" | "json") {
  return {
    cwd,
    mode,
    hasUI: mode === "tui",
    signal: new AbortController().signal,
    isProjectTrusted: () => false,
    modelRegistry: { getAvailable: () => [] },
    model: undefined,
    sessionManager: {
      getSessionId: () => id,
      getHeader: () => ({ id }),
      getEntries: () => [],
    },
    ui: { notify: vi.fn(), setStatus: vi.fn(), setWidget: vi.fn() },
  };
}
function fakePi() {
  return {
    getThinkingLevel: () => "off",
    sendMessage: vi.fn(),
    appendEntry: vi.fn(),
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for workflow presentation");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
