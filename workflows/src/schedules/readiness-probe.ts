import fs from "node:fs";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "../persistence/paths.js";
import type { JsonObject } from "../types.js";
import type {
  WorkflowScheduleReadinessCheck,
} from "./review.js";
import type {
  WorkflowScheduleReadinessProbe,
  WorkflowScheduleReadinessProbeInput,
} from "./service.js";

/**
 * Probe only things the standalone coordinator will actually inherit. Exact
 * credential values remain inside ModelRuntime or process memory and are
 * never included in readiness evidence.
 */
export class HostWorkflowScheduleReadinessProbe
implements WorkflowScheduleReadinessProbe {
  readonly agentDir: string;

  constructor(agentDir = getAgentDir()) {
    this.agentDir = path.resolve(agentDir);
  }

  async inspect(
    input: WorkflowScheduleReadinessProbeInput,
  ): Promise<readonly WorkflowScheduleReadinessCheck[]> {
    const checks = [
      await this.inspectProject(input),
      await this.inspectModels(input),
      inspectMediatedNetwork(input),
    ];
    return Object.freeze(checks);
  }

  private async inspectProject(
    input: WorkflowScheduleReadinessProbeInput,
  ): Promise<WorkflowScheduleReadinessCheck> {
    try {
      const [real, stat] = await Promise.all([
        fs.promises.realpath(input.project.root),
        fs.promises.stat(input.project.root, { bigint: true }),
        fs.promises.access(input.project.root, fs.constants.R_OK),
      ]);
      if (!stat.isDirectory()
        || real !== input.project.root
        || stat.dev.toString() !== input.project.device
        || stat.ino.toString() !== input.project.inode) {
        return blocked(
          "project",
          "Scheduled project identity is unavailable or changed",
        );
      }
      return ready("project", "Scheduled project identity is readable");
    } catch {
      return blocked("project", "Scheduled project is not readable");
    }
  }

  private async inspectModels(
    input: WorkflowScheduleReadinessProbeInput,
  ): Promise<WorkflowScheduleReadinessCheck> {
    const pinned = pinnedModelIds(input.template);
    if (pinned.length === 0) {
      return ready(
        "provider-auth",
        "Workflow has no model-backed resources",
      );
    }
    try {
      const runtime = await ModelRuntime.create({
        authPath: path.join(this.agentDir, "auth.json"),
        modelsPath: path.join(this.agentDir, "models.json"),
        allowModelNetwork: false,
      });
      const available = new Set(
        (await runtime.getAvailable())
          .map(model => `${model.provider}/${model.id}`),
      );
      const missing = pinned.filter(model => !available.has(model));
      if (missing.length > 0) {
        return blocked(
          "provider-auth",
          `Pinned model credentials are unavailable for ${
            boundedModelList(missing)
          }`,
        );
      }
      return ready(
        "provider-auth",
        `Standalone credentials resolve ${pinned.length} pinned model${
          pinned.length === 1 ? "" : "s"
        }`,
      );
    } catch {
      return blocked(
        "provider-auth",
        "Standalone model credentials could not be resolved",
      );
    }
  }
}

function inspectMediatedNetwork(
  input: WorkflowScheduleReadinessProbeInput,
): WorkflowScheduleReadinessCheck {
  if (!input.template.invocation.review.usesMediatedNetwork) {
    return ready(
      "mediated-network",
      "Workflow does not request mediated network access",
    );
  }
  const value = process.env.PI_WORKFLOW_KAGI_API_KEY
    ?? process.env.KAGI_API_KEY;
  if (!value
    || value.length > 4_096
    || /[\u0000\r\n]/u.test(value)) {
    return blocked(
      "mediated-network",
      "Kagi credentials are unavailable for unattended research",
    );
  }
  return ready(
    "mediated-network",
    "Kagi credentials are available to the scheduler process",
  );
}

function pinnedModelIds(
  template: WorkflowScheduleReadinessProbeInput["template"],
): string[] {
  const result = new Set<string>();
  for (const binding of [
    ...Object.values(template.staticResources.agents),
    ...Object.values(template.staticResources.verifications),
  ]) {
    addRouteModel(result, binding.authority.route);
    const reviewer = record(binding.authority.reviewer);
    addRouteModel(result, reviewer?.route);
  }
  return [...result].sort();
}

function addRouteModel(result: Set<string>, value: unknown): void {
  const route = record(value);
  if (typeof route?.model === "string"
    && /^[^/\s]+\/[^/\s]+$/u.test(route.model)) {
    result.add(route.model);
  }
}

function record(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function ready(
  id: string,
  summary: string,
): WorkflowScheduleReadinessCheck {
  return { id, status: "ready", summary };
}

function blocked(
  id: string,
  summary: string,
): WorkflowScheduleReadinessCheck {
  return { id, status: "blocked", summary };
}

function boundedModelList(models: readonly string[]): string {
  const shown = models.slice(0, 4).join(", ");
  const suffix = models.length > 4
    ? `, and ${models.length - 4} more`
    : "";
  return Array.from(`${shown}${suffix}`).slice(0, 400).join("");
}
