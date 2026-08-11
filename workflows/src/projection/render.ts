import type { WorkflowRunProjection } from "./types.js";
import { boundedWorkflowProjectionText } from "./run-projection.js";

/** Plain deterministic inspector text shared by snapshots, headless output, and the future TUI adapter. */
export function renderWorkflowRunProjection(projection: WorkflowRunProjection): string[] {
  const origin = projection.origin.kind === "interactive"
    ? `${projection.origin.authority} · ${projection.origin.mode}`
    : `schedule · ${projection.origin.scheduleId.slice("schedule_".length, "schedule_".length + 8)}`;
  const lines = [
    `${projection.title ?? humanize(projection.workflowName)} · ${projection.status} · ${sumCounts(projection.operationCounts)} operations`,
    `launch · ${origin} · ${projection.launch.exposure} exposure · concurrency ${projection.safety.concurrency}`,
  ];

  for (const resource of projection.resources) {
    const roles = [...new Set(resource.outputs.map(output => `${output.role}:${output.output}`))].join(", ");
    const sites = new Set(resource.outputs.map(output => output.operationSite)).size;
    lines.push(`resource · ${resource.selector} · ${sites} measurement site${sites === 1 ? "" : "s"} · ${roles}`);
  }

  if (projection.operations.length) {
    lines.push("operations");
    for (const operation of projection.operations) {
      const lane = operation.laneKey ? `${operation.laneKey} · ` : "";
      const label = operation.title
        ?? (operation.descriptor?.binding ? humanize(operation.descriptor.binding) : undefined)
        ?? operation.descriptor?.profile
        ?? humanize(operation.kind);
      const operationLabel = label.toLowerCase() === operation.kind.replaceAll("-", " ")
        ? label
        : `${label} · ${operation.kind}`;
      const suffix = [
        operation.replay ? "replayed" : undefined,
        operation.checkpoint ? "checkpoint" : undefined,
      ].filter(Boolean).join(" · ");
      lines.push(`${"  ".repeat(Math.min(operation.depth + 1, 8))}${lane}${safe(operationLabel)} · ${operation.status}${suffix ? ` · ${suffix}` : ""}`);
    }
    if (projection.operationOmittedCount) lines.push(`  … ${projection.operationOmittedCount} operations omitted`);
  }

  if (projection.presentations.length) {
    lines.push("plans");
    for (const presentation of projection.presentations) {
      lines.push(
        `  ${safe(presentation.title ?? "Plan")} · ${
          presentation.status
        } · ${presentation.settledCount}/${presentation.totalCount}`,
      );
      if (presentation.omittedBefore) {
        lines.push(`    … ${presentation.omittedBefore} earlier items omitted`);
      }
      for (const item of presentation.items) {
        lines.push(
          `    ${safe(item.key)} · ${safe(item.label)} · ${item.status}`,
        );
      }
      if (presentation.omittedAfter) {
        lines.push(`    … ${presentation.omittedAfter} later items omitted`);
      }
    }
  }

  const liveAgents = projection.observability.attempts.filter(attempt =>
    attempt.agent && ["running", "waiting"].includes(attempt.status));
  for (const attempt of liveAgents) {
    const agent = attempt.agent!;
    const progress = agent.progress.message
      ?? agent.progress.currentTool
      ?? agent.lastEventType.replaceAll("-", " ");
    lines.push(`agent · ${agent.phase} · ${safe(progress)} · ${agent.progress.toolCount} tools · ${agent.progress.retries} retries`);
  }

  for (const attention of projection.attention) lines.push(`attention · ${attention.code} · ${safe(attention.summary)}`);
  return lines.map(line => safe(line, 4_096));
}

export function renderWorkflowRunProjectionText(projection: WorkflowRunProjection): string {
  return `${renderWorkflowRunProjection(projection).join("\n")}\n`;
}

function sumCounts(counts: WorkflowRunProjection["operationCounts"]): number {
  return Object.values(counts).reduce((total, value) => total + (value ?? 0), 0);
}
function humanize(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").replace(/[-_]+/gu, " ").replace(/(^|\s)\S/gu, part => part.toUpperCase());
}
function safe(value: unknown, maximum: number = 512): string { return boundedWorkflowProjectionText(value, maximum); }
