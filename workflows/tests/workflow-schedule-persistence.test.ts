import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync as NativeDatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import { WORKFLOW_RUNTIME_API_HASH } from "../src/definition/workflow-language.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import { createWorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import {
  workflowDefinitionHash,
  type WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import { defaultWorkflowRegistryPolicy } from "../src/registry/workflow-policy.js";
import { workflowStaticEffectResources } from "../src/runtime/effect-adapters.js";
import type { WorkflowLaunchTemplate } from "../src/runtime/workflow-launch-template.js";
import {
  WORKFLOW_SCHEDULE_FORMAT_VERSION,
  WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
  WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
  WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
  createWorkflowScheduleChallenge,
  createWorkflowScheduleDefinition,
  type WorkflowScheduleDefinition,
  type WorkflowScheduleDefinitionBody,
} from "../src/schedules/contracts.js";
import {
  WorkflowScheduleDatabase,
  WorkflowScheduleDatabaseCorruptionError,
  WorkflowScheduleDatabaseReader,
  WorkflowScheduleDatabaseRevisionConflictError,
} from "../src/schedules/database.js";
import {
  WorkflowScheduleDeploymentManager,
  type WorkflowScheduleDeploymentFaultPoint,
  type WorkflowScheduleUnitController,
} from "../src/schedules/deployment.js";
import {
  WorkflowScheduleStartupReconciler,
} from "../src/schedules/reconciler.js";
import {
  WorkflowScheduleStore,
  workflowScheduleDefinitionPaths,
  workflowSchedulePaths,
} from "../src/schedules/store.js";
import { workflowScheduleLaunchTemplateBinding } from "../src/schedules/template-store.js";
import { stableHash } from "../src/utils/hashes.js";

const roots: string[] = [];
const scheduleId = "schedule_0123456789abcdef0123456789abcdef" as const;
const API = path.resolve("workflow-api.d.ts");
const CREATED = "2026-08-10T09:00:00.000Z";

