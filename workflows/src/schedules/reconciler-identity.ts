import fs from "node:fs";
import {
  WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
} from "./contracts.js";

const SYSTEMD_INVOCATION_ID = /^[a-f0-9]{32}$/u;

export interface WorkflowScheduleReconcilerProcessIdentity {
  invocationId?: string;
  cgroupText: string;
}

/** The persistent startup service is the sole physical recovery owner. */
export function assertWorkflowScheduleReconcilerProcessIdentity(
  identity: WorkflowScheduleReconcilerProcessIdentity,
): string {
  if (!identity.invocationId
    || !SYSTEMD_INVOCATION_ID.test(identity.invocationId)) {
    throw new Error(
      "Workflow schedule reconciler has no valid systemd invocation identity",
    );
  }
  const cgroup = unifiedCgroup(identity.cgroupText);
  if (!cgroup.split("/").includes(
    WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT,
  )) {
    throw new Error(
      `Workflow schedule reconciler is not running in ${
        WORKFLOW_SCHEDULE_RECONCILE_SERVICE_UNIT
      }`,
    );
  }
  return identity.invocationId;
}

export async function assertCurrentWorkflowScheduleReconcilerProcessIdentity(
): Promise<string> {
  const cgroupText = await fs.promises.readFile(
    "/proc/self/cgroup",
    "utf8",
  );
  return assertWorkflowScheduleReconcilerProcessIdentity({
    invocationId: process.env.INVOCATION_ID,
    cgroupText,
  });
}

function unifiedCgroup(source: string): string {
  const records = source.split("\n").filter(Boolean);
  const match = records
    .map(record => /^0::(.+)$/u.exec(record))
    .find(Boolean);
  if (!match || !match[1]?.startsWith("/")) {
    throw new Error(
      "Workflow schedule reconciler has no unified cgroup v2 identity",
    );
  }
  return match[1];
}
