import path from "node:path";
import { PROPOSAL_PHYSICAL_POLICY_HASH } from "./settlement-contract.js";
import { PROPOSAL_LIVE_APPLY_POLICY_HASH } from "./live-apply.js";
import { stableHash } from "../utils/hashes.js";
import { workflowManagedHostProjectId } from "../workspaces/btrfs-project-storage.js";
import {
  createWorkflowAuxiliaryRootsDeclaration,
} from "../workspaces/auxiliary-roots.js";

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
  formatVersion: 3;
  projectId: string;
  hostProjectRoot: string;
  hostProjectCwd: string;
  auxiliaryRoots: string[];
  auxiliaryRootsHash: string;
  databasePath: string;
  evidenceRoot: string;
  physicalPolicyHash: string;
  liveApplyPolicyHash: string;
  createdAt: string;
  contextHash: string;
}

export function createWorkflowProposalRunContext(input: {
  hostProjectRoot: string;
  hostProjectCwd: string;
  auxiliaryRoots?: string[];
  auxiliaryRootsHash?: string;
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
    formatVersion: 3 as const,
    projectId: workflowManagedHostProjectId(hostProjectRoot),
    hostProjectRoot,
    hostProjectCwd,
    ...exactAuxiliaryDeclaration(
      input.auxiliaryRoots ?? [],
      input.auxiliaryRootsHash,
    ),
    databasePath,
    evidenceRoot,
    physicalPolicyHash: PROPOSAL_PHYSICAL_POLICY_HASH,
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
    "auxiliaryRoots",
    "auxiliaryRootsHash",
    "contextHash",
    "createdAt",
    "databasePath",
    "evidenceRoot",
    "format",
    "formatVersion",
    "physicalPolicyHash",
    "hostProjectCwd",
    "hostProjectRoot",
    "liveApplyPolicyHash",
    "projectId",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-proposal-run-context"
    || value.formatVersion !== 3
    || typeof value.projectId !== "string"
    || !PROJECT_ID.test(value.projectId)
    || typeof value.contextHash !== "string"
    || !HASH.test(value.contextHash)
    || value.physicalPolicyHash !== PROPOSAL_PHYSICAL_POLICY_HASH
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
    ...exactAuxiliaryDeclaration(
      exactAuxiliaryRoots(value.auxiliaryRoots),
      value.auxiliaryRootsHash,
    ),
    databasePath,
    evidenceRoot,
    physicalPolicyHash: value.physicalPolicyHash,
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

function exactAuxiliaryRoots(value: unknown): string[] {
  if (
    !Array.isArray(value)
    || value.length > 16
    || value.some(entry => typeof entry !== "string")
  ) {
    throw new TypeError("Proposal auxiliary roots are invalid");
  }
  const roots = value as string[];
  if (
    [...roots].sort(compareUtf8).join("\0") !== roots.join("\0")
    || new Set(roots).size !== roots.length
  ) {
    throw new TypeError("Proposal auxiliary roots are not canonical");
  }
  for (const root of roots) {
    if (
      !root
      || root === "."
      || root.startsWith("/")
      || root.includes("\\")
      || root.includes("//")
      || root.split("/").some(component =>
        component === "." || component === "..")
    ) {
      throw new TypeError("Proposal auxiliary root is invalid");
    }
  }
  return [...roots];
}

function exactAuxiliaryDeclaration(
  roots: string[],
  expectedHash?: unknown,
): { auxiliaryRoots: string[]; auxiliaryRootsHash: string } {
  const declaration = createWorkflowAuxiliaryRootsDeclaration(roots);
  if (
    expectedHash !== undefined
    && exactHash(expectedHash, "auxiliary roots hash")
      !== declaration.declarationHash
  ) {
    throw new TypeError("Proposal auxiliary roots hash changed");
  }
  return {
    auxiliaryRoots: declaration.roots.map(entry => entry.path),
    auxiliaryRootsHash: declaration.declarationHash,
  };
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function exactHash(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !HASH.test(value)
  ) {
    throw new TypeError(`Proposal ${label} is invalid`);
  }
  return value;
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
