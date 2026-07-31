import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import { WORKFLOW_RUNTIME_API_HASH } from "../src/definition/workflow-language.js";
import { WorkflowScheduleInboxService } from "../src/inbox/service.js";
import {
  WorkflowRunCatalog,
  workflowRunPaths,
} from "../src/persistence/run-catalog.js";
import { WorkflowRunDatabaseReader } from "../src/persistence/run-database.js";
import { createWorkflowInvocationSnapshot } from "../src/persistence/workflow-invocation.js";
import {
  workflowDefinitionHash,
  type WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import { defaultWorkflowRegistryPolicy } from "../src/registry/workflow-policy.js";
import { workflowStaticEffectResources } from "../src/runtime/effect-adapters.js";
import { materializeWorkflowRun } from "../src/runtime/workflow-run-materializer.js";
import type { WorkflowLaunchTemplate } from "../src/runtime/workflow-launch-template.js";
import {
  WORKFLOW_SCHEDULE_FORMAT_VERSION,
  WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
  WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
  WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
  createWorkflowScheduleDefinition,
  type WorkflowScheduleDefinitionBody,
} from "../src/schedules/contracts.js";
import {
  inspectWorkflowScheduleGlobalAdmission,
} from "../src/schedules/admission.js";
import {
  WorkflowScheduleDatabase,
  WorkflowScheduleDatabaseReader,
} from "../src/schedules/database.js";
import { WorkflowScheduleLogicalError } from "../src/schedules/errors.js";
import {
  WorkflowScheduleStartupReconciler,
} from "../src/schedules/reconciler.js";
import { WorkflowScheduleRunner } from "../src/schedules/runner.js";
import {
  WorkflowScheduleStore,
  workflowSchedulePaths,
} from "../src/schedules/store.js";
import { workflowScheduleLaunchTemplateBinding } from "../src/schedules/template-store.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  createWorkflowTestSubvolume,
  removeWorkflowTestTree,
} from "./workflow-btrfs-fixture.js";

const roots: string[] = [];
const API = path.resolve("workflow-api.d.ts");
const SCHEDULE_ID = "schedule_0123456789abcdef0123456789abcdef" as const;
const SECOND_SCHEDULE_ID =
  "schedule_fedcba9876543210fedcba9876543210" as const;
const OCCURRENCE_ID = "occurrence_11111111111111111111111111111111" as const;
const CREATED = "2026-10-01T08:00:00.000Z";

const SOURCE = `
import { schema as s, workflow } from "pi/workflows";
export default workflow({
  description: "Run one durable scheduled value.",
  input: s.object({ value: s.string() }),
  output: s.object({ value: s.string() }),
  async run(_flow, args) { return { value: args.value }; },
});
`;

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    removeWorkflowTestTree(root)));
});

