import path from "node:path";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  AGENT_CAPSULE_PI_VERSION,
  agentCapsulePiVersion,
  agentCapsuleVirtualModulesHash,
} from "./resource-capsule-policy.js";

export const AGENT_RESOURCE_CAPSULE_FORMAT =
  "pi-workflow-agent-resource-capsule" as const;
export const AGENT_RESOURCE_CAPSULE_FORMAT_VERSION = 1 as const;
export const AGENT_RESOURCE_CAPSULE_MOUNT = "/runtime/capsule" as const;
export const AGENT_RESOURCE_CAPSULE_MANIFEST = "manifest.json" as const;
export const AGENT_RESOURCE_CAPSULE_MODELS = "models.json" as const;

const MAXIMUM_EXTENSIONS = 16;
const MAXIMUM_FILES = 32_768;
const MAXIMUM_FILE_BYTES = 64 * 1024 * 1024;
const MAXIMUM_BYTES = 512 * 1024 * 1024;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const NAME = /^[a-z][a-z0-9_-]{0,63}$/u;
const PACKAGE_NAME =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u;

export interface AgentResourceCapsuleModel {
  provider: string;
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    tiers?: Array<{
      inputTokensAbove: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }>;
  };
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: Record<string, string | null>;
  compat?: JsonObject;
}

export interface AgentResourceCapsuleFile {
  path: string;
  mode: number;
  bytes: number;
  sha256: string;
  owner: string;
}

export interface AgentResourceCapsuleExtension {
  selector: string;
  owner: string;
  entrypoint: string;
  sourceHash: string;
}

export interface AgentResourceCapsuleManifestBody {
  format: typeof AGENT_RESOURCE_CAPSULE_FORMAT;
  formatVersion: typeof AGENT_RESOURCE_CAPSULE_FORMAT_VERSION;
  piVersion: string;
  virtualModulesHash: string;
  extensions: AgentResourceCapsuleExtension[];
  models: AgentResourceCapsuleModel[];
  files: AgentResourceCapsuleFile[];
  bytes: number;
}

export interface AgentResourceCapsuleManifest
extends AgentResourceCapsuleManifestBody {
  capsuleHash: string;
}

export interface AgentResourceCapsuleBinding {
  extensions: Array<{
    selector: string;
    entry: string;
    entryHash: string;
  }>;
  model: AgentResourceCapsuleModel;
  capsuleHash: string;
  hash: string;
  sourceRootHash: string;
  piVersion: string;
  virtualModulesHash: string;
}

export function completeAgentResourceCapsuleBinding(input: {
  extensions: AgentResourceCapsuleBinding["extensions"];
  model: AgentResourceCapsuleModel;
  capsuleHash: string;
  sourceRootHash: string;
}): AgentResourceCapsuleBinding {
  const body = {
    extensions: input.extensions,
    model: snapshotAgentResourceModel(input.model),
    capsuleHash: input.capsuleHash,
    sourceRootHash: input.sourceRootHash,
    piVersion: agentCapsulePiVersion(),
    virtualModulesHash: agentCapsuleVirtualModulesHash(),
  };
  return {
    ...body,
    hash: stableHash(body),
  };
}

export function agentExtensionSourceRootHash(
  extensions: readonly {
    selector: string;
    entry: string;
    entryHash: string;
  }[],
): string {
  return stableHash(extensions.map(extension => ({
    selector: extension.selector,
    entry: extension.entry,
    entryHash: extension.entryHash,
  })));
}

export function agentResourceCapsuleId(capsuleHash: string): string {
  if (!HASH.test(capsuleHash)) {
    throw new TypeError("Agent resource capsule hash is invalid");
  }
  return `capsule_${capsuleHash.slice(7, 39)}`;
}