const SOURCE = `
import { schema as s, workflow } from "pi/workflows";

export default workflow({
  description: "Persist one scheduled value.",
  input: s.object({ value: s.string() }),
  output: s.object({ value: s.string() }),
  async run(_flow, args) { return { value: args.value }; },
});
`;

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow schedule persistence", () => {
  it("atomically publishes canonical definition and template authority", async () => {
    const fixture = await scheduleFixture();
    const stored = await fixture.store.create({
      definition: fixture.definition,
      template: fixture.template,
      initialStatus: "paused",
    });

    expect(stored.state).toMatchObject({
      scheduleId,
      definitionHash: fixture.definition.definitionHash,
      revision: 1,
      status: "paused",
      launchedRuns: 0,
      consecutiveFailures: 0,
    });
    expect(stored.definition).toEqual(fixture.definition);
    expect(workflowScheduleLaunchTemplateBinding(stored.template))
      .toEqual(fixture.definition.template);
    expect(stored.definitions).toHaveLength(1);
    expect(Object.isFrozen(stored.state)).toBe(true);
    expect(Object.isFrozen(stored.definition)).toBe(true);

    const paths = workflowSchedulePaths(fixture.scheduleRoot, scheduleId);
    const reader = WorkflowScheduleDatabaseReader.open(paths.database);
    try {
      expect(reader.configuration()).toEqual({
        journalMode: "wal",
        foreignKeys: true,
        synchronous: 2,
        busyTimeoutMs: 5_000,
        userVersion: 1,
      });
      reader.validateIntegrity();
    } finally {
      reader.close();
    }

    const entries = await fixture.store.list();
    expect(entries).toEqual([expect.objectContaining({
      scheduleId,
      state: expect.objectContaining({ status: "paused" }),
      definition: fixture.definition,
    })]);
    expect(await fixture.store.resolve(scheduleId.slice("schedule_".length, 17)))
      .toMatchObject({ scheduleId });
    expect((await fs.promises.readdir(fixture.scheduleRoot))
      .filter(name => name.startsWith(".creating-"))).toEqual([]);
  });

  it("serializes state and occurrence lifecycle with compare-and-swap revisions", async () => {
    const fixture = await createdSchedule();
    const paths = workflowSchedulePaths(fixture.scheduleRoot, scheduleId);
    const database = WorkflowScheduleDatabase.open(paths.database);
    try {
      const enabled = database.transitionState({
        expectedRevision: 1,
        status: "enabled",
        at: later(1),
      });
      expect(enabled).toMatchObject({ revision: 2, status: "enabled" });
      expect(() => database.transitionState({
        expectedRevision: 1,
        status: "paused",
        at: later(2),
      })).toThrow(WorkflowScheduleDatabaseRevisionConflictError);

      const occurrenceId = "occurrence_11111111111111111111111111111111";
      const runId = "flow_22222222222222222222222222222222";
      const created = database.createOccurrence({
        expectedRevision: 2,
        occurrenceId,
        trigger: { kind: "manual", triggeredAt: later(2) },
        runId,
        at: later(2),
      });
      expect(created).toMatchObject({
        state: { revision: 3 },
        occurrence: {
          occurrenceId,
          revision: 1,
          status: "preparing",
          runId,
        },
      });
      expect(database.createOccurrence({
        expectedRevision: 2,
        occurrenceId,
        trigger: { kind: "manual", triggeredAt: later(2) },
        runId,
        at: later(2),
      })).toEqual(created);
      expect(() => database.transitionState({
        expectedRevision: 3,
        status: "paused",
        at: later(3),
      })).toThrow(/preparing/i);

      const launched = database.finishOccurrence({
        expectedStateRevision: 3,
        expectedOccurrenceRevision: 1,
        occurrenceId,
        status: "launched",
        runId,
        at: later(3),
      });
      expect(launched).toMatchObject({
        state: { revision: 4, launchedRuns: 1, consecutiveFailures: 0 },
        occurrence: { revision: 2, status: "launched", runId },
      });
      expect(database.finishOccurrence({
        expectedStateRevision: 3,
        expectedOccurrenceRevision: 1,
        occurrenceId,
        status: "launched",
        runId,
        at: later(3),
      })).toEqual(launched);
      expect(() => database.finishOccurrence({
        expectedStateRevision: 4,
        expectedOccurrenceRevision: 2,
        occurrenceId,
        status: "failed",
        reason: failure("late"),
        at: later(4),
      })).toThrow(/already launched/i);
      database.validateIntegrity();
    } finally {
      database.close();
    }
  });

  it("persists failed preparations and trips the fixed circuit breaker", async () => {
    const fixture = await createdSchedule("enabled");
    const paths = workflowSchedulePaths(fixture.scheduleRoot, scheduleId);
    const database = WorkflowScheduleDatabase.open(paths.database);
    try {
      let state = database.readState();
      for (let index = 0; index < WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES; index++) {
        const occurrenceId = `occurrence_${String(index + 1).repeat(32)}` as const;
        const created = database.createOccurrence({
          expectedRevision: state.revision,
          occurrenceId,
          trigger: { kind: "timer", triggeredAt: later(index * 2 + 1) },
          at: later(index * 2 + 1),
        });
        const failed = database.finishOccurrence({
          expectedStateRevision: created.state.revision,
          expectedOccurrenceRevision: created.occurrence.revision,
          occurrenceId,
          status: "failed",
          reason: failure(`failure-${index + 1}`),
          at: later(index * 2 + 2),
        });
        state = failed.state;
      }
      expect(state).toMatchObject({
        status: "blocked",
        consecutiveFailures: WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
        reason: { code: "consecutive-failures" },
      });
      expect(() => database.createOccurrence({
        expectedRevision: state.revision,
        occurrenceId: "occurrence_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        trigger: { kind: "timer", triggeredAt: later(20) },
        at: later(20),
      })).toThrow(/blocked/i);
      database.validateIntegrity();
    } finally {
      database.close();
    }
  });

  it("retains immutable definition revisions and atomically switches the current head", async () => {
    const fixture = await createdSchedule();
    const replacement = definitionFor(
      fixture.template,
      "2026-08-11T09:00:00.000Z",
      { catchUp: "none", maximumRuns: 60 },
    );
    const replaced = await fixture.store.replaceDefinition({
      expectedStateRevision: 1,
      expectedDefinitionHash: fixture.definition.definitionHash,
      definition: replacement,
      template: fixture.template,
      at: "2026-08-11T09:05:00.000Z",
    });
    expect(replaced.state).toMatchObject({
      revision: 2,
      definitionHash: replacement.definitionHash,
      status: "paused",
    });
    expect(replaced.definition).toEqual(replacement);
    expect(replaced.definitions.map(value => value.definitionHash)).toEqual([
      fixture.definition.definitionHash,
      replacement.definitionHash,
    ]);
    for (const definition of [fixture.definition, replacement]) {
      const paths = workflowScheduleDefinitionPaths(
        workflowSchedulePaths(fixture.scheduleRoot, scheduleId).root,
        definition.definitionHash,
      );
      expect((await fs.promises.lstat(paths.root)).isDirectory()).toBe(true);
    }
    await expect(fixture.store.replaceDefinition({
      expectedStateRevision: 1,
      expectedDefinitionHash: fixture.definition.definitionHash,
      definition: replacement,
      template: fixture.template,
      at: "2026-08-11T09:05:00.000Z",
    })).rejects.toThrow(/changed before/i);
  });

  it("resumes the exact definition transaction after each durable crash boundary", async () => {
    for (const point of [
      "replace-after-marker",
      "replace-after-revision",
      "replace-after-database",
    ] as const) {
      const fixture = await createdSchedule();
      const replacement = definitionFor(
        fixture.template,
        "2026-08-11T09:00:00.000Z",
        { catchUp: "none", maximumRuns: 60 },
      );
      const input = {
        expectedStateRevision: 1,
        expectedDefinitionHash: fixture.definition.definitionHash,
        definition: replacement,
        template: fixture.template,
        at: "2026-08-11T09:05:00.000Z",
      };
      const crashing = new WorkflowScheduleStore({
        root: fixture.scheduleRoot,
        fault: candidate => {
          if (candidate === point) throw new Error(`crash at ${point}`);
        },
      });
      await expect(crashing.replaceDefinition(input)).rejects.toThrow(`crash at ${point}`);
      expect((await fixture.store.list())[0]).toMatchObject({
        scheduleId,
        error: expect.stringMatching(/incomplete definition replacement/i),
      });

      const recovered = await fixture.store.replaceDefinition(input);
      expect(recovered.state).toMatchObject({
        revision: 2,
        definitionHash: replacement.definitionHash,
      });
      expect(await pathExists(
        workflowSchedulePaths(fixture.scheduleRoot, scheduleId).pendingDefinition,
      )).toBe(false);
      await fs.promises.rm(fixture.root, { recursive: true, force: true });
      roots.splice(roots.indexOf(fixture.root), 1);
    }
  }, 30_000);

  it("leaves no discoverable schedule when initial publication fails", async () => {
    const fixture = await scheduleFixture();
    const crashing = new WorkflowScheduleStore({
      root: fixture.scheduleRoot,
      fault: point => {
        if (point === "create-after-database") throw new Error("publication crash");
      },
    });
    await expect(crashing.create({
      definition: fixture.definition,
      template: fixture.template,
      initialStatus: "enabled",
    })).rejects.toThrow("publication crash");
    expect(await crashing.list()).toEqual([]);
    expect((await fs.promises.readdir(fixture.scheduleRoot))
      .filter(name => SCHEDULE_ID.test(name))).toEqual([]);
  });

  it("fails closed and resumes the exact unit projection across crash boundaries", async () => {
    for (const point of [
      "after-intent",
      "after-install",
      "after-timer-state",
      "after-intent-clear",
    ] as const satisfies readonly WorkflowScheduleDeploymentFaultPoint[]) {
      const fixture = await scheduleFixture();
      const units = fakeUnitController(fixture.scheduleRoot);
      const crashing = new WorkflowScheduleDeploymentManager({
        store: fixture.store,
        units,
        fault: candidate => {
          if (candidate === point) throw new Error(`crash at ${point}`);
        },
      });
      await fixture.store.create({
        definition: fixture.definition,
        template: fixture.template,
        initialStatus: "paused",
        initialUnitProjection: crashing.initialIntent(
          fixture.definition,
          "paused",
        ),
      });
      await expect(fixture.store.inspect(scheduleId))
        .rejects.toThrow(/incomplete unit projection/iu);
      await expect(crashing.reconcile(scheduleId))
        .rejects.toThrow(`crash at ${point}`);

      if (point === "after-intent-clear") {
        expect((await fixture.store.inspect(scheduleId)).state.status)
          .toBe("paused");
      } else {
        expect((await fixture.store.list())[0]).toMatchObject({
          scheduleId,
          error: expect.stringMatching(/incomplete unit projection/iu),
        });
      }

      const recoveryDeployment = new WorkflowScheduleDeploymentManager({
        store: fixture.store,
        units,
      });
      const report = await new WorkflowScheduleStartupReconciler({
        store: fixture.store,
        deployment: recoveryDeployment,
        runner: {
          recover: async id => ({
            state: (await fixture.store.inspect(id)).state,
            recovery: "idle",
          }),
        },
        authority: {
          validate: async () => ({ cwd: fixture.project }),
        },
        catalog: new WorkflowRunCatalog(
          path.join(fixture.root, "runs"),
        ),
        coordinator: {
          launch: async () => undefined,
        },
      }).reconcile();
      expect(report).toEqual({
        deletions: [],
        schedules: [{
          scheduleId,
          status: "reconciled",
          recovery: "idle",
        }],
        orphanedRuns: [],
        reconciled: 1,
        failed: 0,
      });
      const recovered = await fixture.store.inspect(scheduleId);
      expect(recovered).toMatchObject({
        state: { status: "paused", revision: 1 },
      });
      expect(recovered.pendingUnitProjection).toBeUndefined();
      expect(units.current()).toEqual({
        definitionHash: fixture.definition.definitionHash,
        enabled: false,
        active: false,
      });
      expect(await pathExists(
        workflowSchedulePaths(
          fixture.scheduleRoot,
          scheduleId,
        ).pendingUnitProjection,
      )).toBe(false);

      await fs.promises.rm(fixture.root, {
        recursive: true,
        force: true,
      });
      roots.splice(roots.indexOf(fixture.root), 1);
    }
  }, 30_000);

  it("activates a timer only when durable schedule state is enabled", async () => {
    const fixture = await scheduleFixture();
    const units = fakeUnitController(fixture.scheduleRoot);
    const deployment = new WorkflowScheduleDeploymentManager({
      store: fixture.store,
      units,
    });
    await fixture.store.create({
      definition: fixture.definition,
      template: fixture.template,
      initialStatus: "enabled",
      initialUnitProjection: deployment.initialIntent(
        fixture.definition,
        "enabled",
      ),
    });

    const recovered = await deployment.reconcile(scheduleId);
    expect(recovered.state.status).toBe("enabled");
    expect(units.current()).toEqual({
      definitionHash: fixture.definition.definitionHash,
      enabled: true,
      active: true,
    });
  }, 15_000);

  it("projects a committed pause after a caller crash", async () => {
    const fixture = await scheduleFixture();
    const units = fakeUnitController(fixture.scheduleRoot);
    const deployment = new WorkflowScheduleDeploymentManager({
      store: fixture.store,
      units,
    });
    await fixture.store.create({
      definition: fixture.definition,
      template: fixture.template,
      initialStatus: "enabled",
      initialUnitProjection: deployment.initialIntent(
        fixture.definition,
        "enabled",
      ),
    });
    await deployment.reconcile(scheduleId);
    const crashing = new WorkflowScheduleStore({
      root: fixture.scheduleRoot,
      fault: point => {
        if (point === "transition-after-database") {
          throw new Error("caller crashed after pause");
        }
      },
    });
    await expect(crashing.transitionState({
      scheduleId,
      expectedStateRevision: 1,
      expectedDefinitionHash: fixture.definition.definitionHash,
      status: "paused",
      at: later(1),
    })).rejects.toThrow(/caller crashed after pause/iu);
    expect((await fixture.store.inspect(scheduleId)).state)
      .toMatchObject({ status: "paused", revision: 2 });

    await deployment.reconcile(scheduleId);
    expect(units.current()).toEqual({
      definitionHash: fixture.definition.definitionHash,
      enabled: false,
      active: false,
    });
  }, 15_000);

  it("finishes exact schedule deletion after every durable crash boundary", async () => {
    for (const point of [
      "delete-after-intent",
      "delete-after-unit-removal",
      "delete-after-storage-removal",
    ] as const satisfies readonly WorkflowScheduleDeploymentFaultPoint[]) {
      const fixture = await scheduleFixture();
      const units = fakeUnitController(fixture.scheduleRoot);
      await fixture.store.create({
        definition: fixture.definition,
        template: fixture.template,
        initialStatus: "paused",
      });
      const state = (await fixture.store.inspect(scheduleId)).state;
      const challenge = createWorkflowScheduleChallenge({
        action: "delete",
        scheduleId,
        definitionHash: state.definitionHash,
        stateRevision: state.revision,
        stateStatus: state.status,
        launchedRuns: state.launchedRuns,
      });
      const crashing = new WorkflowScheduleDeploymentManager({
        store: fixture.store,
        units,
        fault: candidate => {
          if (candidate === point) {
            throw new Error(`crash at ${point}`);
          }
        },
      });
      await expect(crashing.deleteSchedule(challenge))
        .rejects.toThrow(`crash at ${point}`);

      const recovery = new WorkflowScheduleDeploymentManager({
        store: fixture.store,
        units,
      });
      const runner = { recover: vi.fn() };
      const report = await new WorkflowScheduleStartupReconciler({
        store: fixture.store,
        deployment: recovery,
        runner,
        authority: {
          validate: async () => ({ cwd: fixture.project }),
        },
        catalog: new WorkflowRunCatalog(
          path.join(fixture.root, "runs"),
        ),
        coordinator: {
          launch: async () => undefined,
        },
      }).reconcile();
      expect(report).toEqual({
        deletions: [{
          scheduleId,
          status: "deleted",
        }],
        schedules: [],
        orphanedRuns: [],
        reconciled: 1,
        failed: 0,
      });
      expect(runner.recover).not.toHaveBeenCalled();
      expect(await fixture.store.list()).toEqual([]);
      expect(units.current()).toEqual({
        enabled: false,
        active: false,
      });

      await fs.promises.rm(fixture.root, {
        recursive: true,
        force: true,
      });
      roots.splice(roots.indexOf(fixture.root), 1);
    }
  }, 30_000);

  it("fails closed on filesystem and SQLite corruption", async () => {
    const fixture = await createdSchedule();
    const paths = workflowSchedulePaths(fixture.scheduleRoot, scheduleId);
    const revision = workflowScheduleDefinitionPaths(
      paths.root,
      fixture.definition.definitionHash,
    );
    const originalDefinition = await fs.promises.readFile(revision.definition, "utf8");
    const definition = JSON.parse(originalDefinition) as WorkflowScheduleDefinition;
    definition.name = "tampered";
    await fs.promises.writeFile(revision.definition, `${JSON.stringify(definition)}\n`);
    await expect(fixture.store.inspect(scheduleId)).rejects.toThrow();
    expect((await fixture.store.list())[0]?.error).toBeTruthy();

    await fs.promises.writeFile(revision.definition, originalDefinition);
    const native = new NativeDatabaseSync(paths.database);
    native.exec("UPDATE schedule_state SET launched_runs = 4");
    native.close();
    const reader = WorkflowScheduleDatabaseReader.open(paths.database);
    try {
      expect(() => reader.validateIntegrity())
        .toThrow(WorkflowScheduleDatabaseCorruptionError);
    } finally {
      reader.close();
    }

    const moved = `${paths.database}.real`;
    await fs.promises.rename(paths.database, moved);
    await fs.promises.symlink(moved, paths.database);
    expect(() => WorkflowScheduleDatabaseReader.open(paths.database))
      .toThrow(/unsafe/i);
  });
});