describe("durable workflow schedule occurrences", () => {
  it("materializes one ordinary queued run from a paused schedule", async () => {
    const fixture = await runnerFixture();
    const result = await fixture.runner.runManual(
      SCHEDULE_ID,
      fixture.authority,
    );

    expect(result).toMatchObject({
      state: {
        status: "paused",
        launchedRuns: 1,
        consecutiveFailures: 0,
      },
      occurrence: {
        occurrenceId: OCCURRENCE_ID,
        status: "launched",
        trigger: { kind: "manual", triggeredAt: fixture.now.toISOString() },
      },
      run: {
        status: "queued",
        launch: { authority: "schedule" },
        origin: {
          kind: "schedule",
          authority: "schedule",
          scheduleId: SCHEDULE_ID,
          occurrenceId: OCCURRENCE_ID,
          triggeredAt: fixture.now.toISOString(),
        },
      },
    });
    expect(result.run?.runId).toBe(result.occurrence.runId);
    expect(fixture.authority.validate).toHaveBeenCalledOnce();
    expect(fixture.coordinator.launch).toHaveBeenCalledWith(
      path.join(fixture.catalog.root, result.run!.runId),
    );

    const reader = WorkflowRunDatabaseReader.open(
      path.join(fixture.catalog.root, result.run!.runId, "run.sqlite"),
    );
    try {
      reader.validateIntegrity();
      expect(reader.readRun().origin).toEqual(result.run!.origin);
    } finally {
      reader.close();
    }
  });

  it("admits an enabled timer occurrence with exact systemd evidence", async () => {
    const fixture = await runnerFixture();
    enableSchedule(fixture);
    const nominalAt = "2026-10-01T08:55:00.000Z";
    const systemdInvocationId = "a".repeat(32);
    const result = await fixture.runner.runTimer(SCHEDULE_ID, {
      nominalAt,
      systemdInvocationId,
    }, fixture.authority);

    expect(result).toMatchObject({
      state: {
        status: "enabled",
        launchedRuns: 1,
      },
      occurrence: {
        status: "launched",
        trigger: {
          kind: "timer",
          triggeredAt: fixture.now.toISOString(),
          nominalAt,
          systemdInvocationId,
        },
      },
      run: {
        origin: {
          kind: "schedule",
          nominalTriggerAt: nominalAt,
        },
      },
    });
    expect("ignored" in result).toBe(false);
  });

  it("ignores timer activation while paused without durable occurrence", async () => {
    const fixture = await runnerFixture();
    const result = await fixture.runner.runTimer(SCHEDULE_ID, {
      systemdInvocationId: "b".repeat(32),
    }, fixture.authority);

    expect(result).toMatchObject({
      ignored: "paused",
      state: { status: "paused", launchedRuns: 0 },
    });
    expect(fixture.authority.validate).not.toHaveBeenCalled();
    expect(fixture.coordinator.launch).not.toHaveBeenCalled();
    const database = WorkflowScheduleDatabaseReader.open(
      workflowSchedulePaths(fixture.store.root, SCHEDULE_ID).database,
    );
    try {
      expect(database.listOccurrencesPage()).toEqual([]);
    } finally {
      database.close();
    }
  });

  it("repairs a prior queued run and records overlap without another run", async () => {
    const fixture = await runnerFixture();
    const first = await fixture.runner.runManual(
      SCHEDULE_ID,
      fixture.authority,
    );
    fixture.now = new Date(fixture.now.getTime() + 60_000);
    const second = await fixture.runner.runManual(
      SCHEDULE_ID,
      fixture.authority,
    );

    expect(first.occurrence.status).toBe("launched");
    expect(second).toMatchObject({
      state: { launchedRuns: 1, status: "paused" },
      occurrence: {
        status: "skipped",
        reason: {
          code: "overlap",
          details: {
            runId: first.run!.runId,
            status: "queued",
          },
        },
      },
    });
    expect(fixture.coordinator.launch).toHaveBeenCalledTimes(2);
    expect((await fixture.catalog.list()).map(entry => entry.runId))
      .toEqual([first.run!.runId]);
  });

  it("enforces the machine-global nonterminal scheduled-run limit", async () => {
    const fixture = await runnerFixture({
      maximumGlobalNonterminalRuns: 1,
    });
    const firstStored = await fixture.store.inspect(SCHEDULE_ID);
    const {
      definitionHash: _definitionHash,
      ...firstBody
    } = firstStored.definition;
    await fixture.store.create({
      definition: createWorkflowScheduleDefinition({
        ...firstBody,
        scheduleId: SECOND_SCHEDULE_ID,
        name: "second-fixture",
      }),
      template: firstStored.template,
      initialStatus: "paused",
    });
    const results = await Promise.all([
      fixture.runner.runManual(SCHEDULE_ID, fixture.authority),
      fixture.runner.runManual(SECOND_SCHEDULE_ID, fixture.authority),
    ]);
    const launched = results.filter(result => result.run);
    const skipped = results.filter(result => !result.run);

    expect(launched).toHaveLength(1);
    expect(launched[0]!.run?.status).toBe("queued");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({
      state: { launchedRuns: 0 },
      occurrence: {
        status: "skipped",
        reason: {
          code: "global-admission-limit",
          details: {
            limit: 1,
          },
        },
      },
    });
    const details = skipped[0]!.occurrence.reason!.details as {
      nonterminalRuns: number;
      preparingOccurrences: number;
    };
    expect(details.nonterminalRuns + details.preparingOccurrences).toBe(1);
    expect(fixture.authority.validate).toHaveBeenCalledTimes(1);
    expect(await fixture.catalog.list()).toHaveLength(1);
  }, 15_000);

  it("reserves global capacity for a crash-interrupted preparing occurrence", async () => {
    const fixture = await runnerFixture();
    const database = WorkflowScheduleDatabase.open(
      workflowSchedulePaths(fixture.store.root, SCHEDULE_ID).database,
    );
    try {
      database.createOccurrence({
        expectedRevision: database.readState().revision,
        occurrenceId: OCCURRENCE_ID,
        trigger: {
          kind: "manual",
          triggeredAt: fixture.now.toISOString(),
        },
        runId: fixture.catalog.allocate().runId,
        at: fixture.now.toISOString(),
      });
    } finally {
      database.close();
    }

    expect(await inspectWorkflowScheduleGlobalAdmission({
      store: fixture.store,
      catalog: fixture.catalog,
      limit: 4,
    })).toEqual({
      limit: 4,
      used: 1,
      available: 3,
      nonterminalRuns: 0,
      preparingOccurrences: 1,
    });
  }, 15_000);

  it("fails global admission closed on unsafe run storage", async () => {
    const fixture = await runnerFixture();
    await fixture.catalog.ensureRoot();
    await fs.promises.symlink(
      fixture.project,
      path.join(
        fixture.catalog.root,
        `flow_${"a".repeat(32)}`,
      ),
    );

    const result = await fixture.runner.runManual(
      SCHEDULE_ID,
      fixture.authority,
    );

    expect(result).toMatchObject({
      state: { launchedRuns: 0 },
      occurrence: {
        status: "skipped",
        reason: {
          code: "global-admission-unavailable",
        },
      },
    });
    expect(fixture.authority.validate).not.toHaveBeenCalled();
    expect(fixture.coordinator.launch).not.toHaveBeenCalled();
  }, 15_000);

  it("enforces minimum spacing even after the prior run is deleted", async () => {
    const fixture = await runnerFixture();
    const first = await fixture.runner.runManual(
      SCHEDULE_ID,
      fixture.authority,
    );
    await removeWorkflowTestTree(
      workflowRunPaths(fixture.catalog.root, first.run!.runId).root,
    );
    fixture.now = new Date(fixture.now.getTime() + 60_000);

    const second = await fixture.runner.runManual(
      SCHEDULE_ID,
      fixture.authority,
    );
    expect(second).toMatchObject({
      state: { launchedRuns: 1, status: "paused" },
      occurrence: {
        status: "skipped",
        reason: {
          code: "minimum-spacing",
          details: {
            previousOccurrenceId: first.occurrence.occurrenceId,
            minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
          },
        },
      },
    });
    expect(await fixture.catalog.list()).toEqual([]);
    expect(fixture.coordinator.launch).toHaveBeenCalledOnce();
  });

  it("expires a finite lease before allocating project evidence", async () => {
    const fixture = await runnerFixture({
      validUntil: "2026-10-01T08:30:00.000Z",
    });
    const result = await fixture.runner.runManual(
      SCHEDULE_ID,
      fixture.authority,
    );

    expect(result).toMatchObject({
      state: {
        status: "expired",
        launchedRuns: 0,
        reason: { code: "lease-expired" },
      },
      occurrence: {
        status: "skipped",
        reason: { code: "lease-expired" },
      },
    });
    expect(fixture.authority.validate).not.toHaveBeenCalled();
    expect(await fixture.catalog.list()).toEqual([]);
    expect(fixture.coordinator.launch).not.toHaveBeenCalled();
  });

  it("recovers a published run whose occurrence was left preparing", async () => {
    const fixture = await runnerFixture();
    const stored = await fixture.store.inspect(SCHEDULE_ID);
    const allocation = fixture.catalog.allocate();
    const paths = workflowSchedulePaths(fixture.store.root, SCHEDULE_ID);
    const database = WorkflowScheduleDatabase.open(paths.database);
    try {
      database.createOccurrence({
        expectedRevision: stored.state.revision,
        occurrenceId: OCCURRENCE_ID,
        trigger: {
          kind: "manual",
          triggeredAt: fixture.now.toISOString(),
        },
        runId: allocation.runId,
        at: fixture.now.toISOString(),
      });
    } finally {
      database.close();
    }
    await materializeWorkflowRun({
      catalog: fixture.catalog,
      template: stored.template,
      cwd: fixture.project,
      origin: {
        kind: "schedule",
        authority: "schedule",
        scheduleId: SCHEDULE_ID,
        scheduleDefinitionHash: stored.definition.definitionHash,
        occurrenceId: OCCURRENCE_ID,
        triggeredAt: fixture.now.toISOString(),
      },
      safety: stored.definition.safety,
      runId: allocation.runId,
      createdAt: fixture.now.toISOString(),
    });
    const authority = {
      validate: vi.fn(async () => {
        throw new Error("published recovery must not consult live authority");
      }),
    };

    fixture.now = new Date(fixture.now.getTime() + 60_000);
    const recovered = await fixture.runner.recover(SCHEDULE_ID, authority);
    expect(recovered).toMatchObject({
      recovery: "preparing-occurrence",
      occurrence: {
        occurrenceId: OCCURRENCE_ID,
        status: "launched",
        runId: allocation.runId,
      },
      run: { runId: allocation.runId, status: "queued" },
    });
    expect(authority.validate).not.toHaveBeenCalled();
    expect((await fixture.catalog.list()).map(entry => entry.runId))
      .toEqual([allocation.runId]);
  });

  it("durably fails and blocks authority drift before project capture", async () => {
    const fixture = await runnerFixture({ inbox: true });
    const authority = {
      validate: vi.fn(async () => {
        throw new WorkflowScheduleLogicalError({
          code: "authority-drift",
          summary: "Reviewed workflow schedule authority changed",
          retryable: false,
        }, { blockSchedule: true });
      }),
    };

    const result = await fixture.runner.runManual(SCHEDULE_ID, authority);
    expect(result).toMatchObject({
      state: {
        status: "blocked",
        consecutiveFailures: 1,
        reason: { code: "authority-drift" },
      },
      occurrence: {
        status: "failed",
        reason: { code: "authority-drift" },
        runId: expect.stringMatching(/^flow_[a-f0-9]{32}$/u),
      },
    });
    expect(await fixture.catalog.list()).toEqual([]);
    expect(fixture.coordinator.launch).not.toHaveBeenCalled();
    const inbox = await fixture.inbox!.list(fixture.project, {
      includeSeen: true,
    });
    expect(inbox).toHaveLength(2);
    expect(inbox).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "schedule-blocked" }),
      expect.objectContaining({ kind: "occurrence-failed" }),
    ]));
    await expect(fixture.runner.runManual(SCHEDULE_ID, authority))
      .rejects.toThrow(/blocked/iu);
  }, 15_000);

  it("trips the fixed breaker after repeated materialization failures", async () => {
    const fixture = await runnerFixture();
    const failure = vi.fn().mockRejectedValue(new Error("snapshot unavailable"));
    const runner = new WorkflowScheduleRunner({
      store: fixture.store,
      catalog: fixture.catalog,
      coordinator: fixture.coordinator,
      now: () => new Date(fixture.now),
      materialize: failure,
    });

    let result;
    for (
      let index = 0;
      index < WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES;
      index++
    ) {
      result = await runner.runManual(SCHEDULE_ID, fixture.authority);
      fixture.now = new Date(fixture.now.getTime() + 60_000);
    }
    expect(result).toMatchObject({
      state: {
        status: "blocked",
        consecutiveFailures:
          WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
        reason: { code: "consecutive-failures" },
      },
      occurrence: {
        status: "failed",
        reason: { code: "materialization-failed" },
      },
    });
    expect(failure).toHaveBeenCalledTimes(
      WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
    );
    expect(await fixture.catalog.list()).toEqual([]);
  }, 15_000);

  it("rebuilds missed attention from durable schedule evidence", async () => {
    const fixture = await runnerFixture();
    const authority = {
      validate: vi.fn(async () => {
        throw new WorkflowScheduleLogicalError({
          code: "authority-drift",
          summary: "Reviewed workflow schedule authority changed",
          retryable: false,
        }, { blockSchedule: true });
      }),
    };
    await fixture.runner.runManual(SCHEDULE_ID, authority);
    const inbox = new WorkflowScheduleInboxService({
      root: path.join(fixture.root, "recovered-inbox"),
      catalog: fixture.catalog,
      schedules: fixture.store,
      now: () => new Date(fixture.now),
    });

    const report = await inbox.reconcile(fixture.project);
    expect(report).toEqual({
      scanned: 2,
      created: 2,
      failures: [],
    });
    expect(await inbox.counts(fixture.project)).toEqual({
      unread: 2,
      seen: 0,
      cleared: 0,
    });
  }, 15_000);

  it("relaunches an admitted queued run during startup reconciliation", async () => {
    const fixture = await runnerFixture();
    fixture.coordinator.launch.mockRejectedValueOnce(
      new Error("coordinator unavailable"),
    );

    await expect(fixture.runner.runManual(SCHEDULE_ID, fixture.authority))
      .rejects.toThrow("coordinator unavailable");
    const entries = await fixture.catalog.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      run: {
        status: "queued",
        origin: { kind: "schedule", scheduleId: SCHEDULE_ID },
      },
    });
    const schedule = await fixture.store.inspect(SCHEDULE_ID);
    expect(schedule.state.launchedRuns).toBe(1);

    const deployment = {
      reconcile: vi.fn(async (scheduleId: typeof SCHEDULE_ID) =>
        await fixture.store.inspect(scheduleId)),
    };
    const inbox = {
      reconcile: vi.fn(async () => ({
        scanned: 1,
        created: 1,
        failures: [],
      })),
    };
    const report = await new WorkflowScheduleStartupReconciler({
      store: fixture.store,
      deployment,
      runner: fixture.runner,
      authority: fixture.authority,
      catalog: fixture.catalog,
      coordinator: fixture.coordinator,
      inbox,
    }).reconcile();
    expect(report).toEqual({
      inbox: {
        status: "reconciled",
        report: {
          scanned: 1,
          created: 1,
          failures: [],
        },
      },
      deletions: [],
      schedules: [{
        scheduleId: SCHEDULE_ID,
        status: "reconciled",
        recovery: "coordinator-launched",
        runId: entries[0]!.runId,
      }],
      orphanedRuns: [],
      reconciled: 1,
      failed: 0,
    });
    expect(deployment.reconcile).toHaveBeenCalledTimes(2);
    expect(inbox.reconcile).toHaveBeenCalledOnce();
    expect(fixture.coordinator.launch).toHaveBeenCalledTimes(2);
  }, 15_000);

  it("recovers a self-describing queued run after its schedule is gone", async () => {
    const fixture = await runnerFixture();
    fixture.coordinator.launch.mockRejectedValueOnce(
      new Error("coordinator unavailable"),
    );
    await expect(fixture.runner.runManual(
      SCHEDULE_ID,
      fixture.authority,
    )).rejects.toThrow("coordinator unavailable");
    const run = (await fixture.catalog.list())[0]!;
    await fs.promises.rm(
      workflowSchedulePaths(fixture.store.root, SCHEDULE_ID).root,
      { recursive: true, force: false },
    );
    const deployment = { reconcile: vi.fn() };

    const report = await new WorkflowScheduleStartupReconciler({
      store: fixture.store,
      deployment,
      runner: fixture.runner,
      authority: fixture.authority,
      catalog: fixture.catalog,
      coordinator: fixture.coordinator,
    }).reconcile();

    expect(report).toEqual({
      deletions: [],
      schedules: [],
      orphanedRuns: [{
        runId: run.runId,
        scheduleId: SCHEDULE_ID,
        status: "reconciled",
        recovery: "coordinator-launched",
      }],
      reconciled: 1,
      failed: 0,
    });
    expect(deployment.reconcile).not.toHaveBeenCalled();
    expect(fixture.coordinator.launch).toHaveBeenCalledTimes(2);
  }, 15_000);
});

