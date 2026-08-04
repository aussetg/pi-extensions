import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stableHash } from "../utils/hashes.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const VERSION = /^[a-f0-9]{32}$/u;
const MAXIMUM_RELEASE_FILES = 2_048;
const MAXIMUM_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAXIMUM_DEPENDENCY_PACKAGES = 512;
const MAXIMUM_DEPENDENCY_FILES = 32_768;

export interface WorkflowReleaseFile {
  path: string;
  sha256: string;
  mode: number;
  bytes: number;
}

export interface WorkflowReleaseManifest {
  format: "pi-workflow-release";
  formatVersion: 1;
  productionAdmission: false;
  sourceHash: string;
  runtimeVersion: string;
  dependencies: WorkflowReleaseDependencies;
  files: WorkflowReleaseFile[];
  releaseHash: string;
}

export interface WorkflowReleaseDependencies {
  format: "pi-workflow-release-dependencies";
  packages: string[];
  fileCount: number;
  bytes: number;
  treeHash: string;
}

export interface VerifiedWorkflowRelease {
  root: string;
  manifestPath: string;
  manifest: WorkflowReleaseManifest;
}

export async function verifyWorkflowRelease(
  releaseRootInput: string,
  expectedReleaseHash?: string,
  options: { requireRootOwnership?: boolean } = {},
): Promise<VerifiedWorkflowRelease> {
  const releaseRoot = path.resolve(releaseRootInput);
  const manifestPath = path.join(releaseRoot, "release.json");
  const root = await fs.promises.lstat(releaseRoot);
  if (!root.isDirectory() || root.isSymbolicLink()) {
    throw new Error("Workflow release root is not a real directory");
  }
  if (options.requireRootOwnership) {
    await assertRootControlledPath(releaseRoot, true);
  }
  const manifestStatus = await fs.promises.lstat(manifestPath);
  if (
    !manifestStatus.isFile()
    || manifestStatus.isSymbolicLink()
    || manifestStatus.size < 2
    || manifestStatus.size > MAXIMUM_MANIFEST_BYTES
  ) {
    throw new Error("Workflow release manifest is not a bounded regular file");
  }
  if (
    options.requireRootOwnership
    && (
      manifestStatus.uid !== 0
      || manifestStatus.gid !== 0
      || (manifestStatus.mode & 0o022) !== 0
      || manifestStatus.nlink !== 1
    )
  ) {
    throw new Error("Workflow release manifest is not root controlled");
  }
  const source = await fs.promises.readFile(manifestPath, "utf8");
  const manifest = normalizeWorkflowReleaseManifest(JSON.parse(source));
  if (
    expectedReleaseHash !== undefined
    && manifest.releaseHash !== expectedReleaseHash
  ) {
    throw new Error("Workflow release differs from its installed binding");
  }
  const expectedPaths = new Set<string>(["release.json"]);
  for (const entry of manifest.files) {
    expectedPaths.add(entry.path);
    const target = path.join(releaseRoot, entry.path);
    assertInside(releaseRoot, target);
    const status = await fs.promises.lstat(target);
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || (status.mode & 0o777) !== entry.mode
      || status.size !== entry.bytes
    ) {
      throw new Error(`Workflow release file changed metadata: ${entry.path}`);
    }
    if (
      options.requireRootOwnership
      && (
        status.uid !== 0
        || status.gid !== 0
        || (status.mode & 0o022) !== 0
      )
    ) {
      throw new Error(`Workflow release file is not root controlled: ${entry.path}`);
    }
    if (await sha256File(target) !== entry.sha256) {
      throw new Error(`Workflow release file changed content: ${entry.path}`);
    }
  }
  const actualPaths = new Set(await releaseFilePaths(releaseRoot, true));
  if (
    actualPaths.size !== expectedPaths.size
    || [...actualPaths].some(value => !expectedPaths.has(value))
  ) {
    throw new Error("Workflow release contains unmanifested files");
  }
  if (options.requireRootOwnership) {
    await verifyWorkflowReleaseDependencies(
      releaseRoot,
      manifest.dependencies,
    );
  }
  return Object.freeze({
    root: releaseRoot,
    manifestPath,
    manifest,
  });
}

