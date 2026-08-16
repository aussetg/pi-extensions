import { describe, expect, it } from "vitest";
import fs from "node:fs";
import {
  aggregateMetricSamples,
  normalizeMetricDefinition,
  normalizeMetricDefinitions,
} from "../src/measurements/metric-definition.js";
import {
  WORKFLOW_RUNTIME_API_DESCRIPTOR,
  WORKFLOW_RUNTIME_API_HASH,
} from "../src/definition/workflow-language.js";
import {
  createProposalExperimentSettlementReceipt,
  evaluateProposalExperimentPolicy,
  normalizeProposalExperimentReport,
  normalizeProposalExperimentSettlementResult,
  normalizeProposalExperimentSettlementReceipt,
  normalizeProposalMeasurementResult,
  proposalExperimentSettlementIdentity,
  proposalMeasurementIdentity,
  reduceProposalExperimentHistory,
  type ProposalExperimentHistory,
  type ProposalExperimentOperationFact,
  type ProposalExperimentReport,
  type ProposalExperimentSettlementResult,
  type ProposalExperimentRestorationFact,
  type ProposalMeasurementResult,
  type ProposalMetricDefinition,
} from "../src/proposals/experiment-domain.js";
import type { JsonObject } from "../src/types.js";
import { stableHash } from "../src/utils/hashes.js";
import {
  normalizeWorkspaceCheckpoint,
} from "../src/workspaces/workspace-graph.js";
import {
  WorkflowProposalExperimentEffectAdapter,
} from "../src/proposals/experiment-effects.js";

const AT = "2026-08-14T12:00:00.000Z";