export function assertAgentResourceCapsuleManifest(
  input: unknown,
): AgentResourceCapsuleManifest {
  if (!plainRecord(input)) {
    throw new TypeError("Agent resource capsule manifest is invalid");
  }
  const value = input;
  const keys = [
    "bytes",
    "capsuleHash",
    "extensions",
    "files",
    "format",
    "formatVersion",
    "models",
    "piVersion",
    "virtualModulesHash",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== AGENT_RESOURCE_CAPSULE_FORMAT
    || value.formatVersion !== AGENT_RESOURCE_CAPSULE_FORMAT_VERSION
    || value.piVersion !== AGENT_CAPSULE_PI_VERSION
    || value.virtualModulesHash !== agentCapsuleVirtualModulesHash()
    || !Array.isArray(value.extensions)
    || !Array.isArray(value.models)
    || value.models.length !== 1
    || !Array.isArray(value.files)
    || !Number.isSafeInteger(value.bytes)
    || (value.bytes as number) < 0
    || (value.bytes as number) > MAXIMUM_BYTES
    || typeof value.capsuleHash !== "string"
    || !HASH.test(value.capsuleHash)
  ) {
    throw new TypeError("Agent resource capsule manifest changed authority");
  }
  const extensions = value.extensions.map(normalizeExtension);
  const models = value.models.map(snapshotAgentResourceModel);
  const files = value.files.map(normalizeFile);
  const modelsFile = files.find(file =>
    file.path === AGENT_RESOURCE_CAPSULE_MODELS
    && file.owner === "models");
  if (
    extensions.length > MAXIMUM_EXTENSIONS
    || files.length > MAXIMUM_FILES
    || !modelsFile
    || modelsFile.mode !== 0o400
    || files.reduce((total, file) => total + file.bytes, 0) !== value.bytes
    || !uniquelySorted(files.map(file => file.path))
    || new Set(extensions.map(extension => extension.entrypoint)).size
      !== extensions.length
    || new Set(extensions.map(extension => extension.owner)).size
      !== extensions.length
    || extensions.some((extension, index) =>
      extension.owner
        !== `extension-${String(index).padStart(2, "0")}`)
    || extensions.some(extension =>
      !files.some(file =>
        file.path === extension.entrypoint
        && file.sha256 === extension.sourceHash
        && file.owner === extension.owner)
      || !files.some(file => file.owner === extension.owner))
    || files.some(file => {
      if (file.owner === "models") {
        return file.path !== AGENT_RESOURCE_CAPSULE_MODELS;
      }
      if (file.owner.startsWith("extension-")) {
        return !file.path.startsWith(`extensions/${file.owner}/`);
      }
      if (file.owner.startsWith("package:")) {
        const packageName = file.owner.slice("package:".length);
        const packagePath = `node_modules/${packageName}/`;
        return (
          !PACKAGE_NAME.test(packageName)
          || (
            !file.path.startsWith(packagePath)
            && !file.path.includes(`/${packagePath}`)
          )
        );
      }
      return true;
    })
  ) {
    throw new TypeError("Agent resource capsule inventory is invalid");
  }
  const body: AgentResourceCapsuleManifestBody = {
    format: AGENT_RESOURCE_CAPSULE_FORMAT,
    formatVersion: AGENT_RESOURCE_CAPSULE_FORMAT_VERSION,
    piVersion: AGENT_CAPSULE_PI_VERSION,
    virtualModulesHash: value.virtualModulesHash,
    extensions,
    models,
    files,
    bytes: value.bytes as number,
  };
  if (stableHash(body) !== value.capsuleHash) {
    throw new TypeError("Agent resource capsule hash is invalid");
  }
  return structuredClone({
    ...body,
    capsuleHash: value.capsuleHash,
  }) as AgentResourceCapsuleManifest;
}

export function snapshotAgentResourceModel(
  input: unknown,
): AgentResourceCapsuleModel {
  if (!plainRecord(input)) {
    throw new TypeError("Agent resource model snapshot is invalid");
  }
  const model = input;
  for (const field of ["provider", "id", "name", "api", "baseUrl"]) {
    if (
      typeof model[field] !== "string"
      || !(model[field] as string).trim()
      || (model[field] as string).length > 4_096
      || /[\u0000-\u001f\u007f]/u.test(model[field] as string)
    ) {
      throw new TypeError(`Agent resource model ${field} is invalid`);
    }
  }
  if (
    !NAME.test(model.provider as string)
    || typeof model.reasoning !== "boolean"
    || !Array.isArray(model.input)
    || model.input.length < 1
    || model.input.some(value => value !== "text" && value !== "image")
    || new Set(model.input).size !== model.input.length
    || !plainRecord(model.cost)
    || !positiveInteger(model.contextWindow)
    || !positiveInteger(model.maxTokens)
  ) {
    throw new TypeError("Agent resource model changed shape");
  }
  const cost = model.cost;
  const normalizedCost = {
    input: finiteNonnegative(cost.input, "model input cost"),
    output: finiteNonnegative(cost.output, "model output cost"),
    cacheRead: finiteNonnegative(cost.cacheRead, "model cache-read cost"),
    cacheWrite: finiteNonnegative(cost.cacheWrite, "model cache-write cost"),
    ...(cost.tiers === undefined
      ? {}
      : {
          tiers: normalizeCostTiers(cost.tiers),
        }),
  };
  const thinkingLevelMap = model.thinkingLevelMap === undefined
    ? undefined
    : normalizeStringMap(model.thinkingLevelMap, true);
  const compat = model.compat === undefined
    ? undefined
    : credentialBlindCompat(model.compat);
  return {
    provider: model.provider as string,
    id: model.id as string,
    name: model.name as string,
    api: model.api as string,
    baseUrl: model.baseUrl as string,
    reasoning: model.reasoning,
    input: [...model.input] as Array<"text" | "image">,
    cost: normalizedCost,
    contextWindow: model.contextWindow as number,
    maxTokens: model.maxTokens as number,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(compat ? { compat } : {}),
  };
}

