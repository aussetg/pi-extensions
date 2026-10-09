import type { ApplyPatchResultEntry } from "./types.ts";
import type { PatchFeedbackResult } from "./patch-feedback.ts";

/** Bash executables backed by the managed mutation; each is gated by a native tool (protocol.ts). */
export type BridgeTool = "apply_patch" | "apply_edit";
/** Children of a Bash call: bridge executables, or the command itself observing its declared files. */
export type ChildTool = BridgeTool | "bash";

/** Filesystem state, independent of shell/tool success. */
export type PatchMutationOutcome =
  | "applied"
  | "rejected"
  | "partial"
  | "rolled-back"
  | "unknown";

export interface PatchMutationResult {
  outcome: PatchMutationOutcome;
  results: ApplyPatchResultEntry[];
  explanation?: string;
}

/**
 * Managed edit result, independent of Pi's tool envelope and receipt persistence.
 * Mutation and feedback outcomes are independent. Formatting is never pending.
 */
export interface PatchOperationResult {
  mutation: PatchMutationResult;
  fuzz: number;
  warnings: string[];
  feedback: PatchFeedbackResult;
  interruptedBy?: PatchOperationReceipt["interruptedBy"];
  /** Optional bounded before-to-final evidence, captured inside file queues. */
  preview?: PatchOperationPreview;
}

export interface PatchOperationPreview {
  basis: "before-to-final";
  results: ApplyPatchResultEntry[];
  omitted: Array<{ path: string; reason: string }>;
}

export interface PatchOperationIdentity {
  operationId: string;
  sessionGeneration: string;
  origin:
    | { kind: "native"; toolCallId: string }
    | { kind: "bash"; toolCallId: string };
  /** Absolute execution cwd, established by the adapter, not a display path. */
  cwd: string;
  /**
   * SHA-256 of the submitted UTF-8 patch (or apply_edit JSON) bytes, before
   * parser repairs; for "bash", of the JSON `{command, files, format}`.
   */
  patchHash: `sha256:${string}`;
  /** What submitted it. Absent means apply_patch (older receipts). */
  tool?: ChildTool;
}

export interface PatchOperationReceipt extends PatchOperationIdentity {
  version: 1;
  startedAt: number;
  settledAt: number;
  mutation: PatchMutationResult;
  /** Terminal receipts never have pending file-mutating work. */
  formatting: {
    status: "completed" | "skipped" | "failed";
    explanation?: string;
  };
  diagnostics: {
    status: "completed" | "skipped" | "failed" | "pending";
    explanation?: string;
  };
  /** Cancellation is a cause, not a claim that no files changed. */
  interruptedBy?: "abort" | "deadline" | "parent-exit" | "shutdown";
  /**
   * tool "bash": the command's own outcome (no exit code after a timeout or
   * abort) and how many declared files were compared.
   */
  command?: { exitCode?: number; matched: number };
  warnings: string[];
  /** Optional presentation evidence. Old mutation-only receipts remain readable. */
  preview?: PatchOperationPreview;
  codeFeedback?: Record<string, unknown>;
}

export type PatchOperationRecord =
  | {
      version: 1;
      phase: "started";
      identity: PatchOperationIdentity;
      startedAt: number;
    }
  | { version: 1; phase: "settled"; receipt: PatchOperationReceipt };

/** Usage/transport failures are handled by the CLI, outside mutation outcomes. */
export function patchMutationExitCode(outcome: PatchMutationOutcome): 0 | 1 {
  return outcome === "applied" ? 0 : 1;
}
