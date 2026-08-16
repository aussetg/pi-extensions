import type {
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type {
  WorkflowExperimentEntryProjection,
  WorkflowExperimentMetricProjection,
  WorkflowExperimentObservationSetProjection,
  WorkflowExperimentSeriesFacetProjection,
  WorkflowSemanticFacetProjection,
  WorkflowWorklistFacetProjection,
  WorkflowWorklistItemProjection,
} from "../projection/types.js";
import {
  sanitizeRenderedLine,
  truncateToWidth,
  visibleWidth,
} from "../utils/truncate.js";

const NARROW_COLUMNS = 56;
const WIDE_COLUMNS = 96;
const MAXIMUM_RENDER_BYTES = 16_384;
const NO_BREAK_SPACE = "\u00a0";

export type WorkflowFacetDensity =
  | "headline"
  | "compact"
  | "detailed";

export type WorkflowFacetTheme = Pick<Theme, "fg" | "bold">;

export interface WorkflowFacetRenderOptions {
  width: number;
  density: WorkflowFacetDensity;
  lineBudget: number;
  theme?: WorkflowFacetTheme;
  showSummary?: boolean;
  showEvidence?: boolean;
}

interface NormalizedRenderOptions {
  width: number;
  density: WorkflowFacetDensity;
  lineBudget: number;
  theme?: WorkflowFacetTheme;
  layout: "narrow" | "medium" | "wide";
  showSummary: boolean;
  showEvidence: boolean;
}

interface MetricField {
  label: string;
  value: string;
  color?: ThemeColor;
}

/** Render one detached semantic facet without consulting workflow identity. */
export function renderWorkflowFacet(
  facet: WorkflowSemanticFacetProjection,
  options: WorkflowFacetRenderOptions,
): readonly string[] {
  const normalized = normalizeOptions(options);
  if (normalized.width === 0 || normalized.lineBudget === 0) {
    return Object.freeze([]);
  }

  let lines: readonly string[];
  switch (facet.kind) {
    case "worklist":
      lines = renderWorklist(facet, normalized);
      break;
    case "experiment-series":
      lines = renderExperiment(facet, normalized);
      break;
    default:
      return exhaustive(facet);
  }

  const bounded = lines.length <= normalized.lineBudget
    ? [...lines]
    : [
        ...lines.slice(0, Math.max(0, normalized.lineBudget - 1)),
        paint(
          normalized,
          "dim",
          `… ${plural(
            lines.length - normalized.lineBudget + 1,
            "detail line",
          )} omitted`,
        ),
      ];
  return Object.freeze(bounded
    .map(line => truncateToWidth(
      sanitizeRenderedLine(line, MAXIMUM_RENDER_BYTES, {
        preserveAnsi: true,
      }),
      normalized.width,
    )));
}

function renderWorklist(
  facet: WorkflowWorklistFacetProjection,
  options: NormalizedRenderOptions,
): readonly string[] {
  const title = clean(facet.title ?? "Worklist", 256);
  const state = worklistState(facet.status);
  const summary = `${
    paint(options, state.color, state.glyph)
  } ${emphasize(options, title)} · ${
    paint(
      options,
      facet.status === "active" ? "accent" : state.color,
      `${facet.settledCount}/${facet.totalCount}`,
    )
  } · ${paint(options, state.color, facet.status)}`;
  if (options.density === "headline") return [summary];

  const lines: string[] = options.showSummary ? [summary] : [];
  const active = facet.activeOrdinal === undefined
    ? undefined
    : facet.items.find(item =>
        item.ordinal === facet.activeOrdinal
        && item.status === "active");
  const itemLimit = options.density === "compact"
    ? Math.min(3, facet.items.length)
    : facet.items.length;
  const items = options.density === "compact" && active
    ? [
        active,
        ...facet.items
          .filter(item => item.ordinal !== active.ordinal)
          .slice(-(itemLimit - 1)),
      ].sort((left, right) => left.ordinal - right.ordinal)
    : facet.items.slice(-itemLimit);
  for (const item of items) {
    lines.push(renderWorklistItem(item, options));
  }

  const omitted = facet.omittedBefore
    + facet.omittedAfter
    + Math.max(
      0,
      facet.items.length - items.length,
    );
  if (omitted > 0) {
    lines.push(paint(
      options,
      "dim",
      `… ${plural(omitted, "worklist item")} omitted`,
    ));
  }
  if (options.density === "detailed" && options.showEvidence) {
    if (lines.length > 0) lines.push("");
    lines.push(fitTail(
      paint(options, "dim", "evidence · worklist"),
      paint(options, "text", clean(facet.facetId, 512)),
      options.width,
    ));
  }
  return lines;
}

function renderWorklistItem(
  item: WorkflowWorklistItemProjection,
  options: NormalizedRenderOptions,
): string {
  const state = worklistItemState(item.status);
  const prefix = `${paint(options, state.color, state.glyph)} ${
    paint(options, "dim", `${item.ordinal + 1}.`)
  }`;
  return fitHead(
    prefix,
    paint(options, state.color, clean(item.label, 2_000)),
    options.width,
  );
}

function renderExperiment(
  facet: WorkflowExperimentSeriesFacetProjection,
  options: NormalizedRenderOptions,
): readonly string[] {
  const primary = facet.metrics.find(metric => metric.role === "primary");
  if (options.density === "headline") {
    return [experimentHeadline(facet, primary, options)];
  }

  const lines: string[] = [];
  lines.push(primaryHeading(primary, options));
  const primaryDetails: string[] = [];
  if (options.showSummary) {
    primaryDetails.push(experimentDispositionLine(facet, options));
  }
  primaryDetails.push(experimentCountsLine(facet, options));

  if (primary) {
    primaryDetails.push(...primaryComparisonLines(facet, primary, options));
    const target = targetLine(facet, primary, options);
    if (target) primaryDetails.push(target);
    const improvement = improvementLine(primary, options);
    if (!target && improvement) primaryDetails.push(improvement);
  } else if (!facet.baseline) {
    primaryDetails.push(paint(
      options,
      "dim",
      "Baseline values are not available yet.",
    ));
  }
  lines.push(...indentLines(
    primaryDetails,
    options.layout === "narrow" ? 0 : 1,
  ));

  const guardrails = facet.metrics.filter(metric =>
    metric.role === "guardrail");
  if (guardrails.length > 0) {
    const section = [...metricSection(
      "Guardrails",
      guardrails,
      facet,
      options,
    )];
    const evaluation = facet.entries.at(-1)?.evaluation;
    if (evaluation && !evaluation.acceptable) {
      section.push(
        `  ${paint(
          options,
          "warning",
          `! ${clean(evaluation.summary, 1_024)}`,
        )}`,
        ...evaluation.violations.map(violation =>
          `    ${paint(options, "warning", clean(violation, 512))}`),
      );
      if (evaluation.omittedViolations > 0) {
        section.push(paint(
          options,
          "dim",
          `    … ${plural(
            evaluation.omittedViolations,
            "evaluation violation",
          )} omitted`,
        ));
      }
    }
    appendSection(lines, section, options);
  }

  const observed = facet.metrics.filter(metric =>
    metric.role === "observe");
  if (observed.length > 0) {
    appendSection(lines, metricSection(
      "Observed metrics",
      observed,
      facet,
      options,
    ), options);
  }

  appendSection(lines, recentExperimentLines(
    facet,
    primary,
    options,
    Math.max(
      0,
      options.lineBudget
        - lines.length
        - (options.density === "detailed" ? 1 : 0),
    ),
  ), options);
  if (options.density === "detailed" && options.showEvidence) {
    appendSection(lines, experimentEvidenceLines(facet, options), options);
  }
  return lines;
}

function experimentHeadline(
  facet: WorkflowExperimentSeriesFacetProjection,
  primary: WorkflowExperimentMetricProjection | undefined,
  options: NormalizedRenderOptions,
): string {
  const disposition = experimentDisposition(facet);
  if (!primary) {
    return `${
      paint(options, disposition.color, disposition.glyph)
    } ${paint(options, disposition.color, disposition.label)}`;
  }

  const baseline = observationValue(facet.baseline, primary.output);
  const best = observationValue(facet.best, primary.output);
  const measured = best ?? baseline;
  if (measured === undefined) {
    return fitTail(
      emphasize(options, clean(primary.title, 192)),
      paint(options, disposition.color, disposition.label),
      options.width,
    );
  }
  const metric = formatMetricValue(primary, measured);
  const gain = baseline !== undefined && best !== undefined
    ? formatGain(primary, baseline, best)
    : undefined;
  const completeTail = gain
    ? `${paint(options, "success", metric)} · ${
      paint(options, gain.color, `gain ${gain.text}`)
    }`
    : paint(options, "accent", metric);
  const tail = visibleWidth(completeTail) <= options.width
    ? completeTail
    : paint(options, "accent", metric);
  return fitTail(
    `${emphasize(options, clean(primary.title, 192))} ·`,
    tail,
    options.width,
  );
}

function primaryHeading(
  primary: WorkflowExperimentMetricProjection | undefined,
  options: NormalizedRenderOptions,
): string {
  if (!primary) {
    return `${paint(options, "accent", "Metric")} · ${
      paint(options, "dim", "awaiting metric definition")
    }`;
  }
  const sampling = `${primary.aggregation} · ${
    plural(primary.sampling.samples, "sample")
  }${primary.sampling.warmups
    ? ` + ${plural(primary.sampling.warmups, "warmup")}`
    : ""}`;
  return fitTail(
    `${emphasize(options, clean(primary.title, 192))} ·`,
    paint(options, "dim", sampling),
    options.width,
  );
}

function experimentDispositionLine(
  facet: WorkflowExperimentSeriesFacetProjection,
  options: NormalizedRenderOptions,
): string {
  const disposition = experimentDisposition(facet);
  return `${paint(options, disposition.color, disposition.glyph)} ${
    paint(options, disposition.color, disposition.label)
  }`;
}

function experimentCountsLine(
  facet: WorkflowExperimentSeriesFacetProjection,
  options: NormalizedRenderOptions,
): string {
  const counts = facet.counts;
  const values = [
    plural(counts.candidates, "candidate"),
    ...(counts.accepted ? [`${counts.accepted} accepted`] : []),
    ...(counts.rejected ? [`${counts.rejected} rejected`] : []),
    ...(counts.failed ? [`${counts.failed} failed`] : []),
    ...(counts.active
      ? [facet.status === "active" ? "1 active" : "1 pending"]
      : []),
  ];
  return paint(options, "muted", values.join(" · "));
}

function primaryComparisonLines(
  facet: WorkflowExperimentSeriesFacetProjection,
  metric: WorkflowExperimentMetricProjection,
  options: NormalizedRenderOptions,
): readonly string[] {
  const fields = comparisonFields(facet, metric);
  if (options.layout === "narrow") {
    return fields.map(field => renderMetricField(
      field,
      options.width,
      options,
    ));
  }
  return packMetricFields(fields, options);
}

function comparisonFields(
  facet: WorkflowExperimentSeriesFacetProjection,
  metric: WorkflowExperimentMetricProjection,
): MetricField[] {
  const baseline = observationValue(facet.baseline, metric.output);
  const latest = observationValue(facet.latest, metric.output);
  const best = observationValue(facet.best, metric.output);
  const gain = baseline !== undefined && best !== undefined
    ? formatGain(metric, baseline, best)
    : undefined;
  return [
    {
      label: "Baseline",
      value: baseline === undefined
        ? "—"
        : formatMetricValue(metric, baseline),
      color: "muted",
    },
    {
      label: "Latest",
      value: latest === undefined ? "—" : formatMetricValue(metric, latest),
      color: facet.latest?.measurementId === facet.best?.measurementId
        ? "success"
        : "text",
    },
    {
      label: "Best",
      value: best === undefined ? "—" : formatMetricValue(metric, best),
      color: "success",
    },
    {
      label: "Gain",
      value: gain?.text ?? "—",
      color: gain?.color ?? "dim",
    },
  ];
}

function targetLine(
  facet: WorkflowExperimentSeriesFacetProjection,
  metric: WorkflowExperimentMetricProjection,
  options: NormalizedRenderOptions,
): string | undefined {
  if (!metric.target) return undefined;
  const target = metric.target.kind === "value"
    ? `${
      metric.direction === "minimize" ? "≤" : "≥"
    } ${formatMetricValue(metric, metric.target.value)}`
    : metric.target.kind === "relativeGain"
      ? `gain ≥ ${formatPercent(metric.target.value)}`
      : `gain ≥ ${formatMetricValue(metric, metric.target.value)}`;
  const reached = facet.targetReached;
  const state = reached ? "✓ reached" : "not reached";
  return fitTail(
    `${paint(options, reached ? "success" : "accent", "Target")} · ${
      paint(options, reached ? "success" : "dim", state)
    } ·`,
    paint(options, reached ? "success" : "text", target),
    options.width,
  );
}

function improvementLine(
  metric: WorkflowExperimentMetricProjection,
  options: NormalizedRenderOptions,
): string | undefined {
  const improvement = metric.improvement;
  if (!improvement) return undefined;
  const thresholds = [
    ...(improvement.minimumAbsolute !== undefined
      ? [formatMetricValue(metric, improvement.minimumAbsolute)]
      : []),
    ...(improvement.minimumRelative !== undefined
      ? [formatPercent(improvement.minimumRelative)]
      : []),
  ];
  return fitTail(
    paint(options, "dim", "Acceptance · minimum gain"),
    paint(options, "text", thresholds.join(" and ")),
    options.width,
  );
}

function metricSection(
  title: string,
  metrics: readonly WorkflowExperimentMetricProjection[],
  facet: WorkflowExperimentSeriesFacetProjection,
  options: NormalizedRenderOptions,
): readonly string[] {
  const heading = paint(options, "accent", title);
  if (options.density === "compact") {
    const fields = metrics.map(metric => ({
      label: clean(metric.title, 192),
      value: formatMetricValueOrDash(
        metric,
        observationValue(facet.latest ?? facet.best, metric.output),
      ),
    }));
    return [heading, ...indentLines(packMetricFields(fields, options))];
  }

  const lines: string[] = [heading];
  for (const metric of metrics) {
    const fields = comparisonFields(facet, metric);
    lines.push(`  ${emphasize(options, clean(metric.title, 192))}`);
    lines.push(...indentLines(packMetricFields(fields, options), 2));
    if (metric.guardrail) {
      lines.push(`    ${guardrailPolicyLine(metric, options)}`);
    }
  }
  return lines;
}

function guardrailPolicyLine(
  metric: WorkflowExperimentMetricProjection,
  options: NormalizedRenderOptions,
): string {
  const guardrail = metric.guardrail!;
  const thresholds = [
    ...(guardrail.maximumAbsoluteRegression !== undefined
      ? [
          `absolute ≤ ${
            formatMetricValue(
              metric,
              guardrail.maximumAbsoluteRegression,
            )
          }`,
        ]
      : []),
    ...(guardrail.maximumRelativeRegression !== undefined
      ? [
          `relative ≤ ${
            formatPercent(guardrail.maximumRelativeRegression)
          }`,
        ]
      : []),
  ];
  return fitTail(
    paint(
      options,
      "dim",
      `reference ${guardrail.reference} · maximum regression`,
    ),
    paint(options, "text", thresholds.join(" · ")),
    options.width,
  );
}

function recentExperimentLines(
  facet: WorkflowExperimentSeriesFacetProjection,
  primary: WorkflowExperimentMetricProjection | undefined,
  options: NormalizedRenderOptions,
  lineBudget: number,
): readonly string[] {
  if (
    lineBudget <= 0
    || (facet.entries.length === 0 && facet.omittedBefore === 0)
  ) return [];
  const heading = paint(options, "accent", "Experiments");
  if (options.density === "compact") {
    const entries = facet.entries.slice(-1);
    const lines: string[] = [heading];
    if (facet.omittedBefore + facet.entries.length - entries.length > 0) {
      lines.push(paint(
        options,
        "dim",
        `  … ${plural(
          facet.omittedBefore + facet.entries.length - entries.length,
          "earlier experiment",
        )} omitted`,
      ));
    }
    for (const entry of entries) {
      lines.push(`  ${experimentEntryLine(entry, primary, options)}`);
    }
    return lines;
  }

  const chunks = facet.entries.map(entry =>
    experimentEntryLines(entry, primary, options));
  let first = chunks.length;
  let retainedLines = 0;
  for (let index = chunks.length - 1; index >= 0; index--) {
    const candidateFirst = index;
    const omitted = facet.omittedBefore + candidateFirst;
    const overhead = 1 + (omitted > 0 ? 1 : 0);
    const nextLines = retainedLines + chunks[index]!.length;
    if (overhead + nextLines > lineBudget) break;
    first = candidateFirst;
    retainedLines = nextLines;
  }

  if (first === chunks.length && chunks.length > 0) {
    const latest = chunks.at(-1)!;
    const omitted = facet.omittedBefore + chunks.length - 1;
    const lines = [heading];
    if (omitted > 0 && lines.length < lineBudget) {
      lines.push(paint(
        options,
        "dim",
        `  … ${plural(omitted, "earlier experiment")} omitted`,
      ));
    }
    if (lines.length < lineBudget) lines.push(`  ${latest[0]!}`);
    if (latest.length > 1 && lines.length < lineBudget) {
      lines.push(paint(
        options,
        "dim",
        `    … ${plural(
          latest.length - 1,
          "latest experiment detail line",
        )} omitted`,
      ));
    }
    return lines;
  }

  const omitted = facet.omittedBefore + first;
  const lines: string[] = [heading];
  if (omitted > 0) {
    lines.push(paint(
      options,
      "dim",
      `  … ${plural(
        omitted,
        "earlier experiment",
      )} omitted`,
    ));
  }
  for (let index = first; index < chunks.length; index++) {
    lines.push(...chunks[index]!.map((line, lineIndex) =>
      `${lineIndex === 0 ? "  " : ""}${line}`));
  }
  return lines;
}

function experimentEntryLines(
  entry: WorkflowExperimentEntryProjection,
  primary: WorkflowExperimentMetricProjection | undefined,
  options: NormalizedRenderOptions,
): string[] {
  const lines = [experimentEntryLine(entry, primary, options)];
  if (entry.report?.hypothesis) {
    lines.push(reportLine("hypothesis", entry.report.hypothesis, options));
  }
  if (entry.report?.intervention) {
    lines.push(reportLine(
      "intervention",
      entry.report.intervention,
      options,
    ));
  }
  if (entry.report?.conclusion) {
    lines.push(reportLine("conclusion", entry.report.conclusion, options));
  }
  if (entry.failure) {
    lines.push(reportLine("failure", entry.failure.summary, options, "error"));
  }
  if (entry.detailOmitted?.length) {
    lines.push(paint(
      options,
      "dim",
      `    detail omitted · ${entry.detailOmitted.join(", ")}`,
    ));
  }
  return lines;
}

function experimentEntryLine(
  entry: WorkflowExperimentEntryProjection,
  primary: WorkflowExperimentMetricProjection | undefined,
  options: NormalizedRenderOptions,
): string {
  const state = experimentEntryState(entry.state);
  const subject = experimentSubject(entry.ordinal);
  const value = primary
    ? observationValue(entry.observations, primary.output)
    : undefined;
  const trend = value === undefined || !primary
    ? undefined
    : `${clean(primary.title, 192)} ${
      formatMetricValue(primary, value)
    }`;
  const summary = `${paint(options, state.color, state.glyph)} ${
    paint(options, state.color, `${subject} ${entry.state}`)
  }`;
  return trend
    ? fitTail(
        `${summary} ·`,
        paint(options, "muted", trend),
        options.width,
      )
    : summary;
}

function reportLine(
  label: string,
  value: string,
  options: NormalizedRenderOptions,
  color: ThemeColor = "muted",
): string {
  return `    ${fitHead(
    paint(options, "dim", label),
    paint(options, color, clean(value, 2_000)),
    Math.max(0, options.width - 4),
  )}`;
}

function experimentEvidenceLines(
  facet: WorkflowExperimentSeriesFacetProjection,
  options: NormalizedRenderOptions,
): readonly string[] {
  const latest = facet.entries.at(-1);
  const observation = latest?.observations
    ?? facet.latest
    ?? facet.best
    ?? facet.baseline;
  const measurementOperationId = latest?.measurementOperationId
    ?? facet.active?.measurementOperationId
    ?? observation?.measurementOperationId
    ?? facet.baselineMeasurementOperationId;
  const settlementOperationId = latest?.settlementOperationId
    ?? facet.active?.settlementOperationId;
  const lines = [paint(options, "accent", "Evidence")];
  lines.push(`  ${identityLine(
    "measurement operation",
    measurementOperationId,
    options,
  )}`);
  if (settlementOperationId) {
    lines.push(`  ${identityLine(
      "settlement operation",
      settlementOperationId,
      options,
    )}`);
  }
  if (observation) {
    lines.push(
      `  ${identityLine(
        "measurement artifact",
        observation.artifactDigest,
        options,
      )}`,
      `  ${identityLine(
        "checkpoint",
        observation.checkpoint.checkpointId,
        options,
      )}`,
    );
  }
  if (latest?.settlementArtifactDigest) {
    lines.push(`  ${identityLine(
      "settlement artifact",
      latest.settlementArtifactDigest,
      options,
    )}`);
  }
  if (latest?.restorationReceiptHash) {
    lines.push(`  ${identityLine(
      "restoration receipt",
      latest.restorationReceiptHash,
      options,
    )}`);
  }
  return lines;
}

function identityLine(
  label: string,
  identity: string,
  options: NormalizedRenderOptions,
): string {
  return fitTail(
    paint(options, "dim", `${label} ·`),
    paint(options, "text", clean(identity, 512)),
    options.width,
  );
}

function experimentDisposition(
  facet: WorkflowExperimentSeriesFacetProjection,
): { glyph: string; color: ThemeColor; label: string } {
  const active = facet.active;
  if (active) {
    const subject = experimentSubject(active.ordinal);
    const progress = active.completed !== undefined
      && active.total !== undefined
      ? ` · ${active.completed}/${active.total}`
      : "";
    const label = active.state === "measuring"
      ? `Measuring ${subject}${progress}`
      : active.state === "settling"
        ? `Settling ${subject}${progress}`
        : `${capitalize(subject)} measured · awaiting settlement`;
    if (facet.status === "active") {
      return { glyph: "●", color: "accent", label };
    }
    const terminal = experimentTerminalDisposition(facet.status);
    return {
      ...terminal,
      label: `${label} · experiment ${facet.status}`,
    };
  }

  const entry = facet.entries.at(-1);
  if (entry) {
    const state = experimentEntryState(entry.state);
    const targetReached = entry.state === "accepted"
      && facet.targetReached
      && entry.measurementId !== undefined
      && entry.measurementId === facet.best?.measurementId;
    return {
      ...state,
      label: targetReached
        ? `Target reached · ${experimentSubject(entry.ordinal)} accepted`
        : `${capitalize(experimentSubject(entry.ordinal))} ${entry.state}`,
    };
  }

  switch (facet.status) {
    case "active":
      return { glyph: "●", color: "accent", label: "Experiment active" };
    case "completed":
      return { glyph: "✓", color: "success", label: "Experiment completed" };
    case "failed":
      return { glyph: "×", color: "error", label: "Experiment failed" };
    case "stopped":
      return { glyph: "■", color: "muted", label: "Experiment stopped" };
  }
}

function experimentTerminalDisposition(
  status: Exclude<
    WorkflowExperimentSeriesFacetProjection["status"],
    "active"
  >,
): { glyph: string; color: ThemeColor } {
  switch (status) {
    case "completed":
      return { glyph: "✓", color: "success" };
    case "failed":
      return { glyph: "×", color: "error" };
    case "stopped":
      return { glyph: "■", color: "muted" };
  }
}

function experimentEntryState(
  state: WorkflowExperimentEntryProjection["state"],
): { glyph: string; color: ThemeColor } {
  switch (state) {
    case "accepted":
      return { glyph: "✓", color: "success" };
    case "rejected":
      return { glyph: "–", color: "warning" };
    case "failed":
      return { glyph: "×", color: "error" };
    case "stopped":
    case "cancelled":
      return { glyph: "■", color: "muted" };
  }
}

function worklistState(
  status: WorkflowWorklistFacetProjection["status"],
): { glyph: string; color: ThemeColor } {
  switch (status) {
    case "active":
      return { glyph: "●", color: "accent" };
    case "completed":
      return { glyph: "✓", color: "success" };
    case "failed":
      return { glyph: "×", color: "error" };
  }
}

function worklistItemState(
  status: WorkflowWorklistItemProjection["status"],
): { glyph: string; color: ThemeColor } {
  switch (status) {
    case "pending":
      return { glyph: "○", color: "dim" };
    case "active":
      return { glyph: "●", color: "accent" };
    case "completed":
      return { glyph: "✓", color: "success" };
    case "failed":
      return { glyph: "×", color: "error" };
    case "skipped":
      return { glyph: "–", color: "muted" };
  }
}

function observationValue(
  set: WorkflowExperimentObservationSetProjection | undefined,
  output: string,
): number | undefined {
  return set?.observations.find(observation =>
    observation.output === output)?.value;
}

function formatMetricValueOrDash(
  metric: WorkflowExperimentMetricProjection,
  value: number | undefined,
): string {
  return value === undefined ? "—" : formatMetricValue(metric, value);
}

function formatMetricValue(
  metric: WorkflowExperimentMetricProjection,
  value: number,
): string {
  const number = formatNumber(value);
  switch (metric.representation.kind) {
    case "number":
      return metric.representation.unit
        ? `${number}${NO_BREAK_SPACE}${
          metric.representation.unit.replace(/\s/gu, NO_BREAK_SPACE)
        }`
        : number;
    case "percent":
      return formatPercent(value);
    case "duration":
      return `${number}${NO_BREAK_SPACE}${metric.representation.unit}`;
    case "bytes":
      return `${number}${NO_BREAK_SPACE}B`;
  }
}

function formatGain(
  metric: WorkflowExperimentMetricProjection,
  baseline: number,
  best: number,
): { text: string; color: ThemeColor } {
  const absolute = metric.direction === "maximize"
    ? best - baseline
    : baseline - best;
  const color: ThemeColor = absolute > 0
    ? "success"
    : absolute < 0
      ? "warning"
      : "muted";
  if (baseline !== 0) {
    return {
      text: signedPercent(absolute / Math.abs(baseline)),
      color,
    };
  }
  return {
    text: signedMetricValue(metric, absolute),
    color,
  };
}

function signedMetricValue(
  metric: WorkflowExperimentMetricProjection,
  value: number,
): string {
  const prefix = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${prefix}${formatMetricValue(metric, Math.abs(value))}`;
}

function signedPercent(value: number): string {
  const prefix = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${prefix}${formatPercent(Math.abs(value))}`;
}

function formatPercent(ratio: number): string {
  return `${formatNumber(ratio * 100)}%`;
}

function formatNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Object.is(value, -0) || value === 0) return "0";
  const negative = value < 0;
  const absolute = Math.abs(value);
  const rounded = Number(absolute.toPrecision(6)).toString();
  return `${negative ? "−" : ""}${rounded}`;
}

