import type {
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Key,
  matchesKey,
  wrapTextWithAnsi,
  type Component,
} from "@earendil-works/pi-tui";
import type {
  WorkflowCandidateProjection,
  WorkflowRunProjection,
} from "../projection/types.js";
import type { WorkflowHumanChallenge } from "../runtime/named-workflow-types.js";
import type { JsonValue } from "../types.js";
import {
  clamp,
  padToWidth,
  sanitizeRenderedLine,
  truncateToWidth,
  visibleWidth,
} from "../utils/truncate.js";
import { workflowDisplayName } from "./workflow-run-presentation.js";

const MINIMUM_ROWS = 16;
const MAXIMUM_ROWS = 28;
const DIALOG_CHROME_ROWS = 8;

export type WorkflowApplyDecision = "approve" | "reject" | "leave";

export interface WorkflowApprovalDialogOptions {
  projection: WorkflowRunProjection;
  challenge: WorkflowHumanChallenge;
  theme: WorkflowApprovalDialogTheme;
  viewportRows?: number;
  onDecision?: (decision: WorkflowApplyDecision) => void;
  onChange?: () => void;
}

export type WorkflowApprovalDialogTheme = Pick<Theme, "fg" | "bg" | "bold">;

interface DecisionChoice {
  decision: WorkflowApplyDecision;
  label: string;
  compact: string;
  color: "muted" | "error" | "success";
}

const DECISIONS: readonly DecisionChoice[] = Object.freeze([
  {
    decision: "leave",
    label: "Leave waiting",
    compact: "Leave",
    color: "muted",
  },
  {
    decision: "reject",
    label: "Reject candidate",
    compact: "Reject",
    color: "error",
  },
  {
    decision: "approve",
    label: "Approve & apply",
    compact: "Approve",
    color: "success",
  },
]);

/**
 * Deliberately decision-focused apply review.
 *
 * "Leave waiting" is selected by default, so an accidental Enter never
 * mutates the working tree.
 */
export class WorkflowApprovalDialogComponent implements Component {
  private viewportRows: number;
  private selected = 0;
  private offset = 0;
  private cachedWidth?: number;
  private cachedLines?: string[];

  constructor(private readonly options: WorkflowApprovalDialogOptions) {
    this.viewportRows = normalizeRows(options.viewportRows);
  }

  setViewportRows(rows: number): void {
    const normalized = normalizeRows(rows);
    if (normalized === this.viewportRows) return;
    this.viewportRows = normalized;
    this.changed();
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.options.onDecision?.("leave");
      return;
    }
    if (matchesKey(data, Key.left) || matchesKey(data, Key.shift("tab"))) {
      this.selected = clamp(this.selected - 1, 0, DECISIONS.length - 1);
      this.changed();
      return;
    }
    if (matchesKey(data, Key.right) || matchesKey(data, Key.tab)) {
      this.selected = clamp(this.selected + 1, 0, DECISIONS.length - 1);
      this.changed();
      return;
    }
    if (matchesKey(data, Key.home)) {
      this.selected = 0;
      this.changed();
      return;
    }
    if (matchesKey(data, Key.end)) {
      this.selected = DECISIONS.length - 1;
      this.changed();
      return;
    }
    if (matchesKey(data, Key.up) || matchesKey(data, "k")) {
      this.offset = Math.max(0, this.offset - 1);
      this.changed();
      return;
    }
    if (matchesKey(data, Key.down) || matchesKey(data, "j")) {
      this.offset++;
      this.changed();
      return;
    }
    if (matchesKey(data, Key.pageUp)) {
      this.offset = Math.max(0, this.offset - Math.max(1, this.viewportRows - 10));
      this.changed();
      return;
    }
    if (matchesKey(data, Key.pageDown)) {
      this.offset += Math.max(1, this.viewportRows - 10);
      this.changed();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      this.options.onDecision?.(DECISIONS[this.selected]!.decision);
    }
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, Math.trunc(width));
    if (this.cachedLines && this.cachedWidth === safeWidth) {
      return this.cachedLines;
    }

    const theme = this.options.theme;
    const innerWidth = safeWidth - 2;
    const contentWidth = Math.max(1, innerWidth - 2);
    const body = approvalBody(
      this.options.projection,
      this.options.challenge,
      contentWidth,
      theme,
    );
    const bodyRows = Math.max(1, this.viewportRows - 7);
    const maximumOffset = Math.max(0, body.length - bodyRows);
    this.offset = clamp(this.offset, 0, maximumOffset);
    const range = body.length > bodyRows
      ? `${this.offset + 1}–${Math.min(body.length, this.offset + bodyRows)}/${body.length}`
      : "";
    const projection = this.options.projection;
    const context = columns(
      `${theme.fg("warning", "●")} ${
        theme.bold(theme.fg("text", workflowDisplayName(projection)))
      } · ${theme.fg("dim", projection.shortRunId)}`,
      range
        ? theme.fg("dim", range)
        : theme.fg("warning", "WAITING"),
      innerWidth,
    );
    const visibleBody = body.slice(this.offset, this.offset + bodyRows);
    while (visibleBody.length < bodyRows) visibleBody.push("");

    this.cachedLines = [
      topBorder(safeWidth, "APPLY APPROVAL", theme),
      frameLine(context, safeWidth, theme),
      separator(safeWidth, theme),
      ...visibleBody.map(line =>
        frameLine(` ${truncateToWidth(line, contentWidth, "")} `, safeWidth, theme)),
      separator(safeWidth, theme),
      frameLine(decisionBar(innerWidth, this.selected, theme), safeWidth, theme),
      frameLine(
        theme.fg(
          "dim",
          " ←→ decision · ↑↓ details · Enter confirm · Esc leave waiting",
        ),
        safeWidth,
        theme,
      ),
      bottomBorder(safeWidth, theme),
    ].map(line => truncateToWidth(line, safeWidth, ""));
    this.cachedWidth = safeWidth;
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }

  private changed(): void {
    this.invalidate();
    this.options.onChange?.();
  }
}

