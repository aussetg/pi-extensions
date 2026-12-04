import path from "node:path";
import type {
  AgentExecutorDescriptor,
  AgentThinkingLevel,
} from "../agents/executor.js";
import { AgentProfileRegistry, snapshotAgentProfile } from "../agents/profiles.js";
import {
  resolveAgentExtensionSelectors,
  bindAgentExtensionSources,
  agentExtensionSourceRootHash,
  completeAgentResourceCapsuleBinding,
  previewAgentResourceCapsule,
  snapshotAgentResourceModel,
} from "../agents/resource-capsule.js";
import { assertHostResearchConfigured } from "../agents/host-research.js";
import { AgentRouteRegistry, workflowRouteFile } from "../agents/routes.js";
import { resolveAgentTools } from "../agents/tool-policy.js";
import type { HostCommandExecutorDescriptor } from "../commands/executor.js";
import { privateCommandExecutorDescriptor } from "../commands/executor-descriptor.js";
import { workflowUsesPrivilegedWorkspace } from "../proposals/workflow-authority.js";
import { assertCommandEffectAllowed, CommandProfileRegistry } from "../commands/profiles.js";
import type { ParsedWorkflow } from "../definition/workflow-types.js";
import type { MeasurementEnvironmentDescriptor } from "../measurements/environment.js";
import { MeasurementProfileRegistry } from "../measurements/profiles.js";
import type { JsonObject } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { VerificationProfileRegistry } from "../verification/profiles.js";
import { discoverVerificationPackageRoots } from "../verification/package-resources.js";
import {
  workflowStaticEffectResources,
  type WorkflowStaticEffectResources,
} from "./effect-adapters.js";

export interface PrepareWorkflowResourcesOptions {
  workflow: ParsedWorkflow;
  definitionHash: string;
  cwd: string;
  includeProject: boolean;
  availableModels: readonly string[];
  defaultModel?: string;
  /** Registry candidates stay untrusted until their exact route is selected. */
  availableModelSnapshots: Readonly<Record<string, unknown>>;
  agentDir: string;
  thinking: AgentThinkingLevel;
  agentExecutor: AgentExecutorDescriptor;
  commandExecutor: HostCommandExecutorDescriptor;
  measurementEnvironment: MeasurementEnvironmentDescriptor;
}

export interface PreparedWorkflowResources {
  static: WorkflowStaticEffectResources;
  measurementProfiles: MeasurementProfileRegistry;
  routeSnapshotHash: string;
  contextIdentityHash: string;
}

