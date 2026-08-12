import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import {
  DefaultPackageManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  AGENT_CAPSULE_PI_VERSION,
  AGENT_CAPSULE_VIRTUAL_MODULES,
  agentCapsuleVirtualModulesHash,
} from "./resource-capsule-policy.js";
import {
  AGENT_RESOURCE_CAPSULE_FORMAT,
  AGENT_RESOURCE_CAPSULE_FORMAT_VERSION,
  AGENT_RESOURCE_CAPSULE_MANIFEST,
  AGENT_RESOURCE_CAPSULE_MODELS,
  assertAgentResourceCapsuleManifest,
  snapshotAgentResourceModel,
  type AgentResourceCapsuleBinding,
  type AgentResourceCapsuleFile,
  type AgentResourceCapsuleManifest,
  type AgentResourceCapsuleManifestBody,
  type AgentResourceCapsuleModel,
} from "./resource-capsule-contract.js";
export {
  AGENT_RESOURCE_CAPSULE_FORMAT,
  AGENT_RESOURCE_CAPSULE_FORMAT_VERSION,
  AGENT_RESOURCE_CAPSULE_MANIFEST,
  AGENT_RESOURCE_CAPSULE_MODELS,
  AGENT_RESOURCE_CAPSULE_MOUNT,
  agentExtensionSourceRootHash,
  agentResourceCapsuleId,
  assertAgentResourceCapsuleBinding,
  assertAgentResourceCapsuleManifest,
  completeAgentResourceCapsuleBinding,
  snapshotAgentResourceModel,
  type AgentResourceCapsuleBinding,
  type AgentResourceCapsuleExtension,
  type AgentResourceCapsuleFile,
  type AgentResourceCapsuleManifest,
  type AgentResourceCapsuleManifestBody,
  type AgentResourceCapsuleModel,
} from "./resource-capsule-contract.js";

