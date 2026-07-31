import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import { WorkflowRegistry } from "../src/registry/structured-workflows.js";
import {
  normalizeWorkflowScheduleReview,
} from "../src/schedules/review.js";
import { WorkflowScheduleDatabase } from "../src/schedules/database.js";
import {
  WORKFLOW_SCHEDULE_CHALLENGE_TTL_MS,
  WorkflowScheduleService,
  type WorkflowScheduleReadinessProbe,
} from "../src/schedules/service.js";
import type {
  WorkflowScheduleUnitController,
} from "../src/schedules/deployment.js";
import type {
  WorkflowScheduleHostDoctorProbe,
} from "../src/schedules/doctor.js";
import {
  WorkflowScheduleStore,
  type WorkflowScheduleStoreFaultPoint,
  workflowSchedulePaths,
} from "../src/schedules/store.js";
import type {
  WorkflowScheduleDefinition,
} from "../src/schedules/types.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  createWorkflowTestSubvolume,
  removeWorkflowTestTree,
} from "./workflow-btrfs-fixture.js";

const roots: string[] = [];
const CREATED = "2026-09-01T08:00:00.000Z";
const SCHEDULE_ID = "schedule_0123456789abcdef0123456789abcdef" as const;
const API = path.resolve("workflow-api.d.ts");

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    removeWorkflowTestTree(root)));
});

