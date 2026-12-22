// What a codemode script changed. Pi keeps no results for nested calls
// (ctx.executeTool), so their diffs and feedback would never be seen. The
// views of nested edit/write/apply_patch calls and the declared-files and
// bridge receipts of nested Bash calls are collected per codemode call, saved
// in its result details (never sent to the model), and drawn inside the
// codemode box at full width: live while the script runs, from details
// after a resume.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
import { Box, Text, type Component } from "@earendil-works/pi-tui";
import { renderApplyPatchCall, renderApplyPatchResult } from "./render.ts";
import { renderEditCall, renderEditResult, renderWriteCall, renderWriteResult } from "./rich-tools/render.ts";
import { isRecord, type ShellContextLike, type ThemeLike, type ToolResultLike } from "./rich-tools/util.ts";
import { boundedText } from "./patch-bridge/protocol.ts";
import { NESTED_VIEWS_KEY, patchReceipts } from "./patch-bridge/records.ts";
import { renderPatchChildren } from "./patch-bridge/render.ts";
import type { PatchOperationReceipt } from "./patch-operation-contract.ts";

/** Only Pi's codemode runs other tools here (ctx.executeTool). */
const PARENTS = new Set(["codemode"]);
const MAX_VIEW_BYTES = 192 * 1024;
const MAX_PARENT_BYTES = 1024 * 1024;

type RenderOptions = { expanded: boolean; isPartial: boolean };
type ToolView = [
  (args: unknown, theme: ThemeLike, context?: ShellContextLike) => Component,
  (result: ToolResultLike, options: RenderOptions, theme: ThemeLike, context?: ShellContextLike) => Component,
];
const TOOL_VIEWS: Record<string, ToolView> = {
  edit: [renderEditCall, renderEditResult],
  write: [renderWriteCall, renderWriteResult],
  apply_patch: [renderApplyPatchCall as ToolView[0], renderApplyPatchResult as ToolView[1]],
};

/** A nested edit/write/apply_patch call: its arguments and result, drawn with the tool's own view. */
export interface ToolCallView {
  toolName: string;
  toolCallId: string;
  cwd: string;
  args: unknown;
  result: { content: Array<{ type: "text"; text: string }>; details?: unknown; isError: boolean };
  /** Set when the full view did not fit: only the path and the tool's text were kept. */
  omitted?: string;
}
/** A nested Bash call that changed files: its receipts (declared files, apply_edit, apply_patch). */
export interface BashCallView {
  toolName: "bash";
  toolCallId: string;
  cwd: string;
  receipts: PatchOperationReceipt[];
}
export type NestedView = ToolCallView | BashCallView;

export function registerNestedViews(pi: ExtensionAPI): void {
  const running = new Map<string, { views: NestedView[]; budget: { bytes: number } }>();
  const args = new Map<string, unknown>();
  pi.on("tool_execution_start", (event: { toolCallId: string; toolName: string; args: unknown; parentToolCallId?: string }) => {
    if (!event.parentToolCallId) {
      if (PARENTS.has(event.toolName)) running.set(event.toolCallId, { views: [], budget: { bytes: MAX_PARENT_BYTES } });
    } else if (event.toolName in TOOL_VIEWS) args.set(event.toolCallId, event.args);
  });
  pi.on("tool_execution_end", (event: {
    toolCallId: string; toolName: string; parentToolCallId?: string; isError?: boolean;
    result?: { content?: unknown; details?: unknown };
  }, ctx: { cwd: string }) => {
    if (!event.parentToolCallId) {
      running.delete(event.toolCallId);
      return;
    }
    const parent = running.get(event.toolCallId.split("/")[0]!);
    const callArgs = args.get(event.toolCallId);
    args.delete(event.toolCallId);
    if (!parent) return;
    const view: NestedView | undefined = event.toolName === "bash"
      ? bashView(event.toolCallId, ctx.cwd, patchReceipts(event.result?.details), parent.budget)
      : event.toolName in TOOL_VIEWS ? toolView({
        toolName: event.toolName, toolCallId: event.toolCallId, cwd: ctx.cwd, args: callArgs ?? {},
        result: { content: textBlocks(event.result?.content), details: event.result?.details, isError: event.isError === true },
      }, parent.budget) : undefined;
    if (view) parent.views.push(view);
  });
  pi.on("tool_result", (event: { toolCallId: string; toolName: string; parentToolCallId?: string; details?: unknown }) => {
    const views = !event.parentToolCallId && running.get(event.toolCallId)?.views;
    if (!views || !views.length) return;
    return { details: { ...(isRecord(event.details) ? event.details : {}), [NESTED_VIEWS_KEY]: { version: 1, views } } };
  });
  pi.registerToolRenderer?.((toolName: string, next: () => Renderers | undefined) => {
    const base = next();
    if (!PARENTS.has(toolName) || !base?.renderCall || !base.renderResult || base.renderShell === "self") return base;
    const { renderCall, renderResult } = base;
    return {
      ...base,
      // Pi's default frame is a padded box: views drawn inside it cannot reach
      // its edges. Draw that frame here instead, and the views at full width.
      renderShell: "self",
      renderCall(args: unknown, theme: ThemeLike, context: RendererContext) {
        const previous = context.lastComponent instanceof FramedCall ? context.lastComponent : undefined;
        const component = previous ?? new FramedCall();
        component.update(renderCall(args, theme, { ...context, lastComponent: previous?.inner }), theme, context);
        return component;
      },
      renderResult(result: ToolResultLike, options: RenderOptions, theme: ThemeLike, context: RendererContext) {
        if (context.state) context.state[HAS_RESULT] = true;
        const previous = context.lastComponent instanceof FramedResult ? context.lastComponent : undefined;
        const inner = renderResult(result, options, theme, { ...context, lastComponent: previous?.inner });
        const views = readNestedViews(result.details) ?? running.get(context.toolCallId)?.views ?? [];
        const component = previous ?? new FramedResult();
        component.update(inner, views, options.expanded, theme, context);
        return component;
      },
    };
  });
}

