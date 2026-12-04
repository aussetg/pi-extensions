import fs from "node:fs";
import { runPrivateQuotaProgram } from "./private-quota-program.js";
import { workflowRunQgroupId } from "../workspaces/storage-policy.js";
import type { PrivateQuotaMode } from "./private-storage-quota.js";

export const PRIVATE_SCRATCH_MAXIMUM_REFERENCED_BYTES = 256 * 1024 * 1024;
export interface PrivateScratchObservation {
  format: "pi-workflow-private-scratch";
  subvolumeId: string;
  subvolumeUuid: string;
  mode: PrivateQuotaMode;
  qgroupId: string | null;
  maximumReferencedBytes: string | null;
  referencedBytes: string | null;
  readOnly: boolean;
}
export interface PrivateScratchAuthority {
  root: fs.promises.FileHandle;
  runId: string;
  filesystemUuid: string;
  metadataUuid: string;
}
export interface PrivateScratchStorage {
  create(input: PrivateScratchAuthority): Promise<PrivateScratchObservation>;
  inspect(input: PrivateScratchAuthority): Promise<PrivateScratchObservation>;
}

/** The kernel decides whether quotas are available. With quotas enabled,
 * neither semantic code nor a worker-provided receipt can enlarge the ceiling. */
export function privateScratchStorage(program: string): PrivateScratchStorage {
  const invoke = async (operation: "create" | "inspect", input: PrivateScratchAuthority) => {
    if (process.geteuid?.() !== 0) throw new Error("Private scratch requires root custody");
    const expected = workflowRunQgroupId(input.runId, input.filesystemUuid);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(input.metadataUuid)) {
      throw new Error("Private scratch metadata UUID is invalid");
    }
    const result = await runPrivateQuotaProgram(program,
      ["scratch", operation, input.runId, input.filesystemUuid, input.metadataUuid], input.root);
    const value = JSON.parse(result) as PrivateScratchObservation;
    if (value.format !== "pi-workflow-private-scratch"
      || !/^[1-9][0-9]*$/u.test(value.subvolumeId)
      || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value.subvolumeUuid)
      || (value.mode === "unlimited"
        ? value.qgroupId !== null || value.maximumReferencedBytes !== null || value.referencedBytes !== null
        : value.mode !== "qgroup" || value.qgroupId !== expected
          || value.maximumReferencedBytes !== String(PRIVATE_SCRATCH_MAXIMUM_REFERENCED_BYTES)
          || typeof value.referencedBytes !== "string" || !/^(0|[1-9][0-9]*)$/u.test(value.referencedBytes)
          || BigInt(value.referencedBytes) > BigInt(PRIVATE_SCRATCH_MAXIMUM_REFERENCED_BYTES))
      || typeof value.readOnly !== "boolean") throw new Error("Private scratch observation changed authority");
    return value;
  };
  return { create: input => invoke("create", input), inspect: input => invoke("inspect", input) };
}
