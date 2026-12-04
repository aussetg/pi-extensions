import { describe, expect, it, vi } from "vitest";
import { resetCapabilitiesCache, setCapabilities } from "@earendil-works/pi-tui";
import { renderConsoleRun } from "../src/ui/workflow-console-run.js";
import { wrapLinked } from "../src/ui/workflow-receipt.js";
import { sanitizeRenderedLine, truncateToWidth } from "../src/utils/truncate.js";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type {
  WorkflowExperimentEntryProjection,
  WorkflowExperimentMetricProjection,
  WorkflowExperimentObservationSetProjection,
  WorkflowExperimentSeriesFacetProjection,
  WorkflowOperationProjection,
  WorkflowRunProjection,
  WorkflowSemanticFacetProjection,
  WorkflowStructureProjection,
  WorkflowWorklistFacetProjection,
} from "../src/projection/types.js";
import {
  renderNamedWorkflowResult,
} from "../src/ui/flow-tool-renderer.js";
import {
  renderWorkflowFacet,
  type WorkflowFacetTheme,
} from "../src/ui/workflow-facet-renderer.js";
import {
  WorkflowConsoleComponent,
  type WorkflowConsoleRunSummary,
  type WorkflowConsoleTheme,
} from "../src/ui/workflow-console.js";
import {
  stripAnsi,
  visibleWidth,
} from "../src/utils/truncate.js";

const AT = "2026-09-02T12:00:00.000Z";
const LATER = "2026-09-02T12:00:05.000Z";
const HASH = `sha256:${"a".repeat(64)}`;
const BASELINE_OPERATION = `operation_${"1".repeat(32)}`;
const BEST_OPERATION = `operation_${"2".repeat(32)}`;
const LATEST_OPERATION = `operation_${"3".repeat(32)}`;
const SETTLEMENT_OPERATION = `operation_${"4".repeat(32)}`;

const PLAIN_THEME: WorkflowConsoleTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: text => text,
};

const ANSI_CODES: Partial<Record<ThemeColor, number>> = {
  accent: 36,
  success: 32,
  error: 31,
  warning: 33,
  muted: 37,
  dim: 90,
  text: 37,
};

const ANSI_THEME: WorkflowFacetTheme = {
  fg: (color, text) =>
    `\u001b[${ANSI_CODES[color] ?? 37}m${text}\u001b[0m`,
  bold: text => `\u001b[1m${text}\u001b[0m`,
};

const ANSI_TOOL_THEME = {
  ...ANSI_THEME,
  bg: (_color: string, text: string) => text,
} as never;

