import type {
  PreparedWorkflowScheduleCreation,
  PreparedWorkflowScheduleDeletion,
  PreparedWorkflowScheduleReplacement,
} from "../schedules/service.js";
import { stableJson } from "../utils/stable-json.js";

const MAXIMUM_CONFIRMATION_BYTES = 512 * 1024;

export function renderWorkflowScheduleAuthorityConfirmation(
  prepared:
    | PreparedWorkflowScheduleCreation
    | PreparedWorkflowScheduleReplacement,
): string {
  return exactReview({
    action: "action" in prepared ? prepared.action : "create",
    expiresAt: prepared.expiresAt,
    challenge: prepared.challenge,
    definition: prepared.definition,
    review: prepared.review,
    result: "The reviewed authority will be stored paused.",
  });
}

export function renderWorkflowScheduleDeletionConfirmation(
  prepared: PreparedWorkflowScheduleDeletion,
): string {
  return exactReview({
    action: "delete",
    expiresAt: prepared.expiresAt,
    challenge: prepared.challenge,
    result: "Future launches will be revoked; admitted runs will continue.",
  });
}

function exactReview(value: object): string {
  const canonical = stableJson(value);
  if (Buffer.byteLength(canonical) > MAXIMUM_CONFIRMATION_BYTES) {
    throw new Error(
      "Workflow schedule review is too large for exact command confirmation",
    );
  }
  return JSON.stringify(JSON.parse(canonical), null, 2);
}
