import path from "node:path";
import { PROPOSAL_HANDOFF_POLICY_HASH } from "./handoff-contract.js";
import { PROPOSAL_LIVE_APPLY_POLICY_HASH } from "./live-apply.js";
import { stableHash } from "../utils/hashes.js";
import { workflowManagedHostProjectId } from "../workspaces/btrfs-project-storage.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const PROJECT_ID = /^project_[a-f0-9]{32}$/u;

/**
 * Small semantic authority published before privileged source capture.
 *
 * Q and its physical store are deliberately absent: root derives both from
 * these host paths and publishes them in the separate source receipt.
 */
export interface WorkflowProposalRunContext {
  format: "pi-workflow-proposal-run-context";
  formatVersion: 2;
  projectId: string;
  hostProjectRoot: string;
  hostProjectCwd: string;
  databasePath: string;
  evidenceRoot: string;
  handoffPolicyHash: string;
  liveApplyPolicyHash: string;
  createdAt: string;
  contextHash: string;
}

export function createWorkflowProposalRunContext(input: {
  hostProjectRoot: string;
  hostProjectCwd: string;
  databasePath: string;
  evidenceRoot: string;
  createdAt: string;
}): WorkflowProposalRunContext {
  const hostProjectRoot = exactAbsolute(
    input.hostProjectRoot,
    "host project root",
  );
  const hostProjectCwd = exactAbsolute(
    input.hostProjectCwd,
    "host project cwd",
  );
  const databasePath = exactAbsolute(input.databasePath, "database path");
  const evidenceRoot = exactAbsolute(input.evidenceRoot, "evidence root");
  if (
    !contained(hostProjectRoot, hostProjectCwd)
    || path.dirname(databasePath) !== path.dirname(evidenceRoot)
    || path.basename(databasePath) !== "proposal.sqlite"
    || path.basename(evidenceRoot) !== "proposal-evidence"
  ) {
    throw new TypeError("Proposal run context paths changed binding");
  }
  const body = {
    format: "pi-workflow-proposal-run-context" as const,
    formatVersion: 2 as const,
    projectId: workflowManagedHostProjectId(hostProjectRoot),
    hostProjectRoot,
    hostProjectCwd,
    databasePath,
    evidenceRoot,
    handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    liveApplyPolicyHash: PROPOSAL_LIVE_APPLY_POLICY_HASH,
    createdAt: exactTime(input.createdAt),
  };
  return normalizeWorkflowProposalRunContext({
    ...body,
    contextHash: stableHash(body),
  });
}

export function normalizeWorkflowProposalRunContext(
  input: unknown,
): WorkflowProposalRunContext {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Proposal run context is invalid");
  }
  const value = input as Record<string, unknown>;
  const keys = [
    "contextHash",
    "createdAt",
    "databasePath",
    "evidenceRoot",
    "format",
    "formatVersion",
    "handoffPolicyHash",
    "hostProjectCwd",
    "hostProjectRoot",
    "liveApplyPolicyHash",
    "projectId",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-proposal-run-context"
    || value.formatVersion !== 2
    || typeof value.projectId !== "string"
    || !PROJECT_ID.test(value.projectId)
    || typeof value.contextHash !== "string"
    || !HASH.test(value.contextHash)
    || value.handoffPolicyHash !== PROPOSAL_HANDOFF_POLICY_HASH
    || value.liveApplyPolicyHash !== PROPOSAL_LIVE_APPLY_POLICY_HASH
  ) {
    throw new TypeError("Proposal run context changed authority");
  }
  const hostProjectRoot = exactAbsolute(
    value.hostProjectRoot,
    "host project root",
  );
  const hostProjectCwd = exactAbsolute(
    value.hostProjectCwd,
    "host project cwd",
  );
  const databasePath = exactAbsolute(value.databasePath, "database path");
  const evidenceRoot = exactAbsolute(value.evidenceRoot, "evidence root");
  if (
    !contained(hostProjectRoot, hostProjectCwd)
    || value.projectId !== workflowManagedHostProjectId(hostProjectRoot)
    || path.dirname(databasePath) !== path.dirname(evidenceRoot)
    || path.basename(databasePath) !== "proposal.sqlite"
    || path.basename(evidenceRoot) !== "proposal-evidence"
  ) {
    throw new TypeError("Proposal run context paths changed binding");
  }
  const body = {
    format: value.format,
    formatVersion: value.formatVersion,
    projectId: value.projectId,
    hostProjectRoot,
    hostProjectCwd,
    databasePath,
    evidenceRoot,
    handoffPolicyHash: value.handoffPolicyHash,
    liveApplyPolicyHash: value.liveApplyPolicyHash,
    createdAt: exactTime(value.createdAt),
  };
  if (value.contextHash !== stableHash(body)) {
    throw new TypeError("Proposal run context hash changed");
  }
  return structuredClone({
    ...body,
    contextHash: value.contextHash,
  }) as WorkflowProposalRunContext;
}

function exactAbsolute(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !path.isAbsolute(value)
    || path.resolve(value) !== value
  ) {
    throw new TypeError(`Proposal ${label} is invalid`);
  }
  return value;
}

function contained(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative !== ".."
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
}

function exactTime(value: unknown): string {
  if (
    typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError("Proposal run context time is invalid");
  }
  return value;
}