describe("shared workflow facet renderer", () => {
  it("renders worklists exhaustively at each density and within every width", () => {
    const facet = worklistFacet();
    for (const width of [40, 72, 120]) {
      for (const density of [
        "headline",
        "compact",
        "detailed",
      ] as const) {
        const lines = renderWorkflowFacet(facet, {
          width,
          density,
          lineBudget: 20,
          theme: ANSI_THEME,
        });
        expect(stripAnsi(lines.join("\n"))).toContain("Audit packages");
        expect(lines.length).toBeLessThanOrEqual(20);
        assertWidth(lines, width);
      }
    }

    const detail = stripAnsi(renderWorkflowFacet(facet, {
      width: 120,
      density: "detailed",
      lineBudget: 20,
      theme: ANSI_THEME,
    }).join("\n"));
    expect(detail).toContain("1/4");
    expect(detail).toContain("Inspect beta");
    expect(detail).toContain("● 2. Inspect beta");
    expect(detail).toContain("2 worklist items omitted");
    expect(detail).toContain(facet.facetId);
  });

  it("retains worklist state and ordinal when a label is too wide", () => {
    const source = worklistFacet();
    const facet: WorkflowWorklistFacetProjection = {
      ...source,
      status: "completed",
      activeOrdinal: undefined,
      settledCount: 1,
      totalCount: 1,
      omittedBefore: 0,
      omittedAfter: 0,
      items: [{
        ordinal: 0,
        key: "long",
        label: "A deliberately long plan item label ".repeat(8),
        status: "completed",
        updatedAt: LATER,
        endedAt: LATER,
      }],
    };

    const rendered = stripAnsi(renderWorkflowFacet(facet, {
      width: 40,
      density: "detailed",
      lineBudget: 20,
      theme: ANSI_THEME,
    }).join("\n"));
    expect(rendered).toContain("✓ 1. A deliberately long plan item");
  });

  it("uses responsive experiment layouts without changing semantic facts", () => {
    const facet = experimentFacet();
    for (const width of [40, 72, 120]) {
      for (const density of [
        "headline",
        "compact",
        "detailed",
      ] as const) {
        const lines = renderWorkflowFacet(facet, {
          width,
          density,
          lineBudget: 96,
          theme: ANSI_THEME,
        });
        expect(lines.length).toBeLessThanOrEqual(96);
        assertWidth(lines, width);
      }
    }

    const compact = plain(renderWorkflowFacet(facet, {
      width: 120,
      density: "compact",
      lineBudget: 8,
      theme: ANSI_THEME,
    }));
    expect(compact).toContain("Latency");
    expect(compact).toContain(`12.8\u00a0ms`);
    expect(compact).toContain(`10.9\u00a0ms`);
    expect(compact).toContain("+14.8438%");
    expect(compact).toContain("Candidate 2 rejected");
    expect(compact).toContain("2 candidates");
    expect(compact).toContain("1 accepted");
    expect(compact).toContain("1 rejected");
    expect(compact).toContain("Target");
    expect(compact).toContain("reached");

    const detailed = plain(renderWorkflowFacet(facet, {
      width: 120,
      density: "detailed",
      lineBudget: 96,
      theme: ANSI_THEME,
    }));
    for (const expected of [
      "Baseline",
      "Latest",
      "Best",
      "Gain",
      "Guardrails",
      "Memory",
      `1200000\u00a0B`,
      "Observed metrics",
      "Coverage",
      "86%",
      "Experiments",
      "hypothesis",
      "intervention",
      "conclusion",
      "Evidence",
      LATEST_OPERATION,
      SETTLEMENT_OPERATION,
      HASH,
    ]) {
      expect(detailed).toContain(expected);
    }
  });

  it("renders active progress and failed evidence without inventing a disposition", () => {
    const source = experimentFacet();
    const active: WorkflowExperimentSeriesFacetProjection = {
      ...source,
      status: "active",
      baseline: undefined,
      best: undefined,
      latest: undefined,
      counts: {
        candidates: 0,
        accepted: 0,
        rejected: 0,
        failed: 0,
        active: 1,
      },
      targetReached: false,
      active: {
        ordinal: 0,
        state: "measuring",
        measurementOperationId: BASELINE_OPERATION,
        completed: 2,
        total: 5,
        startedAt: AT,
        updatedAt: LATER,
      },
      entries: [],
    };
    const activeLines = renderWorkflowFacet(active, {
      width: 72,
      density: "detailed",
      lineBudget: 3,
      theme: ANSI_THEME,
    });
    expect(activeLines).toHaveLength(3);
    expect(plain(activeLines)).toContain("Measuring baseline · 2/5");
    expect(plain(activeLines)).not.toMatch(/baseline (?:accepted|rejected)/iu);
    assertWidth(activeLines, 72);

    const stoppedPending: WorkflowExperimentSeriesFacetProjection = {
      ...active,
      status: "stopped",
      active: {
        ...active.active!,
        state: "awaiting-settlement",
        measurementId: "measurement_pending",
        completed: undefined,
        total: undefined,
      },
    };
    const stoppedLines = renderWorkflowFacet(stoppedPending, {
      width: 96,
      density: "detailed",
      lineBudget: 12,
      theme: ANSI_THEME,
    });
    const stoppedText = plain(stoppedLines);
    expect(stoppedText).toContain(
      "Baseline measured · awaiting settlement · experiment stopped",
    );
    expect(stoppedText).toContain("1 pending");
    expect(stoppedText).not.toContain("1 active");
    expect(stoppedLines.find(line =>
      stripAnsi(line).includes("awaiting settlement")))
      .toContain("\u001b[37m");
    expect(stoppedLines.find(line =>
      stripAnsi(line).includes("awaiting settlement")))
      .not.toContain("\u001b[36m");
    assertWidth(stoppedLines, 96);

    const failedEntry: WorkflowExperimentEntryProjection = {
      ordinal: 3,
      state: "failed",
      measurementOperationId: LATEST_OPERATION,
      settlementOperationId: SETTLEMENT_OPERATION,
      failure: {
        operationId: SETTLEMENT_OPERATION,
        summary: "Settlement receipt failed",
      },
      startedAt: AT,
      updatedAt: LATER,
      endedAt: LATER,
    };
    const failed: WorkflowExperimentSeriesFacetProjection = {
      ...source,
      status: "failed",
      counts: {
        candidates: 3,
        accepted: 1,
        rejected: 1,
        failed: 1,
        active: 0,
      },
      targetReached: true,
      entries: [...source.entries, failedEntry],
    };
    const failedLines = renderWorkflowFacet(failed, {
      width: 120,
      density: "detailed",
      lineBudget: 96,
      theme: ANSI_THEME,
    });
    const failure = failedLines.find(line =>
      stripAnsi(line).includes("candidate 3 failed"));
    expect(failure).toContain("\u001b[31m");
    expect(plain(failedLines)).toContain("Settlement receipt failed");
    expect(plain(failedLines)).toContain(SETTLEMENT_OPERATION);
    assertWidth(failedLines, 120);
  });

  it("styles rejection as a normal disposition and sanitizes styled lines", () => {
    const source = experimentFacet();
    const facet: WorkflowExperimentSeriesFacetProjection = {
      ...source,
      metrics: [{
        ...source.metrics[0]!,
        title: "Latency\u202eoverride",
      }, ...source.metrics.slice(1)],
      entries: [
        ...source.entries.slice(0, 2),
        {
          ...source.entries[2]!,
          report: {
            ...source.entries[2]!.report!,
            conclusion: "Rejected normally\nwith evidence",
          },
        },
      ],
    };
    const lines = renderWorkflowFacet(facet, {
      width: 120,
      density: "detailed",
      lineBudget: 96,
      theme: ANSI_THEME,
    });
    const rejected = lines.find(line =>
      stripAnsi(line).includes("candidate 2 rejected"));
    expect(rejected).toContain("\u001b[33m");
    expect(rejected).not.toContain("\u001b[31m");
    expect(lines.join("")).not.toContain("\u202e");
    expect(lines.every(line => !line.includes("\n"))).toBe(true);
    assertWidth(lines, 120);
  });

  it("keeps an exact number and unit together when the token fits", () => {
    const source = experimentFacet();
    const facet: WorkflowExperimentSeriesFacetProjection = {
      ...source,
      metrics: [{
        ...source.metrics[0]!,
        representation: {
          kind: "number",
          unit: "requests/second",
        },
      }, ...source.metrics.slice(1)],
    };
    const lines = renderWorkflowFacet(facet, {
      width: 30,
      density: "detailed",
      lineBudget: 24,
    });
    expect(lines.some(line =>
      line.trim() === `Baseline 12.8\u00a0requests/second`)).toBe(true);
    expect(lines.some(line =>
      line.trim() === `Best 10.9\u00a0requests/second`)).toBe(true);
    expect(lines.some(line =>
      /(?:12\.8|10\.9)…/u.test(line))).toBe(false);
    assertWidth(lines, 30);
  });

  it("shares status, counts, baseline, best, and target across tool and console densities", () => {
    const projection = runProjection(experimentFacet());
    const fg = vi.fn((_color: ThemeColor, text: string) => text);
    const bg = vi.fn((_color: Parameters<WorkflowConsoleTheme["bg"]>[0], text: string) => text);
    const theme = {
      fg,
      bg,
      bold: (text: string) => text,
    } as WorkflowConsoleTheme;
    const receipt = renderNamedWorkflowResult(
      { details: { projection } },
      { expanded: true },
      theme as never,
    );

    expect(fg).not.toHaveBeenCalled();
    expect(bg).not.toHaveBeenCalled();
    const toolLines = receipt.render(120);
    const tool = plain(toolLines);
    expect(toolLines.length).toBeLessThanOrEqual(96);
    assertWidth(toolLines, 120);

    const summary = runSummary(projection);
    const console = new WorkflowConsoleComponent({
      snapshot: {
        projectLabel: "fixture",
        observedAt: LATER,
        runs: [summary],
        definitions: [],
        attention: [],
      },
      theme: PLAIN_THEME,
      viewportRows: 48,
    });
    console.setRunDetail(projection, summary.databaseVersion);
    const consoleLines = console.render(120);
    const detail = plain(consoleLines);
    assertWidth(consoleLines, 120);

    for (const expected of [
      "Candidate 2 rejected",
      "2 candidates",
      "1 accepted",
      "1 rejected",
      "Baseline",
      `12.8\u00a0ms`,
      "Best",
      `10.9\u00a0ms`,
      "Target",
      "reached",
    ]) {
      expect(tool.toLocaleLowerCase()).toContain(
        expected.toLocaleLowerCase(),
      );
      expect(detail.toLocaleLowerCase()).toContain(
        expected.toLocaleLowerCase(),
      );
    }

    const narrow = receipt.render(40);
    expect(narrow).not.toEqual(toolLines);
    assertWidth(narrow, 40);

    const collapsed = renderNamedWorkflowResult(
      { details: { projection } },
      {},
      theme as never,
    ).render(120);
    expect(plain(collapsed).toLocaleLowerCase()).toContain("candidate 2 rejected");
    expect(plain(collapsed)).toContain("Latency");
    expect(plain(collapsed)).toContain(`10.9\u00a0ms`);
    expect(plain(collapsed)).toContain("hypothesis");
    const comparison = plain(collapsed)
      .split("\n")
      .find(line => line.includes("Baseline"));
    expect(comparison).toContain("Latest");
    expect(comparison).toContain("Best");
    expect(comparison).toContain("Gain");
    expect(collapsed.length).toBeLessThanOrEqual(48);
    assertWidth(collapsed, 120);
  });

  it("retains completed structure summaries in collapsed and expanded receipts at every width", () => {
    const projection = completedStructureProjection();
    const collapsed = renderNamedWorkflowResult(
      { details: { projection } },
      {},
      ANSI_TOOL_THEME,
    );
    const expanded = renderNamedWorkflowResult(
      { details: { projection } },
      { expanded: true },
      ANSI_TOOL_THEME,
    );

    for (const width of [40, 72, 120]) {
      const collapsedLines = collapsed.render(width);
      const collapsedText = plain(collapsedLines);
      expect(collapsedText).toContain("Packages 2/2");
      expect(collapsedText).toContain("Inventory package");
      if (width >= 72) {
        expect(collapsedText).toContain("Propose tests");
        expect(collapsedText).toContain("4 operations");
      }
      expect(collapsedLines.length).toBeLessThanOrEqual(8);
      assertWidth(collapsedLines, width);

      const expandedLines = expanded.render(width);
      const expandedText = plain(expandedLines);
      expect(expandedText).toContain("Packages 2/2");
      if (width >= 72) expect(expandedText).toContain("4 operations");
      expect(expandedText).toContain("core · Inventory package");
      expect(expandedText).toContain("cli · Propose tests");
      expect(expandedText).toContain("/flow open ffffffff");
      expect(expandedLines.length).toBeLessThanOrEqual(16);
      assertWidth(expandedLines, width);
    }
  });

  it("surfaces semantic projection corruption in tool and console views", () => {
    const projection: WorkflowRunProjection = {
      ...runProjection(worklistFacet()),
      facets: [],
      projectionIssues: [{
        facetKind: "experiment-series",
        code: "measurement-identity",
        summary: "Measurement identity does not match durable evidence.",
        facetId: `experiment-series_${"7".repeat(32)}`,
        operationId: LATEST_OPERATION,
      }],
    };
    const toolLines = renderNamedWorkflowResult({
      details: { projection },
    }).render(120);
    const tool = plain(toolLines);
    expect(tool).toContain("Semantic projection is corrupt");
    expect(tool).toContain("Experiment semantic evidence is invalid");
    expect(tool).toContain(
      "Measurement identity does not match durable evidence.",
    );
    expect(tool).toContain("measurement-identity");
    assertWidth(toolLines, 120);
    const expandedToolLines = renderNamedWorkflowResult(
      { details: { projection } },
      { expanded: true },
    ).render(120);
    const expandedTool = plain(expandedToolLines);
    expect(expandedTool).toContain(LATEST_OPERATION);
    expect(expandedTool).toContain(
      `experiment-series_${"7".repeat(32)}`,
    );
    assertWidth(expandedToolLines, 120);

    const summary = runSummary(projection);
    const console = new WorkflowConsoleComponent({
      snapshot: {
        projectLabel: "fixture",
        observedAt: LATER,
        runs: [summary],
        definitions: [],
        attention: [],
      },
      theme: PLAIN_THEME,
      viewportRows: 48,
    });
    console.setRunDetail(projection, summary.databaseVersion);
    const consoleLines = console.render(120);
    const detail = plain(consoleLines);
    expect(detail.toLocaleLowerCase()).toContain("semantic integrity");
    expect(detail).toContain("Experiment semantic evidence is invalid");
    expect(detail).toContain(
      "Measurement identity does not match durable evidence.",
    );
    expect(detail).toContain(LATEST_OPERATION);
    assertWidth(consoleLines, 120);
  });

  it("shows bounded worklist items without requiring global tool expansion", () => {
    const projection = runProjection(worklistFacet());
    const lines = renderNamedWorkflowResult({
      details: { projection },
    }).render(120);
    const text = plain(lines);

    expect(text).toContain("Inspect alpha");
    expect(text).toContain("Inspect beta");
    expect(text).toContain("2 worklist items omitted");
    expect(text).toContain("/flow open ffffffff");
    expect(text.match(/Audit packages/gu)).toHaveLength(1);
    expect(lines.length).toBeLessThanOrEqual(48);
    assertWidth(lines, 120);
  });

  it("shows exact omitted worklist facet counts in tool and console views", () => {
    const projection: WorkflowRunProjection = {
      ...runProjection(worklistFacet()),
      worklistFacetOmittedCount: 4,
    };
    const toolLines = renderNamedWorkflowResult({
      details: { projection },
    }).render(120);
    expect(plain(toolLines)).toContain("4 worklists omitted");
    assertWidth(toolLines, 120);

    const summary = runSummary(projection);
    const console = new WorkflowConsoleComponent({
      snapshot: {
        projectLabel: "fixture",
        observedAt: LATER,
        runs: [summary],
        definitions: [],
        attention: [],
      },
      theme: PLAIN_THEME,
      viewportRows: 48,
    });
    console.setRunDetail(projection, summary.databaseVersion);
    const consoleLines = console.render(120);
    expect(plain(consoleLines)).toContain("4 worklists omitted");
    assertWidth(consoleLines, 120);
  });

  it("never silently cuts facet detail at a line budget", () => {
    const lines = renderWorkflowFacet(experimentFacet(), {
      width: 120,
      density: "detailed",
      lineBudget: 4,
    });

    expect(lines).toHaveLength(4);
    expect(lines.at(-1)).toMatch(/… \d+ detail lines? omitted/u);
    assertWidth(lines, 120);
  });

  it("marks background handoff receipts and freezes their elapsed time", () => {
    const terminal = runProjection(worklistFacet());
    const {
      endedAt: _endedAt,
      ...withoutEnd
    } = terminal;
    const projection: WorkflowRunProjection = {
      ...withoutEnd,
      status: "queued",
      operationCounts: {},
      operations: [],
      facets: [],
      startedAt: AT,
      updatedAt: LATER,
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "async",
        sessionId: "session",
        projectRoot: "/project",
      },
    };
    const receipt = renderNamedWorkflowResult({
      details: {
        projection,
        handoff: true,
      },
    });

    const first = receipt.render(72);
    const second = receipt.render(72);
    expect(plain(first)).toContain(
      "handed off · ffffffff",
    );
    expect(plain(first)).not.toContain("background");
    expect(second).toEqual(first);
    assertWidth(first, 72);
  });
});