describe("proposal experiment domain", () => {
  it("pins the report and settlement receipt in runtime API identity", () => {
    expect(WORKFLOW_RUNTIME_API_DESCRIPTOR).toMatchObject({
      experimentSettlement: {
        report: {
          baselineFields: ["conclusion"],
          candidateFields: [
            "hypothesis",
            "intervention",
            "conclusion",
          ],
        },
        receipt: {
          format:
            "pi-workflow-proposal-experiment-settlement-receipt",
          rejectedFields: ["restorationReceiptHash"],
        },
      },
    });
    expect(WORKFLOW_RUNTIME_API_HASH).toBe(
      stableHash(WORKFLOW_RUNTIME_API_DESCRIPTOR),
    );
    expect(WORKFLOW_RUNTIME_API_HASH).not.toBe(
      "sha256:859f443779a5e22fff6f10ed55d55fb535bda46d1e6c762620344a3bcc0783dd",
    );
    expect(fs.readFileSync(
      new URL("../src/runtime/control-worker.js", import.meta.url),
      "utf8",
    )).toContain(
      `const RUNTIME_API_HASH = "${WORKFLOW_RUNTIME_API_HASH}";`,
    );
    expect(JSON.stringify(WORKFLOW_RUNTIME_API_DESCRIPTOR))
      .not.toContain("learned");
  });

  it("strictly validates measurement, observation, evaluation, and safe text", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    const normalized = normalizeProposalMeasurementResult(baseline);
    expect(normalized).toEqual(baseline);
    expect(normalized.metricDefinitions).toEqual([{
      output: "score",
      title: "Score",
      role: "primary",
      direction: "maximize",
      representation: { kind: "number", unit: "points" },
      aggregation: "median",
      sampling: { warmups: 0, samples: 1 },
    }]);
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      metricDefinitions: undefined,
    })).toThrow("Metric definitions");
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      observations: {
        score: { value: 10, samples: [10], arbitrary: true },
      },
    })).toThrow("invalid fields");
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      observations: {
        another_output: { value: 10, samples: [10] },
      },
    })).toThrow("declared outputs");
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      observations: {
        score: { value: 10, samples: [] },
      },
    })).toThrow("invalid");
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      observations: {
        score: { value: 11, samples: [10] },
      },
    })).toThrow("aggregate");
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      observations: {
        score: { value: Number.NaN, samples: [Number.NaN] },
      },
    })).toThrow("finite");
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      sampleArtifactDigests: [],
    })).toThrow("identity");
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      metricDefinitions: [{
        ...baseline.metricDefinitions[0]!,
        title: "Changed score",
      }],
    })).toThrow("identity");
    expect(() => normalizeProposalMeasurementResult({
      ...baseline,
      evaluation: {
        ...baseline.evaluation,
        targetReached: true,
      },
    })).toThrow("identity");

    const settlement = acceptedSettlement(2, baseline, {
      report: { conclusion: "Safe conclusion" },
    });
    expect(
      normalizeProposalExperimentSettlementResult(settlement),
    ).toEqual(settlement);
    expect(() => normalizeProposalExperimentSettlementResult({
      ...settlement,
      report: undefined,
      learned: "No compatibility field",
    })).toThrow("invalid");
  });

  it("normalizes exact baseline and candidate report shapes", () => {
    expect(normalizeProposalExperimentReport({
      conclusion: "Cafe\u0301 baseline",
    }, "baseline")).toEqual({
      conclusion: "Café baseline",
    });
    expect(normalizeProposalExperimentReport({
      hypothesis: "A smaller cache should use less memory.",
      intervention: "Reduced the cache capacity.",
      conclusion: "The authored check used less memory.",
    }, "candidate")).toEqual({
      hypothesis: "A smaller cache should use less memory.",
      intervention: "Reduced the cache capacity.",
      conclusion: "The authored check used less memory.",
    });
    expect(() => normalizeProposalExperimentReport({
      hypothesis: "Unexpected baseline hypothesis",
      intervention: "Unexpected baseline intervention",
      conclusion: "Baseline",
    }, "baseline")).toThrow("only its conclusion");
    expect(() => normalizeProposalExperimentReport({
      hypothesis: "Incomplete candidate",
      conclusion: "No intervention",
    }, "candidate")).toThrow("requires");
    expect(() => normalizeProposalExperimentReport({
      conclusion: "Unsafe\u0007control",
    }, "baseline")).toThrow("conclusion");
    expect(() => normalizeProposalExperimentReport({
      conclusion: "Unsafe\u202eoverride",
    }, "baseline")).toThrow("conclusion");
  });

  it("binds reports and exact restoration evidence into the receipt", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    const candidate = measurement(3, 9, {
      isBaseline: false,
      acceptable: false,
      targetReached: false,
      baselineMeasurement: baseline,
      reference: baseline,
    });
    const accepted = acceptedSettlement(2, baseline);
    const changedReport = acceptedSettlement(2, baseline, {
      report: { conclusion: "A different baseline conclusion." },
    });
    expect(changedReport.experimentId).not.toBe(accepted.experimentId);
    expect(changedReport.receiptHash).not.toBe(accepted.receiptHash);

    const staleReport = structuredClone(accepted);
    staleReport.report.conclusion = "Changed without a new receipt.";
    expect(() => normalizeProposalExperimentSettlementResult(staleReport))
      .toThrow("receipt changed identity");

    const rejected = rejectedSettlement(4, candidate, baseline, {
      restorationReceiptHash: hash("5"),
    });
    const normalized = normalizeProposalExperimentSettlementResult(
      rejected,
    );
    expect(normalized.restorationReceiptHash).toBe(hash("5"));
    expect(normalized.receiptHash).not.toBe(hash("5"));

    expect(() => normalizeProposalExperimentSettlementResult({
      ...rejected,
      restorationReceiptHash: hash("6"),
    })).toThrow("receipt changed identity");
    const { restorationReceiptHash: _, ...missingRestoration } = rejected;
    expect(() => normalizeProposalExperimentSettlementResult(
      missingRestoration,
    )).toThrow("receipt is invalid");
    expect(() => normalizeProposalExperimentSettlementResult({
      ...accepted,
      restorationReceiptHash: hash("5"),
    })).toThrow("receipt is invalid");

    const receipt = createProposalExperimentSettlementReceipt({
      measurementId: rejected.measurementId,
      disposition: rejected.disposition,
      report: rejected.report,
      finalStateHash: rejected.finalStateHash,
      restorationReceiptHash: rejected.restorationReceiptHash,
    });
    expect(normalizeProposalExperimentSettlementReceipt(receipt))
      .toEqual(receipt);
  });

  it("keeps the physical restoration hash distinct in result and artifact", async () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    const candidate = measurement(3, 9, {
      isBaseline: false,
      acceptable: false,
      targetReached: false,
      baselineMeasurement: baseline,
      reference: baseline,
    });
    const prior = [
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, candidate),
    ];
    const exactRestorationReceiptHash = hash("5");
    let artifactValue: unknown;
    const adapter = new WorkflowProposalExperimentEffectAdapter({
      database: {
        readOperation: (id: string) =>
          prior.find(operation => operation.operationId === id),
        listExperimentOperations: () => prior,
        listOperationsBetween: () => [],
        readWorkspaceReplacementByOperation: () => undefined,
      },
      artifacts: {
        putJson: async (input: { value: unknown }) => {
          artifactValue = structuredClone(input.value);
          return { record: { digest: hash("9") } };
        },
      },
      physical: {
        restoreExperiment: async () => ({
          stateHash: baseline.checkpoint.stateHash,
          receiptHash: exactRestorationReceiptHash,
        }),
      },
      lifecycle: { state: () => ({}) },
    } as never);
    const report: ProposalExperimentReport = {
      hypothesis: "The candidate should improve the score.",
      intervention: "Applied one candidate change.",
      conclusion: "The authored check did not justify acceptance.",
    };
    expect(() => adapter.semanticInput({
      input: {
        measurement: candidate,
        disposition: "rejected",
        learned: "Legacy settlement input",
      },
    } as never)).toThrow("invalid fields");
    const semanticInput = adapter.semanticInput({
      input: {
        measurement: candidate,
        disposition: "rejected",
        report,
      },
    } as never);
    const changedSemanticInput = adapter.semanticInput({
      input: {
        measurement: candidate,
        disposition: "rejected",
        report: {
          ...report,
          conclusion: "A different authored conclusion.",
        },
      },
    } as never);
    expect(stableHash(changedSemanticInput))
      .not.toBe(stableHash(semanticInput));
    const result = normalizeProposalExperimentSettlementResult(
      await adapter.execute({
        input: {
          measurement: candidate,
          disposition: "rejected",
          report,
        },
        operation: operation(4, "record-experiment", "running"),
        signal: new AbortController().signal,
      } as never),
    );

    expect(result.report).toEqual(report);
    expect(result.finalStateHash).toBe(baseline.checkpoint.stateHash);
    expect(result.restorationReceiptHash)
      .toBe(exactRestorationReceiptHash);
    expect(result.receiptHash).not.toBe(exactRestorationReceiptHash);
    expect(artifactValue).toMatchObject({
      report,
      finalStateHash: baseline.checkpoint.stateHash,
      restorationReceiptHash: exactRestorationReceiptHash,
      receiptHash: result.receiptHash,
    });
  });

  it("round-trips self-describing metric roles and sampling", () => {
    const sampling = { warmups: 2, samples: 3 };
    const metricDefinitions = normalizeMetricDefinitions([
      normalizeMetricDefinition({
        output: "latency",
        title: "Parser latency",
        direction: "minimize",
        format: "duration",
        unit: "ms",
        aggregate: "median",
        target: { kind: "value", value: 8 },
      }, "primary", sampling),
      normalizeMetricDefinition({
        output: "error_rate",
        title: "Error rate",
        direction: "minimize",
        format: "number",
        unit: "%",
        aggregate: "max",
        reference: "baseline",
        maximumAbsoluteRegression: 0.5,
      }, "guardrail", sampling),
      normalizeMetricDefinition({
        output: "utilization",
        title: "CPU utilization",
        direction: "minimize",
        format: "percent",
        aggregate: "mean",
      }, "observe", sampling),
      normalizeMetricDefinition({
        output: "resident_bytes",
        title: "Resident memory",
        direction: "minimize",
        format: "bytes",
        aggregate: "max",
      }, "observe", sampling),
    ]);
    const observations = metricObservations(metricDefinitions, {
      latency: [10, 12, 11],
      error_rate: [1, 2, 1],
      utilization: [0.2, 0.3, 0.4],
      resident_bytes: [1_024, 2_048, 1_536],
    });
    const baseline = measurement(1, 11, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
      metricDefinitions,
      observations,
    });

    const normalized = normalizeProposalMeasurementResult(baseline);
    expect(normalized.metricDefinitions).toEqual(metricDefinitions);
    expect(normalized.metricDefinitions.map(definition => ({
      output: definition.output,
      title: definition.title,
      role: definition.role,
      representation: definition.representation,
      sampling: definition.sampling,
    }))).toEqual([
      {
        output: "latency",
        title: "Parser latency",
        role: "primary",
        representation: { kind: "duration", unit: "ms" },
        sampling,
      },
      {
        output: "error_rate",
        title: "Error rate",
        role: "guardrail",
        representation: { kind: "number", unit: "%" },
        sampling,
      },
      {
        output: "resident_bytes",
        title: "Resident memory",
        role: "observe",
        representation: { kind: "bytes" },
        sampling,
      },
      {
        output: "utilization",
        title: "CPU utilization",
        role: "observe",
        representation: { kind: "percent" },
        sampling,
      },
    ]);
    expect(normalized.observations).toEqual(observations);
    expect(normalized.sampleArtifactDigests).toHaveLength(10);
  });

  it("deterministically reduces baseline and accepted-best updates", () => {
    const metricDefinitions = defaultMetricDefinitions({
      target: { kind: "value", value: 12 },
    });
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
      metricDefinitions,
    });
    const candidate = measurement(3, 12, {
      isBaseline: false,
      acceptable: true,
      targetReached: true,
      baselineMeasurement: baseline,
      reference: baseline,
      metricDefinitions,
    });
    const facts = [
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, candidate),
      completedSettlement(4, acceptedSettlement(4, candidate)),
    ];
    const first = validHistory(reduceProposalExperimentHistory(facts));
    const second = validHistory(
      reduceProposalExperimentHistory([...facts].reverse()),
    );

    expect(second).toEqual(first);
    expect(first.baseline?.measurementId).toBe(baseline.measurementId);
    expect(first.latestMeasurement?.measurementId)
      .toBe(candidate.measurementId);
    expect(first.best?.measurementId).toBe(candidate.measurementId);
    expect(first.targetReached).toBe(true);
    expect(first.counts).toEqual({
      candidates: 1,
      accepted: 1,
      rejected: 0,
      failed: 0,
      active: 0,
    });
    expect(first.entries.map(entry => ({
      state: entry.state,
      measurementOperationId: entry.measurementOperationId,
      settlementOperationId: entry.settlementOperationId,
    }))).toEqual([
      {
        state: "accepted",
        measurementOperationId: operationId(1),
        settlementOperationId: operationId(2),
      },
      {
        state: "accepted",
        measurementOperationId: operationId(3),
        settlementOperationId: operationId(4),
      },
    ]);
  });

  it("treats rejection as normal and derives target from accepted best only", () => {
    const metricDefinitions = defaultMetricDefinitions({
      target: { kind: "value", value: 20 },
      improvement: { minimumAbsolute: 11 },
    });
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
      metricDefinitions,
    });
    const rejected = measurement(3, 20, {
      isBaseline: false,
      acceptable: false,
      targetReached: true,
      baselineMeasurement: baseline,
      reference: baseline,
      metricDefinitions,
    });
    const rejection = rejectedSettlement(4, rejected, baseline);
    const history = validHistory(reduceProposalExperimentHistory([
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, rejected),
      completedSettlement(
        4,
        rejection,
        restorationFact(rejected, baseline, rejection),
      ),
    ]));

    expect(history.latestMeasurement?.measurementId)
      .toBe(rejected.measurementId);
    expect(history.best?.measurementId).toBe(baseline.measurementId);
    expect(history.targetReached).toBe(false);
    expect(history.entries.at(-1)?.state).toBe("rejected");
    expect(history.counts).toEqual({
      candidates: 1,
      accepted: 0,
      rejected: 1,
      failed: 0,
      active: 0,
    });
  });

  it("keeps completed measurements pending through settlement", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    const awaiting = validHistory(reduceProposalExperimentHistory([
      completedMeasurement(1, baseline),
    ]));
    expect(awaiting.pending).toMatchObject({
      state: "awaiting-settlement",
      measurementOperationId: operationId(1),
      measurement: { measurementId: baseline.measurementId },
    });
    expect(awaiting.counts.active).toBe(1);

    const settling = validHistory(reduceProposalExperimentHistory([
      completedMeasurement(1, baseline),
      operation(2, "record-experiment", "running"),
    ]));
    expect(settling.pending).toMatchObject({
      state: "settling",
      measurementOperationId: operationId(1),
      settlementOperationId: operationId(2),
    });
  });

  it("retains failed, stopped, and cancelled experiment attempts", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    const history = validHistory(reduceProposalExperimentHistory([
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      operation(3, "measure", "failed", {
        failureSummary: "Measurement failed",
      }),
      operation(4, "measure", "stopped"),
      operation(5, "measure", "cancelled"),
    ]));

    expect(history.entries.map(entry => entry.state)).toEqual([
      "accepted",
      "failed",
      "stopped",
      "cancelled",
    ]);
    expect(history.counts).toEqual({
      candidates: 3,
      accepted: 0,
      rejected: 0,
      failed: 1,
      active: 0,
    });
  });

  it("binds failed and interrupted settlements to their measurements", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    for (const [status, failureSummary] of [
      ["failed", "Settlement failed"],
      ["stopped", undefined],
      ["cancelled", undefined],
    ] as const) {
      const candidate = measurement(3, 12, {
        isBaseline: false,
        acceptable: true,
        targetReached: false,
        baselineMeasurement: baseline,
        reference: baseline,
      });
      const history = validHistory(reduceProposalExperimentHistory([
        completedMeasurement(1, baseline),
        completedSettlement(2, acceptedSettlement(2, baseline)),
        completedMeasurement(3, candidate),
        operation(4, "record-experiment", status, {
          ...(failureSummary ? { failureSummary } : {}),
        }),
      ]));
      expect(history.entries.at(-1)).toMatchObject({
        state: status,
        measurementOperationId: operationId(3),
        settlementOperationId: operationId(4),
        ...(failureSummary
          ? {
              failure: {
                operationId: operationId(4),
                summary: failureSummary,
              },
            }
          : {}),
      });
      expect(history.counts.active).toBe(0);
      expect(history.counts.failed).toBe(status === "failed" ? 1 : 0);
    }
  });

  it("fails closed on invalid links and multiple pending measurements", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    const candidate = measurement(3, 12, {
      isBaseline: false,
      acceptable: true,
      targetReached: false,
      baselineMeasurement: baseline,
      reference: baseline,
    });
    const wrongLink = acceptedSettlement(4, candidate, {
      measurementId: baseline.measurementId,
    });
    expect(corruptionCode([
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, candidate),
      completedSettlement(4, wrongLink),
    ])).toBe("invalid-settlement-link");

    expect(corruptionCode([
      operation(1, "measure", "running"),
      operation(2, "measure", "running"),
    ])).toBe("multiple-pending-measurements");

    const invalidReference = structuredClone(candidate);
    invalidReference.referenceMeasurementId =
      `measurement_${"f".repeat(32)}`;
    expect(corruptionCode([
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, invalidReference),
    ])).toBe("invalid-measurement-link");

    const changedDefinitions = measurement(3, 12, {
      isBaseline: false,
      acceptable: true,
      targetReached: false,
      baselineMeasurement: baseline,
      reference: baseline,
      metricDefinitions: normalizeMetricDefinitions([
        normalizeMetricDefinition({
          output: "score",
          title: "Changed score",
          direction: "maximize",
          format: "number",
          unit: "points",
        }, "primary", { warmups: 0, samples: 1 }),
      ]),
    });
    expect(corruptionCode([
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, changedDefinitions),
    ])).toBe("invalid-measurement-link");
  });

  it("rejects a rejected baseline and ineligible acceptance", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    expect(corruptionCode([
      completedMeasurement(1, baseline),
      completedSettlement(
        2,
        rejectedSettlement(2, baseline, baseline),
      ),
    ])).toBe("rejected-baseline");

    const ineligible = measurement(3, 9, {
      isBaseline: false,
      acceptable: false,
      targetReached: false,
      baselineMeasurement: baseline,
      reference: baseline,
    });
    expect(corruptionCode([
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, ineligible),
      completedSettlement(4, acceptedSettlement(4, ineligible)),
    ])).toBe("ineligible-acceptance");
  });

  it("recomputes the policy verdict from durable measurement evidence", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    const forged = measurement(3, 9, {
      isBaseline: false,
      acceptable: false,
      targetReached: false,
      baselineMeasurement: baseline,
      reference: baseline,
    });
    forged.evaluation = {
      baseline: false,
      acceptable: true,
      targetReached: false,
      scopeValid: true,
      summary: "Forged acceptable verdict",
      violations: [],
    };
    forged.measurementId = proposalMeasurementIdentity({
      operationId: forged.operationId,
      checkpointHash: forged.checkpoint.checkpointHash,
      observations: forged.observations,
      environmentHash: forged.environmentHash,
      metricDefinitions: forged.metricDefinitions,
      evaluation: forged.evaluation,
    });

    expect(normalizeProposalMeasurementResult(forged)).toEqual(forged);
    expect(corruptionCode([
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, forged),
    ])).toBe("invalid-evidence");
  });

  it("requires stable profile, environment, and write-path authority", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    for (const authority of [
      { profileId: "user:evaluator" },
      { environmentHash: hash("f") },
      { writePaths: ["lib"] },
    ]) {
      const candidate = measurement(3, 12, {
        isBaseline: false,
        acceptable: authority.writePaths === undefined,
        targetReached: false,
        baselineMeasurement: baseline,
        reference: baseline,
        ...authority,
      });
      expect(corruptionCode([
        completedMeasurement(1, baseline),
        completedSettlement(2, acceptedSettlement(2, baseline)),
        completedMeasurement(3, candidate),
      ])).toBe("invalid-measurement-link");
    }
  });

  it("rejects restoration mismatch and duplicate or replayed evidence", () => {
    const baseline = measurement(1, 10, {
      isBaseline: true,
      acceptable: true,
      targetReached: false,
    });
    const candidate = measurement(3, 8, {
      isBaseline: false,
      acceptable: false,
      targetReached: false,
      baselineMeasurement: baseline,
      reference: baseline,
    });
    const rejected = rejectedSettlement(4, candidate, baseline);
    const restoration = restorationFact(candidate, baseline, rejected);
    expect(corruptionCode([
      completedMeasurement(1, baseline),
      completedSettlement(2, acceptedSettlement(2, baseline)),
      completedMeasurement(3, candidate),
      completedSettlement(4, rejected, {
        ...restoration,
        receiptHash: hash("f"),
      }),
    ])).toBe("restoration-mismatch");

    const replayed = completedMeasurement(1, baseline);
    expect(corruptionCode([replayed, structuredClone(replayed)]))
      .toBe("duplicate-operation-id");
  });
});

