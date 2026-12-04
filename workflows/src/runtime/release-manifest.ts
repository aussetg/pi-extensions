import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  agentCapsulePiVersion,
  agentCapsuleVirtualModulesHash,
} from "../agents/resource-capsule-policy.js";
import {
  readWorkflowProposalReleaseAuthority,
  type WorkflowProposalReleaseAuthority,
} from "./proposal-release-authority.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const VERSION = /^[a-f0-9]{32}$/u;
const MAXIMUM_RELEASE_FILES = 2_048;
const MAXIMUM_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAXIMUM_DEPENDENCY_PACKAGES = 512;
const MAXIMUM_DEPENDENCY_FILES = 32_768;
const BUNDLED_RUNTIME_ENTRYPOINTS = [
  "src/agents/host-inference-entry.js",
  "src/agents/image-resize-worker.js",
  "src/agents/private-scoped-sdk-entry.js",
  "src/runtime/control-worker.js",
  "src/runtime/coordinator-entry.js",
  "src/runtime/private-command-entry.js",
  "src/runtime/private-scoped-control-entry.js",
  "src/runtime/privileged-launcher-entry.js",
] as const;
const BUNDLED_RUNTIME_ASSETS = [
  "runtime/typescript-libs.json",
  "src/agents/photon_rs_bg.wasm",
] as const;

export interface WorkflowReleaseFile {
  path: string;
  sha256: string;
  mode: number;
  bytes: number;
}

export interface WorkflowReleaseManifest {
  format: "pi-workflow-release";
  formatVersion: 2;
  productionAdmission: false;
  sourceHash: string;
  runtimeVersion: string;
  bundledRuntime: WorkflowBundledRuntime;
  agentResourcePolicy: WorkflowAgentResourcePolicy;
  dependencies: WorkflowReleaseDependencies;
  files: WorkflowReleaseFile[];
  releaseHash: string;
}

export interface WorkflowAgentResourcePolicy {
  format: "pi-workflow-agent-resource-policy";
  formatVersion: 1;
  piVersion: string;
  loaderMode: "virtual-modules-no-native";
  virtualModulesHash: string;
  policyHash: string;
}

export interface WorkflowBundledRuntime {
  format: "pi-workflow-bundled-runtime";
  formatVersion: 1;
  bundler: {
    name: "esbuild";
    version: string;
    optionsHash: string;
  };
  entrypoints: string[];
  assets: string[];
  artifactCount: number;
  bytes: number;
  treeHash: string;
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
  proposalAuthority: WorkflowProposalReleaseAuthority;
}

export interface WorkflowInstalledReleaseAttestation {
  format: "pi-workflow-installed-release";
  formatVersion: 2;
  productionAdmission: false;
  releaseRoot: string;
  releaseHash: string;
  manifestSha256: string;
  releaseManifestFsVerityDigest: string;
  sealedFileCount: number;
  sealedBytes: number;
  sealCatalogHash: string;
  bundledRuntimeTreeHash: string;
  bundledRuntimeArtifactCount: number;
  bundledRuntimeBytes: number;
  dependencyTreeHash: string;
  dependencyFileCount: number;
  dependencyBytes: number;
  installedAt: string;
  attestationHash: string;
}

/**
 * Complete install-time verification. This intentionally scales with the
 * release inventory and must not run in the per-launch path.
 */
