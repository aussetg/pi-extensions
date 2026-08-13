import { describe, expect, it } from "vitest";
import {
  PROPOSAL_MUTATION_WORKFLOW_IDS,
  PROPOSAL_NATIVE_WORKFLOW_IDS,
  isProposalMutationWorkflow,
  isProposalNativeWorkflow,
} from "../src/proposals/workflow-kinds.js";

describe("proposal-native workflow admission", () => {
  it("admits every model-exposed built-in to ordinary-directory projects", () => {
    expect(PROPOSAL_NATIVE_WORKFLOW_IDS).toEqual([
      "builtin:coding",
      "builtin:execute-plan",
      "builtin:goal",
      "builtin:optimize",
      "builtin:package-audit",
      "builtin:research",
    ]);
    for (const workflowId of PROPOSAL_NATIVE_WORKFLOW_IDS) {
      expect(isProposalNativeWorkflow(workflowId)).toBe(true);
    }
  });

  it("settles only mutation built-ins into the live project", () => {
    expect(PROPOSAL_MUTATION_WORKFLOW_IDS).toEqual([
      "builtin:coding",
      "builtin:execute-plan",
      "builtin:goal",
      "builtin:optimize",
    ]);
    expect(isProposalMutationWorkflow("builtin:package-audit")).toBe(false);
    expect(isProposalMutationWorkflow("builtin:research")).toBe(false);
  });
});
