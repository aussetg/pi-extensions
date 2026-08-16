import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import type {
  WorkflowProjectionIssue,
} from "../projection/types.js";
import { sanitizeRenderedLine } from "../utils/truncate.js";
import { StaticTextComponent } from "./simple-components.js";
import {
  workflowProjectionIssueHeadline,
} from "./workflow-run-presentation.js";

/** Render model-bound completion context with Pi's custom-message language. */
export function registerWorkflowCompletionRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer(
    "workflow-completion",
    (message, { outputPad }, theme) => {
      const details = completionDetails(message.details);
      const box = new Box(
        outputPad,
        1,
        text => theme.bg("customMessageBg", text),
      );
      box.addChild(new Text(
        theme.fg(
          "customMessageLabel",
          theme.bold("workflow follow-up → model"),
        ),
        0,
        0,
      ));
      if (!details) return box;

      const statusColor = details.status === "failed"
        ? "error"
        : details.status === "completed"
          ? "success"
          : "muted";
      const elapsed = details.endedAt
        ? ` · ${formatElapsed(details.createdAt, details.endedAt)}`
        : "";
      box.addChild(new Text(
        `  ${theme.fg("customMessageText", humanize(details.workflowName))} · ${
          theme.fg("dim", details.shortRunId)
        } · ${theme.fg(statusColor, details.status)}${
          theme.fg("dim", elapsed)
        }`,
        0,
        0,
      ));
      if (details.reasonSummary) {
        box.addChild(new Text(
          `  ${theme.fg("error", details.reasonSummary)}`,
          0,
          0,
        ));
      }
      for (const issue of details.projectionIssues) {
        box.addChild(new Text(
          `  ${theme.fg("error", "×")} ${
            theme.fg(
              "error",
              workflowProjectionIssueHeadline(issue),
            )
          }\n    ${theme.fg("customMessageText", issue.summary)}`,
          0,
          0,
        ));
      }
      return box;
    },
  );
  // Older TUI-only completion entries and legacy delivery markers stay hidden.
  pi.registerEntryRenderer(
    "workflow-completion",
    () => new StaticTextComponent([]),
  );
  pi.registerEntryRenderer(
    "workflow-completion-state",
    () => new StaticTextComponent([]),
  );
}

interface WorkflowCompletionDetails {
  shortRunId: string;
  workflowName: string;
  status: string;
  reasonSummary?: string;
  projectionIssues: readonly WorkflowProjectionIssue[];
  createdAt: string;
  endedAt?: string;
}

function completionDetails(value: unknown): WorkflowCompletionDetails | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.shortRunId !== "string"
    || typeof candidate.workflowName !== "string"
    || typeof candidate.status !== "string"
    || typeof candidate.createdAt !== "string"
  ) {
    return undefined;
  }
  return {
    shortRunId: candidate.shortRunId,
    workflowName: candidate.workflowName,
    status: candidate.status,
    createdAt: candidate.createdAt,
    projectionIssues: completionProjectionIssues(
      candidate.projectionIssues,
    ),
    ...(typeof candidate.endedAt === "string"
      ? { endedAt: candidate.endedAt }
      : {}),
    ...(typeof candidate.reasonSummary === "string"
      ? {
          reasonSummary: sanitizeRenderedLine(
            candidate.reasonSummary,
            16_384,
          ),
        }
      : {}),
  };
}

function completionProjectionIssues(
  value: unknown,
): WorkflowProjectionIssue[] {
  if (!Array.isArray(value)) return [];
  const issues: WorkflowProjectionIssue[] = [];
  for (const entry of value.slice(0, 16)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const issue = entry as Record<string, unknown>;
    if (
      (issue.facetKind !== "worklist"
        && issue.facetKind !== "experiment-series")
      || typeof issue.code !== "string"
      || typeof issue.summary !== "string"
    ) {
      continue;
    }
    issues.push({
      facetKind: issue.facetKind,
      code: sanitizeRenderedLine(issue.code, 256),
      summary: sanitizeRenderedLine(issue.summary, 1_024),
      ...(typeof issue.facetId === "string"
        ? { facetId: sanitizeRenderedLine(issue.facetId, 512) }
        : {}),
      ...(typeof issue.operationId === "string"
        ? {
            operationId: sanitizeRenderedLine(
              issue.operationId,
              512,
            ),
          }
        : {}),
    });
  }
  return issues;
}

function humanize(value: string): string {
  return value
    .replace(/[-_]+/gu, " ")
    .replace(/\b\p{L}/gu, letter => letter.toLocaleUpperCase());
}

function formatElapsed(start: string, end: string): string {
  const elapsed = Math.max(0, Date.parse(end) - Date.parse(start));
  const seconds = Math.floor(elapsed / 1_000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m${
    (seconds % 60).toString().padStart(2, "0")
  }s`;
}