export async function verifyWorkflowRelease(
  releaseRootInput: string,
  expectedReleaseHash?: string,
  options: {
    requireRootOwnership?: boolean;
    dependencyRoot?: string;
    requireDependencyRootOwnership?: boolean;
  } = {},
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
  if (!manifest.files.some(entry => entry.path === "capsule/.mountpoint")) {
    throw new Error("Workflow release lacks its inventoried capsule mount target");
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
  if (options.dependencyRoot) {
    await verifyWorkflowReleaseDependencies(
      path.resolve(options.dependencyRoot),
      manifest.dependencies,
      options.requireDependencyRootOwnership === true,
    );
  }
  const proposalAuthority = await readWorkflowProposalReleaseAuthority(
    releaseRoot,
  );
  return Object.freeze({
    root: releaseRoot,
    manifestPath,
    manifest,
    proposalAuthority,
  });
}

export async function createWorkflowInstalledReleaseAttestation(
  release: VerifiedWorkflowRelease,
  seal: {
    releaseManifestFsVerityDigest: string;
    sealedFileCount: number;
    sealedBytes: number;
    sealCatalogHash: string;
  },
  installedAtInput = new Date().toISOString(),
): Promise<WorkflowInstalledReleaseAttestation> {
  const installedAt = exactIsoTime(installedAtInput, "installation time");
  const manifestSource = await fs.promises.readFile(release.manifestPath);
  const expectedSealedBytes = release.manifest.files.reduce(
    (total, entry) => total + entry.bytes,
    manifestSource.byteLength,
  );
  if (
    !HASH.test(seal.releaseManifestFsVerityDigest)
    || !HASH.test(seal.sealCatalogHash)
    || seal.sealedFileCount !== release.manifest.files.length + 1
    || seal.sealedBytes !== expectedSealedBytes
  ) {
    throw new TypeError("Installed release seal summary changed identity");
  }
  const body = {
    format: "pi-workflow-installed-release" as const,
    formatVersion: 2 as const,
    productionAdmission: false as const,
    releaseRoot: path.resolve(release.root),
    releaseHash: release.manifest.releaseHash,
    manifestSha256: sha256Bytes(manifestSource),
    releaseManifestFsVerityDigest: seal.releaseManifestFsVerityDigest,
    sealedFileCount: seal.sealedFileCount,
    sealedBytes: seal.sealedBytes,
    sealCatalogHash: seal.sealCatalogHash,
    bundledRuntimeTreeHash: release.manifest.bundledRuntime.treeHash,
    bundledRuntimeArtifactCount:
      release.manifest.bundledRuntime.artifactCount,
    bundledRuntimeBytes: release.manifest.bundledRuntime.bytes,
    dependencyTreeHash: release.manifest.dependencies.treeHash,
    dependencyFileCount: release.manifest.dependencies.fileCount,
    dependencyBytes: release.manifest.dependencies.bytes,
    installedAt,
  };
  return normalizeWorkflowInstalledReleaseAttestation({
    ...body,
    attestationHash: stableHash(body),
  });
}

/**
 * Constant-in-release-size launch verification.
 *
 * The installer already verified every release file and dependency before
 * publishing the root-owned attestation. Launch therefore verifies custody,
 * the small manifest, and the exact attestation instead of reopening the
 * dependency tree.
 */
export async function verifyInstalledWorkflowRelease(
  releaseRootInput: string,
  expectedReleaseHash: string,
  attestationPathInput: string,
  options: { requireRootOwnership?: boolean } = {},
): Promise<VerifiedWorkflowRelease> {
  const releaseRoot = path.resolve(releaseRootInput);
  const attestationPath = path.resolve(attestationPathInput);
  const manifestPath = path.join(releaseRoot, "release.json");
  if (
    !HASH.test(expectedReleaseHash)
    || path.basename(releaseRoot) !== expectedReleaseHash.slice(7)
  ) {
    throw new Error("Installed workflow release path changed identity");
  }
  const [root, manifestStatus, attestationStatus] = await Promise.all([
    fs.promises.lstat(releaseRoot),
    fs.promises.lstat(manifestPath),
    fs.promises.lstat(attestationPath),
  ]);
  if (
    !root.isDirectory()
    || root.isSymbolicLink()
    || !manifestStatus.isFile()
    || manifestStatus.isSymbolicLink()
    || manifestStatus.nlink !== 1
    || manifestStatus.size < 2
    || manifestStatus.size > MAXIMUM_MANIFEST_BYTES
    || !attestationStatus.isFile()
    || attestationStatus.isSymbolicLink()
    || attestationStatus.nlink !== 1
    || attestationStatus.size < 2
    || attestationStatus.size > 64 * 1024
  ) {
    throw new Error("Installed workflow release custody is invalid");
  }
  if (options.requireRootOwnership) {
    await Promise.all([
      assertRootControlledPath(releaseRoot, true),
      assertRootControlledPath(path.dirname(attestationPath), true),
    ]);
    for (const [label, status] of [
      ["manifest", manifestStatus],
      ["attestation", attestationStatus],
    ] as const) {
      if (
        status.uid !== 0
        || status.gid !== 0
        || (status.mode & 0o022) !== 0
      ) {
        throw new Error(`Installed workflow release ${label} is not root controlled`);
      }
    }
  }
  const [manifestSource, attestationSource] = await Promise.all([
    fs.promises.readFile(manifestPath),
    fs.promises.readFile(attestationPath, "utf8"),
  ]);
  const manifest = normalizeWorkflowReleaseManifest(
    JSON.parse(manifestSource.toString("utf8")),
  );
  const attestation = normalizeWorkflowInstalledReleaseAttestation(
    JSON.parse(attestationSource),
  );
  if (
    `${stableJson(attestation)}\n` !== attestationSource
    || manifest.releaseHash !== expectedReleaseHash
    || attestation.releaseRoot !== releaseRoot
    || attestation.releaseHash !== expectedReleaseHash
    || attestation.manifestSha256 !== sha256Bytes(manifestSource)
    || attestation.sealedFileCount !== manifest.files.length + 1
    || attestation.sealedBytes !== manifest.files.reduce(
      (total, entry) => total + entry.bytes,
      manifestSource.byteLength,
    )
    || attestation.bundledRuntimeTreeHash
      !== manifest.bundledRuntime.treeHash
    || attestation.bundledRuntimeArtifactCount
      !== manifest.bundledRuntime.artifactCount
    || attestation.bundledRuntimeBytes !== manifest.bundledRuntime.bytes
    || attestation.dependencyTreeHash !== manifest.dependencies.treeHash
    || attestation.dependencyFileCount !== manifest.dependencies.fileCount
    || attestation.dependencyBytes !== manifest.dependencies.bytes
  ) {
    throw new Error("Installed workflow release differs from its attestation");
  }
  const proposalAuthority = await readWorkflowProposalReleaseAuthority(
    releaseRoot,
  );
  return Object.freeze({
    root: releaseRoot,
    manifestPath,
    manifest,
    proposalAuthority,
  });
}

export function normalizeWorkflowInstalledReleaseAttestation(
  input: unknown,
): WorkflowInstalledReleaseAttestation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Installed workflow release attestation is invalid");
  }
  const value = input as Record<string, unknown>;
  const keys = [
    "attestationHash",
    "bundledRuntimeArtifactCount",
    "bundledRuntimeBytes",
    "bundledRuntimeTreeHash",
    "dependencyBytes",
    "dependencyFileCount",
    "dependencyTreeHash",
    "format",
    "formatVersion",
    "installedAt",
    "manifestSha256",
    "productionAdmission",
    "releaseHash",
    "releaseManifestFsVerityDigest",
    "releaseRoot",
    "sealCatalogHash",
    "sealedBytes",
    "sealedFileCount",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-installed-release"
    || value.formatVersion !== 2
    || value.productionAdmission !== false
    || typeof value.releaseRoot !== "string"
    || !path.isAbsolute(value.releaseRoot)
    || path.resolve(value.releaseRoot) !== value.releaseRoot
    || ![
      value.releaseHash,
      value.manifestSha256,
      value.releaseManifestFsVerityDigest,
      value.sealCatalogHash,
      value.bundledRuntimeTreeHash,
      value.dependencyTreeHash,
      value.attestationHash,
    ].every(item => typeof item === "string" && HASH.test(item))
    || path.basename(value.releaseRoot) !== String(value.releaseHash).slice(7)
    || !Number.isSafeInteger(value.sealedFileCount)
    || (value.sealedFileCount as number) < 2
    || (value.sealedFileCount as number) > MAXIMUM_RELEASE_FILES + 1
    || !Number.isSafeInteger(value.sealedBytes)
    || (value.sealedBytes as number) < 1
    || (value.sealedBytes as number) > 2 * 1024 * 1024 * 1024
    || !Number.isSafeInteger(value.bundledRuntimeArtifactCount)
    || (value.bundledRuntimeArtifactCount as number) < 1
    || (value.bundledRuntimeArtifactCount as number) > 64
    || !Number.isSafeInteger(value.bundledRuntimeBytes)
    || (value.bundledRuntimeBytes as number) < 1
    || (value.bundledRuntimeBytes as number) > 1024 * 1024 * 1024
    || !Number.isSafeInteger(value.dependencyFileCount)
    || (value.dependencyFileCount as number) < 1
    || (value.dependencyFileCount as number) > MAXIMUM_DEPENDENCY_FILES
    || !Number.isSafeInteger(value.dependencyBytes)
    || (value.dependencyBytes as number) < 1
    || (value.dependencyBytes as number) > 1024 * 1024 * 1024
  ) {
    throw new TypeError("Installed workflow release attestation changed authority");
  }
  const body = {
    format: value.format,
    formatVersion: value.formatVersion,
    productionAdmission: value.productionAdmission,
    releaseRoot: value.releaseRoot,
    releaseHash: value.releaseHash,
    manifestSha256: value.manifestSha256,
    releaseManifestFsVerityDigest:
      value.releaseManifestFsVerityDigest,
    sealedFileCount: value.sealedFileCount,
    sealedBytes: value.sealedBytes,
    sealCatalogHash: value.sealCatalogHash,
    bundledRuntimeTreeHash: value.bundledRuntimeTreeHash,
    bundledRuntimeArtifactCount: value.bundledRuntimeArtifactCount,
    bundledRuntimeBytes: value.bundledRuntimeBytes,
    dependencyTreeHash: value.dependencyTreeHash,
    dependencyFileCount: value.dependencyFileCount,
    dependencyBytes: value.dependencyBytes,
    installedAt: exactIsoTime(value.installedAt, "installation time"),
  };
  if (stableHash(body) !== value.attestationHash) {
    throw new TypeError("Installed workflow release attestation hash is invalid");
  }
  return structuredClone({
    ...body,
    attestationHash: value.attestationHash,
  }) as WorkflowInstalledReleaseAttestation;
}

