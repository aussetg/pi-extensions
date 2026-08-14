import { describe, expect, it } from "vitest";
import {
  WorkflowProposalCodingLifecycle,
} from "../src/proposals/coding-lifecycle.js";
import type {
  ProposalSettlementState,
} from "../src/proposals/settlement-types.js";
import type {
  WorkflowProposalProjectContext,
} from "../src/proposals/project-service.js";

describe("proposal coding lifecycle", () => {
  it("rejects a read-only workspace with matching durable attempt evidence", async () => {
    const runId = `flow_${"1".repeat(32)}`;
    const transitionId = `transition_${"2".repeat(32)}`;
    const state = {
      reservation: { transitionId },
      status: "preparing",
      revision: 1,
    } as ProposalSettlementState;
    let attempted:
      | Parameters<WorkflowProposalProjectContext["database"]["applyProposalSettlementCommand"]>[0]
      | undefined;
    const project = {
      database: {
        readProposalSettlement: () => state,
        applyProposalSettlementCommand: (
          input: NonNullable<typeof attempted>,
        ) => {
          attempted = input;
          return {
            attempt: {
              outcome: "applied",
            },
            state: {
              ...state,
              status: "rejected",
            },
          };
        },
      },
    } as unknown as WorkflowProposalProjectContext;
    const lifecycle = new WorkflowProposalCodingLifecycle({
      runId,
      project,
      physical: {} as never,
    });
    (
      lifecycle as unknown as { transitionId: string }
    ).transitionId = transitionId;

    await lifecycle.discardAutomatically(new AbortController().signal);

    expect(attempted?.attempt.command.kind).toBe("reject");
    expect(attempted?.attempt.command.payload).toMatchObject({
      failure: {
        attemptId: attempted?.attempt.attemptId,
        failureClass: "read-only-discard",
        retryable: false,
      },
    });
  });
});