export function normalizeWorkflowReleaseManifest(
  input: unknown,
): WorkflowReleaseManifest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Workflow release manifest is invalid");
  }
  const value = input as Record<string, unknown>;
  const keys = [
    "files",
    "dependencies",
    "format",
    "formatVersion",
    "productionAdmission",
    "releaseHash",
    "runtimeVersion",
    "sourceHash",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-release"
    || value.formatVersion !== 1
    || value.productionAdmission !== false
    || !value.dependencies
    || typeof value.sourceHash !== "string"
    || !HASH.test(value.sourceHash)
    || typeof value.runtimeVersion !== "string"
    || !VERSION.test(value.runtimeVersion)
    || typeof value.releaseHash !== "string"
    || !HASH.test(value.releaseHash)
    || !Array.isArray(value.files)
    || value.files.length < 1
    || value.files.length > MAXIMUM_RELEASE_FILES
  ) {
    throw new TypeError("Workflow release manifest changed authority");
  }
  const files = value.files.map(normalizeReleaseFile);
  const dependencies = normalizeReleaseDependencies(value.dependencies);
  for (let index = 0; index < files.length; index++) {
    if (
      index > 0
      && files[index - 1]!.path.localeCompare(files[index]!.path) >= 0
    ) {
      throw new TypeError("Workflow release files are not uniquely sorted");
    }
  }
  const body = {
    format: "pi-workflow-release" as const,
    formatVersion: 1 as const,
    productionAdmission: false as const,
    sourceHash: value.sourceHash,
    runtimeVersion: value.runtimeVersion,
    dependencies,
    files,
  };
  if (stableHash(body) !== value.releaseHash) {
    throw new TypeError("Workflow release hash is invalid");
  }
  return structuredClone({
    ...body,
    releaseHash: value.releaseHash,
  });
}

async function assertRootControlledPath(
  target: string,
  includeTarget: boolean,
): Promise<void> {
  const parsed = path.parse(target);
  const relative = path.relative(parsed.root, target);
  const components = relative ? relative.split(path.sep) : [];
  let current = parsed.root;
  const limit = includeTarget ? components.length : components.length - 1;
  for (let index = 0; index < limit; index++) {
    current = path.join(current, components[index]!);
    const status = await fs.promises.lstat(current);
    if (
      !status.isDirectory()
      || status.isSymbolicLink()
      || status.uid !== 0
      || status.gid !== 0
      || (status.mode & 0o022) !== 0
    ) {
      throw new Error(`Workflow release path is not root controlled: ${current}`);
    }
  }
}

function normalizeReleaseFile(input: unknown): WorkflowReleaseFile {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Workflow release file entry is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",") !== "bytes,mode,path,sha256"
    || typeof value.path !== "string"
    || !safeRelative(value.path)
    || typeof value.sha256 !== "string"
    || !HASH.test(value.sha256)
    || !Number.isSafeInteger(value.mode)
    || (value.mode as number) < 0o400
    || (value.mode as number) > 0o755
    || ((value.mode as number) & 0o022) !== 0
    || !Number.isSafeInteger(value.bytes)
    || (value.bytes as number) < 0
    || (value.bytes as number) > 1024 * 1024 * 1024
  ) {
    throw new TypeError("Workflow release file entry changed authority");
  }
  return {
    path: value.path,
    sha256: value.sha256,
    mode: value.mode as number,
    bytes: value.bytes as number,
  };
}

function normalizeReleaseDependencies(
  input: unknown,
): WorkflowReleaseDependencies {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Workflow release dependency manifest is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",")
      !== "bytes,fileCount,format,packages,treeHash"
    || value.format !== "pi-workflow-release-dependencies"
    || !Array.isArray(value.packages)
    || value.packages.length < 1
    || value.packages.length > MAXIMUM_DEPENDENCY_PACKAGES
    || !Number.isSafeInteger(value.fileCount)
    || (value.fileCount as number) < 1
    || (value.fileCount as number) > MAXIMUM_DEPENDENCY_FILES
    || !Number.isSafeInteger(value.bytes)
    || (value.bytes as number) < 1
    || (value.bytes as number) > 1024 * 1024 * 1024
    || typeof value.treeHash !== "string"
    || !HASH.test(value.treeHash)
  ) {
    throw new TypeError("Workflow release dependencies changed authority");
  }
  const packages = value.packages.map(item => {
    if (typeof item !== "string" || !safeRelative(item)) {
      throw new TypeError("Workflow release dependency path is invalid");
    }
    return item;
  });
  for (let index = 0; index < packages.length; index++) {
    if (
      index > 0
      && packages[index - 1]!.localeCompare(packages[index]!) >= 0
    ) {
      throw new TypeError("Workflow dependency packages are not uniquely sorted");
    }
    if (packages.some((candidate, candidateIndex) =>
      candidateIndex !== index
      && packages[index]!.startsWith(`${candidate}${path.sep}`))) {
      throw new TypeError("Workflow dependency package roots overlap");
    }
  }
  return {
    format: "pi-workflow-release-dependencies",
    packages,
    fileCount: value.fileCount as number,
    bytes: value.bytes as number,
    treeHash: value.treeHash,
  };
}

async function verifyWorkflowReleaseDependencies(
  releaseRoot: string,
  expected: WorkflowReleaseDependencies,
): Promise<void> {
  const actual = await inspectWorkflowReleaseDependencies(
    path.join(releaseRoot, "node_modules"),
    expected.packages,
    true,
  );
  if (
    actual.fileCount !== expected.fileCount
    || actual.bytes !== expected.bytes
    || actual.treeHash !== expected.treeHash
  ) {
    throw new Error("Installed workflow dependencies changed identity");
  }
}