export function assertAgentResourceCapsuleBinding(
  input: unknown,
): AgentResourceCapsuleBinding {
  if (
    !plainRecord(input)
    || Object.keys(input).sort().join(",")
      !== "capsuleHash,extensions,hash,model,piVersion,sourceRootHash,virtualModulesHash"
    || !Array.isArray(input.extensions)
    || input.extensions.length > MAXIMUM_EXTENSIONS
    || typeof input.hash !== "string"
    || !HASH.test(input.hash)
    || typeof input.capsuleHash !== "string"
    || !HASH.test(input.capsuleHash)
    || typeof input.sourceRootHash !== "string"
    || !HASH.test(input.sourceRootHash)
    || input.piVersion !== agentCapsulePiVersion()
    || input.virtualModulesHash !== agentCapsuleVirtualModulesHash()
  ) {
    throw new TypeError("Agent resource capsule binding is invalid");
  }
  const extensions = input.extensions.map(entry => {
    if (
      !plainRecord(entry)
      || Object.keys(entry).sort().join(",")
        !== "entry,entryHash,selector"
      || typeof entry.selector !== "string"
      || entry.selector.length < 3
      || entry.selector.length > 1_024
      || typeof entry.entry !== "string"
      || !path.isAbsolute(entry.entry)
      || typeof entry.entryHash !== "string"
      || !HASH.test(entry.entryHash)
    ) {
      throw new TypeError("Agent resource capsule extension binding is invalid");
    }
    return {
      selector: entry.selector,
      entry: path.resolve(entry.entry),
      entryHash: entry.entryHash,
    };
  });
  const model = snapshotAgentResourceModel(input.model);
  if (agentExtensionSourceRootHash(extensions) !== input.sourceRootHash) {
    throw new TypeError("Agent extension source-root hash is invalid");
  }
  if (stableHash({
    extensions,
    model,
    capsuleHash: input.capsuleHash,
    sourceRootHash: input.sourceRootHash,
    piVersion: input.piVersion,
    virtualModulesHash: input.virtualModulesHash,
  }) !== input.hash) {
    throw new TypeError("Agent resource capsule binding hash is invalid");
  }
  return structuredClone({
    extensions,
    model,
    capsuleHash: input.capsuleHash,
    hash: input.hash,
    sourceRootHash: input.sourceRootHash,
    piVersion: input.piVersion,
    virtualModulesHash: input.virtualModulesHash,
  });
}

function normalizeExtension(
  value: unknown,
): AgentResourceCapsuleExtension {
  if (!plainRecord(value)) {
    throw new TypeError("Agent capsule extension entry is invalid");
  }
  const keys = ["entrypoint", "owner", "selector", "sourceHash"];
  if (
    Object.keys(value).sort().join(",") !== keys.join(",")
    || typeof value.selector !== "string"
    || value.selector.length < 3
    || value.selector.length > 1_024
    || typeof value.owner !== "string"
    || !/^extension-[0-9]{2}$/u.test(value.owner)
    || typeof value.entrypoint !== "string"
    || safeRelative(value.entrypoint, "capsule entrypoint") !== value.entrypoint
    || typeof value.sourceHash !== "string"
    || !HASH.test(value.sourceHash)
  ) {
    throw new TypeError("Agent capsule extension entry changed shape");
  }
  return {
    selector: value.selector,
    owner: value.owner,
    entrypoint: value.entrypoint,
    sourceHash: value.sourceHash,
  };
}

function normalizeFile(value: unknown): AgentResourceCapsuleFile {
  if (!plainRecord(value)) {
    throw new TypeError("Agent capsule file entry is invalid");
  }
  const keys = ["bytes", "mode", "owner", "path", "sha256"];
  if (
    Object.keys(value).sort().join(",") !== keys.join(",")
    || typeof value.path !== "string"
    || safeRelative(value.path, "capsule file") !== value.path
    || typeof value.owner !== "string"
    || value.owner.length < 1
    || value.owner.length > 256
    || !Number.isSafeInteger(value.mode)
    || (value.mode !== 0o400 && value.mode !== 0o500)
    || !Number.isSafeInteger(value.bytes)
    || (value.bytes as number) < 0
    || (value.bytes as number) > MAXIMUM_FILE_BYTES
    || typeof value.sha256 !== "string"
    || !HASH.test(value.sha256)
  ) {
    throw new TypeError("Agent capsule file entry changed shape");
  }
  return {
    path: value.path,
    owner: value.owner,
    mode: value.mode as number,
    bytes: value.bytes as number,
    sha256: value.sha256,
  };
}