function validHistory(
  reduction: ReturnType<typeof reduceProposalExperimentHistory>,
): ProposalExperimentHistory {
  expect(reduction.valid).toBe(true);
  if (!reduction.valid) throw new Error(reduction.corruption.summary);
  return reduction;
}

function corruptionCode(
  facts: readonly ProposalExperimentOperationFact[],
): string {
  const reduction = reduceProposalExperimentHistory(facts);
  expect(reduction.valid).toBe(false);
  return reduction.valid ? "" : reduction.corruption.code;
}

function completedMeasurement(
  ordinal: number,
  result: ProposalMeasurementResult,
): ProposalExperimentOperationFact {
  return operation(ordinal, "measure", "completed", { result });
}

function completedSettlement(
  ordinal: number,
  result: ProposalExperimentSettlementResult,
  restoration?: ProposalExperimentRestorationFact,
): ProposalExperimentOperationFact {
  return {
    ...operation(ordinal, "record-experiment", "completed", { result }),
    ...(restoration ? { restoration } : {}),
  };
}

function operation(
  ordinal: number,
  kind: ProposalExperimentOperationFact["kind"],
  status: ProposalExperimentOperationFact["status"],
  extra: Pick<
    ProposalExperimentOperationFact,
    "result" | "failureSummary"
  > = {},
): ProposalExperimentOperationFact {
  return {
    operationId: operationId(ordinal),
    ordinal,
    kind,
    status,
    ...extra,
    createdAt: AT,
    updatedAt: AT,
    ...(status === "running" || status === "waiting"
      ? {}
      : { endedAt: AT }),
  };
}

