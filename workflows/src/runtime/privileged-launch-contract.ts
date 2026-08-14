import type {
  WorkflowUnitState,
} from "../systemd/launcher.js";

const RUN_ID = /^flow_[a-f0-9]{32}$/u;
const REQUEST =
  /^(delete-v1|launch-v1|storage-v1) (flow_[a-f0-9]{32})\n$/u;
const SUCCESS_RESPONSE =
  /^ok-v1 (started|already-active|storage-admitted|evidence-deleted)\n$/u;
const ERROR_RESPONSE = /^error-v1 ([a-z][a-z-]{0,47})\n$/u;
const MAXIMUM_RESPONSE_BYTES = 64;

export const WORKFLOW_PRIVILEGED_LAUNCH_ERROR_CODES = Object.freeze([
  "invalid-request",
  "peer-not-authorized",
  "run-not-found",
  "run-invalid",
  "run-not-admitted",
  "runtime-unavailable",
  "launch-failed",
] as const);

export type WorkflowPrivilegedLaunchErrorCode =
  typeof WORKFLOW_PRIVILEGED_LAUNCH_ERROR_CODES[number];

export interface WorkflowPrivilegedLaunchRequest {
  operation: "delete" | "launch" | "storage";
  runId: string;
}

export type WorkflowPrivilegedLaunchResponse =
  | {
      status:
        | "started"
        | "already-active"
        | "storage-admitted"
        | "evidence-deleted";
    }
  | {
      status: "rejected";
      code: WorkflowPrivilegedLaunchErrorCode;
    };

/**
 * The privileged transport has one caller-selected value: an exact run ID.
 * Implementations must exchange these exact bytes over the protected socket.
 */
export interface WorkflowPrivilegedLaunchTransport {
  exchange(request: Uint8Array): Promise<Uint8Array>;
}

/**
 * Coordinator inspection is read-only and deliberately separate from the
 * privileged launch socket.
 */
export interface WorkflowPrivilegedCoordinatorInspector {
  inspect(runId: string): Promise<WorkflowUnitState>;
  waitForInactive(
    runId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WorkflowUnitState | undefined>;
}

export function encodeWorkflowPrivilegedLaunchRequest(
  runId: string,
): Uint8Array {
  assertExactWorkflowRunId(runId);
  return Buffer.from(`launch-v1 ${runId}\n`, "ascii");
}

export function encodeWorkflowPrivilegedStorageRequest(
  runId: string,
): Uint8Array {
  assertExactWorkflowRunId(runId);
  return Buffer.from(`storage-v1 ${runId}\n`, "ascii");
}

export function encodeWorkflowPrivilegedDeleteRequest(
  runId: string,
): Uint8Array {
  assertExactWorkflowRunId(runId);
  return Buffer.from(`delete-v1 ${runId}\n`, "ascii");
}

export function parseWorkflowPrivilegedLaunchRequest(
  bytes: Uint8Array,
): WorkflowPrivilegedLaunchRequest {
  const source = exactAscii(
    bytes,
    bytes.byteLength,
    "Privileged launch request",
  );
  const match = REQUEST.exec(source);
  if (
    !match?.[1]
    || !match[2]
    || ![48, 49].includes(bytes.byteLength)
  ) {
    throw new TypeError("Invalid privileged launch request");
  }
  return Object.freeze({
    operation: match[1] === "launch-v1"
      ? "launch"
      : match[1] === "storage-v1"
        ? "storage"
        : "delete",
    runId: match[2],
  });
}

export function encodeWorkflowPrivilegedLaunchResponse(
  response: WorkflowPrivilegedLaunchResponse,
): Uint8Array {
  if (response.status === "started"
    || response.status === "already-active"
    || response.status === "storage-admitted"
    || response.status === "evidence-deleted") {
    return Buffer.from(`ok-v1 ${response.status}\n`, "ascii");
  }
  if (response.status !== "rejected"
    || !isWorkflowPrivilegedLaunchErrorCode(response.code)) {
    throw new TypeError("Invalid privileged launch response");
  }
  return Buffer.from(`error-v1 ${response.code}\n`, "ascii");
}

export function parseWorkflowPrivilegedLaunchResponse(
  bytes: Uint8Array,
): WorkflowPrivilegedLaunchResponse {
  const source = boundedAscii(
    bytes,
    MAXIMUM_RESPONSE_BYTES,
    "Privileged launch response",
  );
  const success = SUCCESS_RESPONSE.exec(source);
  if (success?.[1] === "started"
    || success?.[1] === "already-active"
    || success?.[1] === "storage-admitted"
    || success?.[1] === "evidence-deleted") {
    return Object.freeze({ status: success[1] });
  }
  const rejected = ERROR_RESPONSE.exec(source);
  if (rejected?.[1]
    && isWorkflowPrivilegedLaunchErrorCode(rejected[1])) {
    return Object.freeze({
      status: "rejected",
      code: rejected[1],
    });
  }
  throw new TypeError("Invalid privileged launch response");
}

export function assertExactWorkflowRunId(runId: string): void {
  if (!RUN_ID.test(runId)) {
    throw new TypeError("Invalid exact workflow run id");
  }
}

function isWorkflowPrivilegedLaunchErrorCode(
  value: string,
): value is WorkflowPrivilegedLaunchErrorCode {
  return (WORKFLOW_PRIVILEGED_LAUNCH_ERROR_CODES as readonly string[])
    .includes(value);
}

function exactAscii(
  bytes: Uint8Array,
  expectedBytes: number,
  label: string,
): string {
  if (!(bytes instanceof Uint8Array)
    || bytes.byteLength !== expectedBytes) {
    throw new TypeError(`${label} has an invalid length`);
  }
  return boundedAscii(bytes, expectedBytes, label);
}

function boundedAscii(
  bytes: Uint8Array,
  maximumBytes: number,
  label: string,
): string {
  if (!(bytes instanceof Uint8Array)
    || bytes.byteLength === 0
    || bytes.byteLength > maximumBytes) {
    throw new TypeError(`${label} has an invalid length`);
  }
  for (const byte of bytes) {
    if (byte > 0x7f) {
      throw new TypeError(`${label} is not ASCII`);
    }
  }
  return Buffer.from(bytes).toString("ascii");
}
