import type { WorkflowBtrfsQuotaObservation } from "./privileged-physical-client.js";
import { WORKFLOW_STORAGE_POLICY, workflowRunQgroupId } from "../workspaces/storage-policy.js";

export type PrivateQuotaMode = "qgroup" | "unlimited";
export type PrivateQuotaObservation =
  | { mode: "unlimited"; synced: true }
  | (WorkflowBtrfsQuotaObservation & { mode: "qgroup" });

/** Quota absence is a native, read-only observation, never an error fallback.
 * Pin that choice at admission: later loss or appearance of quotas refuses
 * rather than silently changing the run's accounting. */
export function checkedPrivateQuota(
  value: PrivateQuotaObservation, runId: string, filesystemUuid: string,
  mode?: PrivateQuotaMode, member = false,
): PrivateQuotaObservation {
  if (!value || value.synced !== true || (mode !== undefined && value.mode !== mode)) {
    throw new Error("Private workspace quota mode changed");
  }
  if (value.mode === "unlimited") return value;
  if (value.mode !== "qgroup" || value.statusFlags !== "1"
    || value.qgroupId !== workflowRunQgroupId(runId, filesystemUuid)
    || value.maximumExclusiveBytes !== String(WORKFLOW_STORAGE_POLICY.qgroup.maximumExclusiveBytesPerRunAndFilesystem)
    || (member && value.relation !== true)) {
    throw new Error("Private workspace quota changed or lost membership");
  }
  return value;
}