async function runnerFixture(options: {
  validUntil?: string;
  inbox?: boolean;
  maximumGlobalNonterminalRuns?: number;
} = {}) {
  const root = await fs.promises.mkdtemp(
    path.join(os.homedir(), ".workflow-schedule-runner-"),
  );
  roots.push(root);
  const project = path.join(root, "project");
  const scheduleRoot = path.join(root, "schedules");
  const runRoot = path.join(root, "runs");
  createWorkflowTestSubvolume(project);
  await Promise.all([
    fs.promises.writeFile(
      path.join(project, "README.md"),
      "scheduled runner fixture\n",
      "utf8",
    ),
    fs.promises.writeFile(
      path.join(project, "package.json"),
      "{\"private\":true}\n",
      "utf8",
    ),
  ]);
  const parsed = parseWorkflow(SOURCE, {
    fileName: path.join(project, "fixture.flow.ts"),
    apiPath: API,
  });
  const policy = defaultWorkflowRegistryPolicy(project, "user");
  const ref: WorkflowDefinitionRef = {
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
    ref,
    { value: "scheduled" },
    { authority: "schedule", projectTrusted: false },
  );
  const staticResources = workflowStaticEffectResources({
    workflow: parsed,
    definitionHash: ref.definitionHash,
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
  const rootStat = await fs.promises.stat(project, { bigint: true });
  const definition = createWorkflowScheduleDefinition(definitionBody(
    template,
    project,
    rootStat.dev.toString(),
    rootStat.ino.toString(),
    options,
  ));
  const store = new WorkflowScheduleStore({ root: scheduleRoot });
  await store.create({
    definition,
    template,
    initialStatus: "paused",
  });
  const catalog = new WorkflowRunCatalog(runRoot);
  const coordinator = { launch: vi.fn().mockResolvedValue(undefined) };
  let now = new Date("2026-10-01T09:00:00.000Z");
  const authority = {
    validate: vi.fn().mockResolvedValue({ cwd: project }),
  };
  const inbox = options.inbox
    ? new WorkflowScheduleInboxService({
        root: path.join(root, "inbox"),
        catalog,
        schedules: store,
        now: () => new Date(now),
      })
    : undefined;
  const runner = new WorkflowScheduleRunner({
    store,
    catalog,
    coordinator,
    now: () => new Date(now),
    occurrenceId: (() => {
      let value = 1;
      return () => `occurrence_${String(value++).repeat(32)}` as const;
    })(),
    inbox: inbox ?? false,
    ...(options.maximumGlobalNonterminalRuns !== undefined
      ? {
          maximumGlobalNonterminalRuns:
            options.maximumGlobalNonterminalRuns,
        }
      : {}),
  });
  return {
    root,
    project,
    store,
    catalog,
    coordinator,
    authority,
    runner,
    inbox,
    get now() { return now; },
    set now(value: Date) { now = value; },
  };
}

function definitionBody(
  template: WorkflowLaunchTemplate,
  project: string,
  device: string,
  inode: string,
  options: { validUntil?: string } = {},
): WorkflowScheduleDefinitionBody {
  return {
    formatVersion: WORKFLOW_SCHEDULE_FORMAT_VERSION,
    scheduleRuntimeApiHash: WORKFLOW_SCHEDULE_RUNTIME_API_HASH,
    scheduleId: SCHEDULE_ID,
    name: "manual-fixture",
    createdAt: CREATED,
    creator: { authority: "user", actor: "uid:1000" },
    template: workflowScheduleLaunchTemplateBinding(template),
    project: {
      root: project,
      cwd: ".",
      device,
      inode,
      projectTrusted: false,
    },
    calendar: {
      onCalendar: "*-*-* 09:00:00 UTC",
      timezone: "UTC",
      catchUp: "once",
    },
    execution: {
      overlap: "skip",
      minimumSpacingMs: WORKFLOW_SCHEDULE_MINIMUM_SPACING_MS,
      maximumConsecutiveFailures:
        WORKFLOW_SCHEDULE_MAXIMUM_CONSECUTIVE_FAILURES,
      lease: {
        maximumRuns: 30,
        validUntil: options.validUntil ?? "2027-10-01T08:00:00.000Z",
      },
    },
    safety: {
      concurrency: 2,
      maximumAgentLaunches: 8,
      memoryBytes: 2 * 1024 ** 3,
      tasks: 256,
      cpuQuotaPercent: 200,
      cpuWeight: 100,
      outputBytes: 16 * 1024 * 1024,
      commandTimeoutMs: 60_000,
    },
  };
}

function enableSchedule(
  fixture: Awaited<ReturnType<typeof runnerFixture>>,
): void {
  const database = WorkflowScheduleDatabase.open(
    workflowSchedulePaths(fixture.store.root, SCHEDULE_ID).database,
  );
  try {
    database.transitionState({
      expectedRevision: database.readState().revision,
      status: "enabled",
      at: fixture.now.toISOString(),
    });
  } finally {
    database.close();
  }
}

expect(WORKFLOW_RUNTIME_API_HASH).toMatch(/^sha256:[a-f0-9]{64}$/u);
