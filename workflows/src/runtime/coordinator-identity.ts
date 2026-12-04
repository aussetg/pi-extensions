import fs from "node:fs";

const RUN_ID = /^flow_[a-f0-9]{32}$/;

export function coordinatorUnitName(runId: string): string {
  if (!RUN_ID.test(runId)) throw new TypeError("Invalid coordinator run id");
  return `pi-workflow-coordinator-${runId.slice(5)}.service`;
}

export function proposalCoordinatorUnitName(runId: string): string {
  if (!RUN_ID.test(runId)) throw new TypeError("Invalid coordinator run id");
  return `pi-workflow-proposal-coordinator-${runId.slice(5)}.service`;
}

/** Consistency check for the ordinary user coordinator: the expected unit
 * from systemd's environment must match the run and the process cgroup. */
export async function assertCurrentCoordinatorProcessIdentity(runId: string): Promise<string> {
  const unit = coordinatorUnitName(runId);
  if (process.env.PI_WORKFLOW_COORDINATOR_UNIT !== unit) throw new Error(`Coordinator expected unit is not ${unit}`);
  const invocationId = process.env.INVOCATION_ID;
  if (!invocationId || !/^[a-f0-9]{32}$/.test(invocationId)) {
    throw new Error("Coordinator has no valid systemd invocation identity");
  }
  const cgroup = unifiedCgroup(await fs.promises.readFile("/proc/self/cgroup", "utf8"));
  if (!cgroup.split("/").includes(unit)) {
    throw new Error(`Coordinator process is not running in ${unit}`);
  }
  return unit;
}

function unifiedCgroup(source: string): string {
  const records = source.split("\n").filter(Boolean);
  const match = records.map((record) => /^0::(.+)$/.exec(record)).find(Boolean);
  if (!match || !match[1]?.startsWith("/")) throw new Error("Coordinator has no unified cgroup v2 identity");
  return match[1];
}

