import fs from "node:fs";
import path from "node:path";
import {
  BtrfsNativeHelper,
  BtrfsNativeHelperError,
  WORKFLOW_BTRFS_STORE_NAME,
  ZERO_BTRFS_UUID,
  type BtrfsBootstrapSourceIdentity,
  type BtrfsSubvolumeInspection,
} from "./btrfs-native.js";

const NOT_SUBVOLUME_ERRNOS = new Set([22, 25]);
export const WORKFLOW_BTRFS_ANCESTOR_STORE_NAME =
  WORKFLOW_BTRFS_STORE_NAME;

export interface WorkflowBtrfsAncestor {
  projectRoot: string;
  projectCwd: string;
  root: string;
  mountRoot: string;
  storeRoot: string;
  projectRelative: string;
  cwdRelative: string;
  identity: BtrfsBootstrapSourceIdentity;
  projectIdentity: BtrfsBootstrapSourceIdentity;
  inspection: BtrfsSubvolumeInspection;
}

/**
 * Finds the nearest Btrfs snapshot boundary without inspecting project
 * contents. Work is bounded by absolute path depth.
 */
export async function inspectWorkflowBtrfsAncestor(input: {
  projectRoot: string;
  projectCwd: string;
  helper?: BtrfsNativeHelper;
  signal?: AbortSignal;
}): Promise<WorkflowBtrfsAncestor> {
  input.signal?.throwIfAborted();
  const helper = input.helper ?? new BtrfsNativeHelper();
  const [projectRoot, projectCwd] = await Promise.all([
    exactDirectory(input.projectRoot, "project root"),
    exactDirectory(input.projectCwd, "project cwd"),
  ]);
  const cwdRelative = relativeDirectory(projectRoot, projectCwd, "project cwd");
  const [projectIdentity, cwdIdentity] = await Promise.all([
    helper.inspectPathIdentity(projectRoot, input.signal),
    helper.inspectPathIdentity(projectCwd, input.signal),
  ]);
  if (!sameTree(projectIdentity, cwdIdentity)) {
    throw new BtrfsNativeHelperError(
      "ancestor",
      "Project cwd crosses a mount or nested-subvolume boundary",
    );
  }

  let current = projectRoot;
  for (;;) {
    input.signal?.throwIfAborted();
    const identity = current === projectRoot
      ? projectIdentity
      : await helper.inspectPathIdentity(current, input.signal);
    if (!sameTree(projectIdentity, identity)) {
      throw new BtrfsNativeHelperError(
        "ancestor",
        "Project path crossed its containing Btrfs boundary",
      );
    }
    try {
      const inspection = await helper.inspect(current, input.signal);
      if (
        inspection.subvolumeId !== identity.subvolumeId
        || inspection.receivedUuid !== ZERO_BTRFS_UUID
        || inspection.readOnly
      ) {
        throw new BtrfsNativeHelperError(
          "ancestor",
          "Closest Btrfs ancestor is not an admitted writable source",
        );
      }
      return {
        projectRoot,
        projectCwd,
        root: current,
        ...await inspectMountStorageRoot(
          projectRoot,
          input.signal,
        ),
        projectRelative: relativeDirectory(
          current,
          projectRoot,
          "project root",
        ),
        cwdRelative,
        identity,
        projectIdentity,
        inspection,
      };
    } catch (error) {
      if (
        !(error instanceof BtrfsNativeHelperError)
        || error.operation !== "inspect"
        || error.errno === undefined
        || !NOT_SUBVOLUME_ERRNOS.has(error.errno)
      ) {
        throw error;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new BtrfsNativeHelperError(
        "ancestor",
        "Project is not contained by a directly snapshotable Btrfs subvolume",
      );
    }
    const parentIdentity = await helper.inspectPathIdentity(
      parent,
      input.signal,
    );
    if (!sameTree(projectIdentity, parentIdentity)) {
      throw new BtrfsNativeHelperError(
        "ancestor",
        "Project mount root is not a directly snapshotable Btrfs subvolume",
      );
    }
    current = parent;
  }
}

async function inspectMountStorageRoot(
  projectRoot: string,
  signal?: AbortSignal,
): Promise<{ mountRoot: string; storeRoot: string }> {
  signal?.throwIfAborted();
  const mountInfo = await fs.promises.readFile(
    "/proc/self/mountinfo",
    "utf8",
  );
  signal?.throwIfAborted();
  const candidates = mountInfo
    .split("\n")
    .filter(Boolean)
    .map(line => line.split(" - ", 1)[0]!.split(" ")[4])
    .filter((value): value is string => value !== undefined)
    .map(decodeMountInfoPath)
    .filter(candidate => contained(candidate, projectRoot))
    .sort((left, right) => right.length - left.length);
  const mountRoot = candidates[0];
  if (!mountRoot || !contained(mountRoot, projectRoot)) {
    throw new BtrfsNativeHelperError(
      "ancestor",
      "Project mount root is unavailable",
    );
  }
  const storeRoot = path.join(
    mountRoot,
    WORKFLOW_BTRFS_ANCESTOR_STORE_NAME,
  );
  if (contained(storeRoot, projectRoot)) {
    throw new BtrfsNativeHelperError(
      "ancestor",
      "Project root is inside the reserved Btrfs workflow store",
    );
  }
  return { mountRoot, storeRoot };
}

function sameTree(
  left: BtrfsBootstrapSourceIdentity,
  right: BtrfsBootstrapSourceIdentity,
): boolean {
  return left.deviceMajor === right.deviceMajor
    && left.deviceMinor === right.deviceMinor
    && left.mountId === right.mountId
    && left.subvolumeId === right.subvolumeId;
}

function contained(root: string, child: string): boolean {
  const relative = path.relative(root, child);
  return relative === ""
    || (
      relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative)
    );
}

function decodeMountInfoPath(value: string): string {
  return value.replace(
    /\\(?:040|011|012|134)/gu,
    encoded => {
      switch (encoded) {
        case "\\040": return " ";
        case "\\011": return "\t";
        case "\\012": return "\n";
        case "\\134": return "\\";
        default: throw new TypeError("Invalid mountinfo path escape");
      }
    },
  );
}

async function exactDirectory(input: string, label: string): Promise<string> {
  const resolved = path.resolve(input);
  const [status, real] = await Promise.all([
    fs.promises.lstat(resolved),
    fs.promises.realpath(resolved),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== resolved
  ) {
    throw new TypeError(`Workflow Btrfs ${label} is unsafe`);
  }
  return resolved;
}

function relativeDirectory(
  root: string,
  child: string,
  label: string,
): string {
  const relative = path.relative(root, child);
  if (
    relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new TypeError(`Workflow Btrfs ${label} escapes its root`);
  }
  return relative
    ? relative.split(path.sep).join("/")
    : ".";
}