function packMetricFields(
  fields: readonly MetricField[],
  options: NormalizedRenderOptions,
): string[] {
  const result: string[] = [];
  let current = "";
  for (const field of fields) {
    const rendered = renderMetricField(field, options.width, options);
    const candidate = current
      ? `${current}${paint(options, "dim", " · ")}${rendered}`
      : rendered;
    if (current && visibleWidth(candidate) > options.width) {
      result.push(current);
      current = rendered;
    } else {
      current = candidate;
    }
  }
  if (current) result.push(current);
  return result;
}

function renderMetricField(
  field: MetricField,
  width: number,
  options: NormalizedRenderOptions,
): string {
  return fitTail(
    paint(options, "dim", field.label),
    paint(options, field.color ?? "text", field.value),
    width,
  );
}

function fitTail(prefix: string, tail: string, width: number): string {
  const complete = `${prefix} ${tail}`;
  if (visibleWidth(complete) <= width) return complete;
  const tailWidth = visibleWidth(tail);
  if (tailWidth >= width) return truncateToWidth(tail, width);
  const prefixWidth = Math.max(0, width - tailWidth - 1);
  return `${truncateToWidth(prefix, prefixWidth)} ${tail}`;
}

function fitHead(prefix: string, tail: string, width: number): string {
  return truncateToWidth(`${prefix} ${tail}`, width);
}

