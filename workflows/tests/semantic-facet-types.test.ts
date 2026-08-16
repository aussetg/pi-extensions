import { describe, expect, it } from "vitest";
import {
  WORKFLOW_PROJECTION_LIMITS,
  type WorkflowExperimentActiveProjection,
  type WorkflowExperimentSeriesFacetProjection,
  type WorkflowSemanticFacetProjection,
  type WorkflowWorklistFacetProjection,
} from "../src/projection/types.js";

const AT = "2026-08-15T12:00:00.000Z";
const MEASUREMENT_OPERATION_ID = `operation_${"1".repeat(32)}`;
const SETTLEMENT_OPERATION_ID = `operation_${"2".repeat(32)}`;
const MEASUREMENT_ID = `measurement_${"3".repeat(32)}`;
const EXPERIMENT_ID = `experiment_${"4".repeat(32)}`;
const HASH = `sha256:${"5".repeat(64)}`;

const worklistFacet = {
  kind: "worklist",
  facetId: `worklist_${"6".repeat(32)}`,
  sourceSite: "unroll-1",
  occurrence: 0,
  title: "Audit packages",
  status: "active",
  settledCount: 1,
  totalCount: 2,
  activeOrdinal: 1,
  omittedBefore: 0,
  omittedAfter: 0,
  items: [{
    ordinal: 1,
    key: "beta",
    label: "Audit beta",
    status: "active",
    updatedAt: AT,
  }],
  createdAt: AT,
  updatedAt: AT,
} as const satisfies WorkflowWorklistFacetProjection;

const observations = {
  measurementId: MEASUREMENT_ID,
  measurementOperationId: MEASUREMENT_OPERATION_ID,
  baselineMeasurementId: MEASUREMENT_ID,
  referenceMeasurementId: null,
  checkpoint: {
    checkpointId: `checkpoint_${"7".repeat(32)}`,
    objectId: `object_${"8".repeat(32)}`,
    stateHash: HASH,
    checkpointHash: HASH,
    changedPathCount: 0,
  },
  artifactDigest: HASH,
  observations: [{
    output: "latency",
    value: 12.5,
    samples: [12, 13],
    sampleCount: 3,
    omittedSamples: 1,
  }],
  measuredAt: AT,
} as const;

const experimentFacet = {
  kind: "experiment-series",
  facetId: `experiment-series_${"9".repeat(32)}`,
  baselineMeasurementOperationId: MEASUREMENT_OPERATION_ID,
  status: "completed",
  updatedAt: AT,
  metrics: [{
    output: "latency",
    title: "Latency",
    role: "primary",
    direction: "minimize",
    representation: { kind: "duration", unit: "ms" },
    aggregation: "median",
    sampling: { warmups: 1, samples: 3 },
    target: { kind: "relativeGain", value: 0.1 },
  }],
  baseline: observations,
  best: observations,
  latest: observations,
  counts: {
    candidates: 0,
    accepted: 0,
    rejected: 0,
    failed: 0,
    active: 0,
  },
  targetReached: false,
  entries: [{
    ordinal: 0,
    state: "accepted",
    measurementId: MEASUREMENT_ID,
    experimentId: EXPERIMENT_ID,
    measurementOperationId: MEASUREMENT_OPERATION_ID,
    settlementOperationId: SETTLEMENT_OPERATION_ID,
    observations,
    report: {
      conclusion: "Established the host-measured baseline.",
    },
    evaluation: {
      acceptable: true,
      targetReached: false,
      scopeValid: true,
      summary: "Baseline captured",
      violations: [],
      violationCount: 0,
      omittedViolations: 0,
    },
    settlementArtifactDigest: HASH,
    startedAt: AT,
    updatedAt: AT,
    endedAt: AT,
  }],
  omittedBefore: 0,
} as const satisfies WorkflowExperimentSeriesFacetProjection;

describe("semantic facet projection types", () => {
  it("defines independent facet windows inside the global projection bound", () => {
    expect(WORKFLOW_PROJECTION_LIMITS.facetWorklists).toBeGreaterThan(0);
    expect(WORKFLOW_PROJECTION_LIMITS.facetWorklistItems).toBeGreaterThan(0);
    expect(WORKFLOW_PROJECTION_LIMITS.facetExperimentMetrics)
      .toBeGreaterThan(0);
    expect(WORKFLOW_PROJECTION_LIMITS.facetExperimentSamplesPerMetric)
      .toBeGreaterThan(0);
    expect(WORKFLOW_PROJECTION_LIMITS.facetExperimentEntries)
      .toBeGreaterThan(0);
    expect(WORKFLOW_PROJECTION_LIMITS.facetExperimentReportFieldScalars)
      .toBeGreaterThan(0);
    expect(
      WORKFLOW_PROJECTION_LIMITS.facetExperimentEvaluationSummaryScalars,
    ).toBeGreaterThan(0);
    expect(WORKFLOW_PROJECTION_LIMITS.projectionIssues).toBeGreaterThan(0);
    expect(WORKFLOW_PROJECTION_LIMITS.facetBytes)
      .toBeLessThan(WORKFLOW_PROJECTION_LIMITS.projectionBytes);
  });

  it("keeps all active experiment protocol states explicit", () => {
    const states: readonly WorkflowExperimentActiveProjection["state"][] = [
      "measuring",
      "awaiting-settlement",
      "settling",
    ];
    expect(states).toEqual([
      "measuring",
      "awaiting-settlement",
      "settling",
    ]);
  });

  it("requires exhaustive projector and renderer branches", () => {
    const facets: readonly WorkflowSemanticFacetProjection[] = [
      worklistFacet,
      experimentFacet,
    ];
    expect(facets.map(projectFacetKind)).toEqual([
      "worklist",
      "experiment-series",
    ]);
    expect(facets.map(renderFacetKind)).toEqual([
      "Audit packages",
      "1 metric",
    ]);
  });
});

/*
 * These separate switches are intentional compile-time gates. Extending the
 * closed union makes both defaults non-never until a projector branch and a
 * renderer branch are added explicitly.
 */
function projectFacetKind(facet: WorkflowSemanticFacetProjection): string {
  switch (facet.kind) {
    case "worklist":
      return facet.kind;
    case "experiment-series":
      return facet.kind;
    default:
      return exhaustive(facet);
  }
}

function renderFacetKind(facet: WorkflowSemanticFacetProjection): string {
  switch (facet.kind) {
    case "worklist":
      return facet.title ?? "Worklist";
    case "experiment-series":
      return `${facet.metrics.length} metric`;
    default:
      return exhaustive(facet);
  }
}

function exhaustive(value: never): never {
  throw new TypeError(`Unhandled semantic facet ${String(value)}`);
}