function measurement(
  ordinal: number,
  value: number,
  options: {
    isBaseline: boolean;
    acceptable: boolean;
    targetReached: boolean;
    baselineMeasurement?: ProposalMeasurementResult;
    reference?: ProposalMeasurementResult;
    metricDefinitions?: ProposalMetricDefinition[];
    observations?: JsonObject;
    profileId?: string;
    environmentHash?: string;
    writePaths?: string[];
  },
): ProposalMeasurementResult {
  const operation = operationId(ordinal);
  const checkpoint = workspaceCheckpoint(operation, ordinal);
  const metricDefinitions = options.metricDefinitions
    ?? defaultMetricDefinitions();
  const observations = options.observations ?? {
    score: { value, samples: [value] },
  };
  const environmentHash = options.environmentHash ?? hash("b");
  const writePaths = options.writePaths ?? ["src"];
  const evaluation = evaluateProposalExperimentPolicy({
    definitions: metricDefinitions,
    observations,
    baseline: options.baselineMeasurement,
    reference: options.reference,
    changedPaths: checkpoint.changedPaths,
    writePaths,
  });
  if (
    evaluation.baseline !== options.isBaseline
    || evaluation.acceptable !== options.acceptable
    || evaluation.targetReached !== options.targetReached
  ) {
    throw new Error("Proposal measurement test fixture has an invalid policy verdict");
  }
  const measurementId = proposalMeasurementIdentity({
    operationId: operation,
    checkpointHash: checkpoint.checkpointHash,
    observations,
    environmentHash,
    metricDefinitions,
    evaluation,
  });
  return {
    format: "pi-workflow-proposal-measurement",
    measurementId,
    operationId: operation,
    profileId: options.profileId ?? "project:evaluator",
    profileHash: hash("a"),
    environmentHash,
    commandHash: hash("c"),
    policyHash: stableHash(metricDefinitions),
    samplingHash: stableHash(metricDefinitions[0]!.sampling),
    metricDefinitions,
    writePaths,
    writePathsHash: stableHash(writePaths),
    checkpoint,
    observations,
    baselineMeasurementId:
      options.baselineMeasurement?.measurementId ?? measurementId,
    referenceMeasurementId:
      options.reference?.measurementId ?? null,
    evaluation,
    artifactDigest: hash("6"),
    sampleArtifactDigests: Array.from(
      {
        length: (
          metricDefinitions[0]!.sampling.warmups
          + metricDefinitions[0]!.sampling.samples
        ) * 2,
      },
      (_, index) => hash(String((index % 9) + 1)),
    ),
  };
}