function assertWidth(lines: readonly string[], width: number): void {
  for (const line of lines) {
    expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  }
}

function plain(lines: readonly string[]): string {
  return stripAnsi(lines.join("\n"));
}

function worklistFacet(): WorkflowWorklistFacetProjection {
  return {
    kind: "worklist",
    facetId: `worklist_${"8".repeat(32)}`,
    sourceSite: "fixture-worklist",
    occurrence: 0,
    title: "Audit packages",
    status: "active",
    settledCount: 1,
    totalCount: 4,
    activeOrdinal: 1,
    omittedBefore: 1,
    omittedAfter: 1,
    items: [{
      ordinal: 0,
      key: "alpha",
      label: "Inspect alpha",
      status: "completed",
      updatedAt: AT,
      endedAt: AT,
    }, {
      ordinal: 1,
      key: "beta",
      label: "Inspect beta",
      status: "active",
      updatedAt: LATER,
    }],
    createdAt: AT,
    updatedAt: LATER,
  };
}

function experimentFacet(): WorkflowExperimentSeriesFacetProjection {
  const metrics: WorkflowExperimentMetricProjection[] = [{
    output: "latency",
    title: "Latency",
    role: "primary",
    direction: "minimize",
    representation: { kind: "duration", unit: "ms" },
    aggregation: "median",
    sampling: { warmups: 1, samples: 3 },
    target: { kind: "relativeGain", value: 0.1 },
  }, {
    output: "memory",
    title: "Memory",
    role: "guardrail",
    direction: "minimize",
    representation: { kind: "bytes" },
    aggregation: "max",
    sampling: { warmups: 1, samples: 3 },
    guardrail: {
      reference: "best",
      maximumRelativeRegression: 0.05,
    },
  }, {
    output: "coverage",
    title: "Coverage",
    role: "observe",
    direction: "maximize",
    representation: { kind: "percent" },
    aggregation: "mean",
    sampling: { warmups: 1, samples: 3 },
  }];
  const baseline = observationSet(
    "baseline",
    BASELINE_OPERATION,
    { latency: 12.8, memory: 1_000_000, coverage: 0.8 },
  );
  const best = observationSet(
    "best",
    BEST_OPERATION,
    { latency: 10.9, memory: 1_020_000, coverage: 0.84 },
  );
  const latest = observationSet(
    "latest",
    LATEST_OPERATION,
    { latency: 11.6, memory: 1_200_000, coverage: 0.86 },
  );
  return {
    kind: "experiment-series",
    facetId: `experiment-series_${"9".repeat(32)}`,
    baselineMeasurementOperationId: BASELINE_OPERATION,
    status: "completed",
    updatedAt: LATER,
    metrics,
    baseline,
    best,
    latest,
    counts: {
      candidates: 2,
      accepted: 1,
      rejected: 1,
      failed: 0,
      active: 0,
    },
    targetReached: true,
    entries: [
      experimentEntry(0, "accepted", baseline),
      experimentEntry(1, "accepted", best),
      experimentEntry(2, "rejected", latest),
    ],
    omittedBefore: 0,
  };
}