/** Resolve every static descriptor and host protocol before a run directory is admitted. */
export async function prepareWorkflowResources(
  options: PrepareWorkflowResourcesOptions,
): Promise<PreparedWorkflowResources> {
  const commandExecutor = workflowUsesPrivilegedWorkspace(options.workflow.review.capabilities)
    ? privateCommandExecutorDescriptor() : options.commandExecutor;
  const profiles = new AgentProfileRegistry();
  await profiles.refresh(options.cwd, {
    includeProject: options.includeProject,
    userDir: path.join(options.agentDir, "agents"),
  });
  const invalidProfile = profiles.listInvalid()[0];
  if (invalidProfile) throw new Error(`Invalid agent profile ${invalidProfile.path}: ${invalidProfile.error}`);

  const agentSelectors = new Set(options.workflow.descriptors
    .filter(descriptor => descriptor.kind === "agent-task")
    .map(descriptor => descriptor.profile));

  const verifications = new VerificationProfileRegistry();
  if (options.workflow.review.verificationProfiles.length) {
    const packageRoots = await discoverVerificationPackageRoots(options.cwd, {
      includeProject: options.includeProject,
      agentDir: options.agentDir,
    });
    await verifications.refresh(options.cwd, {
      includeProject: options.includeProject,
      userDir: path.join(options.agentDir, "verifications"),
      packageRoots,
    });
  }
  const verificationProfiles = options.workflow.review.verificationProfiles.map(selector => verifications.resolve(selector));

  const snapshots = new Map<string, ReturnType<typeof snapshotAgentProfile>>();
  const selectorIds = new Map<string, string>();
  for (const selector of agentSelectors) {
    const profile = snapshotAgentProfile(profiles.resolve(selector));
    snapshots.set(profile.id, profile);
    selectorIds.set(selector, profile.id);
  }
  if (snapshots.size && (!options.defaultModel || !options.availableModels.includes(options.defaultModel))) {
    throw new Error("Workflow agent resources require one exact available default model");
  }
  const routes = new AgentRouteRegistry();
  if (snapshots.size) {
    await routes.refresh({
      filePath: workflowRouteFile(options.agentDir),
      defaults: Object.fromEntries([...snapshots.keys()].map(id => [id, {
        model: options.defaultModel!, thinking: options.thinking,
      }])),
    });
  }
  const routeSnapshot = routes.snapshot([...snapshots.keys()], options.availableModels);
  const routesByProfile = new Map(routeSnapshot.routes.map(route => [route.profileId, route]));
  const capsuleBindings = new Map<string, JsonObject>();
  for (const profile of snapshots.values()) {
    const route = routesByProfile.get(profile.id);
    if (!route) throw new Error(`No exact route for ${profile.id}`);
    const model = options.availableModelSnapshots[route.model];
    if (!model) {
      throw new Error(`Model ${route.model} lacks a credential-blind snapshot`);
    }
    const extensions = await bindAgentExtensionSources(
      await resolveAgentExtensionSelectors({
        cwd: options.cwd,
        agentDir: options.agentDir,
        includeProject: options.includeProject,
        selectors: profile.extensions,
      }),
    );
    const resourceModel = snapshotAgentResourceModel(model);
    const sourceRootHash = agentExtensionSourceRootHash(extensions);
    const preview = await previewAgentResourceCapsule({
      extensions,
      models: [resourceModel],
    });
    capsuleBindings.set(profile.id, jsonObject(
      completeAgentResourceCapsuleBinding({
        extensions,
        model: resourceModel,
        capsuleHash: preview.capsuleHash,
        sourceRootHash,
      }),
    ));
  }

  const agentBindings: Record<string, { selector: string; authority: JsonObject }> = {};
  for (const descriptor of options.workflow.descriptors.filter(value => value.kind === "agent-task")) {
    const profileId = selectorIds.get(descriptor.profile)!;
    const profile = snapshots.get(profileId)!;
    const route = routesByProfile.get(profileId);
    if (!route) throw new Error(`No exact route for ${descriptor.profile}`);
    const tools = resolveAgentTools(profile, {
      access: descriptor.access,
      network: descriptor.network,
    }, options.agentExecutor);
    if (tools.some(tool => tool.name === "web_search")) assertHostResearchConfigured(options.agentDir);
    const capsule = capsuleBindings.get(profileId);
    if (!capsule) throw new Error(`No resource capsule for ${descriptor.profile}`);
    agentBindings[descriptor.identity.sourceSite] = {
      selector: descriptor.profile,
      authority: jsonObject({
        profile,
        route,
        tools,
        executor: options.agentExecutor,
        capsule,
        profileHash: profile.hash,
        routeHash: route.hash,
        capsuleHash: capsule.hash,
      }),
    };
  }

  const commands = new CommandProfileRegistry();
  if (options.workflow.review.commandProfiles.length) {
    await commands.refresh(options.cwd, {
      includeProject: options.includeProject,
      userDir: path.join(options.agentDir, "commands"),
    });
  }
  const commandBindings: Record<string, { selector: string; authority: JsonObject }> = {};
  for (const descriptor of options.workflow.descriptors.filter(value => value.kind === "command-task")) {
    const profile = commands.resolve(descriptor.profile);
    assertCommandEffectAllowed(profile, descriptor.effect);
    commandBindings[descriptor.identity.sourceSite] = {
      selector: descriptor.profile,
      authority: jsonObject({
        profile,
        executor: commandExecutor,
        profileHash: profile.hash,
        executorHash: stableHash(commandExecutor),
      }),
    };
  }

  const verificationBindings: Record<string, { selector: string; authority: JsonObject }> = {};
  for (const profile of verificationProfiles) {
    const environmentHash = stableHash({
      profileHash: profile.hash,
      commandExecutor,
    });
    verificationBindings[profile.id] = {
      selector: profile.id,
      authority: jsonObject({
        profile,
        commandExecutor,
        profileHash: profile.hash,
        environmentHash,
      }),
    };
  }

  const usesMeasurements = options.workflow.operations.some(operation =>
    operation.method === "measureProposal");
  const measurements = new MeasurementProfileRegistry();
  if (usesMeasurements) {
    await measurements.refresh(options.cwd, {
      includeProject: options.includeProject,
      userDir: path.join(options.agentDir, "measurements"),
    });
  }
  const staticMeasurements = Object.fromEntries(options.workflow.review.measurementProfiles.map(selector => {
    const profile = measurements.resolve(selector);
    return [selector, profile];
  }));
  const resources = workflowStaticEffectResources({
    workflow: options.workflow,
    definitionHash: options.definitionHash,
    agents: agentBindings,
    commands: commandBindings,
    verifications: verificationBindings,
    measurements: staticMeasurements,
    ...(usesMeasurements ? {
      measurementRuntime: {
        executor: commandExecutor as unknown as JsonObject,
        environment: options.measurementEnvironment as unknown as JsonObject,
      },
    } : {}),
  });
  return {
    static: resources,
    measurementProfiles: measurements,
    routeSnapshotHash: routeSnapshot.hash,
    contextIdentityHash: stableHash({
      definitionHash: options.definitionHash,
      staticResourcesHash: resources.hash,
      routeSnapshotHash: routeSnapshot.hash,
      capsuleBindingsHash: stableHash(
        [...new Map(
          [...capsuleBindings.values()].map(capsule => [
            String(capsule.hash),
            capsule,
          ]),
        ).entries()].sort(([left], [right]) =>
          left.localeCompare(right)),
      ),
    }),
  };
}

function jsonObject(value: unknown): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
