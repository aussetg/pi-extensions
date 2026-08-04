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

/**
 * Mounts one immutable project subtree for semantic UID-1000 services.
 * The physical ancestor remains available only to the root coordinator.
 */
export async function createWorkflowProjectPrefixView(input: {
  runId: string;
  objectParent: string;
  objectId: string;
  projectRelative: string;
  cwdRelative: string;
  inspection: BtrfsSubvolumeInspection;
  helperPath: string;
  signal?: AbortSignal;
}): Promise<WorkflowProjectPrefixView> {
  assertExactWorkflowRunId(input.runId);
  const token = input.runId.slice("flow_".length);
  const parent = path.join("/run", `pi-workflow-source-${token}`);
  const root = path.join(parent, "inventory");
  await fs.promises.mkdir(parent, { mode: 0o711 });
  await fs.promises.chmod(parent, 0o711);
  await fs.promises.mkdir(root, { mode: 0o700 });
  await fs.promises.chmod(root, 0o700);
  const response = await runNative(input.helperPath, [
    "create-prefix",
    "inventory",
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
    || response.role !== "inventory"
    || response.readOnly !== true
    || response.viewUid !== "1000"
    || response.viewGid !== "1000"
    || typeof response.viewMountId !== "string"
  ) {
    throw new Error("Project source view changed exact authority");
  }
  const cwdRelative = exactRelative(input.cwdRelative, "cwd prefix");
  const cwd = cwdRelative === "."
    ? root
    : path.join(root, ...cwdRelative.split("/"));
  await exactDirectory(cwd, "project source cwd");
  const close = async () => {
    const detached = await runNative(input.helperPath, [
      "detach",
      "inventory",
      parent,
      response.viewMountId as string,
    ]);
    if (
      detached.ok !== true
      || detached.operation !== "detach"
      || detached.role !== "inventory"
      || detached.mountId !== response.viewMountId
    ) {
      throw new Error("Project source view detach changed authority");
    }
    await fs.promises.rmdir(root);
    await fs.promises.rmdir(parent);
  };
  return {
    root,
    cwd,
    close,
  };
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
            || `Project source view helper exited ${code}`,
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
