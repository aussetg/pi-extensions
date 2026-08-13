import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stableHash } from "../utils/hashes.js";
import { WORKFLOW_STORAGE_POLICY } from "./storage-policy.js";
import type {
  WorkflowWorkspaceCheckpointInspector,
  WorkflowWorkspaceCheckpointRoot,
} from "./workspace-graph.js";

const LIMITS = WORKFLOW_STORAGE_POLICY.inventory;

interface WorkspaceInventoryEntry {
  path: string;
  kind: "directory" | "file" | "symlink";
  mode: number;
  bytes?: number;
  contentHash?: string;
  target?: string;
  links?: number;
}

interface InventoryBudget {
  entries: number;
  pathBytes: number;
  logicalBytes: number;
  startedAt: number;
  inodes: Map<string, number>;
}

/**
 * Runtime-owned immutable checkpoint inspection.
 *
 * It reads immutable Q and a graph-authorized root set. Normal checkpoint
 * roots are immutable; replacement verification also inventories a staged
 * mutable derivative before and after activation.
 */
export function createWorkflowWorkspaceCheckpointInspector(input: {
  sourceRoots: WorkflowWorkspaceCheckpointRoot[];
}): WorkflowWorkspaceCheckpointInspector {
  const sources = new Map(
    input.sourceRoots.map(root => [root.semanticPath, root]),
  );
  if (
    input.sourceRoots.length < 1
    || input.sourceRoots[0]?.semanticPath !== "."
    || sources.size !== input.sourceRoots.length
    || input.sourceRoots.some(root => !root.inspection.readOnly)
  ) {
    throw new TypeError("Workspace checkpoint inspector requires immutable Q");
  }
  return async snapshot => {
    const entries: WorkspaceInventoryEntry[] = [];
    const changedPaths: string[] = [];
    const budget: InventoryBudget = {
      entries: 0,
      pathBytes: 0,
      logicalBytes: 0,
      startedAt: Date.now(),
      inodes: new Map(),
    };
    for (const checkpoint of snapshot.roots) {
      assertInspectionBudget(snapshot.signal, budget);
      const source = sources.get(checkpoint.semanticPath);
      if (
        !source
        || source.projectRelative !== checkpoint.projectRelative
      ) {
        throw new Error(
          `Workspace checkpoint root ${checkpoint.semanticPath} changed source authority`,
        );
      }
      const before = await inventoryRoot(source, snapshot.signal, budget);
      const after = await inventoryRoot(checkpoint, snapshot.signal, budget);
      const beforeByPath = new Map(before.map(entry => [entry.path, entry]));
      const afterByPath = new Map(after.map(entry => [entry.path, entry]));
      for (const entry of after) {
        entries.push(entry);
      }
      for (const semanticPath of new Set([
        ...beforeByPath.keys(),
        ...afterByPath.keys(),
      ])) {
        if (
          stableHash(beforeByPath.get(semanticPath) ?? null)
            !== stableHash(afterByPath.get(semanticPath) ?? null)
        ) {
          changedPaths.push(semanticPath);
          if (changedPaths.length > LIMITS.maximumChangedPaths) {
            throw new Error(
              "Workspace checkpoint changed paths exceed their bound",
            );
          }
        }
      }
    }
    entries.sort((left, right) =>
      Buffer.from(left.path).compare(Buffer.from(right.path))
    );
    changedPaths.sort((left, right) =>
      Buffer.from(left).compare(Buffer.from(right))
    );
    const inventoryHash = stableHash({
      format: "pi-workflow-workspace-inventory",
      entries,
    });
    return {
      stateHash: stableHash({
        format: "pi-workflow-workspace-state",
        entries,
      }),
      inventoryHash,
      changedPaths,
    };
  };
}

/** Inventory a graph-authorized root set and compare it with immutable Q. */
export async function inspectWorkflowWorkspaceRoots(input: {
  sourceRoots: WorkflowWorkspaceCheckpointRoot[];
  roots: WorkflowWorkspaceCheckpointRoot[];
  operationId: string;
  scopeId: string;
  objectId: string;
  signal: AbortSignal;
}) {
  return await createWorkflowWorkspaceCheckpointInspector({
    sourceRoots: input.sourceRoots,
  })({
    operationId: input.operationId,
    scopeId: input.scopeId,
    objectId: input.objectId,
    roots: input.roots,
    signal: input.signal,
  });
}

/** Focused test surface for deterministic, proposal-independent inspection. */
export async function inspectWorkflowWorkspaceCheckpoint(input: {
  sourceRoots: WorkflowWorkspaceCheckpointRoot[];
  checkpointRoots: WorkflowWorkspaceCheckpointRoot[];
  operationId: string;
  scopeId: string;
  objectId: string;
  signal: AbortSignal;
}) {
  if (input.checkpointRoots.some(root => !root.inspection.readOnly)) {
    throw new Error("Workspace checkpoint inspection requires immutable roots");
  }
  return await inspectWorkflowWorkspaceRoots({
    sourceRoots: input.sourceRoots,
    roots: input.checkpointRoots,
    operationId: input.operationId,
    scopeId: input.scopeId,
    objectId: input.objectId,
    signal: input.signal,
  });
}

