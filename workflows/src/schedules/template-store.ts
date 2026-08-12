import fs from "node:fs";
import path from "node:path";
import { deepFreezeJson } from "../definition/canonical-json.js";
import { parseWorkflow } from "../definition/workflow-frontend.js";
import { assertHash } from "../persistence/run-database-codec.js";
import {
  assertWorkflowInvocationSnapshot,
  readWorkflowInvocationSnapshot,
  writeWorkflowInvocationSnapshot,
} from "../persistence/workflow-invocation.js";
import { readBoundedTextFile } from "../persistence/safe-paths.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  assertWorkflowStaticEffectResources,
  type WorkflowStaticEffectResources,
} from "../runtime/effect-adapters.js";
import type { WorkflowLaunchTemplate } from "../runtime/workflow-launch-template.js";
import type { WorkflowScheduleLaunchTemplateBinding } from "./types.js";
import {
  agentResourceCapsuleId,
  assertAgentResourceCapsuleBinding,
  prepareAgentResourceCapsule,
  verifyAgentResourceCapsule,
} from "../agents/resource-capsule.js";

const STATIC_RESOURCES_BYTES = 16 * 1024 * 1024;
const TEMPLATE_MANIFEST_BYTES = 16 * 1024;

interface WorkflowScheduleTemplateManifest {
  routeSnapshotHash: string;
  contextIdentityHash: string;
}

export function workflowScheduleLaunchTemplateBinding(
  template: WorkflowLaunchTemplate,
): WorkflowScheduleLaunchTemplateBinding {
  assertWorkflowLaunchTemplate(template);
  const body = {
    workflowId: template.invocation.workflowId,
    workflowName: template.invocation.name,
    sourceHash: template.invocation.sourceHash,
    executableSourceHash: template.invocation.executableSourceHash,
    definitionHash: template.invocation.definitionHash,
    invocationSnapshotHash: template.invocation.snapshotHash,
    inputHash: template.invocation.inputHash,
    resourcesHash: template.invocation.resourcesHash,
    workflowRuntimeApiHash: template.invocation.runtimeApiHash,
    routeSnapshotHash: template.routeSnapshotHash,
    staticResourcesHash: template.staticResources.hash,
  };
  return deepFreezeJson({
    ...body,
    templateHash: stableHash(body),
  } as unknown as JsonValue) as unknown as WorkflowScheduleLaunchTemplateBinding;
}

