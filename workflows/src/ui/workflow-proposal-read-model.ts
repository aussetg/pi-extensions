import fs from "node:fs";
import path from "node:path";
import {
  WorkflowProposalDatabase,
} from "../persistence/run-database.js";
import {
  getAgentDir,
  workflowProposalDatabasePath,
} from "../persistence/paths.js";
import {
  workflowManagedHostProjectId,
} from "../workspaces/btrfs-project-storage.js";
import type { WorkflowConsoleAttention } from "./workflow-console.js";

export interface WorkflowProposalUiProjection {
  projectId: string;
  runId?: string;
  state:
    | "proposal-capture"
    | "unresolved-inventory"
    | "curation"
    | "clarification"
    | "projection"
    | "verification-failure"
    | "acknowledgement"
    | "accepted-but-unapplied"
    | "live-apply-conflict"
    | "retained-accounting";
  title: string;
  summary: string;
  createdAt: string;
  transitionId?: string;
  facts: Array<{ label: string; value: string }>;
}

/** Read bounded proposal state without treating a normal run DB as authority. */
export function readWorkflowProposalUi(
  canonicalProjectRoot: string,
  agentDir = getAgentDir(),
): WorkflowProposalUiProjection[] {
  const root = path.resolve(canonicalProjectRoot);
  const projectId = workflowManagedHostProjectId(root);
  const databasePath = workflowProposalDatabasePath(projectId, agentDir);
  try {
    const stat = fs.lstatSync(databasePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Proposal database path is unsafe");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const database = WorkflowProposalDatabase.open(databasePath);
  try {
    const result: WorkflowProposalUiProjection[] = [];
    const transitions = database.listProposalTransitions({
      projectId,
      limit: 1_024,
    });
    const active = transitions.filter(state =>
      !["accepted", "rejected"].includes(state.status)).at(-1);
    if (active) result.push(projectActiveState(projectId, active));

    const accepted = database.readAcceptedLineage(projectId);
    if (accepted?.sourceTransitionId) {
      const acceptedTransition = database.readProposalTransition(
        accepted.sourceTransitionId,
      );
      const application = database.readProposalLiveApplication(
        accepted.sourceTransitionId,
      );
      if (!application || application.status !== "applied") {
        const conflicted = application?.status === "conflicted";
        result.push({
          projectId,
          state: conflicted
            ? "live-apply-conflict"
            : "accepted-but-unapplied",
          title: conflicted
            ? "Accepted proposal has a live-project conflict"
            : "Accepted proposal is not yet live-applied",
          summary: conflicted
            ? `${application.conflicts.length} host path(s) differ from both Q and F; no conflicting path was overwritten.`
            : "Accepted F remains authoritative. The next mutation epoch is paused until live publication completes.",
          createdAt: application?.updatedAt ?? accepted.acceptedAt,
          transitionId: accepted.sourceTransitionId,
          ...(acceptedTransition
            ? {
                runId: proposalRunId(
                  acceptedTransition.reservation.producerTaskId,
                ),
              }
            : {}),
          facts: [
            { label: "accepted F", value: accepted.acceptedObjectId },
            {
              label: "live apply",
              value: application?.status ?? "not started",
            },
            ...(application?.conflicts.slice(0, 8).map(conflict => ({
              label: "conflict",
              value: conflict.path,
            })) ?? []),
          ],
        });
      }
    }

    const retained = database.listProposalRetention({
      latestOnly: true,
      limit: 1_024,
    }).filter(entry => entry.classification !== "accepted");
    if (retained.length > 0) {
      const unresolved = retained.filter(entry =>
        entry.classification === "unresolved").length;
      const orphans = retained.filter(entry =>
        entry.classification === "orphaned").length;
      const bytes = retained.every(entry => entry.logicalBytes !== null)
        ? retained.reduce((total, entry) =>
            total + BigInt(entry.logicalBytes!), 0n).toString()
        : "incomplete";
      result.push({
        projectId,
        state: "retained-accounting",
        title: "Retained proposal and orphan accounting",
        summary: `${retained.length} retained object(s): ${unresolved} unresolved, ${orphans} orphaned.`,
        createdAt: retained.map(entry => entry.classifiedAt).sort().at(-1)!,
        facts: [
          { label: "objects", value: String(retained.length) },
          { label: "logical bytes", value: bytes },
          { label: "unresolved", value: String(unresolved) },
          { label: "orphans", value: String(orphans) },
        ],
      });
    }
    return result;
  } finally {
    database.close();
  }
}

export function workflowProposalAttention(
  projection: WorkflowProposalUiProjection,
  workflowId?: string,
): WorkflowConsoleAttention {
  return {
    id: `proposal:${projection.projectId}:${projection.transitionId ?? projection.state}:${projection.state}`,
    kind: "blocked",
    title: projection.title,
    summary: projection.summary,
    createdAt: projection.createdAt,
    ...(projection.transitionId && workflowId
      ? { workflowId }
      : {}),
    facts: projection.facts,
  };
}

function projectActiveState(
  projectId: string,
  transition: ReturnType<
    WorkflowProposalDatabase["listProposalTransitions"]
  >[number],
): WorkflowProposalUiProjection {
  const selection = transition.selections.at(-1);
  const verification = selection
    ? transition.verifications.find(entry =>
        entry.selectionId === selection.selectionId)
    : undefined;
  const latestMessage = transition.messages.at(-1);
  let state: WorkflowProposalUiProjection["state"];
  let title: string;
  let summary: string;
  if (
    latestMessage?.kind === "clarification-request"
    && !transition.messages.some(message =>
      message.kind === "clarification-answer"
      && message.causalParentIds.includes(latestMessage.messageId))
  ) {
    state = "clarification";
    title = "Proposal clarification is pending";
    summary = latestMessage.body.question;
  } else if (!transition.objectReceipts.some(entry => entry.role === "P")) {
    state = "proposal-capture";
    title = "Capturing producer proposal";
    summary = "Automatic settlement has not yet captured immutable P.";
  } else if (!transition.inventory) {
    state = "unresolved-inventory";
    title = "Proposal inventory is unresolved";
    summary = "No complete O/H inventory is authoritative yet.";
  } else if (!selection) {
    state = "curation";
    title = "Proposal awaits receiver curation";
    summary = `${transition.inventory.entries.length} observed change(s) require complete decisions.`;
  } else if (!transition.publicationReceipts.some(entry =>
    entry.selectionId === selection.selectionId)) {
    state = "projection";
    title = "Projecting selected proposal paths";
    summary = "The selected manifest has not produced exact immutable F.";
  } else if (verification && verification.outcome !== "passed") {
    state = "verification-failure";
    title = "Clean F verification failed";
    summary = `${verification.checks.filter(check =>
      check.outcome !== "passed").length} verification check(s) did not pass.`;
  } else {
    state = "acknowledgement";
    title = "Proposal awaits receiver acknowledgement";
    summary = "Clean F evidence is ready, but receiver acknowledgement is not committed.";
  }
  return {
    projectId,
    runId: proposalRunId(transition.reservation.producerTaskId),
    state,
    title,
    summary,
    createdAt: transition.transitions.at(-1)?.transitionedAt
      ?? transition.reservation.reservedAt,
    transitionId: transition.reservation.transitionId,
    facts: [
      { label: "transition", value: transition.reservation.transitionId },
      { label: "status", value: transition.status },
      {
        label: "inventory",
        value: transition.inventory
          ? String(transition.inventory.entries.length)
          : "unresolved",
      },
    ],
  };
}

function proposalRunId(producerTaskId: string): string {
  const match = /^task:(flow_[a-f0-9]{32})$/u.exec(producerTaskId);
  if (!match) {
    throw new Error("Proposal producer task lacks its durable run identity");
  }
  return match[1]!;
}