type RendererContext = ShellContextLike & {
  toolCallId: string; lastComponent?: unknown; cwd?: string;
  state?: Record<string, unknown>; outputPad?: number;
};
type Renderers = {
  renderShell?: "default" | "self";
  renderCall?: (args: unknown, theme: ThemeLike, context: RendererContext) => Component;
  renderResult?: (result: ToolResultLike, options: RenderOptions, theme: ThemeLike, context: RendererContext) => Component;
};

/** Shared renderer state: the call's frame closes itself only until a result follows it. */
const HAS_RESULT = "richToolsHasResult";

/** Pi's frame colour for a tool row. */
function frameBackground(theme: ThemeLike, context: RendererContext): (text: string) => string {
  const color = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
  return (text) => theme.bg ? theme.bg(color, text) : text;
}

/** The call, framed as Pi's default shell would: a padding row above, side padding. */
class FramedCall implements Component {
  inner: Component | undefined;
  private box = new Box(1, 0);
  private background: (text: string) => string = (text) => text;
  private state: Record<string, unknown> | undefined;

  update(inner: Component, theme: ThemeLike, context: RendererContext): void {
    this.inner = inner;
    this.background = frameBackground(theme, context);
    this.state = context.state;
    this.box = new Box(context.outputPad ?? 1, 0, this.background);
    this.box.addChild(inner);
  }

  render(width: number): string[] {
    const blank = this.background(" ".repeat(width));
    return [blank, ...this.box.render(width), ...(this.state?.[HAS_RESULT] ? [] : [blank])];
  }

  invalidate(): void {
    this.box.invalidate();
  }
}

/** The script's own result in the frame, then each nested view at full width. */
class FramedResult implements Component {
  inner: Component | undefined;
  private box = new Box(1, 0);
  private background: (text: string) => string = (text) => text;
  private views: Component[] = [];
  private readonly cache = new WeakMap<NestedView, { expanded: boolean; theme: ThemeLike; component: Component }>();

  update(inner: Component, views: readonly NestedView[], expanded: boolean, theme: ThemeLike, context: RendererContext): void {
    this.inner = inner;
    this.background = frameBackground(theme, context);
    this.box = new Box(context.outputPad ?? 1, 0, this.background);
    this.box.addChild(inner);
    this.views = views.map((view) => {
      let cached = this.cache.get(view);
      if (!cached || cached.expanded !== expanded || cached.theme !== theme) {
        cached = { expanded, theme, component: renderNestedView(view, expanded, theme, context.cwd) };
        this.cache.set(view, cached);
      }
      return cached.component;
    });
  }

  render(width: number): string[] {
    const rows = joinRows([this.box.render(width), ...this.views.map((view) => view.render(width))]);
    // A last part ending in its own padding row already closes the box, in
    // that part's colour: a frame row after a red band would stand alone.
    return rows.length && blankRow(rows.at(-1)!) ? rows : [...rows, this.background(" ".repeat(width))];
  }

  invalidate(): void {
    this.box.invalidate();
    this.views.forEach((view) => view.invalidate?.());
  }
}

/**
 * Parts stacked in one frame. Each keeps its own padding rows, but where one
 * part's blank row meets another's of the same colour, only one is kept.
 */
export function joinRows(parts: readonly (readonly string[])[]): string[] {
  const rows: string[] = [];
  for (const part of parts) {
    let start = 0;
    const last = rows.at(-1);
    while (last !== undefined && start < part.length && blankRow(last) && blankRow(part[start]!) &&
      rowBackground(last) === rowBackground(part[start]!)) start++;
    rows.push(...part.slice(start));
  }
  return rows;
}