function indentLines(lines: readonly string[], depth = 1): string[] {
  const indent = "  ".repeat(depth);
  return lines.map(line => line ? `${indent}${line}` : "");
}

function appendSection(
  target: string[],
  section: readonly string[],
  options: Pick<NormalizedRenderOptions, "density">,
): void {
  if (section.length === 0) return;
  if (
    options.density === "detailed"
    && target.length > 0
    && target.at(-1) !== ""
  ) {
    target.push("");
  }
  target.push(...section);
}

function normalizeOptions(
  options: WorkflowFacetRenderOptions,
): NormalizedRenderOptions {
  const width = Number.isFinite(options.width)
    ? Math.max(0, Math.trunc(options.width))
    : 0;
  const lineBudget = Number.isFinite(options.lineBudget)
    ? Math.max(0, Math.trunc(options.lineBudget))
    : 0;
  return {
    width,
    lineBudget,
    density: options.density,
    ...(options.theme ? { theme: options.theme } : {}),
    showSummary: options.showSummary ?? true,
    showEvidence: options.showEvidence ?? true,
    layout: width < NARROW_COLUMNS
      ? "narrow"
      : width < WIDE_COLUMNS
        ? "medium"
        : "wide",
  };
}

function paint(
  options: Pick<NormalizedRenderOptions, "theme">,
  color: ThemeColor,
  text: string,
): string {
  return options.theme ? options.theme.fg(color, text) : text;
}

function emphasize(
  options: Pick<NormalizedRenderOptions, "theme">,
  text: string,
): string {
  return options.theme
    ? options.theme.bold(options.theme.fg("text", text))
    : text;
}

function clean(value: unknown, maximum: number): string {
  const scalars = Array.from(String(value ?? ""));
  const bounded = scalars.length <= maximum
    ? scalars.join("")
    : `${scalars.slice(0, Math.max(0, maximum - 1)).join("")}…`;
  return sanitizeRenderedLine(bounded, MAXIMUM_RENDER_BYTES);
}

function experimentSubject(ordinal: number): string {
  return ordinal === 0 ? "baseline" : `candidate ${ordinal}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function capitalize(value: string): string {
  return value ? value[0]!.toLocaleUpperCase() + value.slice(1) : value;
}

function exhaustive(value: never): never {
  throw new TypeError(`Unhandled workflow facet ${String(value)}`);
}