export function normalizeWorkflowReleaseManifest(
  input: unknown,
): WorkflowReleaseManifest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Workflow release manifest is invalid");
  }
  const value = input as Record<string, unknown>;
  const keys = [
    "agentResourcePolicy",
    "bundledRuntime",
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
    || value.formatVersion !== 2
    || value.productionAdmission !== false
    || !value.dependencies
    || !value.bundledRuntime
    || !value.agentResourcePolicy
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
  const bundledRuntime = normalizeBundledRuntime(value.bundledRuntime);
  const dependencies = normalizeReleaseDependencies(value.dependencies);
  const agentResourcePolicy = normalizeAgentResourcePolicy(
    value.agentResourcePolicy,
  );
  if (
    agentResourcePolicy.piVersion !== agentCapsulePiVersion()
    || agentResourcePolicy.virtualModulesHash
      !== agentCapsuleVirtualModulesHash()
  ) {
    throw new TypeError(
      "Workflow agent resource policy differs from this runtime",
    );
  }
  for (let index = 0; index < files.length; index++) {
    if (
      index > 0
      && files[index - 1]!.path.localeCompare(files[index]!.path) >= 0
    ) {
      throw new TypeError("Workflow release files are not uniquely sorted");
    }
  }
  const bundledPaths = [
    ...bundledRuntime.entrypoints,
    ...bundledRuntime.assets,
  ].sort();
  const bundledArtifacts = bundledPaths.map(runtimePath => {
    const entry = files.find(candidate => candidate.path === runtimePath);
    if (!entry) {
      throw new TypeError("Bundled runtime artifact is absent from release");
    }
    return {
      path: entry.path,
      sha256: entry.sha256,
      bytes: entry.bytes,
    };
  });
  if (
    bundledArtifacts.reduce((total, entry) => total + entry.bytes, 0)
      !== bundledRuntime.bytes
    || stableHash({
      format: "pi-workflow-runtime-artifact-tree",
      artifacts: bundledArtifacts,
    }) !== bundledRuntime.treeHash
  ) {
    throw new TypeError("Bundled runtime artifact tree changed identity");
  }
  const body = {
    format: "pi-workflow-release" as const,
    formatVersion: 2 as const,
    productionAdmission: false as const,
    sourceHash: value.sourceHash,
    runtimeVersion: value.runtimeVersion,
    bundledRuntime,
    agentResourcePolicy,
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

function normalizeAgentResourcePolicy(
  input: unknown,
): WorkflowAgentResourcePolicy {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Workflow agent resource policy is invalid");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",")
      !== "format,formatVersion,loaderMode,piVersion,policyHash,virtualModulesHash"
    || value.format !== "pi-workflow-agent-resource-policy"
    || value.formatVersion !== 1
    || value.loaderMode !== "virtual-modules-no-native"
    || typeof value.piVersion !== "string"
    || !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/u.test(
      value.piVersion,
    )
    || typeof value.virtualModulesHash !== "string"
    || !HASH.test(value.virtualModulesHash)
    || typeof value.policyHash !== "string"
    || !HASH.test(value.policyHash)
  ) {
    throw new TypeError("Workflow agent resource policy changed authority");
  }
  const body = {
    format: "pi-workflow-agent-resource-policy" as const,
    formatVersion: 1 as const,
    piVersion: value.piVersion,
    loaderMode: "virtual-modules-no-native" as const,
    virtualModulesHash: value.virtualModulesHash,
  };
  if (stableHash(body) !== value.policyHash) {
    throw new TypeError("Workflow agent resource policy hash is invalid");
  }
  return {
    ...body,
    policyHash: value.policyHash,
  };
}

function normalizeBundledRuntime(input: unknown): WorkflowBundledRuntime {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("Workflow bundled runtime is invalid");
  }
  const value = input as Record<string, unknown>;
  const bundler = value.bundler;
  if (
    Object.keys(value).sort().join(",")
      !== "artifactCount,assets,bundler,bytes,entrypoints,format,formatVersion,treeHash"
    || value.format !== "pi-workflow-bundled-runtime"
    || value.formatVersion !== 1
    || !bundler
    || typeof bundler !== "object"
    || Array.isArray(bundler)
    || Object.keys(bundler).sort().join(",")
      !== "name,optionsHash,version"
    || (bundler as Record<string, unknown>).name !== "esbuild"
    || (bundler as Record<string, unknown>).version !== "0.28.1"
    || typeof (bundler as Record<string, unknown>).optionsHash !== "string"
    || !HASH.test(
      (bundler as Record<string, unknown>).optionsHash as string,
    )
    || !Array.isArray(value.entrypoints)
    || value.entrypoints.length < 1
    || value.entrypoints.length > 16
    || !Array.isArray(value.assets)
    || value.assets.length > 16
    || !Number.isSafeInteger(value.artifactCount)
    || (value.artifactCount as number) < 1
    || (value.artifactCount as number) > 32
    || !Number.isSafeInteger(value.bytes)
    || (value.bytes as number) < 1
    || (value.bytes as number) > 1024 * 1024 * 1024
    || typeof value.treeHash !== "string"
    || !HASH.test(value.treeHash)
  ) {
    throw new TypeError("Workflow bundled runtime changed authority");
  }
  const entrypoints = normalizedRuntimePaths(
    value.entrypoints,
    "entrypoint",
  );
  const assets = normalizedRuntimePaths(value.assets, "asset");
  const paths = [...entrypoints, ...assets].sort();
  if (
    entrypoints.join(",") !== BUNDLED_RUNTIME_ENTRYPOINTS.join(",")
    || assets.join(",") !== BUNDLED_RUNTIME_ASSETS.join(",")
    || new Set(paths).size !== paths.length
    || value.artifactCount !== paths.length
  ) {
    throw new TypeError("Workflow bundled runtime artifacts overlap");
  }
  return {
    format: "pi-workflow-bundled-runtime",
    formatVersion: 1,
    bundler: {
      name: "esbuild",
      version: "0.28.1",
      optionsHash:
        (bundler as Record<string, unknown>).optionsHash as string,
    },
    entrypoints,
    assets,
    artifactCount: value.artifactCount as number,
    bytes: value.bytes as number,
    treeHash: value.treeHash,
  };
}

function normalizedRuntimePaths(
  input: unknown[],
  label: string,
): string[] {
  const values = input.map(item => {
    if (typeof item !== "string" || !safeRelative(item)) {
      throw new TypeError(`Workflow runtime ${label} path is invalid`);
    }
    return item;
  });
  for (let index = 1; index < values.length; index++) {
    if (values[index - 1]!.localeCompare(values[index]!) >= 0) {
      throw new TypeError(
        `Workflow runtime ${label} paths are not uniquely sorted`,
      );
    }
  }
  return values;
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
  dependencyRoot: string,
  expected: WorkflowReleaseDependencies,
  requireRootOwnership: boolean,
): Promise<void> {
  const actual = await inspectWorkflowReleaseDependencies(
    dependencyRoot,
    expected.packages,
    requireRootOwnership,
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

function sha256Bytes(value: NodeJS.ArrayBufferView): string {
  return `sha256:${crypto.createHash("sha256").update(value).digest("hex")}`;
}

function exactIsoTime(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError(`Installed workflow release ${label} is invalid`);
  }
  return value;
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
