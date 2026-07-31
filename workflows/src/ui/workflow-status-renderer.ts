import type {
  ExtensionAPI,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type { WorkflowRunSummary } from "../runtime/named-workflow-types.js";
import { StaticTextComponent } from "./simple-components.js";
import {
  formatWorkflowDuration,
  humanizeWorkflowName,
  statusPresentation,
} from "./workflow-run-presentation.js";
import type { FlowProtocolEnvelope } from "./flow-protocol.js";

const ENTRY_TYPE = "workflow-status";
const MAXIMUM_RENDERED_RUNS = 20;

interface WorkflowStatusEntry {
  observedAt: string;
  runs: WorkflowRunSummary[];
}

/** Renders `/flow status` as a durable TUI card instead of a one-line notification. */
export function registerWorkflowStatusRenderer(pi: ExtensionAPI): void {
  pi.registerEntryRenderer(ENTRY_TYPE, (entry, _options, theme) => {
    const data = workflowStatusEntry(entry.data);
    return new StaticTextComponent(
      renderWorkflowStatus(data, theme),
      { preserveAnsi: true },
    );
  });
}

export function appendWorkflowStatus(
  pi: ExtensionAPI,
  envelope: FlowProtocolEnvelope,
): boolean {
  if (envelope.kind !== "flow-status"
    || envelope.projection
    || !Array.isArray(envelope.data)) {
    return false;
  }
  pi.appendEntry(ENTRY_TYPE, {
    observedAt: envelope.at,
    runs: envelope.data,
  });
  return true;
}

function renderWorkflowStatus(
  data: WorkflowStatusEntry,
  theme: Theme,
): string[] {
  const counts = statusCounts(data.runs);
  const lines = [
    theme.fg("accent", theme.bold("Workflow Status")),
    "",
    theme.bold(theme.fg("text", "Runs")),
    `${theme.fg("dim", "Total:".padEnd(12))}${theme.fg("text", String(data.runs.length))}`,
    `${theme.fg("dim", "Active:".padEnd(12))}${theme.fg("accent", String(counts.active))}`,
    `${theme.fg("dim", "Attention:".padEnd(12))}${theme.fg("warning", String(counts.attention))}`,
    `${theme.fg("dim", "Failed:".padEnd(12))}${theme.fg("error", String(counts.failed))}`,
    `${theme.fg("dim", "Completed:".padEnd(12))}${theme.fg("success", String(counts.completed))}`,
  ];

  if (data.runs.length) {
    lines.push("", theme.bold(theme.fg("text", "Recent Runs")));
    for (const run of data.runs.slice(0, MAXIMUM_RENDERED_RUNS)) {
      const presentation = statusPresentation(
        run.status === "corrupt" ? "failed" : run.status,
        run.status === "waiting",
      );
      lines.push(
        `${theme.fg(presentation.color, presentation.glyph)} ${
          theme.bold(theme.fg("text", humanizeWorkflowName(run.workflowName || run.workflowId)))
        }  ${theme.fg(presentation.color, run.status.toUpperCase())}`,
        `  ${theme.fg("dim", "Run:".padEnd(10))}${theme.fg("text", run.shortRunId)}`,
        `  ${theme.fg("dim", "Updated:".padEnd(10))}${
          theme.fg("text", `${age(run.updatedAt, data.observedAt)} · duration ${
            formatWorkflowDuration(run.createdAt, run.endedAt ?? data.observedAt)
          }`)
        }`,
      );
      const summary = reasonSummary(run.reason);
      if (summary) lines.push(`  ${theme.fg("dim", "Summary:".padEnd(10))}${theme.fg(
        run.status === "failed" || run.status === "corrupt" ? "error" : "text",
        summary,
      )}`);
      if (run.currentOperationId) {
        lines.push(`  ${theme.fg("dim", "Current:".padEnd(10))}${theme.fg("text", run.currentOperationId)}`);
      }
      lines.push("");
    }
    if (data.runs.length > MAXIMUM_RENDERED_RUNS) {
      lines.push(theme.fg(
        "dim",
        `… ${data.runs.length - MAXIMUM_RENDERED_RUNS} older runs omitted`,
      ));
    }
  }

  lines.push(
    theme.fg("dim", "Open the workflow console with /flow or Ctrl+Alt+W."),
  );
  return lines;
}

function workflowStatusEntry(value: unknown): WorkflowStatusEntry {
  const input = value && typeof value === "object" && !Array.isArray(value)
    ? value as { observedAt?: unknown; runs?: unknown }
    : {};
  const observedAt = typeof input.observedAt === "string"
    ? input.observedAt
    : new Date(0).toISOString();
  const runs = Array.isArray(input.runs)
    ? input.runs.filter(isWorkflowRunSummary)
    : [];
  return { observedAt, runs };
}

function isWorkflowRunSummary(value: unknown): value is WorkflowRunSummary {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const run = value as Partial<WorkflowRunSummary>;
  return typeof run.runId === "string"
    && typeof run.shortRunId === "string"
    && typeof run.workflowId === "string"
    && typeof run.workflowName === "string"
    && typeof run.status === "string"
    && new Set([
      "queued", "running", "waiting", "paused", "completed", "failed",
      "stopped", "corrupt",
    ]).has(run.status)
    && typeof run.revision === "number"
    && typeof run.createdAt === "string"
    && typeof run.updatedAt === "string";
}

function statusCounts(runs: readonly WorkflowRunSummary[]): {
  active: number;
  attention: number;
  failed: number;
  completed: number;
} {
  return {
    active: runs.filter(run => run.status === "queued" || run.status === "running").length,
    attention: runs.filter(run => run.status === "waiting" || run.status === "paused").length,
    failed: runs.filter(run => run.status === "failed" || run.status === "corrupt").length,
    completed: runs.filter(run => run.status === "completed").length,
  };
}

function reasonSummary(reason: WorkflowRunSummary["reason"]): string | undefined {
  if (!reason) return undefined;
  for (const key of ["summary", "message", "code"] as const) {
    const value = reason[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function age(start: string, end: string): string {
  return `${formatWorkflowDuration(start, end)} ago`;
}