function observationSet(
  id: string,
  operationId: string,
  values: Readonly<Record<string, number>>,
): WorkflowExperimentObservationSetProjection {
  return {
    measurementId: `measurement_${id}`,
    measurementOperationId: operationId,
    baselineMeasurementId: "measurement_baseline",
    referenceMeasurementId: id === "baseline"
      ? null
      : id === "best"
        ? "measurement_baseline"
        : "measurement_best",
    checkpoint: {
      checkpointId: `checkpoint_${id}`,
      objectId: `object_${id}`,
      stateHash: HASH,
      checkpointHash: HASH,
      changedPathCount: id === "baseline" ? 0 : 1,
    },
    artifactDigest: HASH,
    observations: Object.entries(values).map(([output, value]) => ({
      output,
      value,
      samples: [value],
      sampleCount: 1,
      omittedSamples: 0,
    })),
    measuredAt: id === "baseline" ? AT : LATER,
  };
}

function experimentEntry(
  ordinal: number,
  state: WorkflowExperimentEntryProjection["state"],
  observations: WorkflowExperimentObservationSetProjection,
): WorkflowExperimentEntryProjection {
  return {
    ordinal,
    state,
    measurementId: observations.measurementId,
    experimentId: `experiment_${ordinal}`,
    measurementOperationId: observations.measurementOperationId,
    settlementOperationId: ordinal === 2
      ? SETTLEMENT_OPERATION
      : `operation_settlement_${ordinal}`,
    observations,
    report: ordinal === 0
      ? { conclusion: "Established the immutable baseline." }
      : {
          hypothesis: "The intervention should reduce latency.",
          intervention: `Applied candidate ${ordinal}.`,
          conclusion: state === "accepted"
            ? "Latency improved within the memory guardrail."
            : "The prior best was restored after normal rejection.",
        },
    evaluation: {
      acceptable: state === "accepted",
      targetReached: ordinal === 1,
      scopeValid: true,
      summary: state === "accepted"
        ? "Candidate is acceptable"
        : "Memory guardrail regressed",
      violations: state === "rejected"
        ? ["Memory exceeded the relative guardrail"]
        : [],
      violationCount: state === "rejected" ? 1 : 0,
      omittedViolations: 0,
    },
    settlementArtifactDigest: HASH,
    ...(state === "rejected" ? { restorationReceiptHash: HASH } : {}),
    startedAt: AT,
    updatedAt: LATER,
    endedAt: LATER,
  };
}

