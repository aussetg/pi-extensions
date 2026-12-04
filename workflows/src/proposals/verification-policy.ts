import { deepFreezeJson } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import type { JsonValue } from "../types.js";

export const PROPOSAL_VERIFICATION_FORMAT_VERSION = 1 as const;

export const PROPOSAL_VERIFICATION_LIMITS = deepFreezeJson({
  maximumChecks: DEFINITION_LIMITS.verificationCommands * 2 + 2,
  maximumCheckEvidenceBytes: DEFINITION_LIMITS.commandStreamBytes * 2,
  maximumReviewBytes: 16 * 1024 * 1024,
  maximumUnitsPerRole: 32,
  maximumResidentPidsPerRole: 4_096,
  maximumAttemptMilliseconds: DEFINITION_LIMITS.commandTimeoutMs * 2,
} as unknown as JsonValue) as unknown as {
  readonly maximumChecks: number;
  readonly maximumCheckEvidenceBytes: number;
  readonly maximumReviewBytes: number;
  readonly maximumUnitsPerRole: 32;
  readonly maximumResidentPidsPerRole: 4_096;
  readonly maximumAttemptMilliseconds: number;
};