describe("workflow schedule preparation service", () => {
  it("prepares exact reviewed authority and publishes only after confirmation", async () => {
    const fixture = await serviceFixture();
    const prepared = await fixture.service.prepareCreate(createInput(), fixture.context);

    expect(Object.isFrozen(prepared)).toBe(true);
    expect(Object.isFrozen(prepared.definition)).toBe(true);
    expect(Object.isFrozen(prepared.template)).toBe(true);
    expect(Object.isFrozen(prepared.review)).toBe(true);
    expect(prepared).toMatchObject({
      definition: {
        scheduleId: SCHEDULE_ID,
        name: "daily-fixture",
        creator: { authority: "user", actor: "uid:1000" },
        calendar: {
          onCalendar: "*-*-* 09:00:00 UTC",
          timezone: "UTC",
          catchUp: "once",
        },
        project: {
          root: await fs.promises.realpath(fixture.project),
          cwd: ".",
          projectTrusted: false,
        },
      },
      template: {
        invocation: {
          workflowId: "user:fixture",
          input: { value: "scheduled" },
          launch: { authority: "schedule", projectTrusted: false },
        },
      },
      review: {
        workflow: {
          id: "user:fixture",
          input: { value: "scheduled" },
          capabilities: [],
          descriptors: [],
        },
        resources: {
          agents: [],
          commands: [],
          verifications: [],
          measurements: [],
        },
        readiness: {
          checks: [{
            id: "runtime",
            status: "ready",
            summary: "Standalone runtime is ready",
          }],
        },
      },
      challenge: {
        action: "create",
        scheduleId: SCHEDULE_ID,
        definitionHash: expect.stringMatching(/^sha256:/u),
        reviewHash: expect.stringMatching(/^sha256:/u),
        challengeHash: expect.stringMatching(/^sha256:/u),
      },
      expiresAt: new Date(
        Date.parse(CREATED) + WORKFLOW_SCHEDULE_CHALLENGE_TTL_MS,
      ).toISOString(),
    });
    expect(prepared.challenge.definitionHash)
      .toBe(prepared.definition.definitionHash);
    expect(prepared.challenge.reviewHash).toBe(prepared.review.reviewHash);
    const tamperedReview = structuredClone(prepared.review);
    tamperedReview.workflow.description = "Unreviewed description";
    expect(() => normalizeWorkflowScheduleReview(tamperedReview))
      .toThrow(/review hash does not match/iu);
    expect(await fixture.store.list()).toEqual([]);

    const stored = await fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    );
    expect(stored.state).toMatchObject({
      status: "paused",
      revision: 1,
      definitionHash: prepared.definition.definitionHash,
    });
    expect(fixture.unitController.bootstrap).toHaveBeenCalledOnce();
    expect(fixture.unitController.install).toHaveBeenCalledOnce();
    expect(vi.mocked(fixture.unitController.bootstrap).mock
      .invocationCallOrder[0]).toBeLessThan(
        vi.mocked(fixture.unitController.install).mock
          .invocationCallOrder[0]!,
      );
    expect(fixture.unitController.disable).toHaveBeenCalledWith(SCHEDULE_ID);
    expect(stored.pendingUnitProjection).toBeUndefined();
    expect(stored.definition).toEqual(prepared.definition);
    expect(await fixture.service.list(fixture.context)).toMatchObject([{
      scheduleId: SCHEDULE_ID,
      state: { status: "paused" },
    }]);
    expect(await fixture.service.inspect(
      SCHEDULE_ID.slice("schedule_".length, "schedule_".length + 8),
      fixture.context,
    )).toMatchObject({
      state: { scheduleId: SCHEDULE_ID },
    });
    expect(await fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    )).toMatchObject({
      definition: prepared.definition,
    });
  }, 15_000);

  it("fails closed when unattended readiness is blocked", async () => {
    const fixture = await serviceFixture({
      readiness: {
        inspect: vi.fn().mockResolvedValue([{
          id: "provider-auth",
          status: "blocked",
          summary: "Pinned provider credentials are unavailable",
        }]),
      },
    });
    await expect(fixture.service.prepareCreate(createInput(), fixture.context))
      .rejects.toThrow(/not unattended-ready.*credentials are unavailable/iu);
    expect(await fixture.store.list()).toEqual([]);
  });

  it("reports project-scoped authority, readiness, and unit health", async () => {
    const fixture = await serviceFixture({
      doctorProbe: {
        inspect: vi.fn(async () => [{
          id: "systemd-user-manager",
          status: "ok" as const,
          summary: "systemd user manager is running",
        }]),
      },
    });
    const prepared = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    );

    const report = await fixture.service.doctor(fixture.context);

    expect(report).toMatchObject({
      generatedAt: CREATED,
      projectRoot: await fs.promises.realpath(fixture.project),
      status: "ok",
      counts: { warning: 0, error: 0 },
      host: [
        {
          id: "systemd-user-manager",
          status: "ok",
        },
        {
          id: "global-admission",
          status: "ok",
        },
        {
          id: "schedule-catalog",
          status: "ok",
        },
      ],
      schedules: [{
        scheduleId: SCHEDULE_ID,
        name: "daily-fixture",
        stateStatus: "paused",
        checks: expect.arrayContaining([
          expect.objectContaining({ id: "authority", status: "ok" }),
          expect.objectContaining({ id: "calendar", status: "ok" }),
          expect.objectContaining({ id: "runtime", status: "ok" }),
          expect.objectContaining({
            id: "unit-projection",
            status: "ok",
          }),
          expect.objectContaining({ id: "timer", status: "ok" }),
        ]),
      }],
    });
  }, 20_000);

  it("invalidates a reviewed challenge when installed workflow authority changes", async () => {
    const fixture = await serviceFixture();
    const prepared = await fixture.service.prepareCreate(createInput(), fixture.context);
    await fs.promises.writeFile(
      path.join(fixture.registryRoot, "fixture.flow.ts"),
      workflowSource("Changed after review."),
      "utf8",
    );

    await expect(fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    )).rejects.toThrow(/challenge is stale/iu);
    expect(await fixture.store.list()).toEqual([]);
    await expect(fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    )).rejects.toThrow(/challenge is stale/iu);
  });

  it("resumes the exact paused unit installation after a confirmation failure", async () => {
    const fixture = await serviceFixture();
    const prepared = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    vi.mocked(fixture.unitController.install)
      .mockRejectedValueOnce(new Error("simulated unit installation crash"));

    await expect(fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    )).rejects.toThrow(/simulated unit installation crash/iu);
    expect((await fixture.store.list())[0]).toMatchObject({
      scheduleId: SCHEDULE_ID,
      error: expect.stringMatching(/incomplete unit projection/iu),
    });

    const recovered = await fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    );
    expect(recovered.state.status).toBe("paused");
    expect(recovered.pendingUnitProjection).toBeUndefined();
    expect(fixture.unitController.disable).toHaveBeenCalledWith(SCHEDULE_ID);
  }, 20_000);

  it("publishes no schedule before startup recovery is bootstrapped", async () => {
    const fixture = await serviceFixture();
    const prepared = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    vi.mocked(fixture.unitController.bootstrap)
      .mockRejectedValueOnce(new Error("startup recovery unavailable"));

    await expect(fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    )).rejects.toThrow(/startup recovery unavailable/iu);
    expect(await fixture.store.list()).toEqual([]);

    await expect(fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    )).resolves.toMatchObject({
      state: { status: "paused" },
    });
  }, 20_000);

  it("expires challenges and binds them to the preparing session", async () => {
    let now = new Date(CREATED);
    const fixture = await serviceFixture({ now: () => new Date(now) });
    const prepared = await fixture.service.prepareCreate(createInput(), fixture.context);
    const foreign = {
      ...fixture.context,
      sessionManager: {
        ...fixture.context.sessionManager,
        getSessionId: () => "another-session",
      },
    };
    await expect(fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      foreign as never,
    )).rejects.toThrow(/another session/iu);

    now = new Date(
      Date.parse(prepared.expiresAt) + 1,
    );
    await expect(fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    )).rejects.toThrow(/stale|expired/iu);
    expect(await fixture.store.list()).toEqual([]);
  });

  it("rejects malformed calendar inspection evidence before publication", async () => {
    const fixture = await serviceFixture({
      calendarInspector: {
        inspect: vi.fn().mockResolvedValue({
          calendar: {
            onCalendar: "*-*-* 09:00:00 Europe/Paris",
            timezone: "Europe/Paris",
            catchUp: "once",
          },
          nextElapses: ["2026-09-01T09:00:00.000Z"],
        }),
      },
    });
    await expect(fixture.service.prepareCreate(createInput(), fixture.context))
      .rejects.toThrow(/changed timezone/iu);
    expect(await fixture.store.list()).toEqual([]);
  });

  it("revalidates reviewed authority and blocks a drifted manual occurrence", async () => {
    const fixture = await serviceFixture();
    const prepared = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    );
    await fs.promises.writeFile(
      path.join(fixture.registryRoot, "fixture.flow.ts"),
      workflowSource("Changed before manual launch."),
      "utf8",
    );

    const result = await fixture.service.runNow(
      SCHEDULE_ID,
      fixture.context,
    );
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
    expect(await fixture.service.runner.catalog.list()).toEqual([]);
  }, 15_000);

  it("admits a reviewed manual occurrence through the ordinary run pipeline", async () => {
    const fixture = await serviceFixture();
    const prepared = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    );

    const result = await fixture.service.runNow(
      SCHEDULE_ID,
      fixture.context,
    );
    expect(result).toMatchObject({
      state: {
        status: "paused",
        launchedRuns: 1,
      },
      occurrence: {
        status: "launched",
        trigger: { kind: "manual" },
      },
      run: {
        status: "queued",
        workflow: { id: "user:fixture" },
        origin: {
          kind: "schedule",
          scheduleId: SCHEDULE_ID,
        },
      },
    });
    expect(fixture.coordinator.launch).toHaveBeenCalledOnce();
  }, 15_000);

  it("resumes and pauses only after exact unattended revalidation", async () => {
    const fixture = await serviceFixture();
    const prepared = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    );

    const enabled = await fixture.service.resume(
      SCHEDULE_ID,
      fixture.context,
    );
    expect(enabled.state).toMatchObject({
      status: "enabled",
      revision: 2,
    });
    expect(fixture.unitController.enable).toHaveBeenCalledOnce();

    const paused = await fixture.service.pause(
      SCHEDULE_ID,
      fixture.context,
    );
    expect(paused.state).toMatchObject({
      status: "paused",
      revision: 3,
    });
    expect(fixture.unitController.disable).toHaveBeenLastCalledWith(
      SCHEDULE_ID,
    );
  }, 20_000);

  it("unblocks only after the pinned authority is valid again", async () => {
    const fixture = await serviceFixture();
    const original = workflowSource("Prepare one reviewed schedule.");
    const prepared = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      prepared.challenge.challengeHash,
      fixture.context,
    );
    await fs.promises.writeFile(
      path.join(fixture.registryRoot, "fixture.flow.ts"),
      workflowSource("Drifted authority."),
      "utf8",
    );
    await fixture.service.runNow(SCHEDULE_ID, fixture.context);

    await expect(fixture.service.unblock(
      SCHEDULE_ID,
      fixture.context,
    )).rejects.toThrow(/authority|differs/iu);
    await fs.promises.writeFile(
      path.join(fixture.registryRoot, "fixture.flow.ts"),
      original,
      "utf8",
    );
    const unblocked = await fixture.service.unblock(
      SCHEDULE_ID,
      fixture.context,
    );
    expect(unblocked.state).toMatchObject({
      status: "enabled",
      consecutiveFailures: 0,
    });
  }, 20_000);

  it("replaces and renews authority through fresh exact challenges", async () => {
    const fixture = await serviceFixture();
    const created = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      created.challenge.challengeHash,
      fixture.context,
    );
    await expect(fixture.service.resume(
      SCHEDULE_ID,
      fixture.context,
    )).resolves.toMatchObject({
      state: { status: "enabled", revision: 2 },
    });
    const replacement = await fixture.service.prepareReplace(
      SCHEDULE_ID,
      {
        ...createInput(),
        name: "replaced-fixture",
        args: { value: "replaced" },
        calendar: {
          ...createInput().calendar,
          catchUp: "none",
        },
      },
      fixture.context,
    );
    expect(replacement.challenge).toMatchObject({
      action: "replace",
      currentDefinitionHash: created.definition.definitionHash,
      replacementDefinitionHash:
        replacement.definition.definitionHash,
    });
    const replaced = await fixture.service.confirmReplace(
      replacement.challenge.challengeHash,
      fixture.context,
    );
    expect(replaced).toMatchObject({
      state: {
        status: "paused",
        revision: 3,
        definitionHash: replacement.definition.definitionHash,
      },
      template: {
        invocation: { input: { value: "replaced" } },
      },
    });
    await expect(fixture.service.resume(
      SCHEDULE_ID,
      fixture.context,
    )).resolves.toMatchObject({
      state: { status: "enabled", revision: 4 },
    });

    const renewal = await fixture.service.prepareRenew(
      SCHEDULE_ID,
      {
        creator: { authority: "user", actor: "uid:1000" },
        lease: {
          maximumRuns: 60,
          validUntil: "2028-09-01T08:00:00.000Z",
        },
      },
      fixture.context,
    );
    expect(renewal.challenge.action).toBe("renew");
    const renewed = await fixture.service.confirmRenew(
      renewal.challenge.challengeHash,
      fixture.context,
    );
    expect(renewed).toMatchObject({
      state: {
        status: "paused",
        revision: 5,
        definitionHash: renewal.definition.definitionHash,
      },
      definition: {
        execution: {
          lease: {
            maximumRuns: 60,
            validUntil: "2028-09-01T08:00:00.000Z",
          },
        },
      },
    });
    expect(renewed.definitions).toHaveLength(3);
  }, 60_000);

  it("resumes an exact replacement after its durable marker", async () => {
    let crash = true;
    const fixture = await serviceFixture({
      storeFault: point => {
        if (crash && point === "replace-after-marker") {
          crash = false;
          throw new Error("replacement interrupted");
        }
      },
    });
    const created = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      created.challenge.challengeHash,
      fixture.context,
    );
    const replacement = await fixture.service.prepareReplace(
      SCHEDULE_ID,
      {
        ...createInput(),
        args: { value: "replacement-after-crash" },
      },
      fixture.context,
    );
    await expect(fixture.service.confirmReplace(
      replacement.challenge.challengeHash,
      fixture.context,
    )).rejects.toThrow(/replacement interrupted/iu);
    await expect(fixture.service.confirmReplace(
      replacement.challenge.challengeHash,
      fixture.context,
    )).resolves.toMatchObject({
      state: {
        definitionHash: replacement.definition.definitionHash,
      },
    });
  }, 25_000);

  it("renews an expired schedule into a reviewed paused revision", async () => {
    const fixture = await serviceFixture();
    const created = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      created.challenge.challengeHash,
      fixture.context,
    );
    const paths = workflowSchedulePaths(
      fixture.store.root,
      SCHEDULE_ID,
    );
    const database = WorkflowScheduleDatabase.open(paths.database);
    try {
      database.transitionState({
        expectedRevision: 1,
        status: "expired",
        reason: {
          code: "lease-expired",
          summary: "The reviewed lease was consumed",
          retryable: false,
        },
        at: CREATED,
      });
    } finally {
      database.close();
    }

    const renewal = await fixture.service.prepareRenew(
      SCHEDULE_ID,
      {
        creator: { authority: "user", actor: "uid:1000" },
        lease: {
          maximumRuns: 60,
          validUntil: "2028-09-01T08:00:00.000Z",
        },
      },
      fixture.context,
    );
    const renewed = await fixture.service.confirmRenew(
      renewal.challenge.challengeHash,
      fixture.context,
    );
    expect(renewed.state).toMatchObject({
      status: "paused",
      revision: 3,
      consecutiveFailures: 0,
    });
    expect(renewed.state.reason).toBeUndefined();
  }, 25_000);

  it("deletes future authority while leaving deletion crash-recoverable", async () => {
    const fixture = await serviceFixture();
    const created = await fixture.service.prepareCreate(
      createInput(),
      fixture.context,
    );
    await fixture.service.confirmCreate(
      created.challenge.challengeHash,
      fixture.context,
    );
    const deletion = await fixture.service.prepareDelete(
      SCHEDULE_ID,
      fixture.context,
    );
    expect(deletion.challenge).toMatchObject({
      action: "delete",
      scheduleId: SCHEDULE_ID,
      definitionHash: created.definition.definitionHash,
      stateRevision: 1,
      stateStatus: "paused",
      launchedRuns: 0,
    });

    await fixture.service.confirmDelete(
      deletion.challenge.challengeHash,
      fixture.context,
    );
    expect(await fixture.store.list()).toEqual([]);
    expect(fixture.unitController.remove).toHaveBeenCalledWith(
      SCHEDULE_ID,
    );
  }, 20_000);
});