/** Opens the rich review UI used by the workflow console. */
export async function showWorkflowApplyApproval(
  context: ExtensionContext,
  projection: WorkflowRunProjection,
  challenge: WorkflowHumanChallenge,
): Promise<WorkflowApplyDecision> {
  return await context.ui.custom<WorkflowApplyDecision>(
    (tui, theme, _keybindings, done) => {
      const component = new WorkflowApprovalDialogComponent({
        projection,
        challenge,
        theme,
        viewportRows: dialogRows(tui.terminal.rows),
        onDecision: done,
        onChange: () => tui.requestRender(),
      });
      return {
        render(width: number): string[] {
          component.setViewportRows(dialogRows(tui.terminal.rows));
          return component.render(width);
        },
        handleInput(data: string): void {
          component.handleInput(data);
        },
        invalidate(): void {
          component.invalidate();
        },
      };
    },
    {
      overlay: true,
      overlayOptions: {
        width: "82%",
        minWidth: 52,
        maxHeight: "80%",
        anchor: "center",
        margin: 1,
      },
    },
  );
}

function approvalBody(
  projection: WorkflowRunProjection,
  challenge: WorkflowHumanChallenge,
  width: number,
  theme: WorkflowApprovalDialogTheme,
): string[] {
  const candidate = approvalCandidate(projection, challenge);
  const interaction = projection.humanInteractions.find(item =>
    item.kind === "apply"
    && item.status === "waiting"
    && item.operationId === challenge.operationId);
  const lines = [
    ...wrapTextWithAnsi(
      theme.fg(
        "text",
        "Review the frozen candidate before changing working-tree files. Rejecting or leaving preserves its durable evidence.",
      ),
      width,
    ),
    "",
    section("Changes", candidate
      ? `${candidate.changedPathCount} path${candidate.changedPathCount === 1 ? "" : "s"}`
      : "candidate unavailable", theme),
  ];

  if (!candidate) {
    lines.push(theme.fg("warning", "  No candidate details are available."));
  } else if (!candidate.changedPathPreview.length) {
    lines.push(theme.fg("muted", "  No changed paths."));
  } else {
    for (const changedPath of candidate.changedPathPreview) {
      lines.push(truncateToWidth(
        `  ${theme.fg("warning", "•")} ${theme.fg("text", clean(changedPath, 1_024))}`,
        width,
      ));
    }
    const omitted = candidate.changedPathCount - candidate.changedPathPreview.length;
    if (omitted > 0) {
      lines.push(theme.fg("dim", `  … ${omitted} more changed path${omitted === 1 ? "" : "s"}`));
    }
  }

  lines.push(
    "",
    section(
      "Verification",
      candidate?.verification.length
        ? `${candidate.verification.filter(item => item.status === "passed").length}/${candidate.verification.length} passed`
        : "no checks",
      theme,
    ),
  );
  if (!candidate?.verification.length) {
    lines.push(theme.fg("warning", "  No verification evidence."));
  } else {
    for (const verification of candidate.verification) {
      const operation = projection.operations.find(item =>
        item.operationId === verification.operationId);
      const color = verification.status === "passed"
        ? "success"
        : verification.status === "failed"
          ? "error"
          : "warning";
      const glyph = verification.status === "passed"
        ? "✓"
        : verification.status === "failed"
          ? "×"
          : "!";
      lines.push(truncateToWidth(
        `  ${theme.fg(color, glyph)} ${
          theme.fg("text", clean(operation?.title ?? verification.verificationId, 512))
        } · ${theme.fg(color, verification.status)}`,
        width,
      ));
    }
  }

  lines.push(
    "",
    section("Exact binding", undefined, theme),
    approvalField("run", `${projection.runId} · revision ${projection.revision}`, width, theme),
    approvalField("operation", challenge.operationId, width, theme),
    ...(interaction?.approvalId
      ? [approvalField("approval", interaction.approvalId, width, theme)]
      : []),
    ...(candidate
      ? [
          approvalField("candidate", candidate.candidateId, width, theme),
          approvalField("object", candidate.finalObjectId, width, theme),
        ]
      : []),
    approvalField("challenge", challenge.token, width, theme),
  );
  return lines.map(line =>
    sanitizeRenderedLine(line, 16_384, { preserveAnsi: true }));
}

