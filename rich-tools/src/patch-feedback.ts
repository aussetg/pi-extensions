import type { PatchMutationResult, PatchOperationReceipt } from "./patch-operation-contract.ts";

/** A synchronous, session-local discovery event; never a tool dispatch channel. */
export const PATCH_FEEDBACK_EVENT = "rich-tools:patch-feedback-v1";

export interface PatchFeedbackResult {
  formatting: PatchOperationReceipt["formatting"];
  diagnostics: PatchOperationReceipt["diagnostics"];
  /** Presentation supplied by the feedback participant, separate from mutation. */
  content?: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
  strictError?: boolean;
}

export interface PatchFeedbackContext {
  operationId: string;
  cwd: string;
  signal?: AbortSignal;
  tasks: readonly {
    index: number;
    type: "create_file" | "update_file" | "delete_file";
    path: string;
    movePath?: string;
  }[];
}

export interface PatchFeedbackSession {
  /** Called inside the mutation window. Must drain every formatter before returning. */
  afterMutation(mutation: PatchMutationResult): Promise<PatchFeedbackResult>;
  /** Called after releasing file queues. Read-only; uses captured final content. */
  diagnose(): Promise<PatchFeedbackResult>;
}

export interface PatchFeedbackParticipant {
  /** Capture before state inside the acquired mutation window, not tool preflight. */
  begin(context: PatchFeedbackContext): Promise<PatchFeedbackSession>;
}

export interface PatchFeedbackDiscovery {
  isProjectTrusted(): boolean;
  participant?: PatchFeedbackParticipant;
}

export function skippedPatchFeedback(explanation: string): PatchFeedbackResult {
  return {
    formatting: { status: "skipped", explanation },
    diagnostics: { status: "skipped", explanation },
  };
}