function runProjection(
  facet: WorkflowSemanticFacetProjection,
): WorkflowRunProjection {
  const operations = [
    operation(BASELINE_OPERATION, "measure", 0),
    operation(BEST_OPERATION, "measure", 1),
    operation(LATEST_OPERATION, "measure", 2),
    operation(SETTLEMENT_OPERATION, "record-experiment", 3),
    operation("operation_finalize", "agent", 4),
  ];
  return {
    runId: `flow_${"f".repeat(32)}`,
    shortRunId: "ffffffff",
    workflowId: "user:semantic-fixture",
    workflowName: "semantic-fixture",
    title: "Semantic fixture",
    description: "Shared semantic rendering fixture",
    revision: 7,
    status: "completed",
    launch: {
      authority: "user",
      exposure: "model",
      policyHash: HASH,
      projectTrusted: true,
    },
    origin: {
      kind: "interactive",
      authority: "user",
      mode: "await",
      sessionId: "session",
      projectRoot: "/project",
    },
    capabilities: [],
    safety: { concurrency: 1, maximumAgentLaunches: 1 },
    operationCounts: { completed: operations.length },
    operations,
    operationOmittedCount: 0,
    structures: [],
    facets: [facet],
    worklistFacetOmittedCount: 0,
    projectionIssues: [],
    resources: [],
    humanInteractions: [],
    artifacts: [],
    observability: {
      attempts: [],
      attemptOmittedCount: 0,
      effectProgress: [],
      updateToken: "sha256:observability",
    },
    attention: [],
    latestEventSequence: 9,
    createdAt: AT,
    startedAt: AT,
    updatedAt: LATER,
    endedAt: LATER,
  };
}

