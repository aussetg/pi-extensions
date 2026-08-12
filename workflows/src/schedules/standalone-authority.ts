import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { sdkAgentWorkerDescriptor } from "../agents/sdk-descriptor.js";
import {
  snapshotAgentResourceModel,
} from "../agents/resource-capsule.js";
import { sandboxedCommandExecutorDescriptor } from "../commands/executor-descriptor.js";
import { HostMeasurementEnvironmentProvider } from "../measurements/environment.js";
import { WorkflowRegistry } from "../registry/structured-workflows.js";
import {
  validateWorkflowScheduleAuthority,
} from "./authority.js";
import {
  WorkflowScheduleLogicalError,
  workflowScheduleErrorMessage,
} from "./errors.js";
import type {
  WorkflowScheduleAuthorityValidator,
} from "./runner.js";
import type { StoredWorkflowSchedule } from "./store.js";

/**
 * Authority reconstruction shared by timer and startup workers. It loads no
 * ambient extension state and never permits model-catalog network access.
 */
export function createStandaloneWorkflowScheduleAuthority(
  agentDir: string,
): WorkflowScheduleAuthorityValidator {
  const registry = new WorkflowRegistry();
  const agentExecutor = sdkAgentWorkerDescriptor();
  const commandExecutor = sandboxedCommandExecutorDescriptor();
  const measurementEnvironment =
    new HostMeasurementEnvironmentProvider().describe();
  return Object.freeze({
    validate: async (stored: StoredWorkflowSchedule) => {
      let availableModels: string[];
      let availableModelSnapshots: Record<
        string,
        ReturnType<typeof snapshotAgentResourceModel>
      >;
      try {
        const modelRuntime = await ModelRuntime.create({
          authPath: path.join(agentDir, "auth.json"),
          modelsPath: path.join(agentDir, "models.json"),
          allowModelNetwork: false,
        });
        const models = await modelRuntime.getAvailable();
        availableModels = [...new Set(models
          .map(model => `${model.provider}/${model.id}`))].sort();
        availableModelSnapshots = Object.fromEntries(models.map(model => [
          `${model.provider}/${model.id}`,
          snapshotAgentResourceModel(model),
        ]));
      } catch (error) {
        throw new WorkflowScheduleLogicalError({
          code: "unattended-runtime-unavailable",
          summary: "Workflow schedule unattended model runtime is unavailable",
          retryable: true,
          details: { error: workflowScheduleErrorMessage(error) },
        }, { cause: error });
      }
      return await validateWorkflowScheduleAuthority({
        stored,
        registry,
        availableModels,
        availableModelSnapshots,
        agentDir,
        agentExecutor,
        commandExecutor,
        measurementEnvironment,
      });
    },
  });
}
