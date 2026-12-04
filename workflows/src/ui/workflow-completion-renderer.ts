import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import type {
  WorkflowProjectionIssue,
} from "../projection/types.js";
import { sanitizeRenderedLine } from "../utils/truncate.js";
import type { JsonValue } from "../types.js";
import { renderResult, wrap } from "./workflow-receipt.js";
import {
  workflowProjectionIssueHeadline,
} from "./workflow-run-presentation.js";

/** Render model-bound completion context with Pi's custom-message language. */
export function registerWorkflowCompletionRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer(
    "workflow-completion",
    (message, { outputPad, expanded }, theme) => {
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
        : details.attention.length
          ? "warning"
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
        const reason = details.reasonSummary;
        box.addChild(indented(width => wrap(reason, width).map(line => theme.fg("error", line))));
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
      for (const item of details.attention) {
        box.addChild(indented(width => wrap(item, width).map(line => theme.fg("warning", line))));
      }
      if (details.result !== undefined) {
        const result = details.result;
        // The same fields the receipt shows, drawn at the box's width.
        box.addChild({
          render: (width: number) => ["", ...renderResult(result, { width, expanded, theme })],
          invalidate: () => {},
        });
      }
      return box;
    },
  );
}

/** Two-column indent that wrapped lines keep. */
function indented(lines: (width: number) => string[]) {
  return {
    render: (width: number) => lines(Math.max(8, width - 2)).map(line => `  ${line}`),
    invalidate: () => {},
  };
}

interface WorkflowCompletionDetails {
  shortRunId: string;
  workflowName: string;
  status: string;
  reasonSummary?: string;
  projectionIssues: readonly WorkflowProjectionIssue[];
  attention: string[];
  createdAt: string;
  endedAt?: string;
  result?: JsonValue;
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
  const reasonSummary = typeof candidate.reasonSummary === "string"
    ? sanitizeRenderedLine(candidate.reasonSummary, 16_384)
    : undefined;
  // Private projections include the failure in their attention list too.
  // Compare at the attention limit so a truncated copy is not printed again.
  const seen = new Set(reasonSummary ? [sanitizeRenderedLine(reasonSummary, 2_048)] : []);
  return {
    shortRunId: candidate.shortRunId,
    workflowName: candidate.workflowName,
    status: candidate.status,
    createdAt: candidate.createdAt,
    projectionIssues: completionProjectionIssues(
      candidate.projectionIssues,
    ),
    attention: Array.isArray(candidate.attention) ? candidate.attention.slice(0, 16).flatMap(item => {
      const record = item && typeof item === "object" ? item as Record<string, unknown> : undefined;
      return typeof record?.summary === "string" ? [sanitizeRenderedLine(record.summary, 2_048)] : [];
    }).filter(summary => {
      if (seen.has(summary)) return false;
      seen.add(summary);
      return true;
    }) : [],
    ...(typeof candidate.endedAt === "string"
      ? { endedAt: candidate.endedAt }
      : {}),
    ...(reasonSummary === undefined ? {} : { reasonSummary }),
    ...(candidate.result === undefined ? {} : { result: candidate.result as JsonValue }),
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