function defaultMetricDefinitions(
  options: {
    target?: { kind: "value"; value: number };
    improvement?: { minimumAbsolute: number };
  } = {},
): ProposalMetricDefinition[] {
  return normalizeMetricDefinitions([
    normalizeMetricDefinition({
      output: "score",
      title: "Score",
      direction: "maximize",
      format: "number",
      unit: "points",
      ...(options.target ? { target: options.target } : {}),
      ...(options.improvement
        ? { improvement: options.improvement }
        : {}),
    }, "primary", { warmups: 0, samples: 1 }),
  ]);
}

function metricObservations(
  definitions: readonly ProposalMetricDefinition[],
  samples: Readonly<Record<string, readonly number[]>>,
): JsonObject {
  return Object.fromEntries(definitions.map(definition => {
    const values = samples[definition.output]!;
    return [
      definition.output,
      {
        value: aggregateMetricSamples(values, definition.aggregation),
        samples: [...values],
      },
    ];
  }));
}

function acceptedSettlement(
  ordinal: number,
  measured: ProposalMeasurementResult,
  options: {
    measurementId?: string;
    report?: ProposalExperimentReport;
    finalStateHash?: string;
  } = {},
): ProposalExperimentSettlementResult {
  const receipt = createProposalExperimentSettlementReceipt({
    measurementId: options.measurementId ?? measured.measurementId,
    disposition: "accepted",
    report: options.report ?? reportFor(
      measured,
      "Accepted measurement",
    ),
    finalStateHash:
      options.finalStateHash ?? measured.checkpoint.stateHash,
  });
  const settlement: ProposalExperimentSettlementResult = {
    format: "pi-workflow-proposal-experiment",
    experimentId: "",
    measurementId: receipt.measurementId,
    disposition: receipt.disposition,
    report: receipt.report,
    finalStateHash: receipt.finalStateHash,
    receiptHash: receipt.receiptHash,
    artifactDigest: hash("9"),
  };
  settlement.experimentId = settlementId(ordinal, settlement);
  return settlement;
}