function blankRow(line: string): boolean {
  return stripVTControlCharacters(line).replace(/[\s\u200b]/g, "") === "";
}

/** The last background set on a row: its colour at the right edge. */
function rowBackground(line: string): string | undefined {
  return line.match(/\x1b\[48;[0-9;]*m/g)?.at(-1);
}

/** Components drawn one below the other. */
function stack(parts: Component[]): Component {
  return {
    render: (width) => parts.flatMap((part) => part.render(width)),
    invalidate: () => parts.forEach((part) => part.invalidate?.()),
  };
}

export function renderNestedView(view: NestedView, expanded: boolean, theme: ThemeLike, cwd?: string): Component {
  if (view.toolName === "bash") {
    return renderPatchChildren({ piPatchBridge: { version: 1, receipts: (view as BashCallView).receipts } }, expanded, theme,
      { cwd: cwd ?? view.cwd, isPartial: false });
  }
  const card = view as ToolCallView;
  const [renderCall, renderResult] = TOOL_VIEWS[card.toolName]!;
  if (card.omitted) {
    const background = theme.bg ? (text: string) => theme.bg!(card.result.isError ? "toolErrorBg" : "toolSuccessBg", text) : undefined;
    const path = isRecord(card.args) && typeof card.args.path === "string" ? card.args.path : "";
    const text = card.result.content[0]?.text ?? "";
    return new Text(
      `${theme.fg("toolTitle", theme.bold(card.toolName))} ${theme.fg("accent", path)}\n\n` +
      `${theme.fg(card.result.isError ? "error" : "toolOutput", text)}\n${theme.fg("dim", card.omitted)}`, 1, 1, background);
  }
  const context: ShellContextLike = {
    cwd: cwd ?? card.cwd, toolCallId: card.toolCallId, args: card.args, isError: card.result.isError, isPartial: false,
  };
  return stack([renderCall(card.args, theme, context), renderResult(card.result, { expanded, isPartial: false }, theme, context)]);
}

/** Saved views are data from the session: check their shape before drawing them. */
export function readNestedViews(details: unknown): NestedView[] | undefined {
  const saved = isRecord(details) ? details[NESTED_VIEWS_KEY] : undefined;
  if (!isRecord(saved) || saved.version !== 1 || !Array.isArray(saved.views)) return;
  return saved.views.filter((view): view is NestedView => {
    if (!isRecord(view) || typeof view.toolCallId !== "string" || typeof view.cwd !== "string") return false;
    if (view.toolName === "bash") return Array.isArray(view.receipts);
    return typeof view.toolName === "string" && view.toolName in TOOL_VIEWS && isRecord(view.result) &&
      typeof view.result.isError === "boolean" && Array.isArray(view.result.content) &&
      view.result.content.every((block: unknown) => isRecord(block) && block.type === "text" && typeof block.text === "string") &&
      (view.omitted === undefined || typeof view.omitted === "string");
  });
}

/** The full view if it fits the view and parent budgets; otherwise the path and the tool's text. */
export function toolView(view: ToolCallView, budget: { bytes: number }): ToolCallView {
  const size = jsonBytes(view);
  if (size <= MAX_VIEW_BYTES && size <= budget.bytes) {
    budget.bytes -= size;
    return view;
  }
  const path = isRecord(view.args) && typeof view.args.path === "string" ? boundedText(view.args.path, 1024) : undefined;
  return {
    ...view,
    args: path === undefined ? {} : { path },
    result: {
      content: [{ type: "text", text: boundedText(view.result.content.map((block) => block.text).join("\n"), 4096) }],
      isError: view.result.isError,
    },
    omitted: size > MAX_VIEW_BYTES ? "View not saved: over 192 KiB."
      : "View not saved: this script's 1 MiB of saved views is used up.",
  };
}

/** Receipts are already bounded by the bridge; over the parent budget, their diffs are dropped. */
function bashView(toolCallId: string, cwd: string, receipts: PatchOperationReceipt[], budget: { bytes: number }): BashCallView | undefined {
  if (!receipts.length) return;
  let view: BashCallView = { toolName: "bash", toolCallId, cwd, receipts };
  let size = jsonBytes(view);
  if (size > budget.bytes) {
    view = { ...view, receipts: receipts.map(({ preview: _preview, codeFeedback: _feedback, ...receipt }) => ({
      ...receipt, warnings: [...receipt.warnings, "Diff not saved: this script's 1 MiB of saved views is used up."],
    })) };
    size = jsonBytes(view);
  }
  budget.bytes = Math.max(0, budget.bytes - size);
  return view;
}

function jsonBytes(value: unknown): number {
  try { return Buffer.byteLength(JSON.stringify(value)); } catch { return Infinity; }
}

function textBlocks(content: unknown): ToolCallView["result"]["content"] {
  return Array.isArray(content)
    ? content.filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
      .map((block) => ({ type: "text" as const, text: block.text as string }))
    : [];
}
