import type { AgentExecutorDescriptor, AgentThinkingLevel } from "../agents/executor.js";
import type {
  AgentResourceCapsuleModel,
} from "../agents/resource-capsule.js";
import type { HostCommandExecutorDescriptor } from "../commands/executor.js";
import { deepFreezeJson } from "../definition/canonical-json.js";
import type { MeasurementEnvironmentDescriptor } from "../measurements/environment.js";
import {
  createWorkflowInvocationSnapshot,
  type WorkflowInvocationSnapshot,
  type WorkflowLaunchAuthority,
} from "../persistence/workflow-invocation.js";
import type { WorkflowDefinitionRef } from "../registry/structured-workflows.js";
import type { JsonObject, JsonValue } from "../types.js";
import type { WorkflowStaticEffectResources } from "./effect-adapters.js";
import { prepareWorkflowResources } from "./prepare-resources.js";

export interface PrepareWorkflowLaunchTemplateOptions {
  definition: WorkflowDefinitionRef;
  input: JsonObject;
  authority: WorkflowLaunchAuthority;
  cwd: string;
  projectTrusted: boolean;
  availableModels: readonly string[];
  availableModelSnapshots: Readonly<
    Record<string, AgentResourceCapsuleModel>
  >;
  agentDir: string;
  defaultModel?: string;
  thinking: AgentThinkingLevel;
  agentExecutor: AgentExecutorDescriptor;
  commandExecutor: HostCommandExecutorDescriptor;
  measurementEnvironment: MeasurementEnvironmentDescriptor;
}

/**
 * Exact session-independent authority needed to materialize one workflow run.
 * The live project snapshot is deliberately absent and remains fresh per run.
 */
export interface WorkflowLaunchTemplate {
  invocation: WorkflowInvocationSnapshot;
  staticResources: WorkflowStaticEffectResources;
  routeSnapshotHash: string;
  contextIdentityHash: string;
  /** Stored schedule-only immutable capsule source. */
  resourceCapsuleRoot?: string;
}

/**
 * Resolve and freeze every invocation and static resource before allocating a
 * run directory. Callers supply host/session choices as plain values; no Pi
 * extension context is retained by the resulting template.
 */
export async function prepareWorkflowLaunchTemplate(
  options: PrepareWorkflowLaunchTemplateOptions,
): Promise<WorkflowLaunchTemplate> {
  const prepared = await prepareWorkflowResources({
    workflow: options.definition.parsed,
    definitionHash: options.definition.definitionHash,
    cwd: options.cwd,
    includeProject: options.projectTrusted,
    availableModels: options.availableModels,
    availableModelSnapshots: options.availableModelSnapshots,
    agentDir: options.agentDir,
    ...(options.defaultModel ? { defaultModel: options.defaultModel } : {}),
    thinking: options.thinking,
    agentExecutor: options.agentExecutor,
    commandExecutor: options.commandExecutor,
    measurementEnvironment: options.measurementEnvironment,
  });
  const invocation = createWorkflowInvocationSnapshot(options.definition, options.input, {
    authority: options.authority,
    projectTrusted: options.projectTrusted,
    measurementProfiles: prepared.measurementProfiles,
  });
  return deepFreezeJson({
    invocation,
    staticResources: prepared.static,
    routeSnapshotHash: prepared.routeSnapshotHash,
    contextIdentityHash: prepared.contextIdentityHash,
  } as unknown as JsonValue) as unknown as WorkflowLaunchTemplate;
}
