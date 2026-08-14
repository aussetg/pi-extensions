import fs from "node:fs";
import path from "node:path";
import { deepFreezeJson } from "../definition/canonical-json.js";
import {
  workflowDefinitionHash,
} from "../definition/workflow-identity.js";
import {
  WORKFLOW_RUNTIME_API_DESCRIPTOR,
  WORKFLOW_RUNTIME_API_HASH,
} from "../definition/workflow-language.js";
import type { ParsedWorkflow } from "../definition/workflow-types.js";
import type { JsonValue } from "../types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type {
  PersistedWorkflowInvocation,
  WorkflowInvocationSnapshot,
  WorkflowMeasurementResourceBinding,
} from "./workflow-invocation.js";
import type {
  WorkflowRegistryPolicySnapshot,
} from "../registry/workflow-policy.js";

const SNAPSHOT_JSON_BYTES = 8 * 1024 * 1024;
const EXECUTABLE_BYTES = 2 * 1024 * 1024;
const SOURCE_BYTES = 512 * 1024;

/**
 * Read a proposal invocation only after the privileged run binding has tied
 * its snapshot, reviewed capabilities, and definition hash to the sealed
 * frontend. Built-ins also carry exact release-definition authority.
 */
export async function readAdmittedWorkflowInvocationSnapshot(
  runDirInput: string,
): Promise<WorkflowInvocationSnapshot> {
  const root = path.resolve(runDirInput);
  const context = path.join(root, "context");
  const [
    source,
    executableSource,
    persisted,
    policy,
    resources,
    runtimeApi,
  ] = await Promise.all([
    readText(path.join(root, "source.flow.ts"), SOURCE_BYTES),
    readText(path.join(context, "executable.js"), EXECUTABLE_BYTES),
    readCanonical<PersistedWorkflowInvocation>(
      path.join(context, "invocation.json"),
      SNAPSHOT_JSON_BYTES,
    ),
    readCanonical<WorkflowRegistryPolicySnapshot>(
      path.join(context, "registry-policy.json"),
      SNAPSHOT_JSON_BYTES,
    ),
    readCanonical<WorkflowMeasurementResourceBinding[]>(
      path.join(context, "invocation-resources.json"),
      SNAPSHOT_JSON_BYTES,
    ),
    readCanonical<unknown>(
      path.join(context, "runtime-api.json"),
      SNAPSHOT_JSON_BYTES,
    ),
  ]);
  if (
    stableJson(runtimeApi) !== stableJson({
      hash: WORKFLOW_RUNTIME_API_HASH,
      descriptor: WORKFLOW_RUNTIME_API_DESCRIPTOR,
    })
  ) {
    throw new Error("Admitted workflow runtime API changed identity");
  }
  const snapshot = {
    ...persisted,
    source,
    executableSource,
    policy,
    resources,
  } as WorkflowInvocationSnapshot;
  assertAdmittedWorkflowInvocationSnapshot(snapshot);
  return deepFreezeJson(
    snapshot as unknown as JsonValue,
  ) as unknown as WorkflowInvocationSnapshot;
}

export function reviewedWorkflowFromInvocationSnapshot(
  snapshot: WorkflowInvocationSnapshot,
): ParsedWorkflow {
  assertAdmittedWorkflowInvocationSnapshot(snapshot);
  return deepFreezeJson({
    fileName: `${snapshot.name}.flow.ts`,
    installedName: snapshot.name,
    source: snapshot.source,
    sourceHash: snapshot.sourceHash,
    strippedSource: snapshot.strippedSource,
    executableSource: snapshot.executableSource,
    metadata: {
      ...(snapshot.title ? { title: snapshot.title } : {}),
      description: snapshot.description,
      input: snapshot.inputSchema,
      output: snapshot.outputSchema,
      ...(snapshot.concurrency !== undefined
        ? { concurrency: snapshot.concurrency }
        : {}),
    },
    descriptors: snapshot.descriptors,
    operations: snapshot.operations,
    helpers: snapshot.helpers,
    review: snapshot.review,
    transform: snapshot.transform,
  } as unknown as JsonValue) as unknown as ParsedWorkflow;
}

export function assertAdmittedWorkflowInvocationSnapshot(
  snapshot: WorkflowInvocationSnapshot,
): void {
  if (
    !snapshot
    || typeof snapshot !== "object"
    || snapshot.runtimeApiHash !== WORKFLOW_RUNTIME_API_HASH
    || snapshot.workflowId !== `${snapshot.namespace}:${snapshot.name}`
    || sha256(snapshot.source) !== snapshot.sourceHash
    || sha256(snapshot.strippedSource)
      !== snapshot.transform?.strippedSourceHash
    || sha256(snapshot.executableSource) !== snapshot.executableSourceHash
    || snapshot.transform?.sourceHash !== snapshot.sourceHash
    || snapshot.transform?.executableSourceHash
      !== snapshot.executableSourceHash
    || snapshot.transform?.runtimeApiHash !== WORKFLOW_RUNTIME_API_HASH
    || stableHash(snapshot.input) !== snapshot.inputHash
    || stableHash(snapshot.resources) !== snapshot.resourcesHash
    || snapshot.policy?.hash !== snapshot.launch?.policyHash
  ) {
    throw new Error("Admitted workflow invocation changed authority");
  }
  const { source: _source, executableSource: _executable, policy: _policy,
    resources: _resources, snapshotHash, ...body } = snapshot;
  if (
    stableHash(body) !== snapshotHash
    || workflowDefinitionHash(snapshot.workflowId, {
      sourceHash: snapshot.sourceHash,
      metadata: {
        ...(snapshot.title ? { title: snapshot.title } : {}),
        description: snapshot.description,
        input: snapshot.inputSchema,
        output: snapshot.outputSchema,
        ...(snapshot.concurrency !== undefined
          ? { concurrency: snapshot.concurrency }
          : {}),
      },
      descriptors: snapshot.descriptors,
      operations: snapshot.operations,
      helpers: snapshot.helpers,
      review: snapshot.review,
      transform: snapshot.transform,
    }) !== snapshot.definitionHash
  ) {
    throw new Error("Admitted workflow reviewed program changed identity");
  }
}

async function readCanonical<T>(
  target: string,
  maximumBytes: number,
): Promise<T> {
  const source = await readText(target, maximumBytes);
  const value = JSON.parse(source) as T;
  if (source !== `${stableJson(value)}\n`) {
    throw new Error(`Admitted workflow context is noncanonical: ${target}`);
  }
  return value;
}

async function readText(
  target: string,
  maximumBytes: number,
): Promise<string> {
  const status = await fs.promises.lstat(target);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || status.size > maximumBytes
  ) {
    throw new Error(`Admitted workflow context file is unsafe: ${target}`);
  }
  return await fs.promises.readFile(target, "utf8");
}
