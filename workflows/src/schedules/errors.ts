import type { WorkflowScheduleReason } from "./types.js";

/**
 * A reviewed schedule can fail admission without representing a process
 * crash. Timer workers will record these errors and exit cleanly.
 */
export class WorkflowScheduleLogicalError extends Error {
  readonly reason: WorkflowScheduleReason;
  readonly blockSchedule: boolean;

  constructor(
    reason: WorkflowScheduleReason,
    options: {
      blockSchedule?: boolean;
      cause?: unknown;
    } = {},
  ) {
    super(reason.summary, options.cause === undefined
      ? undefined
      : { cause: options.cause });
    this.name = "WorkflowScheduleLogicalError";
    this.reason = Object.freeze(structuredClone(reason));
    this.blockSchedule = options.blockSchedule ?? false;
  }
}

export function workflowScheduleErrorMessage(error: unknown): string {
  return Array.from(
    (error instanceof Error ? error.message : String(error))
      .replace(/[\u0000-\u001f\u007f]/gu, " "),
  ).slice(0, 512).join("");
}