function completedStructureProjection(): WorkflowRunProjection {
  const packages = operation("operation_packages", "map", 0, {
    title: "Packages",
  });
  const inventory = operation("operation_inventory", "command", 1, {
    scopeId: "scope_core",
    scopePath: "run/0/item:core",
    scopeKind: "map-item",
    depth: 1,
    laneKey: "core",
    title: "Inventory package",
  });
  const tests = operation("operation_tests", "agent", 2, {
    scopeId: "scope_cli",
    scopePath: "run/0/item:cli",
    scopeKind: "map-item",
    depth: 1,
    laneKey: "cli",
    title: "Propose tests",
  });
  const synthesis = operation("operation_synthesis", "agent", 3, {
    title: "Synthesize portfolio",
  });
  const structure: WorkflowStructureProjection = {
    operationId: packages.operationId,
    kind: "map",
    path: packages.path,
    title: "Packages",
    status: "completed",
    outputOrder: ["core", "cli"],
    lanes: [{
      key: "core",
      scopeId: inventory.scopeId,
      scopePath: inventory.scopePath,
      scopeKind: "map-item",
      outcome: "success",
      operationIds: [inventory.operationId],
    }, {
      key: "cli",
      scopeId: tests.scopeId,
      scopePath: tests.scopePath,
      scopeKind: "map-item",
      outcome: "success",
      operationIds: [tests.operationId],
    }],
  };
  return {
    ...runProjection(worklistFacet()),
    workflowId: "builtin:package-audit",
    workflowName: "package-audit",
    title: "Package Audit",
    description: "Audit packages concurrently.",
    operationCounts: { completed: 4 },
    operations: [packages, inventory, tests, synthesis],
    structures: [structure],
    facets: [],
  };
}

