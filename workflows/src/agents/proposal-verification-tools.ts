import type {
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { defineTool } from "./tool-definition.js";
import type { JsonValue } from "../types.js";
import { stableJson, toStableJsonValue } from "../utils/stable-json.js";
import {
  WorkflowProposalVerificationService,
} from "../proposals/verification-service.js";
import type {
  ProposalReceiverVerificationReview,
} from "../proposals/verification.js";
import {
  PROPOSAL_VERIFICATION_LIMITS,
  PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION,
} from "../proposals/verification-policy.js";
import { Type } from "typebox";

export const PROPOSAL_VERIFICATION_TOOL_PARAMETERS = Type.Object({
  summary: Type.String({
    minLength: 1,
    maxLength: PROPOSAL_VERIFICATION_LIMITS.maximumSummaryScalars,
  }),
}, { additionalProperties: false });

export interface ProposalReceiverVerificationToolOptions {
  verification: WorkflowProposalVerificationService;
  review: ProposalReceiverVerificationReview;
}

/** Final receiver tools. Each call writes one durable semantic record. */
export function createProposalReceiverVerificationTools(
  options: ProposalReceiverVerificationToolOptions,
): ToolDefinition[] {
  return options.review.allowedDispositions.map(disposition =>
    defineTool({
      name: PROPOSAL_VERIFICATION_MODEL_TOOL_BY_DISPOSITION[disposition],
      label: label(disposition),
      description: description(disposition),
      parameters: PROPOSAL_VERIFICATION_TOOL_PARAMETERS,
      executionMode: "sequential",
      async execute(toolCallId, params, signal) {
        signal?.throwIfAborted();
        const result = options.verification.recordReceiverDisposition({
          transitionId: options.review.transitionId,
          receiverSessionId: options.review.receiverSessionId,
          toolCallId,
          expectedReviewHash: options.review.reviewHash,
          disposition,
          summary: params.summary,
        });
        const response = toStableJsonValue({
          committed: true,
          disposition,
          selectionId: options.review.selectionId,
          selectionRevision: options.review.selectionRevision,
          reviewHash: options.review.reviewHash,
          replayed: result.replayed,
          status: result.state.status,
          recordId: result.kind === "acknowledgement"
            ? result.acknowledgement.acknowledgementId
            : result.kind === "revision-request"
              ? result.message.messageId
              : result.failure.failureId,
        });
        return toolResult(response);
      },
    }));
}

function label(
  disposition: "acknowledge" | "reject" | "revise",
): string {
  switch (disposition) {
    case "acknowledge":
      return "Acknowledge Clean Proposal";
    case "reject":
      return "Reject Clean Proposal";
    case "revise":
      return "Revise Proposal Selection";
  }
}

function description(
  disposition: "acknowledge" | "reject" | "revise",
): string {
  switch (disposition) {
    case "acknowledge":
      return "Durably acknowledge the exact current selection, immutable F, final policy, clean verification, process absence, and receiver session. This does not settle or apply the proposal.";
    case "reject":
      return "Durably reject the exact current reviewed selection and retained candidate. This does not delete proposal evidence.";
    case "revise":
      return "Durably request a new selection revision from the same immutable proposal. The next selection receives new C and F identities.";
  }
}

function toolResult(response: JsonValue): {
  content: Array<{ type: "text"; text: string }>;
  details: { response: JsonValue };
  terminate: true;
} {
  const text = stableJson(response);
  if (Buffer.byteLength(text, "utf8") > 50 * 1024) {
    throw new Error("Proposal verification tool output exceeds 50 KiB");
  }
  return {
    content: [{ type: "text", text }],
    details: { response },
    terminate: true,
  };
}