const SOURCE_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".cts",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".mjs",
  ".mts",
  ".node",
  ".svg",
  ".ts",
  ".tsx",
  ".wasm",
]);
const ENTRY_EXTENSIONS = new Set([".cjs", ".cts", ".js", ".mjs", ".mts", ".ts"]);
const MAXIMUM_EXTENSIONS = 16;
const MAXIMUM_FILES = 32_768;
const MAXIMUM_FILE_BYTES = 64 * 1024 * 1024;
const MAXIMUM_BYTES = 512 * 1024 * 1024;
const MAXIMUM_DEPTH = 64;
const MAXIMUM_PACKAGE_JSON_BYTES = 1024 * 1024;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const VIRTUAL_MODULES = new Set<string>(AGENT_CAPSULE_VIRTUAL_MODULES);
const BUILTIN_MODULE_PREFIX = /^(?:node:|bun:)/u;
const IMPORT_SPECIFIER = /(?:\b(?:import|export)\s+(?:[^"'`]*?\s+from\s*)?|\bimport\s*\(|\brequire\s*\()\s*["']([^"'`\r\n]+)["']/gu;
const DYNAMIC_IMPORT = /\bimport\s*\(\s*(?!["'])/gu;
const DYNAMIC_REQUIRE = /\brequire\s*\(\s*(?!["'])/gu;
const REQUIRE = createRequire(import.meta.url);

export interface AgentExtensionSelector {
  namespace: "user" | "project" | "package";
  value: string;
}

export interface PreparedAgentResourceCapsule {
  manifest: AgentResourceCapsuleManifest;
  stagingRoot: string;
}

interface ResolvedExtension {
  selector: string;
  entry: string;
  root: string;
  owner: string;
  targetRoot: string;
  entryHash: string;
}

interface CollectedFile {
  source: string;
  target: string;
  owner: string;
  mode: number;
  bytes: number;
  sha256: string;
}

export async function resolveAgentExtensionSelectors(input: {
  cwd: string;
  agentDir: string;
  includeProject: boolean;
  selectors: readonly AgentExtensionSelector[];
}): Promise<Array<{ selector: string; entry: string }>> {
  if (input.selectors.length > MAXIMUM_EXTENSIONS) {
    throw new Error("Agent extension selection exceeds its bound");
  }
  const cwd = await exactRealDirectory(input.cwd, "agent extension cwd");
  const agentDir = await exactRealDirectory(
    input.agentDir,
    "agent extension directory",
  );
  const projectConfig = path.join(cwd, ".pi");
  const settings = SettingsManager.inMemory({}, {
    projectTrusted: input.includeProject,
  });
  const manager = new DefaultPackageManager({
    cwd,
    agentDir,
    settingsManager: settings,
  });
  closePackageManagerInstallBoundary(manager);
  const result: Array<{ selector: string; entry: string }> = [];
  for (const selector of input.selectors) {
    const encoded = encodeAgentExtensionSelector(selector);
    let source: string;
    if (selector.namespace === "user") {
      source = containedSelectorPath(
        path.join(agentDir, "extensions"),
        selector.value,
      );
    } else if (selector.namespace === "project") {
      if (!input.includeProject) {
        throw new Error(`Project extension ${encoded} requires project trust`);
      }
      source = containedSelectorPath(projectConfig, selector.value);
    } else {
      source = selector.value;
      const packageManager = manager as unknown as {
        getInstalledPath(
          source: string,
          scope: "user" | "project",
        ): string | undefined;
      };
      const installed = packageManager.getInstalledPath(
        source,
        "user",
      ) ?? (
        input.includeProject
          ? packageManager.getInstalledPath(source, "project")
          : undefined
      );
      if (!installed) {
        throw new Error(
          `Agent package extension ${encoded} is not already installed`,
        );
      }
      source = await exactRealDirectory(
        installed,
        `agent package extension ${encoded}`,
      );
    }
    const resolved = await manager.resolveExtensionSources([source], {
      temporary: true,
    });
    const entries = resolved.extensions
      .filter(entry => entry.enabled)
      .map(entry => path.resolve(entry.path));
    if (resolved.extensions.some(entry => !entry.enabled)) {
      throw new Error(`Agent extension ${encoded} is disabled`);
    }
    if (entries.length < 1) {
      throw new Error(`Agent extension ${encoded} did not resolve`);
    }
    for (const entry of entries) {
      result.push({ selector: encoded, entry });
    }
  }
  result.sort((left, right) =>
    left.selector.localeCompare(right.selector)
    || left.entry.localeCompare(right.entry));
  if (new Set(result.map(entry => entry.entry)).size !== result.length) {
    throw new Error("Agent extension selection resolves duplicate entrypoints");
  }
  return result;
}

function closePackageManagerInstallBoundary(
  manager: DefaultPackageManager,
): void {
  const boundary = manager as unknown as {
    installParsedSource?: (...args: unknown[]) => Promise<void>;
    refreshTemporaryGitSource?: (...args: unknown[]) => Promise<void>;
  };
  if (
    typeof boundary.installParsedSource !== "function"
    || typeof boundary.refreshTemporaryGitSource !== "function"
  ) {
    throw new Error(
      "Pi package discovery lacks its closed installation boundary",
    );
  }
  boundary.installParsedSource = async () => {
    throw new Error(
      "Agent capsule discovery never installs missing packages",
    );
  };
  boundary.refreshTemporaryGitSource = async () => {
    throw new Error(
      "Agent capsule discovery never refreshes package checkouts",
    );
  };
}

export async function bindAgentExtensionSources(
  extensions: readonly { selector: string; entry: string }[],
): Promise<AgentResourceCapsuleBinding["extensions"]> {
  return await Promise.all(extensions.map(async extension => ({
    selector: extension.selector,
    entry: extension.entry,
    entryHash: await sha256File(
      await exactRegularFile(
        extension.entry,
        "agent extension binding entrypoint",
      ),
    ),
  })));
}

export async function prepareAgentResourceCapsule(input: {
  stagingRoot: string;
  extensions: readonly {
    selector: string;
    entry: string;
    entryHash?: string;
  }[];
  models: readonly AgentResourceCapsuleModel[];
}): Promise<PreparedAgentResourceCapsule> {
  if (input.extensions.length > MAXIMUM_EXTENSIONS) {
    throw new Error("Agent capsule extension count exceeds its bound");
  }
  const stagingRoot = path.resolve(input.stagingRoot);
  await fs.promises.mkdir(stagingRoot, { recursive: false, mode: 0o700 });
  const resolved = await Promise.all(
    input.extensions.map((extension, index) =>
      resolveExtension(extension, index)),
  );
  for (let index = 0; index < resolved.length; index++) {
    const expected = input.extensions[index]?.entryHash;
    if (expected && resolved[index]!.entryHash !== expected) {
      throw new Error("Agent extension changed after launch preparation");
    }
  }
  const collected = new Map<string, CollectedFile>();
  for (const extension of resolved) {
    await collectExtension(extension, collected);
  }
  await expandPackageDependencies(collected);
  const files = [...collected.values()].sort((left, right) =>
    left.target.localeCompare(right.target));
  if (
    files.length > MAXIMUM_FILES
    || files.reduce((total, file) => total + file.bytes, 0) > MAXIMUM_BYTES
  ) {
    throw new Error("Agent resource capsule exceeds its storage bound");
  }
  for (const file of files) {
    const target = path.join(stagingRoot, file.target);
    assertContained(stagingRoot, target, "capsule file");
    await fs.promises.mkdir(path.dirname(target), {
      recursive: true,
      mode: 0o700,
    });
    await fs.promises.copyFile(
      file.source,
      target,
      fs.constants.COPYFILE_EXCL,
    );
    await fs.promises.chmod(target, file.mode);
    if (
      (await fs.promises.lstat(target)).size !== file.bytes
      || await sha256File(target) !== file.sha256
    ) {
      throw new Error(
        `Agent extension changed while capsule was copied: ${file.source}`,
      );
    }
  }
  const modelSnapshots = input.models.map(snapshotAgentResourceModel);
  modelSnapshots.sort((left, right) =>
    `${left.provider}/${left.id}`.localeCompare(`${right.provider}/${right.id}`));
  if (
    new Set(modelSnapshots.map(model => `${model.provider}/${model.id}`)).size
      !== modelSnapshots.length
  ) {
    throw new Error("Agent capsule has duplicate model snapshots");
  }
  if (modelSnapshots.length !== 1) {
    throw new Error("Agent capsule requires exactly one pinned model");
  }
  const modelConfigPath = path.join(
    stagingRoot,
    AGENT_RESOURCE_CAPSULE_MODELS,
  );
  const modelConfig = agentModelConfig(modelSnapshots);
  const modelConfigSource = `${stableJson(modelConfig)}\n`;
  const modelConfigHandle = await fs.promises.open(
    modelConfigPath,
    "wx",
    0o400,
  );
  try {
    await modelConfigHandle.writeFile(modelConfigSource, "utf8");
    await modelConfigHandle.sync();
  } finally {
    await modelConfigHandle.close();
  }
  const manifestFiles: AgentResourceCapsuleFile[] = [
    ...files.map(file => ({
      path: file.target,
      mode: file.mode,
      bytes: file.bytes,
      sha256: file.sha256,
      owner: file.owner,
    })),
    {
      path: AGENT_RESOURCE_CAPSULE_MODELS,
      mode: 0o400,
      bytes: Buffer.byteLength(modelConfigSource),
      sha256: `sha256:${
        crypto.createHash("sha256").update(modelConfigSource).digest("hex")
      }`,
      owner: "models",
    },
  ].sort((left, right) => left.path.localeCompare(right.path));
  if (
    manifestFiles.length > MAXIMUM_FILES
    || manifestFiles.reduce((total, file) => total + file.bytes, 0)
      > MAXIMUM_BYTES
  ) {
    throw new Error("Agent resource capsule exceeds its final bounds");
  }
  const extensions = resolved.map(extension => {
    const entrypoint = path.posix.join(
      extension.targetRoot,
      posixRelative(extension.root, extension.entry),
    );
    const entryFile = files.find(file => file.target === entrypoint);
    if (!entryFile) {
      throw new Error(`Agent extension entrypoint is absent: ${entrypoint}`);
    }
    return {
      selector: extension.selector,
      owner: extension.owner,
      entrypoint,
      sourceHash: entryFile.sha256,
    };
  });
  const body: AgentResourceCapsuleManifestBody = {
    format: AGENT_RESOURCE_CAPSULE_FORMAT,
    formatVersion: AGENT_RESOURCE_CAPSULE_FORMAT_VERSION,
    piVersion: AGENT_CAPSULE_PI_VERSION,
    virtualModulesHash: agentCapsuleVirtualModulesHash(),
    extensions,
    models: modelSnapshots,
    files: manifestFiles,
    bytes: manifestFiles.reduce((total, file) => total + file.bytes, 0),
  };
  const manifest = {
    ...body,
    capsuleHash: stableHash(body),
  };
  assertAgentResourceCapsuleManifest(manifest);
  const manifestPath = path.join(
    stagingRoot,
    AGENT_RESOURCE_CAPSULE_MANIFEST,
  );
  const handle = await fs.promises.open(manifestPath, "wx", 0o400);
  try {
    await handle.writeFile(`${stableJson(manifest)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.promises.chmod(stagingRoot, 0o500);
  return { manifest, stagingRoot };
}

function agentModelConfig(
  models: readonly AgentResourceCapsuleModel[],
): JsonObject {
  const providers: Record<string, JsonValue> = {};
  for (const model of models) {
    const provider = providers[model.provider] as JsonObject | undefined;
    const definitions = (provider?.models as JsonValue[] | undefined) ?? [];
    providers[model.provider] = {
      ...(provider ?? {}),
      models: [
        ...definitions,
        {
          id: model.id,
          name: model.name,
          api: model.api,
          baseUrl: model.baseUrl,
          reasoning: model.reasoning,
          input: model.input,
          cost: model.cost,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          ...(model.thinkingLevelMap
            ? { thinkingLevelMap: model.thinkingLevelMap }
            : {}),
          ...(model.compat ? { compat: model.compat } : {}),
        },
      ],
    };
  }
  return { providers };
}

export async function readAgentResourceCapsuleManifest(
  rootInput: string,
): Promise<AgentResourceCapsuleManifest> {
  const root = path.resolve(rootInput);
  const file = path.join(root, AGENT_RESOURCE_CAPSULE_MANIFEST);
  const [rootStat, rootReal, stat] = await Promise.all([
    fs.promises.lstat(root),
    fs.promises.realpath(root),
    fs.promises.lstat(file),
  ]);
  if (
    !rootStat.isDirectory()
    || rootStat.isSymbolicLink()
    || rootReal !== root
    || !stat.isFile()
    || stat.isSymbolicLink()
    || stat.nlink !== 1
    || stat.size < 2
    || stat.size > 8 * 1024 * 1024
  ) {
    throw new Error("Agent resource capsule manifest has unsafe custody");
  }
  const source = await fs.promises.readFile(file, "utf8");
  const parsed = JSON.parse(source) as unknown;
  if (source !== `${stableJson(parsed)}\n`) {
    throw new Error("Agent resource capsule manifest is not canonical");
  }
  return assertAgentResourceCapsuleManifest(parsed);
}

export async function verifyAgentResourceCapsule(
  rootInput: string,
  expectedHash: string,
): Promise<AgentResourceCapsuleManifest> {
  const root = path.resolve(rootInput);
  const manifest = await readAgentResourceCapsuleManifest(root);
  if (manifest.capsuleHash !== expectedHash) {
    throw new Error("Agent resource capsule differs from pinned authority");
  }
  const actual = await listRegularFiles(root);
  const expected = new Set([
    AGENT_RESOURCE_CAPSULE_MANIFEST,
    ...manifest.files.map(file => file.path),
  ]);
  if (
    actual.length !== expected.size
    || actual.some(file => !expected.has(file))
  ) {
    throw new Error("Agent resource capsule has an unexpected file surface");
  }
  for (const file of manifest.files) {
    const target = path.join(root, file.path);
    assertContained(root, target, "capsule file");
    const [stat, real] = await Promise.all([
      fs.promises.lstat(target),
      fs.promises.realpath(target),
    ]);
    if (
      !stat.isFile()
      || stat.isSymbolicLink()
      || stat.nlink !== 1
      || real !== target
      || stat.size !== file.bytes
      || (stat.mode & 0o777) !== file.mode
      || await sha256File(target) !== file.sha256
    ) {
      throw new Error(`Agent resource capsule file changed: ${file.path}`);
    }
  }
  return manifest;
}

export function encodeAgentExtensionSelector(
  selector: AgentExtensionSelector,
): string {
  if (!plainRecord(selector)) {
    throw new TypeError("Agent extension selector is invalid");
  }
  if (
    selector.namespace !== "user"
    && selector.namespace !== "project"
    && selector.namespace !== "package"
  ) {
    throw new TypeError("Agent extension selector namespace is invalid");
  }
  if (
    typeof selector.value !== "string"
    || selector.value.trim() !== selector.value
    || selector.value.length < 1
    || selector.value.length > 512
    || /[\u0000-\u001f\u007f\\]/u.test(selector.value)
  ) {
    throw new TypeError("Agent extension selector value is invalid");
  }
  if (
    selector.namespace !== "package"
    && (
      path.posix.isAbsolute(selector.value)
      || selector.value.split("/").some(part =>
        !part || part === "." || part === "..")
    )
  ) {
    throw new TypeError("Agent extension selector path is invalid");
  }
  if (
    selector.namespace === "package"
    && !/^(?:npm:|git:|https:\/\/|ssh:\/\/|git@|[A-Za-z0-9@._~/-])[^\u0000-\u001f\u007f\\]*$/u.test(
      selector.value,
    )
  ) {
    throw new TypeError("Agent package selector is invalid");
  }
  return `${selector.namespace}:${selector.value}`;
}

export async function previewAgentResourceCapsule(input: {
  extensions: readonly {
    selector: string;
    entry: string;
    entryHash?: string;
  }[];
  models: readonly AgentResourceCapsuleModel[];
}): Promise<AgentResourceCapsuleManifest> {
  const parent = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-workflow-capsule-preview-"),
  );
  const stagingRoot = path.join(parent, "capsule");
  try {
    return (await prepareAgentResourceCapsule({
      stagingRoot,
      extensions: input.extensions,
      models: input.models,
    })).manifest;
  } finally {
    await makeAgentResourceCapsuleTreeWritable(stagingRoot);
    await fs.promises.rm(parent, {
      recursive: true,
      force: true,
    });
  }
}

export async function makeAgentResourceCapsuleTreeWritable(
  root: string,
): Promise<void> {
  const entries = await fs.promises.readdir(root, {
    recursive: true,
  }).catch(() => []);
  await Promise.all(entries.map(entry =>
    fs.promises.chmod(path.join(root, entry), 0o700)
      .catch(() => undefined)));
  await fs.promises.chmod(root, 0o700).catch(() => undefined);
}

async function resolveExtension(
  extension: {
    selector: string;
    entry: string;
    entryHash?: string;
  },
  index: number,
): Promise<ResolvedExtension> {
  if (
    typeof extension.selector !== "string"
    || extension.selector.length < 3
    || extension.selector.length > 1_024
    || typeof extension.entry !== "string"
    || !path.isAbsolute(extension.entry)
  ) {
    throw new TypeError("Agent extension resolution is invalid");
  }
  const entry = await exactRegularFile(
    extension.entry,
    "agent extension entrypoint",
  );
  if (
    extension.entryHash !== undefined
    && (
      !HASH.test(extension.entryHash)
      || await sha256File(entry) !== extension.entryHash
    )
  ) {
    throw new Error("Agent extension entrypoint changed authority");
  }
  if (!ENTRY_EXTENSIONS.has(path.extname(entry))) {
    throw new Error(`Unsupported agent extension entrypoint ${entry}`);
  }
  const packageRoot = await nearestPackageRoot(entry);
  const root = packageRoot ?? path.dirname(entry);
  const owner = `extension-${String(index).padStart(2, "0")}`;
  return {
    selector: extension.selector,
    entry,
    root,
    owner,
    targetRoot: path.posix.join("extensions", owner),
    entryHash: await sha256File(entry),
  };
}

async function collectExtension(
  extension: ResolvedExtension,
  files: Map<string, CollectedFile>,
): Promise<void> {
  const queue = [extension.entry];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const source = queue.pop()!;
    if (visited.has(source)) continue;
    visited.add(source);
    const relative = posixRelative(extension.root, source);
    const target = path.posix.join(extension.targetRoot, relative);
    await addCollectedFile(files, {
      source,
      target,
      owner: extension.owner,
    });
    const extensionName = path.extname(source);
    if (!ENTRY_EXTENSIONS.has(extensionName)) continue;
    const text = await readUtf8Source(source);
    DYNAMIC_IMPORT.lastIndex = 0;
    DYNAMIC_REQUIRE.lastIndex = 0;
    if (DYNAMIC_IMPORT.test(text) || DYNAMIC_REQUIRE.test(text)) {
      throw new Error(
        `Agent extension uses non-literal module loading: ${source}`,
      );
    }
    for (const specifier of staticSpecifiers(text)) {
      if (
        virtualModuleSpecifier(specifier)
        || BUILTIN_MODULE_PREFIX.test(specifier)
        || isNodeBuiltin(specifier)
      ) {
        continue;
      }
      const dependency = resolveModule(specifier, source);
      const dependencyRoot = await packageRootForDependency(
        dependency,
        specifier,
      );
      if (dependencyRoot) {
        const packageName = packageNameFromSpecifier(specifier);
        const dependencyOwner = `package:${packageName}`;
        await collectTree(
          dependencyRoot,
          path.posix.join("node_modules", ...packageName.split("/")),
          dependencyOwner,
          files,
          0,
        );
        continue;
      }
      assertContained(extension.root, dependency, "extension dependency");
      const dependencyStat = await fs.promises.lstat(dependency);
      if (dependencyStat.isSymbolicLink()) {
        throw new Error(
          `Agent capsule rejects symbolic links: ${dependency}`,
        );
      }
      queue.push(dependency);
    }
    for (const relativeSpecifier of relativeSpecifiers(text)) {
      let lexical = path.resolve(path.dirname(source), relativeSpecifier);
      if (!path.extname(lexical)) {
        for (const extensionName of [
          ".ts",
          ".tsx",
          ".mts",
          ".cts",
          ".js",
          ".jsx",
          ".mjs",
          ".cjs",
          ".json",
        ]) {
          try {
            await fs.promises.lstat(`${lexical}${extensionName}`);
            lexical = `${lexical}${extensionName}`;
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
          }
        }
      }
      assertContained(extension.root, lexical, "extension dependency");
      const lexicalStatus = await fs.promises.lstat(lexical);
      if (lexicalStatus.isSymbolicLink()) {
        throw new Error(
          `Agent capsule rejects symbolic links: ${lexical}`,
        );
      }
    }
  }
}

async function collectTree(
  sourceRoot: string,
  targetRoot: string,
  owner: string,
  files: Map<string, CollectedFile>,
  depth: number,
): Promise<void> {
  if (depth > MAXIMUM_DEPTH) {
    throw new Error("Agent capsule package dependency exceeds its depth bound");
  }
  const stat = await fs.promises.lstat(sourceRoot);
  if (stat.isSymbolicLink()) {
    throw new Error(`Agent capsule rejects symbolic links: ${sourceRoot}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Agent capsule package root is not a directory: ${sourceRoot}`);
  }
  const entries = await fs.promises.readdir(sourceRoot, {
    withFileTypes: true,
  });
  for (const entry of entries.sort((left, right) =>
    left.name.localeCompare(right.name))) {
    if (
      entry.name === ".git"
      || entry.name === ".hg"
      || entry.name === ".svn"
      || entry.name === ".DS_Store"
      || entry.name === "node_modules"
    ) {
      continue;
    }
    const source = path.join(sourceRoot, entry.name);
    const target = path.posix.join(targetRoot, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Agent capsule rejects symbolic links: ${source}`);
    }
    if (entry.isDirectory()) {
      await collectTree(source, target, owner, files, depth + 1);
      continue;
    }
    if (!entry.isFile()) {
      throw new Error(`Agent capsule rejects special files: ${source}`);
    }
    if (
      entry.name !== "package.json"
      && !SOURCE_EXTENSIONS.has(path.extname(entry.name))
    ) {
      continue;
    }
    await addCollectedFile(files, { source, target, owner });
  }
}

async function expandPackageDependencies(
  files: Map<string, CollectedFile>,
): Promise<void> {
  const visited = new Set<string>();
  for (;;) {
    const manifests = [...files.values()]
      .filter(file => path.basename(file.source) === "package.json")
      .sort((left, right) => left.target.localeCompare(right.target));
    const pending = manifests.filter(file =>
      !visited.has(`${file.source}\0${file.target}`));
    if (pending.length === 0) return;
    for (const manifest of pending) {
      visited.add(`${manifest.source}\0${manifest.target}`);
      const parsed = JSON.parse(
        await readBoundedUtf8(
          manifest.source,
          MAXIMUM_PACKAGE_JSON_BYTES,
          "extension package manifest",
        ),
      ) as {
        dependencies?: Record<string, unknown>;
        optionalDependencies?: Record<string, unknown>;
        peerDependencies?: Record<string, unknown>;
        peerDependenciesMeta?: Record<string, { optional?: unknown }>;
      };
      const dependencies = new Map<string, boolean>();
      for (const name of Object.keys(parsed.dependencies ?? {})) {
        dependencies.set(name, false);
      }
      for (const name of Object.keys(parsed.optionalDependencies ?? {})) {
        dependencies.set(name, true);
      }
      for (const name of Object.keys(parsed.peerDependencies ?? {})) {
        dependencies.set(
          name,
          parsed.peerDependenciesMeta?.[name]?.optional === true,
        );
      }
      for (const [name, optional] of [...dependencies].sort(([left], [right]) =>
        left.localeCompare(right))) {
        if (virtualModuleSpecifier(name)) continue;
        let entry: string;
        try {
          entry = REQUIRE.resolve(name, {
            paths: [path.dirname(manifest.source)],
          });
        } catch (error) {
          if (optional) continue;
          throw new Error(
            `Agent extension package dependency ${name} is unresolved`,
            { cause: error },
          );
        }
        const root = await packageRootForDependency(entry, name);
        if (!root) {
          throw new Error(
            `Agent extension package dependency ${name} lacks a root`,
          );
        }
        await collectTree(
          root,
          path.posix.join(
            path.posix.dirname(manifest.target),
            "node_modules",
            ...name.split("/"),
          ),
          `package:${name}`,
          files,
          0,
        );
      }
    }
  }
}

async function addCollectedFile(
  files: Map<string, CollectedFile>,
  input: { source: string; target: string; owner: string },
): Promise<void> {
  if (files.size >= MAXIMUM_FILES) {
    throw new Error("Agent resource capsule exceeds its file bound");
  }
  safeRelative(input.target, "capsule file");
  const source = await exactRegularFile(input.source, "capsule source file");
  const stat = await fs.promises.lstat(source);
  if (stat.size > MAXIMUM_FILE_BYTES) {
    throw new Error(`Agent capsule file exceeds its byte bound: ${source}`);
  }
  const candidate: CollectedFile = {
    source,
    target: input.target,
    owner: input.owner,
    mode: stat.mode & 0o111 ? 0o500 : 0o400,
    bytes: stat.size,
    sha256: await sha256File(source),
  };
  const existing = files.get(candidate.target);
  if (existing) {
    if (
      existing.sha256 !== candidate.sha256
      || existing.mode !== candidate.mode
      || existing.bytes !== candidate.bytes
    ) {
      throw new Error(`Agent capsule file collision: ${candidate.target}`);
    }
    return;
  }
  files.set(candidate.target, candidate);
}

function resolveModule(specifier: string, parent: string): string {
  let resolved: string;
  try {
    resolved = REQUIRE.resolve(specifier, {
      paths: [path.dirname(parent)],
    });
  } catch (error) {
    throw new Error(
      `Agent extension dependency ${specifier} is unresolved from ${parent}`,
      { cause: error },
    );
  }
  if (!path.isAbsolute(resolved)) {
    throw new Error(`Agent extension dependency is not filesystem-backed: ${specifier}`);
  }
  return path.resolve(resolved);
}

async function packageRootForDependency(
  resolved: string,
  specifier: string,
): Promise<string | undefined> {
  if (specifier.startsWith(".") || path.isAbsolute(specifier)) {
    return undefined;
  }
  const packageName = packageNameFromSpecifier(specifier);
  let current = path.dirname(resolved);
  while (true) {
    const manifest = path.join(current, "package.json");
    try {
      const parsed = JSON.parse(
        await readBoundedUtf8(
          manifest,
          MAXIMUM_PACKAGE_JSON_BYTES,
          "extension package manifest",
        ),
      ) as { name?: unknown };
      if (parsed.name === packageName) {
        return await exactRealDirectory(current, "extension package root");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(`Agent extension package ${packageName} has no safe root`);
}

async function nearestPackageRoot(file: string): Promise<string | undefined> {
  let current = path.dirname(file);
  while (true) {
    const manifest = path.join(current, "package.json");
    try {
      const stat = await fs.promises.lstat(manifest);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new Error(`Unsafe extension package manifest ${manifest}`);
      }
      JSON.parse(await readBoundedUtf8(
        manifest,
        MAXIMUM_PACKAGE_JSON_BYTES,
        "extension package manifest",
      ));
      return await exactRealDirectory(current, "extension package root");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current || path.basename(current) === "extensions") {
      return undefined;
    }
    current = parent;
  }
}

function staticSpecifiers(source: string): string[] {
  const result = new Set<string>();
  for (const match of source.matchAll(IMPORT_SPECIFIER)) {
    const specifier = match[1]!;
    if (specifier.includes("\0") || specifier.length > 1_024) {
      throw new Error("Agent extension module specifier is invalid");
    }
    result.add(specifier);
  }
  return [...result].sort();
}

function relativeSpecifiers(source: string): string[] {
  return staticSpecifiers(source).filter(specifier =>
    specifier.startsWith("."));
}

function packageNameFromSpecifier(specifier: string): string {
  const parts = specifier.split("/");
  const name = specifier.startsWith("@")
    ? parts.slice(0, 2).join("/")
    : parts[0]!;
  if (
    !name
    || !/^(?:@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/iu.test(name)
  ) {
    throw new Error(`Invalid extension package specifier ${specifier}`);
  }
  return name;
}

function isNodeBuiltin(specifier: string): boolean {
  try {
    return REQUIRE.resolve(specifier) === specifier;
  } catch {
    return false;
  }
}

function virtualModuleSpecifier(specifier: string): boolean {
  return VIRTUAL_MODULES.has(specifier)
    || specifier.startsWith("@earendil-works/pi-coding-agent/")
    || specifier.startsWith("@mariozechner/pi-coding-agent/");
}

async function readUtf8Source(file: string): Promise<string> {
  const source = await fs.promises.readFile(file);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(source);
  } catch {
    throw new Error(`Agent extension source is not UTF-8: ${file}`);
  }
}

async function readBoundedUtf8(
  file: string,
  maximumBytes: number,
  label: string,
): Promise<string> {
  const stat = await fs.promises.lstat(file);
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || stat.nlink !== 1
    || stat.size > maximumBytes
  ) {
    throw new Error(`${label} is unsafe`);
  }
  const source = await fs.promises.readFile(file);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(source);
  } catch {
    throw new Error(`${label} is not UTF-8`);
  }
}

function containedSelectorPath(root: string, relative: string): string {
  safeRelative(relative, "agent extension selector");
  const target = path.resolve(root, relative);
  assertContained(path.resolve(root), target, "agent extension selector");
  return target;
}

function posixRelative(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (
    relative === ""
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error("Agent capsule path escapes its source root");
  }
  return safeRelative(relative.split(path.sep).join("/"), "capsule path");
}

function safeRelative(value: string, label: string): string {
  if (
    !value
    || path.posix.isAbsolute(value)
    || value !== value.replace(/\/+/gu, "/")
    || value.split("/").some(part => !part || part === "." || part === "..")
    || /[\u0000-\u001f\u007f\\:]/u.test(value)
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function assertContained(rootInput: string, targetInput: string, label: string): void {
  const root = path.resolve(rootInput);
  const target = path.resolve(targetInput);
  const relative = path.relative(root, target);
  if (
    relative === ""
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error(`${label} escapes its root`);
  }
}

async function exactRealDirectory(
  input: string,
  label: string,
): Promise<string> {
  const target = path.resolve(input);
  const [stat, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (!stat.isDirectory() || stat.isSymbolicLink() || real !== target) {
    throw new Error(`${label} must be a real directory`);
  }
  return target;
}

async function exactRegularFile(
  input: string,
  label: string,
): Promise<string> {
  const target = path.resolve(input);
  const [stat, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || stat.nlink !== 1
    || real !== target
  ) {
    throw new Error(`${label} must be a real single-link file`);
  }
  return target;
}

async function listRegularFiles(root: string): Promise<string[]> {
  const result: string[] = [];
  async function visit(directory: string, depth: number): Promise<void> {
    if (depth > MAXIMUM_DEPTH) {
      throw new Error("Agent capsule exceeds its directory depth bound");
    }
    const entries = await fs.promises.readdir(directory, {
      withFileTypes: true,
    });
    for (const entry of entries.sort((left, right) =>
      left.name.localeCompare(right.name))) {
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Agent capsule contains a symbolic link: ${target}`);
      }
      if (entry.isDirectory()) {
        await visit(target, depth + 1);
      } else if (entry.isFile()) {
        result.push(path.relative(root, target).split(path.sep).join("/"));
      } else {
        throw new Error(`Agent capsule contains a special file: ${target}`);
      }
      if (result.length > MAXIMUM_FILES + 1) {
        throw new Error("Agent capsule exceeds its file bound");
      }
    }
  }
  await visit(root, 0);
  return result.sort();
}

async function sha256File(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  const handle = await fs.promises.open(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const stream = handle.createReadStream({ autoClose: false });
    for await (const chunk of stream) hash.update(chunk as Buffer);
  } finally {
    await handle.close();
  }
  return `sha256:${hash.digest("hex")}`;
}

function plainRecord(value: unknown): value is Record<string, any> {
  return Boolean(value)
    && typeof value === "object"
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}