function approvalCandidate(
  projection: WorkflowRunProjection,
  challenge: WorkflowHumanChallenge,
): WorkflowCandidateProjection | undefined {
  const requested = textValue(challenge.request.candidateId);
  return (requested
    ? projection.candidates.find(candidate => candidate.candidateId === requested)
    : undefined)
    ?? projection.candidates.find(candidate => candidate.state === "pending")
    ?? projection.candidates.at(-1);
}

function approvalField(
  label: string,
  value: string,
  width: number,
  theme: WorkflowApprovalDialogTheme,
): string {
  return truncateToWidth(
    `  ${theme.fg("dim", `${label.padEnd(10)} `)}${theme.fg("text", clean(value, 4_096))}`,
    width,
  );
}

function section(
  label: string,
  suffix: string | undefined,
  theme: WorkflowApprovalDialogTheme,
): string {
  return `${theme.fg("accent", theme.bold(label.toUpperCase()))}${
    suffix ? theme.fg("dim", ` · ${suffix}`) : ""
  }`;
}

function decisionBar(
  width: number,
  selected: number,
  theme: WorkflowApprovalDialogTheme,
): string {
  const compact = width < 68;
  const separatorText = theme.fg("dim", "  ");
  const rendered = DECISIONS.map((choice, index) => {
    const label = compact ? choice.compact : choice.label;
    const text = ` ${label} `;
    return index === selected
      ? theme.bg(
          "selectedBg",
          theme.bold(theme.fg(choice.color, `[${text}]`)),
        )
      : theme.fg(choice.color, ` ${text} `);
  }).join(separatorText);
  const left = Math.max(0, Math.floor((width - visibleWidth(rendered)) / 2));
  return `${" ".repeat(left)}${rendered}`;
}

function topBorder(
  width: number,
  label: string,
  theme: WorkflowApprovalDialogTheme,
): string {
  const title = ` ${theme.fg("warning", theme.bold(label))} `;
  const fill = Math.max(0, width - 2 - visibleWidth(title));
  return `${theme.fg("borderMuted", "┌")}${title}${
    theme.fg("borderMuted", "─".repeat(fill))
  }${theme.fg("borderMuted", "┐")}`;
}

function separator(width: number, theme: WorkflowApprovalDialogTheme): string {
  return theme.fg("borderMuted", `├${"─".repeat(Math.max(0, width - 2))}┤`);
}

function bottomBorder(width: number, theme: WorkflowApprovalDialogTheme): string {
  return theme.fg("borderMuted", `└${"─".repeat(Math.max(0, width - 2))}┘`);
}

function frameLine(
  content: string,
  width: number,
  theme: WorkflowApprovalDialogTheme,
): string {
  const edge = theme.fg("borderMuted", "│");
  return `${edge}${padToWidth(content, Math.max(0, width - 2))}${edge}`;
}

function columns(left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  const available = Math.max(0, width - rightWidth - 1);
  const safeLeft = truncateToWidth(left, available, "");
  const gap = Math.max(1, width - visibleWidth(safeLeft) - rightWidth);
  return truncateToWidth(
    `${safeLeft}${" ".repeat(gap)}${right}`,
    width,
    "",
  );
}

function normalizeRows(rows: number | undefined): number {
  return clamp(
    Math.trunc(rows ?? 22),
    MINIMUM_ROWS,
    MAXIMUM_ROWS,
  );
}

function dialogRows(terminalRows: number): number {
  return normalizeRows(Math.trunc(terminalRows) - DIALOG_CHROME_ROWS);
}

function textValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function clean(value: unknown, maximum: number): string {
  return sanitizeRenderedLine(value, maximum);
}