function operation(
  operationId: string,
  kind: WorkflowOperationProjection["kind"],
  ordinal: number,
  overrides: Partial<WorkflowOperationProjection> = {},
): WorkflowOperationProjection {
  return {
    operationId,
    scopeId: "scope_root",
    scopePath: "run",
    scopeKind: "root",
    depth: 0,
    cursor: ordinal,
    ordinal,
    path: `run/${ordinal}`,
    kind,
    status: "completed",
    sourceSite: `site-${ordinal}`,
    outputArtifacts: [],
    createdAt: AT,
    updatedAt: LATER,
    endedAt: LATER,
    ...overrides,
  };
}

function runSummary(
  projection: WorkflowRunProjection,
): WorkflowConsoleRunSummary {
  return {
    runId: projection.runId,
    shortRunId: projection.shortRunId,
    workflowId: projection.workflowId,
    workflowName: projection.workflowName,
    title: projection.title,
    revision: projection.revision,
    databaseVersion: 1,
    status: projection.status,
    summary: "Candidate 2 rejected",
    requiresAttention: false,
    createdAt: projection.createdAt,
    startedAt: projection.startedAt,
    updatedAt: projection.updatedAt,
    endedAt: projection.endedAt,
  };
}

describe("console run detail", () => {
  const theme = ANSI_TOOL_THEME;
  const view = (body: Parameters<typeof renderConsoleRun>[1]["body"]) =>
    ({ body, width: 100, observedAt: "2026-08-14T12:10:00.000Z", theme });

  it("maps every tree operation to its row, opens one with its handoff, and draws a timeline", () => {
    const projection = completedStructureProjection();
    projection.operations[2] = { ...projection.operations[2]!, handoff: "Proposed two tests; see notes/tests.md." };
    const run = renderConsoleRun(projection, view("run"));
    expect([...run.rows.keys()]).toEqual(["operation_packages", "operation_inventory", "operation_tests", "operation_synthesis"]);
    for (const [id, row] of run.rows) {
      expect(plain([run.lines[row]!])).toContain(projection.operations.find(entry => entry.operationId === id)!.title);
    }
    const opened = plain(renderConsoleRun(projection, view({ operationId: "operation_tests" })).lines);
    expect(opened).toContain("HANDOFF");
    expect(opened).toContain("Proposed two tests; see notes/tests.md.");
    const timeline = renderConsoleRun(projection, view("timeline"));
    expect(timeline.rows.size).toBe(4);
    expect(plain(timeline.lines)).toContain("█");
    assertWidth(timeline.lines, 100);
  });

  it("links every piece of a wrapped URL to the whole URL when the terminal forwards OSC 8", () => {
    setCapabilities({ images: null, trueColor: true, hyperlinks: true });
    try {
      const url = "https://www.gnu.org/software/coreutils/manual/html_node/yes-invocation.html";
      const lines = wrapLinked(`see ${url} today`, 40);
      // The visible text is unchanged: only links were added.
      expect(lines.map(line => line.replace(/\u001b\]8;;[^\u001b]*\u001b\\/gu, "")).join(" ").replace(/ +/gu, " "))
        .toContain("see https://");
      const linked = lines.filter(line => line.includes(`\u001b]8;;${url}`));
      expect(linked.length).toBeGreaterThan(1);
      for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
      // The receipt's sanitizer keeps the link and closes it on a cut.
      const kept = sanitizeRenderedLine(linked[0]!, 16_384, { preserveAnsi: true });
      expect(kept).toContain(`\u001b]8;;${url}`);
      expect(truncateToWidth(linked[0]!, 10)).toMatch(/\u001b\]8;;\u001b\\(\u001b\[0m)?$/u);
    } finally { resetCapabilitiesCache(); }
  });
});