async function inventoryRoot(
  root: WorkflowWorkspaceCheckpointRoot,
  signal: AbortSignal,
  budget: InventoryBudget,
): Promise<WorkspaceInventoryEntry[]> {
  const prefix = root.semanticPath === "." ? "" : root.semanticPath;
  const projectRoot = root.projectRelative === "."
    ? root.path
    : path.join(root.path, ...root.projectRelative.split("/"));
  const entries: WorkspaceInventoryEntry[] = [];
  const visit = async (
    directory: string,
    relative: string,
    depth: number,
  ): Promise<void> => {
    assertInspectionBudget(signal, budget);
    if (depth > LIMITS.maximumDepth) {
      throw new Error("Workspace checkpoint tree exceeds its depth bound");
    }
    const stream = await fs.promises.opendir(directory);
    try {
      for await (const child of stream) {
      assertInspectionBudget(signal, budget);
      const childRelative = relative
        ? `${relative}/${child.name}`
        : child.name;
      const semanticPath = prefix
        ? `${prefix}/${childRelative}`
        : childRelative;
      const semanticBytes = Buffer.byteLength(semanticPath);
      budget.pathBytes += semanticBytes;
      budget.entries++;
      if (
        semanticBytes > LIMITS.maximumPathBytes
        || budget.entries > LIMITS.maximumEntries
        || budget.pathBytes > LIMITS.maximumAggregatePathBytes
      ) {
        throw new Error("Workspace checkpoint inventory exceeds its bounds");
      }
      const target = path.join(directory, child.name);
      const status = await fs.promises.lstat(target);
      const mode = status.mode & 0o7777;
      if (status.isDirectory() && !status.isSymbolicLink()) {
        entries.push({ path: semanticPath, kind: "directory", mode });
        await visit(target, childRelative, depth + 1);
        continue;
      }
      if (status.isFile() && !status.isSymbolicLink()) {
        if (
          status.size > LIMITS.maximumFileLogicalBytes
          || status.nlink > LIMITS.maximumHardlinksPerInode
        ) {
          throw new Error(
            `Workspace checkpoint file exceeds its bound at ${semanticPath}`,
          );
        }
        budget.logicalBytes += status.size;
        if (budget.logicalBytes > LIMITS.maximumAggregateLogicalBytes) {
          throw new Error(
            "Workspace checkpoint logical bytes exceed their bound",
          );
        }
        const inode = `${status.dev}:${status.ino}`;
        const links = (budget.inodes.get(inode) ?? 0) + 1;
        budget.inodes.set(inode, links);
        if (links > LIMITS.maximumHardlinksPerInode) {
          throw new Error(
            `Workspace checkpoint hardlinks exceed their bound at ${semanticPath}`,
          );
        }
        entries.push({
          path: semanticPath,
          kind: "file",
          mode,
          bytes: status.size,
          ...(status.nlink > 1 ? { links: status.nlink } : {}),
          contentHash: await hashFile(target, signal),
        });
        continue;
      }
      if (status.isSymbolicLink()) {
        const link = await fs.promises.readlink(target);
        if (Buffer.byteLength(link) > LIMITS.maximumSymlinkBytes) {
          throw new Error(
            `Workspace checkpoint symlink exceeds its bound at ${semanticPath}`,
          );
        }
        entries.push({
          path: semanticPath,
          kind: "symlink",
          mode,
          target: link,
        });
        continue;
      }
      throw new Error(
        `Workspace checkpoint contains unsupported state at ${semanticPath}`,
      );
    }
    } finally {
      await stream.close().catch(() => undefined);
    }
  };
  await visit(projectRoot, "", 0);
  return entries;
}

async function hashFile(
  target: string,
  signal: AbortSignal,
): Promise<string> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  const hash = crypto.createHash("sha256");
  try {
    const status = await handle.stat();
    if (status.size > LIMITS.maximumFileLogicalBytes) {
      throw new Error("Workspace checkpoint file exceeds its logical bound");
    }
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let total = 0;
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > LIMITS.maximumFileLogicalBytes) {
        throw new Error("Workspace checkpoint file grew past its bound");
      }
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return `sha256:${hash.digest("hex")}`;
}

function assertInspectionBudget(
  signal: AbortSignal,
  budget: InventoryBudget,
): void {
  signal.throwIfAborted();
  if (
    Date.now() - budget.startedAt
      > LIMITS.maximumInspectionMilliseconds
  ) {
    throw new Error("Workspace checkpoint inspection exceeded its deadline");
  }
}
