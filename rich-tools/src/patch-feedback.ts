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
  /**
   * Which engine mutated: exact replacements (edit, apply_edit), patch envelopes,
   * or a Bash command that declared its files. Default apply_patch.
   */
  tool?: "apply_patch" | "edit" | "bash";
  /** false: never run the formatter (Bash `format: false`). Default true. */
  format?: boolean;
  cwd: string;
  signal?: AbortSignal;
  tasks: readonly {
    index: number;
    type: "create_file" | "update_file" | "delete_file";
    path: string;
    movePath?: string;
    /**
     * The mutation already happened outside the window (a Bash command): read
     * the before state from this snapshot instead of `path`; null means the
     * file did not exist. Absent: read `path` in begin().
     */
    snapshotPath?: string | null;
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
  /**
   * Native tool call that will settle feedback inside its own mutation window.
   * The participant must then skip its tool_call/tool_result hooks for it.
   */
  toolCallId?: string;
  participant?: PatchFeedbackParticipant;
}

/** Ask the session's feedback participant (code-feedback) to join a managed mutation. */
export function discoverPatchFeedback(
  pi: { events: { emit(channel: string, data: unknown): void } },
  ctx: { isProjectTrusted(): boolean },
  toolCallId?: string,
): PatchFeedbackParticipant | undefined {
  const discovery: PatchFeedbackDiscovery = { isProjectTrusted: () => ctx.isProjectTrusted(), toolCallId };
  pi.events.emit(PATCH_FEEDBACK_EVENT, discovery);
  return discovery.participant;
}

export function skippedPatchFeedback(explanation: string): PatchFeedbackResult {
  return {
    formatting: { status: "skipped", explanation },
    diagnostics: { status: "skipped", explanation },
  };
}
