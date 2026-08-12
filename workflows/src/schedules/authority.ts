import fs from "node:fs";
import path from "node:path";
import type { AgentExecutorDescriptor, AgentThinkingLevel } from "../agents/executor.js";
import type {
  AgentResourceCapsuleModel,
} from "../agents/resource-capsule.js";
import type { HostCommandExecutorDescriptor } from "../commands/executor.js";
import type { MeasurementEnvironmentDescriptor } from "../measurements/environment.js";
import { projectRoot } from "../persistence/paths.js";
import {
  WorkflowRegistry,
  type WorkflowRegistryRefreshOptions,
} from "../registry/structured-workflows.js";
import {
  prepareWorkflowLaunchTemplate,
  type WorkflowLaunchTemplate,
} from "../runtime/workflow-launch-template.js";
import { isThinkingLevel } from "../thinking.js";
import { stableJson } from "../utils/stable-json.js";
import {
  WorkflowScheduleLogicalError,
  workflowScheduleErrorMessage,
} from "./errors.js";
import type { StoredWorkflowSchedule } from "./store.js";
import type { WorkflowScheduleProjectBinding } from "./types.js";

export interface ValidateWorkflowScheduleAuthorityOptions {
  stored: StoredWorkflowSchedule;
  registry: WorkflowRegistry;
  registryRefreshOptions?: Omit<WorkflowRegistryRefreshOptions, "includeProject">;
  availableModels: readonly string[];
  availableModelSnapshots: Readonly<
    Record<string, AgentResourceCapsuleModel>
  >;
  agentDir: string;
  agentExecutor: AgentExecutorDescriptor;
  commandExecutor: HostCommandExecutorDescriptor;
  measurementEnvironment: MeasurementEnvironmentDescriptor;
}

export interface ValidatedWorkflowScheduleAuthority {
  cwd: string;
}

interface PinnedRouteChoice {
  defaultModel?: string;
  thinking: AgentThinkingLevel;
}

/**
 * Rebuild live workflow/profile/route authority and require it to equal the
 * reviewed template. Ordinary project files remain deliberately fresh.
 */
export async function validateWorkflowScheduleAuthority(
  options: ValidateWorkflowScheduleAuthorityOptions,
): Promise<ValidatedWorkflowScheduleAuthority> {
  const { stored } = options;
  let cwd: string;
  try {
    cwd = await verifyWorkflowScheduleProject(stored.definition.project);
  } catch (error) {
    const unavailable = isProjectUnavailable(error);
    throw new WorkflowScheduleLogicalError({
      code: unavailable ? "project-unavailable" : "project-binding-drift",
      summary: unavailable
        ? "Workflow schedule project is temporarily unavailable"
        : "Workflow schedule project identity changed",
      retryable: unavailable,
      details: { error: workflowScheduleErrorMessage(error) },
    }, { blockSchedule: !unavailable, cause: error });
  }

  const choices = pinnedRouteChoices(stored.template);
  const available = new Set(options.availableModels);
  const missing = [...new Set(choices.flatMap(choice =>
    choice.defaultModel && !available.has(choice.defaultModel)
      ? [choice.defaultModel]
      : []))].sort();
  if (missing.length) {
    throw new WorkflowScheduleLogicalError({
      code: "model-unavailable",
      summary: "Pinned workflow schedule model is unavailable",
      retryable: true,
      details: { models: missing },
    });
  }

  let lastError: unknown;
  try {
    await options.registry.refresh(cwd, {
      ...options.registryRefreshOptions,
      includeProject: stored.definition.project.projectTrusted,
    });
    const definition = options.registry.resolve(
      stored.template.invocation.workflowId,
    );
    for (const choice of choices) {
      try {
        const rebuilt = await prepareWorkflowLaunchTemplate({
          definition,
          input: stored.template.invocation.input,
          authority: "schedule",
          cwd,
          projectTrusted: stored.definition.project.projectTrusted,
          availableModels: options.availableModels,
          availableModelSnapshots: options.availableModelSnapshots,
          agentDir: options.agentDir,
          ...(choice.defaultModel
            ? { defaultModel: choice.defaultModel }
            : {}),
          thinking: choice.thinking,
          agentExecutor: options.agentExecutor,
          commandExecutor: options.commandExecutor,
          measurementEnvironment: options.measurementEnvironment,
        });
        const {
          resourceCapsuleRoot: _resourceCapsuleRoot,
          ...storedAuthority
        } = stored.template;
        if (stableJson(rebuilt) === stableJson(storedAuthority)) {
          return Object.freeze({ cwd });
        }
      } catch (error) {
        lastError = error;
      }
    }
  } catch (error) {
    lastError = error;
  }

  throw new WorkflowScheduleLogicalError({
    code: "authority-drift",
    summary: "Reviewed workflow schedule authority changed",
    retryable: false,
    ...(lastError
      ? { details: { error: workflowScheduleErrorMessage(lastError) } }
      : {}),
  }, { blockSchedule: true, ...(lastError ? { cause: lastError } : {}) });
}