function rejectedSettlement(
  ordinal: number,
  measured: ProposalMeasurementResult,
  reference: ProposalMeasurementResult,
  options: {
    report?: ProposalExperimentReport;
    finalStateHash?: string;
    restorationReceiptHash?: string;
  } = {},
): ProposalExperimentSettlementResult {
  const receipt = createProposalExperimentSettlementReceipt({
    measurementId: measured.measurementId,
    disposition: "rejected",
    report: options.report ?? reportFor(
      measured,
      "Rejected measurement",
    ),
    finalStateHash:
      options.finalStateHash ?? reference.checkpoint.stateHash,
    restorationReceiptHash:
      options.restorationReceiptHash ?? hash("4"),
  });
  const settlement: ProposalExperimentSettlementResult = {
    format: "pi-workflow-proposal-experiment",
    experimentId: "",
    measurementId: receipt.measurementId,
    disposition: receipt.disposition,
    report: receipt.report,
    finalStateHash: receipt.finalStateHash,
    restorationReceiptHash: receipt.restorationReceiptHash!,
    receiptHash: receipt.receiptHash,
    artifactDigest: hash("9"),
  };
  settlement.experimentId = settlementId(ordinal, settlement);
  return settlement;
}

function restorationFact(
  measured: ProposalMeasurementResult,
  reference: ProposalMeasurementResult,
  settlement: ProposalExperimentSettlementResult,
): ProposalExperimentRestorationFact {
  return {
    sourceCheckpointId: measured.checkpoint.checkpointId,
    sourceCheckpointHash: measured.checkpoint.checkpointHash,
    targetCheckpointId: reference.checkpoint.checkpointId,
    targetCheckpointHash: reference.checkpoint.checkpointHash,
    receiptHash: settlement.restorationReceiptHash!,
  };
}