const SCHEDULE_ID = /^schedule_[a-f0-9]{32}$/u;

async function createdSchedule(initialStatus: "enabled" | "paused" = "paused") {
  const fixture = await scheduleFixture();
  await fixture.store.create({
    definition: fixture.definition,
    template: fixture.template,
    initialStatus,
  });
  return fixture;
}

async function scheduleFixture() {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-schedule-persistence-"),
  );
  roots.push(root);
  const scheduleRoot = path.join(root, "schedules");
  const project = path.join(root, "project");
  await fs.promises.mkdir(project);
  const parsed = parseWorkflow(SOURCE, {
    fileName: path.join(project, "fixture.flow.ts"),
    apiPath: API,
  });
  const policy = defaultWorkflowRegistryPolicy(project, "user");
  const definitionRef: WorkflowDefinitionRef = {
    id: "user:fixture",
    namespace: "user",
    name: "fixture",
    description: parsed.metadata.description,
    input: parsed.metadata.input,
    output: parsed.metadata.output,
    exposure: "human",
    policy,
    path: path.join(project, "fixture.flow.ts"),
    source: SOURCE,
    sourceHash: parsed.sourceHash,
    definitionHash: workflowDefinitionHash("user:fixture", parsed),
    parsed,
  };
  const invocation = createWorkflowInvocationSnapshot(
    definitionRef,
    { value: "scheduled" },
    { authority: "schedule", projectTrusted: false },
  );
  const staticResources = workflowStaticEffectResources({
    workflow: parsed,
    definitionHash: definitionRef.definitionHash,
  });
  const routeSnapshotHash = stableHash({ routes: [] });
  const template: WorkflowLaunchTemplate = {
    invocation,
    staticResources,
    routeSnapshotHash,
    contextIdentityHash: stableHash({
      definitionHash: invocation.definitionHash,
      staticResourcesHash: staticResources.hash,
      routeSnapshotHash,
    }),
  };
  const definition = definitionFor(template, CREATED);
  return {
    root,
    scheduleRoot,
    project,
    template,
    definition,
    store: new WorkflowScheduleStore({ root: scheduleRoot }),
  };
}

