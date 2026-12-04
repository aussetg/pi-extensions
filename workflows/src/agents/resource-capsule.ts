import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  AGENT_CAPSULE_PI_VERSION,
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

const MAXIMUM_FILES = 1;
const MAXIMUM_BYTES = 64 * 1024;
const MAXIMUM_DEPTH = 1;

export interface AgentExtensionSelector {
  namespace: "user" | "project" | "package";
  value: string;
}

export interface PreparedAgentResourceCapsule {
  manifest: AgentResourceCapsuleManifest;
  stagingRoot: string;
}

/** Worker extensions are deliberately unavailable, including trusted sources.
 * Refuse before package discovery, filesystem access or capsule publication. */
export async function resolveAgentExtensionSelectors(input: {
  cwd: string;
  agentDir: string;
  includeProject: boolean;
  selectors: readonly AgentExtensionSelector[];
}): Promise<Array<{ selector: string; entry: string }>> {
  if (input.selectors.length) throw new Error("Worker extensions are unsupported");
  return [];
}

export async function bindAgentExtensionSources(
  extensions: readonly { selector: string; entry: string }[],
): Promise<AgentResourceCapsuleBinding["extensions"]> {
  if (extensions.length) throw new Error("Worker extensions are unsupported");
  return [];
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
  if (input.extensions.length) throw new Error("Worker extensions are unsupported");
  const stagingRoot = path.resolve(input.stagingRoot);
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
  await fs.promises.mkdir(stagingRoot, { recursive: false, mode: 0o700 });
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
  const body: AgentResourceCapsuleManifestBody = {
    format: AGENT_RESOURCE_CAPSULE_FORMAT,
    formatVersion: AGENT_RESOURCE_CAPSULE_FORMAT_VERSION,
    piVersion: AGENT_CAPSULE_PI_VERSION,
    virtualModulesHash: agentCapsuleVirtualModulesHash(),
    extensions: [],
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