function settlementId(
  ordinal: number,
  settlement: ProposalExperimentSettlementResult,
): string {
  return proposalExperimentSettlementIdentity(
    operationId(ordinal),
    settlement.receiptHash,
  );
}

function reportFor(
  measured: ProposalMeasurementResult,
  conclusion: string,
): ProposalExperimentReport {
  return measured.evaluation.baseline
    ? { conclusion }
    : {
        hypothesis: "The candidate should improve the primary metric.",
        intervention: "Applied the candidate change.",
        conclusion,
      };
}

function workspaceCheckpoint(operationIdValue: string, ordinal: number) {
  const body = {
    format: "pi-workflow-workspace-checkpoint" as const,
    checkpointId: `checkpoint_${hex(ordinal + 1)}`,
    operationId: operationIdValue,
    scopeId: `scope_${hex(ordinal + 2)}`,
    objectId: `obj_${hex(ordinal + 3)}`,
    stateHash: hash(String((ordinal % 9) + 1)),
    inventoryHash: hash("2"),
    changedPaths: ["src/index.ts"],
    roots: [{
      semanticPath: ".",
      objectParent: "/storage/trees",
      projectRelative: ".",
      path: `/storage/trees/obj_${hex(ordinal + 3)}`,
      inspection: { readOnly: true },
      authorityHash: hash("3"),
      receiptHash: hash("4"),
    }],
    createdAt: AT,
  };
  return normalizeWorkspaceCheckpoint({
    ...body,
    checkpointHash: stableHash(body),
  });
}

function operationId(ordinal: number): string {
  return `operation_${hex(ordinal)}`;
}

function hex(value: number): string {
  return value.toString(16).padStart(32, "0").slice(-32);
}

function hash(character: string): string {
  return `sha256:${character.repeat(64).slice(0, 64)}`;
}
