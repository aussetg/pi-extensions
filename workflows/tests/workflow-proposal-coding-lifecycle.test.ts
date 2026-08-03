import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  openWorkflowProposalProject,
} from "../src/proposals/project-service.js";
import {
  WorkflowProposalCodingLifecycle,
  type ProposalCodingPhysicalBoundary,
} from "../src/proposals/coding-lifecycle.js";
import {
  isProposalNativeWorkflow,
} from "../src/proposals/workflow-kinds.js";
import {
  createProposalObservedInventory,
  createProposalPathState,
  createProposalProtectedSet,
} from "../src/proposals/handoff-contract.js";
import { sha256, stableHash } from "../src/utils/hashes.js";
import {
  removeWorkflowTestTree,
} from "./workflow-btrfs-fixture.js";

const roots: string[] = [];
const at = Date.parse("2026-08-02T14:00:00.000Z");

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    removeWorkflowTestTree(root)));
});

describe("proposal coding lifecycle", () => {
  it("admits the exact proposal-native mutation workflow set", () => {
    expect([
      "builtin:coding",
      "builtin:execute-plan",
      "builtin:goal",
      "builtin:optimize",
    ].map(isProposalNativeWorkflow)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(isProposalNativeWorkflow("builtin:research")).toBe(false);
    expect(isProposalNativeWorkflow("builtin:package-audit")).toBe(false);
    expect(isProposalNativeWorkflow("project:coding")).toBe(false);
  });

  it("recreates one logical producer and receiver across coordinator restart", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.homedir(), ".wf-proposal-coding-"),
    );
    roots.push(root);
    const host = path.join(root, "host");
    const agentDir = path.join(root, "agent");
    await fs.promises.mkdir(host);
    await fs.promises.writeFile(path.join(host, "value.txt"), "before\n");
    const signal = new AbortController().signal;
    const project = await openWorkflowProposalProject({
      projectRoot: host,
      projectCwd: host,
      agentDir,
      signal,
      now: clock(),
    });
    const calls = {
      capture: 0,
      inventory: 0,
      project: 0,
      disposition: 0,
      settle: 0,
    };
    const physical: ProposalCodingPhysicalBoundary = {
      prepareMutation: async () => undefined,
      prepareProducer: async () => {
        throw new Error("This focused test does not launch a model producer");
      },
      capture: async input => {
        calls.capture++;
        return {
          proposal: await project.storage.objects.createSnapshot({
            binding: input.state.reservation.proposalObject,
            source: input.writable,
            createdAt: new Date(at + 4_000).toISOString(),
            signal: input.signal,
          }),
        };
      },
      inventory: async input => {
        calls.inventory++;
        const before = createProposalPathState({
          kind: "file",
          mode: 0o644,
          bytes: 7,
          contentHash: sha256("before\n"),
          metadataHash: stableHash("before-metadata"),
          linkCount: 1,
          sparse: false,
        });
        const after = createProposalPathState({
          kind: "file",
          mode: 0o644,
          bytes: 6,
          contentHash: sha256("after\n"),
          metadataHash: stableHash("after-metadata"),
          linkCount: 1,
          sparse: false,
        });
        const inventory = createProposalObservedInventory({
          transitionId: input.state.reservation.transitionId,
          sourceObjectId: input.state.reservation.source.objectId,
          proposalObjectId:
            input.state.reservation.proposalObject.objectId,
          collectorReceiptHash: stableHash("collector"),
          parserReceiptHash: stableHash("parser"),
          comparisonReceiptHash: stableHash("comparison"),
          entries: [{ path: "value.txt", before, after }],
          createdAt: new Date(at + 5_000).toISOString(),
        });
        return {
          inventory,
          protectedSet: createProposalProtectedSet({
            inventory,
            entries: [],
            createdAt: new Date(at + 6_000).toISOString(),
          }),
        };
      },
      projectAndVerify: async input => {
        calls.project++;
        const selection = input.state.selections.at(-1)!;
        return {
          review: {
            transitionId: input.state.reservation.transitionId,
            selectionId: selection.selectionId,
            receiverSessionId: selection.receiverSessionId,
            allowedDispositions: ["reject", "revise"],
          } as never,
        };
      },
      recordDisposition: async input => {
        calls.disposition++;
        return input.state;
      },
      settleAndApply: async () => {
        calls.settle++;
        throw new Error("This revision fixture must not settle");
      },
    };
    const runId = `flow_${"a".repeat(32)}`;
    const first = new WorkflowProposalCodingLifecycle({
      runId,
      objective: "Change the value.",
      project,
      physical,
      now: clock(),
    });
    const initial = await first.initialize(signal);
    const producer = await first.producerTools(signal);
    const handoff = producer.find(tool =>
      tool.name === "producer_handoff")!;
    const handoffInput = {
      summary: "Changed the value.",
      details: "The requested file contains the new value.",
      intendedPaths: [{ path: "value.txt", scope: "exact" }],
      artifactPaths: [],
      noisePaths: [],
      checks: [],
      unresolvedQuestions: [],
    };
    await expect(handoff.execute(
      "tool:premature-producer-handoff",
      handoffInput,
      signal,
      undefined,
      undefined as never,
    )).rejects.toThrow(/actual intended-path change/u);
    await fs.promises.writeFile(
      project.storage.objects.objectPath(
        initial.reservation.writableObject.objectId,
      ) + "/value.txt",
      "after\n",
    );
    await handoff.execute(
      "tool:producer-handoff",
      handoffInput,
      signal,
      undefined,
      undefined as never,
    );
    expect(first.state()).toMatchObject({
      status: "preparing",
      inventory: null,
    });
    expect(calls).toMatchObject({ capture: 0, inventory: 0 });

    // Recreate coordinator-local objects while retaining the same run and
    // durable proposal database.
    const restarted = new WorkflowProposalCodingLifecycle({
      runId,
      objective: "Change the value.",
      project,
      physical,
      now: clock(),
    });
    expect((await restarted.initialize(signal)).reservation.transitionId)
      .toBe(initial.reservation.transitionId);
    const replayedProducer = (await restarted.producerTools(signal)).find(
      tool => tool.name === "producer_handoff",
    )!;
    await replayedProducer.execute(
      "tool:producer-handoff",
      handoffInput,
      signal,
      undefined,
      undefined as never,
    );
    expect(calls).toMatchObject({ capture: 0, inventory: 0 });
    await restarted.completeProducer(signal);
    expect(calls).toMatchObject({ capture: 1, inventory: 1 });
    expect(restarted.state()).toMatchObject({
      status: "curating",
      inventory: { entries: [{ path: "value.txt" }] },
    });

    const prompt = await restarted.receiverPrompt(signal);
    expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(64 * 1024);
    expect(JSON.parse(prompt)).toMatchObject({
      inventory: {
        totalChanges: 1,
        fullPathListIncluded: false,
        fileContentsIncluded: false,
      },
    });
    const receiver = await restarted.receiverTools(signal);
    await receiver.find(tool => tool.name === "changes_promote")!.execute(
      "tool:promote-value",
      {
        path: "value.txt",
        scope: "exact",
        reason: "This is the requested durable project change.",
      },
      signal,
      undefined,
      undefined as never,
    );
    await receiver.find(tool => tool.name === "changes_finalize")!.execute(
      "tool:finalize-value",
      {},
      signal,
      undefined,
      undefined as never,
    );
    const revised = await receiver.find(
      tool => tool.name === "proposal_revise",
    )!.execute(
      "tool:revise-value",
      { summary: "Exercise the durable receiver disposition." },
      signal,
      undefined,
      undefined as never,
    );
    expect(revised).not.toHaveProperty("terminate");
    expect(calls).toEqual({
      capture: 1,
      inventory: 1,
      project: 1,
      disposition: 1,
      settle: 0,
    });
    expect(project.database.listProposalTransitions({
      projectId: project.projectId,
    })).toHaveLength(1);
    project.database.close();
  }, 30_000);
});

function clock(): () => Date {
  let tick = 0;
  return () => new Date(at + tick++ * 1_000);
}