function credentialBlindCompat(value: unknown): JsonObject {
  if (!plainRecord(value)) {
    throw new TypeError("Agent resource model compatibility is invalid");
  }
  const normalize = (input: unknown, depth: number): JsonValue => {
    if (depth > 8) {
      throw new TypeError(
        "Agent resource model compatibility nesting is invalid",
      );
    }
    if (
      input === null
      || typeof input === "boolean"
      || (typeof input === "number" && Number.isFinite(input))
    ) {
      return input;
    }
    if (typeof input === "string") {
      if (
        input.length > 4_096
        || /[\u0000-\u001f\u007f]/u.test(input)
        || /\$\{|!\s*`|!\s*['"]|^(?:env|cmd|command):/iu.test(input)
      ) {
        throw new TypeError(
          "Agent resource model compatibility string is unsafe",
        );
      }
      return input;
    }
    if (Array.isArray(input)) {
      if (input.length > 64) {
        throw new TypeError(
          "Agent resource model compatibility array is invalid",
        );
      }
      return input.map(entry => normalize(entry, depth + 1));
    }
    if (!plainRecord(input) || Object.keys(input).length > 64) {
      throw new TypeError(
        "Agent resource model compatibility value is invalid",
      );
    }
    const result: JsonObject = {};
    for (const [key, entry] of Object.entries(input).sort(
      ([left], [right]) => left.localeCompare(right),
    )) {
      if (
        key.length < 1
        || key.length > 128
        || /[\u0000-\u001f\u007f]/u.test(key)
        || credentialBearingCompatKey(key)
      ) {
        throw new TypeError(
          "Agent resource model compatibility key is unsafe",
        );
      }
      result[key] = normalize(entry, depth + 1);
    }
    return result;
  };
  return normalize(value, 0) as JsonObject;
}

function credentialBearingCompatKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean)
    .map(word => word.toLowerCase());
  const joined = words.join("");
  return joined.includes("apikey")
    || words.some(word => [
      "auth",
      "authentication",
      "authorization",
      "bearer",
      "credential",
      "credentials",
      "header",
      "headers",
      "secret",
      "secrets",
      "token",
    ].includes(word));
}

function normalizeCostTiers(
  value: unknown,
): AgentResourceCapsuleModel["cost"]["tiers"] {
  if (!Array.isArray(value) || value.length > 16) {
    throw new TypeError("Agent resource model cost tiers are invalid");
  }
  return value.map(tier => {
    if (!plainRecord(tier) || !positiveInteger(tier.inputTokensAbove)) {
      throw new TypeError("Agent resource model cost tier is invalid");
    }
    return {
      inputTokensAbove: tier.inputTokensAbove as number,
      input: finiteNonnegative(tier.input, "model tier input cost"),
      output: finiteNonnegative(tier.output, "model tier output cost"),
      cacheRead: finiteNonnegative(
        tier.cacheRead,
        "model tier cache-read cost",
      ),
      cacheWrite: finiteNonnegative(
        tier.cacheWrite,
        "model tier cache-write cost",
      ),
    };
  });
}

function normalizeStringMap(
  value: unknown,
  nullable: boolean,
): Record<string, string | null> {
  if (!plainRecord(value) || Object.keys(value).length > 32) {
    throw new TypeError("Agent resource model map is invalid");
  }
  const result: Record<string, string | null> = {};
  for (const [key, entry] of Object.entries(value).sort(([left], [right]) =>
    left.localeCompare(right))) {
    if (
      !NAME.test(key)
      || (
        typeof entry !== "string"
        && !(nullable && entry === null)
      )
      || (
        typeof entry === "string"
        && (entry.length > 256 || /[\u0000-\u001f\u007f]/u.test(entry))
      )
    ) {
      throw new TypeError("Agent resource model map entry is invalid");
    }
    result[key] = entry as string | null;
  }
  return result;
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

function finiteNonnegative(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function positiveInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function uniquelySorted(values: readonly string[]): boolean {
  return values.every((value, index) =>
    index === 0 || values[index - 1]!.localeCompare(value) < 0);
}

function plainRecord(
  value: unknown,
): value is Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}
