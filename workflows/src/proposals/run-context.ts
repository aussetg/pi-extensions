import path from "node:path";
import { PROPOSAL_HANDOFF_POLICY_HASH } from "./handoff-contract.js";
import { PROPOSAL_LIVE_APPLY_POLICY_HASH } from "./live-apply.js";
import { stableHash } from "../utils/hashes.js";
import type { WorkflowProposalProjectContext } from "./project-service.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const PROJECT_ID = /^project_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;

export interface WorkflowProposalRunContext {
  format: "pi-workflow-proposal-run-context";
  formatVersion: 1;
  projectId: string;
  hostProjectRoot: string;
  hostProjectCwd: string;
  storageRoot: string;
  databasePath: string;
  acceptedObjectId: string;
  acceptedObjectReceiptHash: string;
  acceptedAuthorityHash: string;
  acceptedLineageHash: string;
  handoffPolicyHash: string;
  liveApplyPolicyHash: string;
  createdAt: string;
  contextHash: string;
}

export function createWorkflowProposalRunContext(
  project: WorkflowProposalProjectContext,
  createdAt: string,
): WorkflowProposalRunContext {
  const lineage = project.database.readAcceptedLineage(project.projectId);
  if (!lineage) throw new Error("Proposal run context lacks accepted lineage");
  const body = {
    format: "pi-workflow-proposal-run-context" as const,
    formatVersion: 1 as const,
    projectId: project.projectId,
    hostProjectRoot: project.projectRoot,
    hostProjectCwd: project.projectCwd,
    storageRoot: project.storageRoot,
    databasePath: project.database.databasePath,
    acceptedObjectId: lineage.acceptedObjectId,
    acceptedObjectReceiptHash: lineage.acceptedObjectReceiptHash,
    acceptedAuthorityHash: lineage.acceptedAuthorityHash,
    acceptedLineageHash: lineage.lineageHash,
    handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    liveApplyPolicyHash: PROPOSAL_LIVE_APPLY_POLICY_HASH,
    createdAt: exactTime(createdAt),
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
    "acceptedAuthorityHash",
    "acceptedLineageHash",
    "acceptedObjectId",
    "acceptedObjectReceiptHash",
    "contextHash",
    "createdAt",
    "databasePath",
    "format",
    "formatVersion",
    "handoffPolicyHash",
    "hostProjectCwd",
    "hostProjectRoot",
    "liveApplyPolicyHash",
    "projectId",
    "storageRoot",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-proposal-run-context"
    || value.formatVersion !== 1
    || typeof value.projectId !== "string"
    || !PROJECT_ID.test(value.projectId)
    || typeof value.acceptedObjectId !== "string"
    || !OBJECT_ID.test(value.acceptedObjectId)
    || ![
      value.acceptedObjectReceiptHash,
      value.acceptedAuthorityHash,
      value.acceptedLineageHash,
      value.contextHash,
    ].every(item => typeof item === "string" && HASH.test(item))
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
  const storageRoot = exactAbsolute(value.storageRoot, "storage root");
  const databasePath = exactAbsolute(value.databasePath, "database path");
  if (
    !contained(hostProjectRoot, hostProjectCwd)
    || path.dirname(databasePath) !== storageRoot
  ) {
    throw new TypeError("Proposal run context paths changed binding");
  }
  const body = {
    format: value.format,
    formatVersion: value.formatVersion,
    projectId: value.projectId,
    hostProjectRoot,
    hostProjectCwd,
    storageRoot,
    databasePath,
    acceptedObjectId: value.acceptedObjectId,
    acceptedObjectReceiptHash: value.acceptedObjectReceiptHash,
    acceptedAuthorityHash: value.acceptedAuthorityHash,
    acceptedLineageHash: value.acceptedLineageHash,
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
