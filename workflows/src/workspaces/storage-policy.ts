import crypto from "node:crypto";
import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

/**
 * Host-owned storage containment. Workflow source cannot supply or enlarge
 * any value in this policy.
 */
export const WORKFLOW_STORAGE_POLICY = deepFreezeJson({
  format: "pi-workflow-storage-policy",
  formatVersion: 1,
  qgroup: {
    mode: "traditional-when-enabled",
    unavailable: "run-without-limit",
    level: 1,
    limit: "max-exclusive",
    maximumExclusiveBytesPerRunAndFilesystem: 4 * GIB,
  },
  filesystem: {
    emergencyReserveBytes: GIB,
    admissionReserveBytes: 5 * GIB,
  },
  inventory: {
    maximumFileLogicalBytes: 512 * MIB,
    maximumAggregateLogicalBytes: 4 * GIB,
    maximumChangedPaths: 10_000,
    maximumEntries: 100_000,
    maximumPhysicalObjects: 4_096,
    maximumDepth: 128,
    maximumPathBytes: 4_096,
    maximumAggregatePathBytes: 16 * MIB,
    maximumSymlinkBytes: 4_096,
    maximumXattrsPerObject: 64,
    maximumXattrBytesPerObject: 256 * 1024,
    maximumHardlinksPerInode: 64,
    maximumInspectionMilliseconds: 120_000,
  },
  evidence: {
    maximumBytes: 64 * MIB,
  },
  exhaustion: {
    quota: "EDQUOT",
    filesystem: "ENOSPC",
    semanticAdvance: false,
  },
  productionAdmission: false,
} as unknown as JsonValue) as unknown as {
  readonly format: "pi-workflow-storage-policy";
  readonly formatVersion: 1;
  readonly qgroup: {
    readonly mode: "traditional-when-enabled";
    readonly unavailable: "run-without-limit";
    readonly level: 1;
    readonly limit: "max-exclusive";
    readonly maximumExclusiveBytesPerRunAndFilesystem: number;
  };
  readonly filesystem: {
    readonly emergencyReserveBytes: number;
    readonly admissionReserveBytes: number;
  };
  readonly inventory: {
    readonly maximumFileLogicalBytes: number;
    readonly maximumAggregateLogicalBytes: number;
    readonly maximumChangedPaths: number;
    readonly maximumEntries: number;
    readonly maximumPhysicalObjects: number;
    readonly maximumDepth: number;
    readonly maximumPathBytes: number;
    readonly maximumAggregatePathBytes: number;
    readonly maximumSymlinkBytes: number;
    readonly maximumXattrsPerObject: number;
    readonly maximumXattrBytesPerObject: number;
    readonly maximumHardlinksPerInode: number;
    readonly maximumInspectionMilliseconds: number;
  };
  readonly evidence: {
    readonly maximumBytes: number;
  };
  readonly exhaustion: {
    readonly quota: "EDQUOT";
    readonly filesystem: "ENOSPC";
    readonly semanticAdvance: false;
  };
  readonly productionAdmission: false;
};

export const WORKFLOW_STORAGE_POLICY_HASH = stableHash(
  WORKFLOW_STORAGE_POLICY,
);

/** Stable level-1 qgroup ID derived from run and filesystem authority. */
export function workflowRunQgroupId(
  runId: string,
  filesystemUuid: string,
): string {
  if (
    !/^flow_[a-f0-9]{32}$/u.test(runId)
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(
      filesystemUuid,
    )
  ) {
    throw new TypeError("Workflow qgroup authority is invalid");
  }
  const digest = crypto.createHash("sha256")
    .update("pi-workflow-run-qgroup-v1\0")
    .update(runId)
    .update("\0")
    .update(filesystemUuid)
    .update("\0")
    .update(WORKFLOW_STORAGE_POLICY_HASH)
    .digest();
  const low = digest.readUIntBE(0, 6) || 1;
  return ((1n << 48n) | BigInt(low)).toString();
}

export class WorkflowStorageExhaustionError extends Error {
  constructor(
    readonly kind: "quota" | "filesystem-reserve" | "filesystem-full",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorkflowStorageExhaustionError";
  }
}

/** Linux reports ENOTCONN when qgroup operations target a quota-disabled FS. */
export function isWorkflowQuotaUnavailable(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOTCONN"
    || (error as { errno?: unknown } | undefined)?.errno === 107;
}

export function normalizeStorageError(
  error: unknown,
  operation: string,
): unknown {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const errno = (error as { errno?: unknown } | undefined)?.errno;
  if (code === "EDQUOT" || errno === 122) {
    return new WorkflowStorageExhaustionError(
      "quota",
      `${operation} exceeded the workflow storage quota`,
      { cause: error },
    );
  }
  if (code === "ENOSPC" || errno === 28) {
    return new WorkflowStorageExhaustionError(
      "filesystem-full",
      `${operation} exhausted the workflow storage filesystem`,
      { cause: error },
    );
  }
  return error;
}

export interface WorkflowStorageReserveObservation {
  capacityBytes: string;
  availableBytes: string;
  requiredBytes: string;
  exhausted: boolean;
}

export async function inspectWorkflowStorageReserve(
  target: string,
  kind: "admission" | "mutation",
): Promise<WorkflowStorageReserveObservation> {
  const status = await import("node:fs").then(({ promises }) =>
    promises.statfs(target, { bigint: true }));
  const capacity = status.blocks * status.bsize;
  const available = status.bavail * status.bsize;
  const required = BigInt(
    kind === "admission"
      ? WORKFLOW_STORAGE_POLICY.filesystem.admissionReserveBytes
      : WORKFLOW_STORAGE_POLICY.filesystem.emergencyReserveBytes,
  );
  return {
    capacityBytes: capacity.toString(),
    availableBytes: available.toString(),
    requiredBytes: required.toString(),
    exhausted: available < required,
  };
}

export async function assertWorkflowStorageReserve(
  target: string,
  kind: "admission" | "mutation",
): Promise<Omit<WorkflowStorageReserveObservation, "exhausted">> {
  const observation = await inspectWorkflowStorageReserve(target, kind);
  if (observation.exhausted) {
    throw new WorkflowStorageExhaustionError(
      "filesystem-reserve",
      `Workflow storage reserve is unavailable: ${observation.availableBytes} < ${observation.requiredBytes} bytes`,
    );
  }
  const { exhausted: _exhausted, ...reserve } = observation;
  return {
    ...reserve,
  };
}