function definitionFor(
  template: WorkflowLaunchTemplate,
  createdAt: string,
  changes: { catchUp?: "once" | "none"; maximumRuns?: number } = {},
): WorkflowScheduleDefinition {
  const body: WorkflowScheduleDefinitionBody = {
    formatVersion: WORKFLOW_SCHEDULE_FORMAT_VERSION,
    scheduleRuntimeApiHash: WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
    scheduleId,
    name: "daily-fixture",
    createdAt,
    creator: { authority: "user", actor: "uid:1000" },
    template: workflowScheduleLaunchTemplateBinding(template),
    project: {
      root: "/home/example/project",
      cwd: ".",
      device: "42",
      inode: "256",
      projectTrusted: false,
    },
    calendar: {
      onCalendar: `*-*-* 09:00:00 UTC`,
      timezone: "UTC",
      catchUp: changes.catchUp ?? "once",
    },
    execution: {
      overlap: "skip",
      minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
      maximumConsecutiveFailures: WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
      lease: {
        maximumRuns: changes.maximumRuns ?? 30,
        validUntil: "2027-08-10T09:00:00.000Z",
      },
    },
    safety: {
      concurrency: 2,
      maximumAgentLaunches: 8,
      memoryBytes: 4 * 1024 ** 3,
      tasks: 512,
      cpuQuotaPercent: 400,
      cpuWeight: 100,
      outputBytes: 16 * 1024 * 1024,
      commandTimeoutMs: 60_000,
    },
  };
  expect(template.invocation.runtimeApiHash).toBe(WORKFLOW_RUNTIME_API_HASH);
  return createWorkflowScheduleDefinition(body);
}

