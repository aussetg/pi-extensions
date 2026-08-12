import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import type {
  BtrfsSubvolumeInspection,
} from "./btrfs-native.js";
import { assertExactWorkflowRunId } from "../runtime/privileged-launch-contract.js";

const MAX_OUTPUT = 64 * 1024;

export interface WorkflowProjectPrefixView {
  root: string;
  cwd: string;
  close(): Promise<void>;
}

export interface WorkflowAuxiliaryViewSource {
  semanticPath: string;
  objectParent: string;
  objectId: string;
  projectRelative: string;
  inspection: BtrfsSubvolumeInspection;
}

/**
 * Mounts one project subtree for semantic UID-1000 services.
 * The physical ancestor remains available only to the root coordinator.
 */
export async function createWorkflowProjectPrefixView(input: {
  runId: string;
  objectParent: string;
  objectId: string;
  projectRelative: string;
  cwdRelative: string;
  inspection: BtrfsSubvolumeInspection;
  auxiliaryRoots?: WorkflowAuxiliaryViewSource[];
  helperPath: string;
  viewSuffix?: string;
  parentPath?: string;
  access?: "read-only" | "read-write";
  signal?: AbortSignal;
}): Promise<WorkflowProjectPrefixView> {
  assertExactWorkflowRunId(input.runId);
  const token = input.runId.slice("flow_".length);
  const suffix = input.viewSuffix
    ? exactSuffix(input.viewSuffix)
    : "source";
  const parent = input.parentPath
    ? exactAbsolute(input.parentPath, "project view parent")
    : path.join(
        "/run/user/1000",
        `pi-workflow-${suffix}-${token}`,
      );
  const role = input.access === "read-write"
    ? "workspace"
    : input.inspection.readOnly
      ? "inventory"
      : "workspace-read-only";
  const root = path.join(parent, role);
  await fs.promises.mkdir(parent, { mode: 0o711 });
  await fs.promises.chmod(parent, 0o711);
  await fs.promises.mkdir(root, { mode: 0o700 });
  await fs.promises.chmod(root, 0o700);
  const response = await runNative(input.helperPath, [
    "create-prefix",
    role,
    exactAbsolute(input.objectParent, "source object parent"),
    input.objectId,
    parent,
    exactRelative(input.projectRelative, "project prefix"),
    input.inspection.filesystemUuid,
    input.inspection.metadataUuid,
    input.inspection.subvolumeUuid,
    input.inspection.parentUuid,
    input.inspection.receivedUuid,
    input.inspection.subvolumeId,
  ], input.signal);
  if (
    response.ok !== true
    || response.operation !== "create-prefix"
    || response.role !== role
    || response.readOnly !== (role !== "workspace")
    || response.viewUid !== "1000"
    || response.viewGid !== "1000"
    || typeof response.viewMountId !== "string"
  ) {
    throw new Error("Project source view changed exact authority");
  }
  try {
    for (const auxiliary of input.auxiliaryRoots ?? []) {
      await graftWorkflowProjectView({
        helperPath: input.helperPath,
        role,
        targetRoot: root,
        targetMountId: response.viewMountId,
        source: auxiliary,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    }
  } catch (error) {
    await detachProjectView(
      input.helperPath,
      role,
      parent,
      response.viewMountId as string,
    ).catch(() => undefined);
    throw error;
  }
  const cwdRelative = exactRelative(input.cwdRelative, "cwd prefix");
  const cwd = cwdRelative === "."
    ? root
    : path.join(root, ...cwdRelative.split("/"));
  await exactDirectory(cwd, "project source cwd");
  const close = async () => {
    await detachProjectView(
      input.helperPath,
      role,
      parent,
      response.viewMountId as string,
    );
    await fs.promises.rmdir(root);
    await fs.promises.rmdir(parent);
  };
  return {
    root,
    cwd,
    close,
  };
}

export async function graftWorkflowProjectView(input: {
  helperPath: string;
  role:
    | "workspace"
    | "workspace-read-only"
    | "inventory"
    | "proposal"
    | "candidate";
  targetRoot: string;
  targetMountId: unknown;
  source: WorkflowAuxiliaryViewSource;
  inspect?: boolean;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  const operation = input.inspect ? "inspect-graft" : "graft-prefix";
  const source = input.source;
  const response = await runNative(input.helperPath, [
    operation,
    input.role,
    exactAbsolute(source.objectParent, "auxiliary object parent"),
    source.objectId,
    exactRelative(source.projectRelative, "auxiliary project prefix"),
    exactAbsolute(input.targetRoot, "auxiliary target root"),
    exactRelative(source.semanticPath, "auxiliary semantic path"),
    decimal(input.targetMountId, "target mount id"),
    source.inspection.filesystemUuid,
    source.inspection.metadataUuid,
    source.inspection.subvolumeUuid,
    source.inspection.parentUuid,
    source.inspection.receivedUuid,
    source.inspection.subvolumeId,
  ], input.signal);
  if (
    response.ok !== true
    || response.operation !== operation
    || response.role !== input.role
    || response.productionAdmission !== false
    || typeof response.viewMountId !== "string"
    || typeof response.sourceMountId !== "string"
  ) {
    throw new Error(
      `Auxiliary ${input.role} view changed exact authority`,
    );
  }
  return response;
}

async function detachProjectView(
  helperPath: string,
  role: "inventory" | "workspace" | "workspace-read-only",
  parent: string,
  mountId: string,
): Promise<void> {
  const detached = await runNative(helperPath, [
    "detach",
    role,
    parent,
    mountId,
  ]);
  if (
    detached.ok !== true
    || detached.operation !== "detach"
    || detached.role !== role
    || detached.mountId !== mountId
  ) {
    throw new Error("Project source view detach changed authority");
  }
}

function runNative(
  executable: string,
  argv: string[],
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const child = spawn(executable, argv, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    ...(signal ? { signal } : {}),
  });
  let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  child.stdout.on("data", chunk => {
    stdout = append(stdout, Buffer.from(chunk));
  });
  child.stderr.on("data", chunk => {
    stderr = append(stderr, Buffer.from(chunk));
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      try {
        const lines = stdout.toString("utf8").trim().split("\n");
        if (lines.length !== 1 || !lines[0]) {
          throw new Error("Project source view helper emitted invalid output");
        }
        const value = JSON.parse(lines[0]) as Record<string, unknown>;
        if (code !== 0) {
          throw new Error(
            stderr.toString("utf8").trim()
            || `Project source view helper rejected operation: ${
              JSON.stringify(value)
            }`,
          );
        }
        resolve(value);
      } catch (error) {
        reject(error);
      }
    });
  });
}

function append(
  left: Buffer<ArrayBufferLike>,
  right: Buffer<ArrayBufferLike>,
): Buffer<ArrayBufferLike> {
  if (left.length + right.length > MAX_OUTPUT) {
    throw new Error("Project source view helper output exceeded its bound");
  }
  return Buffer.concat([left, right]);
}

function exactAbsolute(value: string, label: string): string {
  if (!path.isAbsolute(value) || path.resolve(value) !== value) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function exactRelative(value: string, label: string): string {
  if (
    value !== "."
    && (
      !value
      || value.startsWith("/")
      || value.includes("\\")
      || value.includes("//")
      || value.split("/").some(component =>
        component === "." || component === "..")
    )
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function decimal(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !/^[1-9][0-9]*$/u.test(value)
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function exactSuffix(value: string): string {
  if (!/^[a-z][a-z0-9-]{0,63}$/u.test(value)) {
    throw new TypeError("Invalid project view suffix");
  }
  return value;
}

async function exactDirectory(target: string, label: string): Promise<void> {
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== target
  ) {
    throw new Error(`Unsafe ${label}`);
  }
}
