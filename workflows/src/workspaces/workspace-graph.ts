
import path from "node:path";
import { stableHash } from "../utils/hashes.js";
import { type BtrfsSubvolumeInspection } from "./btrfs-native.js";

export interface WorkflowMutableWorkspaceRoot {
  semanticPath: string;
  objectParent: string;
  projectRelative: string;
  path: string;
  inspection: BtrfsSubvolumeInspection;
}

export interface WorkflowWorkspaceCheckpointRoot {
  semanticPath: string;
  objectParent: string;
  projectRelative: string;
  path: string;
  inspection: BtrfsSubvolumeInspection;
  authorityHash: string;
  receiptHash: string;
}

export interface WorkflowWorkspaceCheckpoint {
  format: "pi-workflow-workspace-checkpoint";
  checkpointId: string;
  operationId: string;
  scopeId: string;
  objectId: string;
  stateHash: string;
  inventoryHash: string;
  changedPaths: string[];
  roots: WorkflowWorkspaceCheckpointRoot[];
  createdAt: string;
  checkpointHash: string;
}

export interface WorkflowWorkspaceCheckpointMetadata {
  stateHash: string;
  inventoryHash: string;
  changedPaths: string[];
}

export interface WorkflowWorkspaceCheckpointSnapshot {
  operationId: string;
  scopeId: string;
  objectId: string;
  roots: WorkflowWorkspaceCheckpointRoot[];
  signal: AbortSignal;
}

export interface WorkflowWorkspaceReplacement {
  replacementId: string;
  scopeId: string;
  operationId: string;
  sourceCheckpointId: string;
  targetCheckpointId: string;
  generationId: string;
  objectId: string;
  stateHash: string;
  inventoryHash: string;
  authorityHash: string;
  receiptHash: string;
}

export function workflowWorkspaceReplacementReceiptHash(input: {
  replacementId: string;
  generationId: string;
  targetCheckpointHash: string;
  authorityHash: string;
}): string {
  return stableHash({
    format: "pi-workflow-workspace-replacement-receipt",
    ...input,
  });
}

export type WorkflowWorkspaceCheckpointInspector = (
  input: WorkflowWorkspaceCheckpointSnapshot,
) => Promise<WorkflowWorkspaceCheckpointMetadata>;

export interface WorkflowRootWorkspaceInput {
  objectId: string;
  roots: WorkflowMutableWorkspaceRoot[];
  lineageHash: string;
  generationAnchorHash: string;
}

export function normalizeWorkspaceCheckpoint(
  input: unknown,
): WorkflowWorkspaceCheckpoint {
  const value = record(input);
  const keys = [
    "changedPaths",
    "checkpointHash",
    "checkpointId",
    "createdAt",
    "format",
    "inventoryHash",
    "objectId",
    "operationId",
    "roots",
    "scopeId",
    "stateHash",
  ];
  if (
    Object.keys(value).sort().join("\0") !== keys.sort().join("\0")
    || value.format !== "pi-workflow-workspace-checkpoint"
    || typeof value.checkpointId !== "string"
    || !/^checkpoint_[a-f0-9]{32}$/u.test(value.checkpointId)
    || typeof value.objectId !== "string"
    || !/^obj_[a-f0-9]{32}$/u.test(value.objectId)
    || typeof value.operationId !== "string"
    || !/^operation_[a-f0-9]{32}(?::[a-z][a-z0-9-]{0,63})?$/u
      .test(value.operationId)
    || typeof value.scopeId !== "string"
    || !/^scope_[a-f0-9]{32}$/u.test(value.scopeId)
    || typeof value.stateHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.stateHash)
    || typeof value.inventoryHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.inventoryHash)
    || typeof value.checkpointHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(value.checkpointHash)
    || typeof value.createdAt !== "string"
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u
      .test(value.createdAt)
    || !Array.isArray(value.changedPaths)
    || !Array.isArray(value.roots)
  ) {
    throw new TypeError("Workspace checkpoint is invalid");
  }
  const changedPaths = normalizeChangedPaths(value.changedPaths);
  const objectId = value.objectId;
  const roots = value.roots.map((entry, index) => {
    const root = record(entry);
    const rootKeys = [
      "authorityHash",
      "inspection",
      "objectParent",
      "path",
      "projectRelative",
      "receiptHash",
      "semanticPath",
    ];
    if (
      Object.keys(root).sort().join("\0")
        !== rootKeys.sort().join("\0")
      || typeof root.semanticPath !== "string"
      || typeof root.objectParent !== "string"
      || path.resolve(root.objectParent) !== root.objectParent
      || typeof root.path !== "string"
      || root.path !== path.join(root.objectParent, objectId)
      || typeof root.projectRelative !== "string"
      || typeof root.authorityHash !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(root.authorityHash)
      || typeof root.receiptHash !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(root.receiptHash)
      || !root.inspection
      || typeof root.inspection !== "object"
      || Array.isArray(root.inspection)
      || index === 0 && root.semanticPath !== "."
    ) {
      throw new TypeError("Workspace checkpoint root is invalid");
    }
    return structuredClone(root) as unknown as WorkflowWorkspaceCheckpointRoot;
  });
  if (
    roots.length < 1
    || roots.length > 64
    || new Set(roots.map(root => root.semanticPath)).size !== roots.length
  ) {
    throw new TypeError("Workspace checkpoint roots are invalid");
  }
  const body = {
    format: value.format,
    checkpointId: value.checkpointId,
    operationId: value.operationId,
    scopeId: value.scopeId,
    objectId: value.objectId,
    stateHash: value.stateHash,
    inventoryHash: value.inventoryHash,
    changedPaths,
    roots,
    createdAt: value.createdAt,
  };
  if (stableHash(body) !== value.checkpointHash) {
    throw new TypeError("Workspace checkpoint hash is invalid");
  }
  return structuredClone({
    ...body,
    checkpointHash: value.checkpointHash,
  }) as WorkflowWorkspaceCheckpoint;
}

function normalizeChangedPaths(input: unknown): string[] {
  if (
    !Array.isArray(input)
    || input.length > 10_000
    || input.some(value =>
      typeof value !== "string"
      || value.length < 1
      || value.length > 4_096
      || value.startsWith("/")
      || value.includes("\0")
      || value.split("/").some(part => part === "" || part === "." || part === ".."))
  ) {
    throw new TypeError("Workspace checkpoint changed paths are invalid");
  }
  return [...new Set(input)].sort((left, right) =>
    Buffer.from(left).compare(Buffer.from(right)));
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Workspace checkpoint must be an object");
  }
  return input as Record<string, unknown>;
}