function failure(summary: string) {
  return { code: "preparation-failed", summary, retryable: true };
}

function later(minutes: number): string {
  return new Date(Date.parse(CREATED) + minutes * 60_000).toISOString();
}

async function pathExists(target: string): Promise<boolean> {
  try { await fs.promises.lstat(target); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function fakeUnitController(
  scheduleRoot: string,
): WorkflowScheduleUnitController & {
  current(): {
    definitionHash?: string;
    enabled: boolean;
    active: boolean;
  };
} {
  let definitionHash: string | undefined;
  let enabled = false;
  let active = false;
  const projection = (definition: WorkflowScheduleDefinition) => ({
    scheduleId: definition.scheduleId,
    definitionHash: definition.definitionHash,
    projectionHash: stableHash({
      fixture: "schedule-persistence",
      definitionHash: definition.definitionHash,
    }),
  });
  const inspection = (definition: WorkflowScheduleDefinition) => ({
    projection: projection(definition),
    exact: definitionHash === definition.definitionHash,
    reconcilerEnabled: true,
    enabled,
    active,
  });
  return {
    scheduleRoot,
    async bootstrap() {},
    projection,
    async install(definition) {
      definitionHash = definition.definitionHash;
      return inspection(definition) as never;
    },
    async inspect(definition) {
      return inspection(definition) as never;
    },
    async enable(definition) {
      definitionHash = definition.definitionHash;
      enabled = true;
      active = true;
      return inspection(definition) as never;
    },
    async disable() {
      enabled = false;
      active = false;
    },
    async remove() {
      definitionHash = undefined;
      enabled = false;
      active = false;
    },
    current: () => ({
      ...(definitionHash ? { definitionHash } : {}),
      enabled,
      active,
    }),
  };
}
