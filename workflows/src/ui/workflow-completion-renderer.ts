import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { boundedWorkflowProjectionText } from "../projection/run-projection.js";
import { StaticTextComponent } from "./simple-components.js";
import {
  formatWorkflowDuration,
  humanizeWorkflowName,
} from "./workflow-run-presentation.js";

/** Completion messages are hidden context; entries are the matching TUI-only event. */
export function registerWorkflowCompletionRenderers(pi: ExtensionAPI): void {
  // Suppress legacy display:true messages that were queued before completion
  // messages became hidden. Their matching durable entry remains visible.
  pi.registerMessageRenderer("workflow-completion", () => new StaticTextComponent([]));
  pi.registerEntryRenderer("workflow-completion", (entry, _options, theme) => {
    const data = entry.data as {
      shortRunId?: unknown;
      workflowId?: unknown;
      workflowName?: unknown;
      status?: unknown;
      createdAt?: unknown;
      endedAt?: unknown;
    } | undefined;
    const workflowId = typeof data?.workflowId === "string" ? data.workflowId : "workflow";
    const workflowName = typeof data?.workflowName === "string"
      ? data.workflowName
      : workflowId;
    const shortRunId = typeof data?.shortRunId === "string" ? data.shortRunId : "unknown";
    const status = typeof data?.status === "string" ? data.status : "settled";
    const presentation = completionPresentation(status);
    const elapsed = typeof data?.createdAt === "string" && typeof data?.endedAt === "string"
      ? ` · ${formatWorkflowDuration(data.createdAt, data.endedAt)}`
      : "";
    return new StaticTextComponent(
      `${theme.fg(presentation.color, presentation.glyph)} ${
        theme.bold(theme.fg("text", humanizeWorkflowName(workflowName)))
      } · ${theme.fg("dim", shortRunId)} · ${
        theme.fg(presentation.color, boundedWorkflowProjectionText(status, 64))
      }${theme.fg("dim", elapsed)}`,
      { preserveAnsi: true },
    );
  });
}

function completionPresentation(status: string): {
  glyph: string;
  color: "success" | "error" | "muted";
} {
  if (status === "completed") return { glyph: "✓", color: "success" };
  if (status === "failed") return { glyph: "×", color: "error" };
  return { glyph: "■", color: "muted" };
}
