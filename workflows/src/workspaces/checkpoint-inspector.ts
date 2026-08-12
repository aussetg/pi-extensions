import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stableHash } from "../utils/hashes.js";
import type {
  WorkflowWorkspaceCheckpointInspector,
  WorkflowWorkspaceCheckpointRoot,
} from "./workspace-graph.js";

const MAX_ENTRIES = 100_000;
const MAX_PATH_BYTES = 16 * 1024 * 1024;

interface WorkspaceInventoryEntry {
  path: string;
  kind: "directory" | "file" | "symlink";
  mode: number;
  bytes?: number;
  contentHash?: string;
  target?: string;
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
    for (const checkpoint of snapshot.roots) {
      snapshot.signal.throwIfAborted();
      const source = sources.get(checkpoint.semanticPath);
      if (
        !source
        || source.projectRelative !== checkpoint.projectRelative
      ) {
        throw new Error(
          `Workspace checkpoint root ${checkpoint.semanticPath} changed source authority`,
        );
      }
      const before = await inventoryRoot(source, snapshot.signal);
      const after = await inventoryRoot(checkpoint, snapshot.signal);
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
): Promise<WorkspaceInventoryEntry[]> {
  const prefix = root.semanticPath === "." ? "" : root.semanticPath;
  const projectRoot = root.projectRelative === "."
    ? root.path
    : path.join(root.path, ...root.projectRelative.split("/"));
  const entries: WorkspaceInventoryEntry[] = [];
  let pathBytes = 0;
  const visit = async (directory: string, relative: string): Promise<void> => {
    signal.throwIfAborted();
    const children = (await fs.promises.readdir(directory, {
      withFileTypes: true,
    })).sort((left, right) =>
      Buffer.from(left.name).compare(Buffer.from(right.name))
    );
    for (const child of children) {
      signal.throwIfAborted();
      const childRelative = relative
        ? `${relative}/${child.name}`
        : child.name;
      const semanticPath = prefix
        ? `${prefix}/${childRelative}`
        : childRelative;
      pathBytes += Buffer.byteLength(semanticPath);
      if (entries.length >= MAX_ENTRIES || pathBytes > MAX_PATH_BYTES) {
        throw new Error("Workspace checkpoint inventory exceeds its bounds");
      }
      const target = path.join(directory, child.name);
      const status = await fs.promises.lstat(target);
      const mode = status.mode & 0o7777;
      if (status.isDirectory() && !status.isSymbolicLink()) {
        entries.push({ path: semanticPath, kind: "directory", mode });
        await visit(target, childRelative);
        continue;
      }
      if (status.isFile() && !status.isSymbolicLink()) {
        entries.push({
          path: semanticPath,
          kind: "file",
          mode,
          bytes: status.size,
          contentHash: await hashFile(target, signal),
        });
        continue;
      }
      if (status.isSymbolicLink()) {
        entries.push({
          path: semanticPath,
          kind: "symlink",
          mode,
          target: await fs.promises.readlink(target),
        });
        continue;
      }
      throw new Error(
        `Workspace checkpoint contains unsupported state at ${semanticPath}`,
      );
    }
  };
  await visit(projectRoot, "");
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
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return `sha256:${hash.digest("hex")}`;
}
