import { describe, expect, it, vi } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "../src/utils/truncate.js";
import {
  WorkflowConsoleComponent,
  type WorkflowConsoleAction,
  type WorkflowConsoleTheme,
} from "../src/ui/workflow-console.js";
import { workflowConsoleFixture } from "./fixtures/workflow-console-fixture.js";

const theme: WorkflowConsoleTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: text => text,
} satisfies Pick<Theme, "fg" | "bg" | "bold">;

describe("workflow console shell", () => {
  it.each([120, 80, 48, 24])(
    "renders a deterministic bounded layout at %i columns",
    width => {
      const component = new WorkflowConsoleComponent({
        snapshot: workflowConsoleFixture(),
        theme,
        viewportRows: 24,
      });

      const first = component.render(width);
      const second = component.render(width);

      expect(second).toEqual(first);
      expect(first).toHaveLength(24);
      expect(first.every(line => visibleWidth(line) <= width)).toBe(true);
      expect(first.join("\n")).toContain("WORKFLOWS");
      expect(first.join("\n")).toContain("Review coding candidate");
      expect(first.join("\n")).toContain("Esc close");
    },
  );

  it("uses a master/detail layout on wide terminals", () => {
    const component = new WorkflowConsoleComponent({
      snapshot: workflowConsoleFixture(),
      theme,
      viewportRows: 24,
    });

    const text = component.render(120).join("\n");

    expect(text).toContain("ATTENTION · 2");
    expect(text).toContain("DETAIL · apply");
    expect(text).toContain("One file changed; verification");
    expect(text.split("\n").some(line => line.includes("│") && line.indexOf("│") !== line.lastIndexOf("│"))).toBe(true);
  });

  it("uses the muted border color for the entire frame", () => {
    const borderOpen = "\u001b[38;5;8m";
    const borderClose = "\u001b[39m";
    const component = new WorkflowConsoleComponent({
      snapshot: workflowConsoleFixture(),
      theme: {
        ...theme,
        fg: (color, text) => color === "borderMuted"
          ? `${borderOpen}${text}${borderClose}`
          : text,
      },
      viewportRows: 12,
    });

    const lines = component.render(120);

    expect(lines).toHaveLength(12);
    expect(lines.every(line => line.startsWith(borderOpen))).toBe(true);
    expect(lines.every(line => {
      const finalGlyph = Math.max(
        line.lastIndexOf("┐"),
        line.lastIndexOf("┤"),
        line.lastIndexOf("│"),
        line.lastIndexOf("┘"),
      );
      const colorStart = line.lastIndexOf(borderOpen, finalGlyph);
      const colorEnd = line.indexOf(borderClose, finalGlyph);
      return finalGlyph >= 0 && colorStart >= 0 && colorEnd > finalGlyph;
    })).toBe(true);
  });

  it("renders live agent activity and coordinator freshness", () => {
    const component = new WorkflowConsoleComponent({
      snapshot: workflowConsoleFixture(),
      theme,
      viewportRows: 36,
    });
    component.handleInput("1");
    component.handleInput("\r");

    const text = component.render(120).join("\n");

    expect(text).toContain("coordinator healthy");
    expect(text).toContain("LIVE AGENTS");
    expect(text).toContain("Checking runtime ownership · 2/3");
    expect(text).toContain("26.1k tok · 3 requests · $0.041");
    expect(text).toContain("read started");
  });

  it("renders failures as readable fields instead of raw JSON", () => {
    const component = new WorkflowConsoleComponent({
      snapshot: workflowConsoleFixture(),
      theme,
      viewportRows: 36,
    });
    component.handleInput("1");
    component.handleInput("\u001b[B");
    component.handleInput("\u001b[B");
    component.handleInput("\u001b[B");
    component.handleInput("\r");

    const text = component.render(120).join("\n");

    expect(text).toContain("Verification could not establish the requested invariant.");
    expect(text).toContain("effect");
    expect(text).toContain("WorkerError");
    expect(text).not.toContain('{"name":"WorkerError"');
  });

  it("uses list then detail navigation below the wide breakpoint", () => {
    const changed = vi.fn();
    const closed = vi.fn();
    const component = new WorkflowConsoleComponent({
      snapshot: workflowConsoleFixture(),
      theme,
      viewportRows: 20,
      onChange: changed,
      onClose: closed,
    });

    const list = component.render(80).join("\n");
    expect(list).toContain("Review coding candidate");
    expect(list).not.toContain("Closing the console leaves");

    component.handleInput("\r");
    const detail = component.render(80).join("\n");
    expect(detail).toContain("Closing the console leaves this durable item waiting.");

    component.handleInput("\u001b");
    expect(component.render(80).join("\n")).toContain("Review coding candidate");
    expect(closed).not.toHaveBeenCalled();

    component.handleInput("\u001b");
    expect(closed).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("navigates sections and emits inert action intents", () => {
    const actions: WorkflowConsoleAction[] = [];
    const component = new WorkflowConsoleComponent({
      snapshot: workflowConsoleFixture(),
      theme,
      viewportRows: 24,
      onAction: action => actions.push(action),
    });
    component.render(120);

    component.handleInput("2");
    expect(component.render(120).join("\n")).toContain("LIBRARY · 6");
    expect(component.render(120).join("\n")).toContain("Research independent angles");
    component.handleInput(" ");
    component.handleInput("l");

    component.handleInput("1");
    component.handleInput(" ");
    component.handleInput("x");

    component.handleInput("3");
    component.handleInput("a");

    expect(actions).toEqual([
      { kind: "launch", workflowId: "builtin:research" },
      { kind: "pause", runId: "flow_30c3e035000000000000000000000001" },
      { kind: "stop", runId: "flow_30c3e035000000000000000000000001" },
      {
        kind: "review",
        attentionId: "attention_apply_coding",
        runId: "flow_983fcefb000000000000000000000002",
      },
    ]);
  });

  it("preserves selected identity when a fixture snapshot refreshes", () => {
    const first = workflowConsoleFixture();
    const component = new WorkflowConsoleComponent({
      snapshot: first,
      theme,
      viewportRows: 18,
    });
    component.render(80);
    component.handleInput("1");
    component.handleInput("\u001b[B");

    component.setSnapshot({
      ...first,
      runs: [first.runs[1]!, first.runs[0]!, ...first.runs.slice(2)],
    });

    const text = component.render(80).join("\n");
    expect(text).toContain("› ! Add workflow fixture");
  });
});