export async function writeWorkflowScheduleLaunchTemplate(
  directoryInput: string,
  template: WorkflowLaunchTemplate,
): Promise<void> {
  const directory = path.resolve(directoryInput);
  const binding = workflowScheduleLaunchTemplateBinding(template);
  await writeWorkflowInvocationSnapshot(directory, template.invocation);
  const context = path.join(directory, "context");
  try {
    await fs.promises.mkdir(path.join(directory, "resources"), {
      mode: 0o700,
    });
    const capsules = new Map<string, ReturnType<
      typeof assertAgentResourceCapsuleBinding
    >>();
    for (const binding of [
      ...Object.values(template.staticResources.agents),
      ...Object.values(template.staticResources.verifications)
        .flatMap(binding => {
          const reviewer = binding.authority.reviewer;
          return reviewer && typeof reviewer === "object"
            && !Array.isArray(reviewer)
            ? [{ authority: reviewer }]
            : [];
        }),
    ]) {
      const capsule = assertAgentResourceCapsuleBinding(
        binding.authority.capsule,
      );
      capsules.set(capsule.capsuleHash, capsule);
    }
    for (const capsule of capsules.values()) {
      const capsuleId = agentResourceCapsuleId(capsule.capsuleHash);
      const prepared = await prepareAgentResourceCapsule({
        stagingRoot: path.join(directory, "resources", capsuleId),
        extensions: capsule.extensions,
        models: [capsule.model],
      });
      if (prepared.manifest.capsuleHash !== capsule.capsuleHash) {
        throw new Error("Scheduled agent resource capsule changed authority");
      }
    }
    await Promise.all([
      writeExclusiveCanonical(
        path.join(context, "static-resources.json"),
        template.staticResources,
      ),
      writeExclusiveCanonical(
        path.join(context, "launch-template.json"),
        {
          routeSnapshotHash: template.routeSnapshotHash,
          contextIdentityHash: template.contextIdentityHash,
        },
      ),
    ]);
    await syncDirectory(context);
    await syncDirectory(directory);
    const restored = await readWorkflowScheduleLaunchTemplate(directory);
    if (stableJson(workflowScheduleLaunchTemplateBinding(restored))
      !== stableJson(binding)) {
      throw new Error("Stored workflow schedule launch template changed authority");
    }
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readWorkflowScheduleLaunchTemplate(
  directoryInput: string,
): Promise<WorkflowLaunchTemplate> {
  const directory = path.resolve(directoryInput);
  await assertDirectory(directory, "Workflow schedule template root");
  await assertDirectory(path.join(directory, "context"), "Workflow schedule template context");
  const rootEntries = await fs.promises.readdir(directory);
  const exactRoot = ["context", "resources", "source.flow.ts"];
  if (rootEntries.sort().join(",") !== exactRoot.sort().join(",")) {
    throw new Error("Workflow schedule template root changed shape");
  }
  assertExactDirectoryEntries(path.join(directory, "context"), [
    "executable.js",
    "invocation-resources.json",
    "invocation.json",
    "launch-template.json",
    "registry-policy.json",
    "runtime-api.json",
    "static-resources.json",
  ]);
  const [invocation, staticResources, manifest] = await Promise.all([
    readWorkflowInvocationSnapshot(directory),
    readCanonical<WorkflowStaticEffectResources>(
      path.join(directory, "context", "static-resources.json"),
      STATIC_RESOURCES_BYTES,
    ),
    readCanonical<WorkflowScheduleTemplateManifest>(
      path.join(directory, "context", "launch-template.json"),
      TEMPLATE_MANIFEST_BYTES,
    ),
  ]);
  assertExactKeys(manifest, ["contextIdentityHash", "routeSnapshotHash"]);
  const template = deepFreezeJson({
    invocation,
    staticResources,
    routeSnapshotHash: manifest.routeSnapshotHash,
    contextIdentityHash: manifest.contextIdentityHash,
    resourceCapsuleRoot: path.join(directory, "resources"),
  } as unknown as JsonValue) as unknown as WorkflowLaunchTemplate;
  workflowScheduleLaunchTemplateBinding(template);
  await verifyStoredCapsules(directory, template);
  return template;
}

async function verifyStoredCapsules(
  directory: string,
  template: WorkflowLaunchTemplate,
): Promise<void> {
  const expected = new Set<string>();
  for (const binding of [
    ...Object.values(template.staticResources.agents),
    ...Object.values(template.staticResources.verifications)
      .flatMap(binding => {
        const reviewer = binding.authority.reviewer;
        return reviewer && typeof reviewer === "object"
          && !Array.isArray(reviewer)
          ? [{ authority: reviewer }]
          : [];
      }),
  ]) {
    const capsule = assertAgentResourceCapsuleBinding(
      binding.authority.capsule,
    );
    const capsuleId = agentResourceCapsuleId(capsule.capsuleHash);
    expected.add(capsuleId);
    await verifyAgentResourceCapsule(
      path.join(directory, "resources", capsuleId),
      capsule.capsuleHash,
    );
  }
  const actual = await fs.promises.readdir(
    path.join(directory, "resources"),
  );
  if (
    actual.length !== expected.size
    || actual.some(entry => !expected.has(entry))
  ) {
    throw new Error("Workflow schedule capsule surface changed authority");
  }
}

function assertWorkflowLaunchTemplate(template: WorkflowLaunchTemplate): void {
  if (!template || typeof template !== "object") {
    throw new TypeError("Workflow schedule launch template is invalid");
  }
  assertWorkflowInvocationSnapshot(template.invocation);
  if (template.invocation.launch.authority !== "schedule") {
    throw new TypeError("Workflow schedule launch template requires schedule authority");
  }
  assertHash(template.routeSnapshotHash, "workflow schedule route snapshot hash");
  assertHash(template.contextIdentityHash, "workflow schedule context identity hash");
  const workflow = parseWorkflow(template.invocation.source, {
    fileName: `${template.invocation.name}.flow.ts`,
  });
  assertWorkflowStaticEffectResources(workflow, template.staticResources);
  if (template.staticResources.definitionHash !== template.invocation.definitionHash) {
    throw new TypeError("Workflow schedule static resources use another definition");
  }
  const expectedContextIdentity = stableHash({
    definitionHash: template.invocation.definitionHash,
    staticResourcesHash: template.staticResources.hash,
    routeSnapshotHash: template.routeSnapshotHash,
    capsuleBindingsHash: stableHash(
      agentCapsuleBindings(template).sort(([left], [right]) =>
        left.localeCompare(right)),
    ),
  });
  if (template.contextIdentityHash !== expectedContextIdentity) {
    throw new TypeError("Workflow schedule context identity hash is corrupt");
  }
}

function agentCapsuleBindings(
  template: WorkflowLaunchTemplate,
): Array<[string, JsonValue]> {
  const bindings = new Map<string, JsonValue>();
  for (const binding of [
    ...Object.values(template.staticResources.agents),
    ...Object.values(template.staticResources.verifications)
      .flatMap(binding => {
        const reviewer = binding.authority.reviewer;
        return reviewer && typeof reviewer === "object"
          && !Array.isArray(reviewer)
          ? [{ authority: reviewer }]
          : [];
      }),
  ]) {
    const capsule = assertAgentResourceCapsuleBinding(
      binding.authority.capsule,
    );
    bindings.set(capsule.hash, capsule as unknown as JsonValue);
  }
  return [...bindings.entries()];
}

async function readCanonical<T>(file: string, maximumBytes: number): Promise<T> {
  const source = await readBoundedTextFile(file, maximumBytes);
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new Error(`Workflow schedule template file is not JSON: ${file}`); }
  if (source !== `${stableJson(value)}\n`) {
    throw new Error(`Workflow schedule template file is not canonical: ${file}`);
  }
  return value as T;
}

async function writeExclusiveCanonical(file: string, value: unknown): Promise<void> {
  const handle = await fs.promises.open(file, "wx", 0o600);
  try {
    await handle.writeFile(`${stableJson(value)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function assertDirectory(directory: string, label: string): Promise<void> {
  const stat = await fs.promises.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`${label} is unsafe`);
  }
}

async function assertExactDirectoryEntries(
  directory: string,
  expected: readonly string[],
): Promise<void> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const actual = entries.map(entry => entry.name).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length
    || actual.some((entry, index) => entry !== wanted[index])) {
    throw new Error(`Workflow schedule template has unexpected files: ${directory}`);
  }
  if (entries.some(entry => entry.isSymbolicLink())) {
    throw new Error(`Workflow schedule template contains a symlink: ${directory}`);
  }
}

function assertExactKeys(value: object, expected: readonly string[]): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length
    || actual.some((entry, index) => entry !== wanted[index])) {
    throw new Error("Workflow schedule template manifest has unexpected fields");
  }
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await fs.promises.open(directory, fs.constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}
