import fs from "node:fs";
import {
  workflowScheduleUnitName,
} from "./contracts.js";
import type { WorkflowScheduleTimerActivation } from "./runner.js";
import type { WorkflowScheduleId } from "./types.js";

const SYSTEMD_INVOCATION_ID = /^[a-f0-9]{32}$/u;
const MICROSECONDS = /^[1-9][0-9]{0,18}$/u;
const MAX_DATE_MILLISECONDS = 8_640_000_000_000_000n;

export interface WorkflowScheduleWorkerProcessIdentity {
  invocationId?: string;
  cgroupText: string;
  triggerUnit?: string;
  triggerPath?: string;
  triggerTimerRealtimeUsec?: string;
  triggerTimerMonotonicUsec?: string;
}

/**
 * A persistent service instance is the physical ownership claim. Timer
 * The identity probe can observe a manually started instance without timer
 * metadata. Admission separately requires a realtime elapse and pinned
 * definition; an instance identity alone never grants a new occurrence.
 */
export function assertWorkflowScheduleWorkerProcessIdentity(
  scheduleId: WorkflowScheduleId,
  identity: WorkflowScheduleWorkerProcessIdentity,
): Readonly<WorkflowScheduleTimerActivation> {
  const serviceUnit = workflowScheduleUnitName("service", scheduleId);
  const timerUnit = workflowScheduleUnitName("timer", scheduleId);
  if (!identity.invocationId
    || !SYSTEMD_INVOCATION_ID.test(identity.invocationId)) {
    throw new Error(
      "Workflow schedule worker has no valid systemd invocation identity",
    );
  }
  const cgroup = unifiedCgroup(identity.cgroupText);
  if (!cgroup.split("/").includes(serviceUnit)) {
    throw new Error(
      `Workflow schedule worker is not running in ${serviceUnit}`,
    );
  }
  if (identity.triggerPath !== undefined) {
    throw new Error(
      "Workflow schedule worker was activated by an unexpected path unit",
    );
  }
  if (identity.triggerUnit !== undefined
    && identity.triggerUnit !== timerUnit) {
    throw new Error(
      `Workflow schedule worker trigger is not ${timerUnit}`,
    );
  }
  const hasTimerMetadata = identity.triggerTimerRealtimeUsec !== undefined
    || identity.triggerTimerMonotonicUsec !== undefined;
  if (hasTimerMetadata && identity.triggerUnit !== timerUnit) {
    throw new Error(
      "Workflow schedule worker received timer metadata without its timer",
    );
  }
  if (identity.triggerTimerMonotonicUsec !== undefined) {
    assertMicroseconds(
      identity.triggerTimerMonotonicUsec,
      "monotonic timer trigger",
    );
  }
  const nominalAt = identity.triggerTimerRealtimeUsec === undefined
    ? undefined
    : microsecondsToIso(identity.triggerTimerRealtimeUsec);
  return Object.freeze({
    systemdInvocationId: identity.invocationId,
    ...(nominalAt ? { nominalAt } : {}),
  });
}

export async function assertCurrentWorkflowScheduleWorkerProcessIdentity(
  scheduleId: WorkflowScheduleId,
): Promise<Readonly<WorkflowScheduleTimerActivation>> {
  const cgroupText = await fs.promises.readFile(
    "/proc/self/cgroup",
    "utf8",
  );
  return assertWorkflowScheduleWorkerProcessIdentity(scheduleId, {
    invocationId: process.env.INVOCATION_ID,
    cgroupText,
    triggerUnit: optionalEnvironment("TRIGGER_UNIT"),
    triggerPath: optionalEnvironment("TRIGGER_PATH"),
    triggerTimerRealtimeUsec:
      optionalEnvironment("TRIGGER_TIMER_REALTIME_USEC"),
    triggerTimerMonotonicUsec:
      optionalEnvironment("TRIGGER_TIMER_MONOTONIC_USEC"),
  });
}

function microsecondsToIso(value: string): string {
  const microseconds = assertMicroseconds(value, "realtime timer trigger");
  const milliseconds = microseconds / 1_000n;
  if (milliseconds > MAX_DATE_MILLISECONDS) {
    throw new Error("Workflow schedule realtime timer trigger is out of range");
  }
  return new Date(Number(milliseconds)).toISOString();
}

function assertMicroseconds(value: string, label: string): bigint {
  if (!MICROSECONDS.test(value)) {
    throw new Error(`Workflow schedule ${label} is invalid`);
  }
  return BigInt(value);
}

function optionalEnvironment(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === "" ? undefined : value;
}

function unifiedCgroup(source: string): string {
  const records = source.split("\n").filter(Boolean);
  const match = records
    .map(record => /^0::(.+)$/u.exec(record))
    .find(Boolean);
  if (!match || !match[1]?.startsWith("/")) {
    throw new Error(
      "Workflow schedule worker has no unified cgroup v2 identity",
    );
  }
  return match[1];
}
