import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import {
  WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
  WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
  workflowScheduleUnitName,
} from "../src/schedules/contracts.js";
import {
  mapWithBoundedConcurrency,
} from "../src/schedules/bounded-concurrency.js";
import {
  assertWorkflowScheduleReconcilerProcessIdentity,
} from "../src/schedules/reconciler-identity.js";
import {
  WorkflowScheduleStartupReconciler,
  workflowScheduleReconcilerMain,
} from "../src/schedules/reconciler.js";
import {
  workflowScheduleWorkerMain,
} from "../src/schedules/schedule-worker.js";
import {
  assertWorkflowScheduleWorkerProcessIdentity,
} from "../src/schedules/worker-identity.js";
import type {
  WorkflowScheduleCatalogEntry,
  WorkflowScheduleStore,
} from "../src/schedules/store.js";
import type {
  WorkflowScheduleDefinition,
  WorkflowScheduleId,
  WorkflowScheduleState,
} from "../src/schedules/types.js";

const roots: string[] = [];
const SCHEDULE_ID = "schedule_0123456789abcdef0123456789abcdef" as const;

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow schedule worker identity", () => {
  it("binds an exact service cgroup and validates timer metadata", () => {
    const service = workflowScheduleUnitName("service", SCHEDULE_ID);
    const timer = workflowScheduleUnitName("timer", SCHEDULE_ID);
    const nominal = "2026-10-01T08:55:00.000Z";
    const identity = assertWorkflowScheduleWorkerProcessIdentity(
      SCHEDULE_ID,
      {
        invocationId: "a".repeat(32),
        cgroupText: `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${service}\n`,
        triggerUnit: timer,
        triggerTimerRealtimeUsec:
          (BigInt(Date.parse(nominal)) * 1_000n).toString(),
        triggerTimerMonotonicUsec: "123456789",
      },
    );

    expect(identity).toEqual({
      systemdInvocationId: "a".repeat(32),
      nominalAt: nominal,
    });
    expect(Object.isFrozen(identity)).toBe(true);
  });

  it("rejects foreign cgroups, triggers, and malformed timing evidence", () => {
    const service = workflowScheduleUnitName("service", SCHEDULE_ID);
    const timer = workflowScheduleUnitName("timer", SCHEDULE_ID);
    expect(() => assertWorkflowScheduleWorkerProcessIdentity(
      SCHEDULE_ID,
      {
        invocationId: "a".repeat(32),
        cgroupText: "0::/user.slice/ssh.service\n",
        triggerUnit: timer,
      },
    )).toThrow(/not running in/iu);
    expect(() => assertWorkflowScheduleWorkerProcessIdentity(
      SCHEDULE_ID,
      {
        invocationId: "a".repeat(32),
        cgroupText: `0::/${service}\n`,
        triggerUnit: "other.timer",
      },
    )).toThrow(/trigger is not/iu);
    expect(() => assertWorkflowScheduleWorkerProcessIdentity(
      SCHEDULE_ID,
      {
        invocationId: "a".repeat(32),
        cgroupText: `0::/${service}\n`,
        triggerUnit: timer,
        triggerTimerRealtimeUsec: "not-a-timestamp",
      },
    )).toThrow(/realtime timer trigger is invalid/iu);
  });
});