async function serviceFixture(options: {
  readiness?: WorkflowScheduleReadinessProbe;
  doctorProbe?: WorkflowScheduleHostDoctorProbe;
  calendarInspector?: {
    inspect: (
      calendar: ReturnType<typeof createInput>["calendar"],
      options: { after: string; limit: number },
    ) => Promise<unknown>;
  };
  now?: () => Date;
  storeFault?: (
    point: WorkflowScheduleStoreFaultPoint,
  ) => void | Promise<void>;
} = {}) {
  const root = await fs.promises.mkdtemp(
    path.join(os.homedir(), ".workflow-schedule-service-"),
  );
  roots.push(root);
  const project = path.join(root, "project");
  const registryRoot = path.join(root, "registry");
  const scheduleRoot = path.join(root, "schedules");
  createWorkflowTestSubvolume(project);
  await fs.promises.mkdir(registryRoot);
  await fs.promises.writeFile(
    path.join(project, "package.json"),
    "{\"private\":true}\n",
  );
  await fs.promises.writeFile(
    path.join(registryRoot, "fixture.flow.ts"),
    workflowSource("Prepare one reviewed schedule."),
    "utf8",
  );
  const store = new WorkflowScheduleStore({
    root: scheduleRoot,
    ...(options.storeFault ? { fault: options.storeFault } : {}),
  });
  let timerEnabled = false;
  let timerActive = false;
  let installedDefinition: WorkflowScheduleDefinition | undefined;
  const projection = (definition: WorkflowScheduleDefinition) => ({
    scheduleId: definition.scheduleId,
    definitionHash: definition.definitionHash,
    projectionHash: stableHash({
      scheduleId: definition.scheduleId,
      definitionHash: definition.definitionHash,
      fixture: "schedule-service",
    }),
  });
  const inspection = (definition: WorkflowScheduleDefinition) => ({
    projection: projection(definition),
    exact: installedDefinition?.definitionHash === definition.definitionHash,
    reconcilerEnabled: true,
    enabled: timerEnabled,
    active: timerActive,
  });
  const unitController: WorkflowScheduleUnitController = {
    scheduleRoot,
    bootstrap: vi.fn(async () => undefined),
    projection,
    install: vi.fn(async definition => {
      installedDefinition = definition;
      return inspection(definition) as never;
    }),
    inspect: vi.fn(async definition => inspection(definition) as never),
    enable: vi.fn(async definition => {
      installedDefinition = definition;
      timerEnabled = true;
      timerActive = true;
      return inspection(definition) as never;
    }),
    disable: vi.fn(async () => {
      timerEnabled = false;
      timerActive = false;
    }),
    remove: vi.fn(async () => {
      installedDefinition = undefined;
      timerEnabled = false;
      timerActive = false;
    }),
  };
  const catalog = new WorkflowRunCatalog(path.join(root, "runs"));
  const coordinator = { launch: vi.fn().mockResolvedValue(undefined) };
  const calendarInspector = options.calendarInspector ?? {
    inspect: vi.fn(async (
      calendar: ReturnType<typeof createInput>["calendar"],
      inspection: { after: string; limit: number },
    ) => ({
      calendar,
      nextElapses: Array.from(
        { length: inspection.limit },
        (_, index) => new Date(
          Date.parse(inspection.after) + (index + 1) * 24 * 60 * 60_000,
        ).toISOString(),
      ),
    })),
  };
  const service = new WorkflowScheduleService({
    getThinkingLevel: () => "off",
  }, {
    store,
    registry: new WorkflowRegistry(),
    registryRefreshOptions: {
      builtinDir: path.join(root, "empty-builtins"),
      userDir: registryRoot,
      apiPath: API,
    },
    calendarInspector: calendarInspector as never,
    readinessProbe: options.readiness ?? {
      inspect: vi.fn().mockResolvedValue([{
        id: "runtime",
        status: "ready",
        summary: "Standalone runtime is ready",
      }]),
    },
    ...(options.doctorProbe
      ? { doctorProbe: options.doctorProbe }
      : {}),
    agentExecutor: {
      id: "test-agent",
      capabilities: {
        persistentSessions: true,
        candidateWorkspace: true,
        mediatedNetwork: true,
        liveProgress: true,
        artifactPublication: true,
      },
      toolCatalog: [],
    },
    commandExecutor: { id: "test-command", sandbox: "fake" },
    measurementEnvironment: { id: "test-environment" },
    catalog,
    coordinator,
    unitController,
    now: options.now ?? (() => new Date(CREATED)),
    scheduleId: () => SCHEDULE_ID,
  });
  const context = {
    cwd: project,
    mode: "tui",
    signal: new AbortController().signal,
    isProjectTrusted: () => false,
    modelRegistry: { getAvailable: () => [] },
    model: undefined,
    sessionManager: {
      getSessionId: () => "schedule-service-session",
      getHeader: () => ({ id: "schedule-service-session" }),
    },
  } as unknown as ExtensionContext;
  return {
    root,
    project,
    registryRoot,
    store,
    catalog,
    coordinator,
    unitController,
    service,
    context,
  };
}

function createInput() {
  return {
    name: "daily-fixture",
    workflow: "user:fixture",
    args: { value: "scheduled" },
    creator: { authority: "user", actor: "uid:1000" },
    calendar: {
      onCalendar: "*-*-* 09:00:00 UTC",
      timezone: "UTC",
      catchUp: "once",
    },
    lease: {
      maximumRuns: 30,
      validUntil: "2027-09-01T08:00:00.000Z",
    },
  } as const;
}

function workflowSource(description: string): string {
  return `
import { schema as s, workflow } from "pi/workflows";

export default workflow({
  description: ${JSON.stringify(description)},
  input: s.object({ value: s.string() }),
  output: s.object({ value: s.string() }),
  async run(_flow, args) { return { value: args.value }; },
});
`;
}