/**
 * Ensure a manual invocation comes from the schedule's project without
 * making the caller's current subdirectory part of schedule authority.
 */
export async function assertWorkflowScheduleContextProject(
  cwd: string,
  binding: WorkflowScheduleProjectBinding,
): Promise<void> {
  const current = await fs.promises.realpath(projectRoot(cwd));
  if (current !== binding.root) {
    throw new Error("Workflow schedule belongs to another project");
  }
}

async function verifyWorkflowScheduleProject(
  binding: WorkflowScheduleProjectBinding,
): Promise<string> {
  const root = path.resolve(binding.root);
  const cwd = binding.cwd === "." ? root : path.join(root, binding.cwd);
  const [rootReal, cwdReal, rootStat, cwdStat] = await Promise.all([
    fs.promises.realpath(root),
    fs.promises.realpath(cwd),
    fs.promises.lstat(root, { bigint: true }),
    fs.promises.lstat(cwd, { bigint: true }),
  ]);
  if (rootReal !== root
    || cwdReal !== cwd
    || !rootStat.isDirectory()
    || rootStat.isSymbolicLink()
    || !cwdStat.isDirectory()
    || cwdStat.isSymbolicLink()
    || rootStat.dev.toString() !== binding.device
    || rootStat.ino.toString() !== binding.inode) {
    throw new Error("Workflow schedule project binding no longer matches");
  }
  const detectedRoot = await fs.promises.realpath(projectRoot(cwd));
  if (detectedRoot !== root) {
    throw new Error("Workflow schedule project root changed");
  }
  return cwd;
}

function pinnedRouteChoices(
  template: WorkflowLaunchTemplate,
): readonly PinnedRouteChoice[] {
  const routes: Array<{ model: string; thinking: AgentThinkingLevel }> = [];
  for (const binding of Object.values(template.staticResources.agents)) {
    addRoute(routes, binding.authority.route);
  }
  for (const binding of Object.values(template.staticResources.verifications)) {
    const reviewer = record(binding.authority.reviewer);
    if (reviewer) addRoute(routes, reviewer.route);
  }
  if (!routes.length) return Object.freeze([{ thinking: "off" }]);
  const unique = new Map<string, PinnedRouteChoice>();
  for (const route of routes) {
    unique.set(`${route.model}\0${route.thinking}`, {
      defaultModel: route.model,
      thinking: route.thinking,
    });
  }
  return Object.freeze([...unique.values()].sort((left, right) =>
    `${left.defaultModel}\0${left.thinking}`
      .localeCompare(`${right.defaultModel}\0${right.thinking}`)));
}

function addRoute(
  target: Array<{ model: string; thinking: AgentThinkingLevel }>,
  value: unknown,
): void {
  const route = record(value);
  if (!route
    || typeof route.model !== "string"
    || !/^[^/\u0000-\u001f\u007f]+\/[^/\u0000-\u001f\u007f]+$/u.test(route.model)
    || !isThinkingLevel(route.thinking)) {
    throw new WorkflowScheduleLogicalError({
      code: "authority-corrupt",
      summary: "Stored workflow schedule route authority is invalid",
      retryable: false,
    }, { blockSchedule: true });
  }
  target.push({ model: route.model, thinking: route.thinking });
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isProjectUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT"
    || code === "EACCES"
    || code === "ESTALE"
    || code === "EIO";
}