describe("workflow schedule startup reconciler", () => {
  it("bounds reconciliation fan-out while retaining catalog order", async () => {
    let active = 0;
    let maximumActive = 0;
    const result = await mapWithBoundedConcurrency(
      Array.from({ length: 17 }, (_, index) => index),
      WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
      async value => {
        active++;
        maximumActive = Math.max(maximumActive, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
        return value * 2;
      },
    );

    expect(maximumActive).toBe(
      WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
    );
    expect(result).toEqual(
      Array.from({ length: 17 }, (_, index) => index * 2),
    );
  });

  it("applies the fan-out bound to a complete startup catalog pass", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-schedule-reconcile-fanout-"),
    );
    roots.push(root);
    const entries = Array.from({ length: 11 }, (_, index) => {
      const scheduleId = (
        `schedule_${index.toString(16).padStart(32, "0")}`
      ) as WorkflowScheduleId;
      const state = {
        scheduleId,
        definitionHash: `sha256:${"a".repeat(64)}`,
        revision: 1,
        status: "paused",
        launchedRuns: 0,
        consecutiveFailures: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      } satisfies WorkflowScheduleState;
      return {
        scheduleId,
        paths: {},
        state,
        definition: { scheduleId } as WorkflowScheduleDefinition,
      } as WorkflowScheduleCatalogEntry;
    });
    let active = 0;
    let maximumActive = 0;
    const deployment = {
      reconcile: vi.fn(async () => {
        active++;
        maximumActive = Math.max(maximumActive, active);
        await new Promise(resolve => setTimeout(resolve, 5));
        active--;
      }),
    };
    const states = new Map(
      entries.map(entry => [entry.scheduleId, entry.state!]),
    );
    const report = await new WorkflowScheduleStartupReconciler({
      store: {
        list: async () => entries,
      } as unknown as WorkflowScheduleStore,
      deployment,
      runner: {
        recover: async scheduleId => ({
          state: states.get(scheduleId)!,
          recovery: "idle",
        }),
      },
      authority: {
        validate: async () => ({ cwd: root }),
      },
      catalog: new WorkflowRunCatalog(path.join(root, "runs")),
      coordinator: {
        launch: async () => undefined,
      },
    }).reconcile();

    expect(maximumActive).toBe(
      WORKFLOW_SCHEDULE_MAXIMUM_RECONCILIATION_CONCURRENCY,
    );
    expect(report.failed).toBe(0);
    expect(report.schedules.map(item => item.scheduleId)).toEqual(
      entries.map(entry => entry.scheduleId),
    );
  });

  it("binds the exact persistent reconciliation service", () => {
    expect(assertWorkflowScheduleReconcilerProcessIdentity({
      invocationId: "e".repeat(32),
      cgroupText:
        `0::/user.slice/app.slice/${WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT}\n`,
    })).toBe("e".repeat(32));
    expect(() => assertWorkflowScheduleReconcilerProcessIdentity({
      invocationId: "e".repeat(32),
      cgroupText: "0::/user.slice/other.service\n",
    })).toThrow(/not running in/iu);
  });

  it("validates its filesystem boundary and delegates one bounded pass", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-schedule-reconciler-"),
    );
    roots.push(root);
    const agentDir = path.join(root, "agent");
    const scheduleRoot = path.join(agentDir, "workflow-schedules");
    await fs.promises.mkdir(scheduleRoot, {
      recursive: true,
      mode: 0o700,
    });
    const reconcile = vi.fn().mockResolvedValue({
      deletions: [],
      schedules: [{
        scheduleId: SCHEDULE_ID,
        status: "reconciled",
        recovery: "idle",
      }],
      orphanedRuns: [],
      reconciled: 1,
      failed: 0,
    });
    const processIdentityCheck = vi.fn().mockResolvedValue(
      "f".repeat(32),
    );
    const output = vi.fn();

    await expect(workflowScheduleReconcilerMain([
      "--schedule-root",
      scheduleRoot,
    ], {
      environment: { PI_CODING_AGENT_DIR: agentDir },
      reconciler: { reconcile },
      processIdentityCheck,
      output,
    })).resolves.toBe(0);

    expect(processIdentityCheck).toHaveBeenCalledOnce();
    expect(reconcile).toHaveBeenCalledOnce();
    expect(output).toHaveBeenCalledWith(expect.stringContaining(
      `"scheduleId":"${SCHEDULE_ID}"`,
    ));
  });
});

describe("standalone workflow schedule worker", () => {
  it("validates its physical boundary and delegates one timer occurrence", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-schedule-worker-"),
    );
    roots.push(root);
    const agentDir = path.join(root, "agent");
    const scheduleRoot = path.join(agentDir, "workflow-schedules");
    await fs.promises.mkdir(scheduleRoot, {
      recursive: true,
      mode: 0o700,
    });
    const activation = {
      systemdInvocationId: "c".repeat(32),
      nominalAt: "2026-10-01T08:55:00.000Z",
    } as const;
    const processIdentityCheck = vi.fn().mockResolvedValue(activation);
    const runTimer = vi.fn().mockResolvedValue({
      ignored: "paused",
      state: { status: "paused" },
    });
    const authority = {
      validate: vi.fn(async () => ({ cwd: root })),
    };

    await expect(workflowScheduleWorkerMain([
      "--schedule-id",
      SCHEDULE_ID,
      "--schedule-root",
      scheduleRoot,
    ], {
      environment: { PI_CODING_AGENT_DIR: agentDir },
      processIdentityCheck,
      runner: { runTimer },
      authority,
    })).resolves.toBe(0);

    expect(processIdentityCheck).toHaveBeenCalledWith(SCHEDULE_ID);
    expect(runTimer).toHaveBeenCalledWith(
      SCHEDULE_ID,
      activation,
      authority,
    );
  });

  it("rejects a schedule root outside its configured agent directory", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-schedule-worker-root-"),
    );
    roots.push(root);
    const agentDir = path.join(root, "agent");
    const foreign = path.join(root, "foreign");
    await Promise.all([
      fs.promises.mkdir(agentDir, { recursive: true }),
      fs.promises.mkdir(foreign, { recursive: true }),
    ]);
    const processIdentityCheck = vi.fn().mockResolvedValue({
      systemdInvocationId: "d".repeat(32),
    });

    await expect(workflowScheduleWorkerMain([
      "--schedule-id",
      SCHEDULE_ID,
      "--schedule-root",
      foreign,
    ], {
      environment: { PI_CODING_AGENT_DIR: agentDir },
      processIdentityCheck,
      runner: { runTimer: vi.fn() },
      authority: { validate: vi.fn() },
    })).rejects.toThrow(/root differs from its agent directory/iu);
    expect(processIdentityCheck).not.toHaveBeenCalled();
  });
});