export async function inspectWorkflowReleaseDependencies(
  dependencyRootInput: string,
  packagesInput: readonly string[],
  requireRootOwnership = false,
): Promise<WorkflowReleaseDependencies> {
  const dependencyRoot = path.resolve(dependencyRootInput);
  const packages = [...packagesInput];
  const normalized = normalizeReleaseDependencies({
    format: "pi-workflow-release-dependencies",
    packages,
    fileCount: 1,
    bytes: 1,
    treeHash: `sha256:${"0".repeat(64)}`,
  }).packages;
  const entries: Array<Record<string, string | number>> = [];
  let bytes = 0;
  for (const packagePath of normalized) {
    const packageRoot = path.join(dependencyRoot, packagePath);
    assertInside(dependencyRoot, packageRoot);
    await visit(packageRoot);
  }
  entries.sort((left, right) =>
    String(left.path).localeCompare(String(right.path)));
  if (entries.length < 1 || entries.length > MAXIMUM_DEPENDENCY_FILES) {
    throw new Error("Workflow dependency tree has an invalid file count");
  }
  const body = {
    format: "pi-workflow-release-dependency-tree",
    packages: normalized,
    entries,
  };
  return {
    format: "pi-workflow-release-dependencies",
    packages: normalized,
    fileCount: entries.length,
    bytes,
    treeHash: stableHash(body),
  };

  async function visit(directory: string): Promise<void> {
    const directoryStatus = await fs.promises.lstat(directory);
    if (
      !directoryStatus.isDirectory()
      || directoryStatus.isSymbolicLink()
      || (
        requireRootOwnership
        && (
          directoryStatus.uid !== 0
          || directoryStatus.gid !== 0
          || (directoryStatus.mode & 0o022) !== 0
        )
      )
    ) {
      throw new Error("Workflow dependency directory is not controlled");
    }
    const children = await fs.promises.readdir(directory, {
      withFileTypes: true,
    });
    for (const child of children.sort((left, right) =>
      left.name.localeCompare(right.name))) {
      const target = path.join(directory, child.name);
      const relative = path.relative(dependencyRoot, target);
      if (!safeRelative(relative)) {
        throw new Error("Workflow dependency path is invalid");
      }
      const status = await fs.promises.lstat(target);
      if (
        requireRootOwnership
        && (
          status.uid !== 0
          || status.gid !== 0
          || (
            !status.isSymbolicLink()
            && (status.mode & 0o022) !== 0
          )
        )
      ) {
        throw new Error(`Workflow dependency is not root controlled: ${relative}`);
      }
      if (status.isDirectory() && !status.isSymbolicLink()) {
        await visit(target);
      } else if (status.isFile() && !status.isSymbolicLink()) {
        if (status.nlink !== 1) {
          throw new Error(`Workflow dependency has multiple links: ${relative}`);
        }
        bytes += status.size;
        entries.push({
          path: relative,
          kind: "file",
          mode: status.mode & 0o777,
          bytes: status.size,
          sha256: await sha256File(target),
        });
      } else if (status.isSymbolicLink()) {
        const link = await fs.promises.readlink(target);
        const resolved = path.resolve(path.dirname(target), link);
        assertInside(dependencyRoot, resolved);
        entries.push({
          path: relative,
          kind: "symlink",
          target: link,
        });
      } else {
        throw new Error(`Workflow dependency is a special file: ${relative}`);
      }
    }
  }
}

async function releaseFilePaths(
  root: string,
  skipDependencies = false,
): Promise<string[]> {
  const result: string[] = [];
  async function visit(
    directory: string,
    skipDependencies = false,
  ): Promise<void> {
    const entries = await fs.promises.readdir(directory, {
      withFileTypes: true,
    });
    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name))) {
      const target = path.join(directory, entry.name);
      const relative = path.relative(root, target);
      if (skipDependencies && relative === "node_modules") continue;
      if (entry.isDirectory()) {
        await visit(target);
      } else if (entry.isFile()) {
        result.push(relative);
      } else {
        throw new Error(`Workflow release contains a special file: ${relative}`);
      }
    }
  }
  await visit(root, skipDependencies);
  return result.sort();
}

async function sha256File(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  hash.update(await fs.promises.readFile(file));
  return `sha256:${hash.digest("hex")}`;
}

function safeRelative(value: string): boolean {
  return value.length > 0
    && value.length <= 4_096
    && !path.isAbsolute(value)
    && path.normalize(value) === value
    && value !== "."
    && !value.split(path.sep).some(part =>
      part === "" || part === "." || part === "..")
    && !/[\u0000-\u001f\u007f\\]/u.test(value);
}

function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (
    !relative
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error("Workflow release path escapes its root");
  }
}
