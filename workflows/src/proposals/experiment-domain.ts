import { canonicalJsonObject } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import {
  aggregateMetricSamples,
  normalizeMetricDefinitions,
  normalizeMetricValue,
  type NormalizedMetricDefinition,
} from "../measurements/metric-definition.js";
import type { JsonObject } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  normalizeWorkspaceCheckpoint as normalizeProposalCheckpoint,
  type WorkflowWorkspaceCheckpoint,
} from "../workspaces/workspace-graph.js";

const HASH_PATTERN = /^sha256:[a-f0-9]{64}$/u;
const MEASUREMENT_ID_PATTERN = /^measurement_[a-f0-9]{32}$/u;
const EXPERIMENT_ID_PATTERN = /^experiment_[a-f0-9]{32}$/u;
const OPERATION_ID_PATTERN = /^operation_[a-f0-9]{32}$/u;
const PROFILE_ID_PATTERN =
  /^(?:builtin|user|project):[a-z][a-z0-9_-]{0,63}$/u;
const UNSAFE_TEXT_PATTERN =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

export type ProposalMetricDefinition = NormalizedMetricDefinition;

export interface ProposalMeasurementObservation extends JsonObject {
  value: number;
  samples: number[];
}

export interface ProposalMeasurementEvaluation {
  baseline: boolean;
  acceptable: boolean;
  targetReached: boolean;
  scopeValid: boolean;
  summary: string;
  violations: string[];
}

export interface ProposalMeasurementResult {
  format: "pi-workflow-proposal-measurement";
  measurementId: string;
  operationId: string;
  profileId: string;
  profileHash: string;
  environmentHash: string;
  commandHash: string;
  policyHash: string;
  samplingHash: string;
  metricDefinitions: ProposalMetricDefinition[];
  writePaths: string[];
  writePathsHash: string;
  checkpoint: WorkflowWorkspaceCheckpoint;
  observations: JsonObject;
  baselineMeasurementId: string;
  referenceMeasurementId: string | null;
  evaluation: ProposalMeasurementEvaluation;
  artifactDigest: string;
  sampleArtifactDigests: string[];
}

export interface ProposalExperimentReport {
  hypothesis?: string;
  intervention?: string;
  conclusion: string;
}

export interface ProposalExperimentSettlementReceipt {
  format: "pi-workflow-proposal-experiment-settlement-receipt";
  measurementId: string;
  disposition: "accepted" | "rejected";
  report: ProposalExperimentReport;
  finalStateHash: string;
  restorationReceiptHash?: string;
  receiptHash: string;
}

export interface ProposalExperimentSettlementResult {
  format: "pi-workflow-proposal-experiment";
  experimentId: string;
  measurementId: string;
  disposition: "accepted" | "rejected";
  report: ProposalExperimentReport;
  finalStateHash: string;
  restorationReceiptHash?: string;
  receiptHash: string;
  artifactDigest: string;
}

export type ProposalExperimentOperationStatus =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "stopped"
  | "cancelled";

/**
 * Detached durable facts accepted by the experiment reducer. This is
 * intentionally independent of the run database and projection types.
 */
export interface ProposalExperimentOperationFact {
  operationId: string;
  ordinal: number;
  kind: "measure" | "record-experiment";
  status: ProposalExperimentOperationStatus;
  result?: unknown;
  failureSummary?: string;
  restoration?: ProposalExperimentRestorationFact;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface ProposalExperimentRestorationFact {
  sourceCheckpointId: string;
  sourceCheckpointHash: string;
  targetCheckpointId: string;
  targetCheckpointHash: string;
  receiptHash: string;
}

export type ProposalExperimentEntryState =
  | "accepted"
  | "rejected"
  | "failed"
  | "stopped"
  | "cancelled";

export interface ProposalExperimentHistoryEntry {
  ordinal: number;
  state: ProposalExperimentEntryState;
  measurementOperationId: string;
  settlementOperationId?: string;
  measurement?: ProposalMeasurementResult;
  settlement?: ProposalExperimentSettlementResult;
  failure?: {
    operationId: string;
    summary: string;
  };
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface ProposalExperimentPendingMeasurement {
  ordinal: number;
  state: "measuring" | "awaiting-settlement" | "settling";
  measurementOperationId: string;
  measurementOperationOrdinal: number;
  settlementOperationId?: string;
  measurement?: ProposalMeasurementResult;
  startedAt: string;
  updatedAt: string;
}

export interface ProposalExperimentHistoryCounts {
  /** All measurement attempts after the baseline attempt. */
  candidates: number;
  /** Accepted candidates; the accepted baseline is not counted. */
  accepted: number;
  rejected: number;
  failed: number;
  active: 0 | 1;
}

export interface ProposalExperimentHistory {
  valid: true;
  baselineMeasurementOperationId?: string;
  baseline?: ProposalMeasurementResult;
  latestMeasurement?: ProposalMeasurementResult;
  best?: ProposalMeasurementResult;
  pending?: ProposalExperimentPendingMeasurement;
  entries: ProposalExperimentHistoryEntry[];
  counts: ProposalExperimentHistoryCounts;
  targetReached: boolean;
}

export type ProposalExperimentProtocolCorruptionCode =
  | "duplicate-operation-id"
  | "duplicate-operation-ordinal"
  | "duplicate-measurement-id"
  | "duplicate-settlement-id"
  | "experiment-limit-exceeded"
  | "invalid-evidence"
  | "invalid-measurement-link"
  | "invalid-settlement-link"
  | "multiple-pending-measurements"
  | "rejected-baseline"
  | "ineligible-acceptance"
  | "restoration-mismatch";

export interface ProposalExperimentCorruptHistory {
  valid: false;
  corruption: {
    code: ProposalExperimentProtocolCorruptionCode;
    summary: string;
    operationId?: string;
  };
}

export type ProposalExperimentHistoryReduction =
  | ProposalExperimentHistory
  | ProposalExperimentCorruptHistory;

export function normalizeExperimentWritePaths(input: unknown): string[] {
  if (
    !Array.isArray(input)
    || input.length < 1
    || input.length > 32
    || input.some(value => !isExperimentPath(value))
  ) {
    throw new TypeError(
      "Proposal experiment write paths are invalid",
    );
  }
  const paths = [...new Set(input as string[])].sort((left, right) =>
    left.split("/").length - right.split("/").length
    || left.localeCompare(right));
  return paths.filter((value, index) =>
    !paths.slice(0, index).some(parent =>
      value.startsWith(`${parent}/`)));
}

export function normalizeProposalExperimentReport(
  value: unknown,
  kind?: "baseline" | "candidate",
): ProposalExperimentReport {
  const report = object(value, "proposal experiment report");
  exactKeys(report, [
    "conclusion",
    "hypothesis",
    "intervention",
  ], ["conclusion"]);
  const hasHypothesis = Object.prototype.hasOwnProperty.call(
    report,
    "hypothesis",
  );
  const hasIntervention = Object.prototype.hasOwnProperty.call(
    report,
    "intervention",
  );
  if (
    hasHypothesis !== hasIntervention
    || (kind === "baseline" && hasHypothesis)
    || (kind === "candidate" && !hasHypothesis)
  ) {
    throw new TypeError(
      kind === "baseline"
        ? "A baseline experiment report must contain only its conclusion"
        : "A candidate experiment report requires hypothesis, intervention, and conclusion",
    );
  }
  return {
    ...(hasHypothesis
      ? {
          hypothesis: normalizeReportText(
            report.hypothesis,
            "hypothesis",
            4_000,
          ),
          intervention: normalizeReportText(
            report.intervention,
            "intervention",
            8_000,
          ),
        }
      : {}),
    conclusion: normalizeReportText(
      report.conclusion,
      "conclusion",
      8_000,
    ),
  };
}

export function createProposalExperimentSettlementReceipt(input: {
  measurementId: string;
  disposition: "accepted" | "rejected";
  report: ProposalExperimentReport;
  finalStateHash: string;
  restorationReceiptHash?: string;
}): ProposalExperimentSettlementReceipt {
  if (
    !isMeasurementId(input.measurementId)
    || (
      input.disposition !== "accepted"
      && input.disposition !== "rejected"
    )
    || !isHash(input.finalStateHash)
    || (
      input.disposition === "accepted"
        ? input.restorationReceiptHash !== undefined
        : !isHash(input.restorationReceiptHash)
    )
  ) {
    throw new TypeError("Proposal experiment settlement receipt is invalid");
  }
  const report = normalizeProposalExperimentReport(input.report);
  const body = {
    format:
      "pi-workflow-proposal-experiment-settlement-receipt" as const,
    measurementId: input.measurementId,
    disposition: input.disposition,
    report,
    finalStateHash: input.finalStateHash,
    ...(input.restorationReceiptHash
      ? { restorationReceiptHash: input.restorationReceiptHash }
      : {}),
  };
  return {
    ...body,
    receiptHash: stableHash(body),
  };
}

export function normalizeProposalExperimentSettlementReceipt(
  value: unknown,
): ProposalExperimentSettlementReceipt {
  const receipt = object(value, "proposal experiment settlement receipt");
  exactKeys(receipt, [
    "disposition",
    "finalStateHash",
    "format",
    "measurementId",
    "receiptHash",
    "report",
    "restorationReceiptHash",
  ], [
    "disposition",
    "finalStateHash",
    "format",
    "measurementId",
    "receiptHash",
    "report",
  ]);
  if (
    receipt.format
      !== "pi-workflow-proposal-experiment-settlement-receipt"
    || !isHash(receipt.receiptHash)
  ) {
    throw new TypeError("Proposal experiment settlement receipt is invalid");
  }
  const normalized = createProposalExperimentSettlementReceipt({
    measurementId: receipt.measurementId,
    disposition: receipt.disposition,
    report: receipt.report,
    finalStateHash: receipt.finalStateHash,
    ...(receipt.restorationReceiptHash !== undefined
      ? { restorationReceiptHash: receipt.restorationReceiptHash }
      : {}),
  });
  if (normalized.receiptHash !== receipt.receiptHash) {
    throw new TypeError(
      "Proposal experiment settlement receipt changed identity",
    );
  }
  return normalized;
}

export function proposalExperimentSettlementIdentity(
  operationId: string,
  receiptHash: string,
): string {
  if (!isOperationId(operationId) || !isHash(receiptHash)) {
    throw new TypeError("Proposal experiment identity is invalid");
  }
  return `experiment_${stableHash({
    operationId,
    receiptHash,
  }).slice(7, 39)}`;
}

export function normalizeProposalMeasurementResult(
  value: unknown,
): ProposalMeasurementResult {
  const result = object(value, "proposal measurement result");
  exactKeys(result, [
    "artifactDigest",
    "baselineMeasurementId",
    "checkpoint",
    "commandHash",
    "environmentHash",
    "evaluation",
    "format",
    "measurementId",
    "metricDefinitions",
    "observations",
    "operationId",
    "policyHash",
    "profileHash",
    "profileId",
    "referenceMeasurementId",
    "sampleArtifactDigests",
    "samplingHash",
    "writePaths",
    "writePathsHash",
  ], [
    "artifactDigest",
    "baselineMeasurementId",
    "checkpoint",
    "commandHash",
    "environmentHash",
    "evaluation",
    "format",
    "measurementId",
    "metricDefinitions",
    "observations",
    "operationId",
    "policyHash",
    "profileHash",
    "profileId",
    "referenceMeasurementId",
    "sampleArtifactDigests",
    "samplingHash",
    "writePaths",
    "writePathsHash",
  ]);
  if (
    result.format !== "pi-workflow-proposal-measurement"
    || !isMeasurementId(result.measurementId)
    || !isOperationId(result.operationId)
    || typeof result.profileId !== "string"
    || !PROFILE_ID_PATTERN.test(result.profileId)
    || !isHash(result.profileHash)
    || !isHash(result.environmentHash)
    || !isHash(result.commandHash)
    || !isHash(result.policyHash)
    || !isHash(result.samplingHash)
    || !isHash(result.writePathsHash)
    || !isHash(result.artifactDigest)
    || !Array.isArray(result.sampleArtifactDigests)
    || result.sampleArtifactDigests.length
      > DEFINITION_LIMITS.measurementInvocations * 2
    || result.sampleArtifactDigests.some(digest => !isHash(digest))
    || !isMeasurementId(result.baselineMeasurementId)
    || (
      result.referenceMeasurementId !== null
      && !isMeasurementId(result.referenceMeasurementId)
    )
  ) {
    throw new TypeError("Proposal measurement result is invalid");
  }
  const checkpoint = normalizeProposalCheckpoint(result.checkpoint);
  const metricDefinitions = normalizeMetricDefinitions(
    result.metricDefinitions,
  );
  const observations = normalizeProposalMeasurementObservations(
    result.observations,
    metricDefinitions,
  );
  const writePaths = normalizeExperimentWritePaths(result.writePaths);
  const evaluation = normalizeProposalMeasurementEvaluation(
    result.evaluation,
  );
  if (
    checkpoint.operationId !== result.operationId
    || result.policyHash !== stableHash(metricDefinitions)
    || result.samplingHash !== stableHash(
      metricDefinitions[0]!.sampling,
    )
    || result.writePathsHash !== stableHash(writePaths)
    || result.sampleArtifactDigests.length !== (
      metricDefinitions[0]!.sampling.warmups
      + metricDefinitions[0]!.sampling.samples
    ) * 2
    || (
      evaluation.baseline
        ? result.baselineMeasurementId !== result.measurementId
          || result.referenceMeasurementId !== null
        : result.baselineMeasurementId === result.measurementId
          || result.referenceMeasurementId === null
    )
    || result.measurementId !== proposalMeasurementIdentity({
      operationId: result.operationId,
      checkpointHash: checkpoint.checkpointHash,
      observations,
      environmentHash: result.environmentHash,
      metricDefinitions,
      evaluation,
    })
  ) {
    throw new TypeError("Proposal measurement result changed identity");
  }
  return structuredClone({
    format: "pi-workflow-proposal-measurement" as const,
    measurementId: result.measurementId,
    operationId: result.operationId,
    profileId: result.profileId,
    profileHash: result.profileHash,
    environmentHash: result.environmentHash,
    commandHash: result.commandHash,
    policyHash: result.policyHash,
    samplingHash: result.samplingHash,
    metricDefinitions,
    writePaths,
    writePathsHash: result.writePathsHash,
    checkpoint,
    observations,
    baselineMeasurementId: result.baselineMeasurementId,
    referenceMeasurementId: result.referenceMeasurementId,
    evaluation,
    artifactDigest: result.artifactDigest,
    sampleArtifactDigests: [...result.sampleArtifactDigests] as string[],
  });
}

export function normalizeProposalExperimentSettlementResult(
  value: unknown,
): ProposalExperimentSettlementResult {
  const result = object(value, "proposal experiment settlement result");
  exactKeys(result, [
    "artifactDigest",
    "disposition",
    "experimentId",
    "finalStateHash",
    "format",
    "measurementId",
    "receiptHash",
    "report",
    "restorationReceiptHash",
  ], [
    "artifactDigest",
    "disposition",
    "experimentId",
    "finalStateHash",
    "format",
    "measurementId",
    "receiptHash",
    "report",
  ]);
  if (
    result.format !== "pi-workflow-proposal-experiment"
    || !isExperimentId(result.experimentId)
    || !isMeasurementId(result.measurementId)
    || (
      result.disposition !== "accepted"
      && result.disposition !== "rejected"
    )
    || !isHash(result.receiptHash)
    || !isHash(result.artifactDigest)
  ) {
    throw new TypeError("Proposal experiment settlement result is invalid");
  }
  const receipt = normalizeProposalExperimentSettlementReceipt({
    format: "pi-workflow-proposal-experiment-settlement-receipt",
    measurementId: result.measurementId,
    disposition: result.disposition,
    report: result.report,
    finalStateHash: result.finalStateHash,
    ...(result.restorationReceiptHash !== undefined
      ? { restorationReceiptHash: result.restorationReceiptHash }
      : {}),
    receiptHash: result.receiptHash,
  });
  return structuredClone({
    format: "pi-workflow-proposal-experiment" as const,
    experimentId: result.experimentId,
    measurementId: receipt.measurementId,
    disposition: receipt.disposition,
    report: receipt.report,
    finalStateHash: receipt.finalStateHash,
    ...(receipt.restorationReceiptHash
      ? {
          restorationReceiptHash:
            receipt.restorationReceiptHash,
        }
      : {}),
    receiptHash: receipt.receiptHash,
    artifactDigest: result.artifactDigest,
  });
}

export function normalizeProposalMeasurementObservations(
  value: unknown,
  metricDefinitions: readonly ProposalMetricDefinition[],
): JsonObject {
  const observations = object(value, "proposal measurement observations");
  const definitions = normalizeMetricDefinitions(metricDefinitions);
  const outputs = Object.keys(observations).sort();
  const declaredOutputs = definitions
    .map(definition => definition.output)
    .sort();
  if (
    outputs.length !== declaredOutputs.length
    || outputs.some((output, index) =>
      output !== declaredOutputs[index])
  ) {
    throw new TypeError(
      "Proposal measurement observations differ from declared outputs",
    );
  }
  const normalized: Record<string, ProposalMeasurementObservation> = {};
  for (const definition of definitions) {
    const output = definition.output;
    const observation = object(
      observations[output],
      `proposal measurement observation ${output}`,
    );
    exactKeys(
      observation,
      ["samples", "value"],
      ["samples", "value"],
    );
    if (
      !Array.isArray(observation.samples)
      || observation.samples.length !== definition.sampling.samples
    ) {
      throw new TypeError(
        `Proposal measurement observation ${output} is invalid`,
      );
    }
    const samples = observation.samples.map((sample, index) =>
      normalizeMetricValue(
        sample,
        definition,
        `Proposal measurement ${output} sample ${index}`,
      ));
    const aggregate = aggregateMetricSamples(
      samples,
      definition.aggregation,
    );
    const value = normalizeMetricValue(
      observation.value,
      definition,
      `Proposal measurement observation ${output}`,
    );
    if (value !== aggregate) {
      throw new TypeError(
        `Proposal measurement observation ${output} aggregate is invalid`,
      );
    }
    normalized[output] = {
      value,
      samples,
    };
  }
  return canonicalJsonObject(normalized, limits());
}

export function normalizeProposalMeasurementEvaluation(
  value: unknown,
): ProposalMeasurementEvaluation {
  const evaluation = object(value, "proposal measurement evaluation");
  exactKeys(evaluation, [
    "acceptable",
    "baseline",
    "scopeValid",
    "summary",
    "targetReached",
    "violations",
  ], [
    "acceptable",
    "baseline",
    "scopeValid",
    "summary",
    "targetReached",
    "violations",
  ]);
  if (
    typeof evaluation.acceptable !== "boolean"
    || typeof evaluation.baseline !== "boolean"
    || typeof evaluation.scopeValid !== "boolean"
    || typeof evaluation.targetReached !== "boolean"
    || typeof evaluation.summary !== "string"
    || !isSafeText(evaluation.summary, 8_000, 8_000)
    || !Array.isArray(evaluation.violations)
    || evaluation.violations.length > 16
    || evaluation.violations.some(violation =>
      typeof violation !== "string"
      || !isSafeText(violation, 2_000, 2_000))
    || evaluation.acceptable !== (evaluation.violations.length === 0)
  ) {
    throw new TypeError("Proposal measurement evaluation is invalid");
  }
  return structuredClone({
    baseline: evaluation.baseline,
    acceptable: evaluation.acceptable,
    targetReached: evaluation.targetReached,
    scopeValid: evaluation.scopeValid,
    summary: evaluation.summary,
    violations: evaluation.violations as string[],
  });
}

export function assertComparableProposalMeasurementAuthority(
  baseline: ProposalMeasurementResult,
  current: {
    profileId: string;
    profileHash: string;
    policyHash: string;
    samplingHash: string;
    writePaths: readonly string[];
    writePathsHash: string;
    metricDefinitions: readonly ProposalMetricDefinition[];
  },
): void {
  const currentDefinitions = normalizeMetricDefinitions(
    current.metricDefinitions,
  );
  if (
    baseline.profileId !== current.profileId
    || baseline.profileHash !== current.profileHash
    || baseline.policyHash !== current.policyHash
    || baseline.samplingHash !== current.samplingHash
    || baseline.writePathsHash !== current.writePathsHash
    || stableJson(baseline.writePaths) !== stableJson(current.writePaths)
    || stableJson(baseline.metricDefinitions)
      !== stableJson(currentDefinitions)
  ) {
    throw new Error(
      "Proposal measurement authority differs from baseline",
    );
  }
}

export function assertComparableProposalMeasurements(
  baseline: ProposalMeasurementResult,
  current: ProposalMeasurementResult,
): void {
  assertComparableProposalMeasurementAuthority(baseline, current);
  if (
    baseline.environmentHash !== current.environmentHash
    || baseline.commandHash !== current.commandHash
  ) {
    throw new Error(
      "Proposal measurement environment differs from baseline",
    );
  }
}

export function evaluateProposalExperimentPolicy(input: {
  definitions: readonly ProposalMetricDefinition[];
  observations: JsonObject;
  baseline?: ProposalMeasurementResult;
  reference?: ProposalMeasurementResult;
  changedPaths: readonly string[];
  writePaths: readonly string[];
}): ProposalMeasurementEvaluation {
  if (
    input.definitions.length < 1
    || input.definitions[0]?.role !== "primary"
  ) {
    throw new TypeError("Proposal metric policy lacks its primary metric");
  }
  const scopeValid = input.changedPaths.every(path =>
    input.writePaths.some(prefix =>
      path === prefix || path.startsWith(`${prefix}/`)));
  if (!input.baseline) {
    return {
      baseline: true,
      acceptable: scopeValid,
      targetReached: targetReached(
        input.definitions[0],
        proposalMeasurementObservationValue(
          input.observations,
          input.definitions[0].output,
        ),
        undefined,
      ),
      scopeValid,
      summary: scopeValid
        ? "Baseline captured"
        : "Baseline contains changes outside admitted write paths",
      violations: scopeValid
        ? []
        : ["changes outside admitted write paths"],
    };
  }
  const violations: string[] = [];
  if (!scopeValid) {
    violations.push("changes outside admitted write paths");
  }
  const primary = input.definitions[0];
  const current = proposalMeasurementObservationValue(
    input.observations,
    primary.output,
  );
  const baselineValue = proposalMeasurementObservationValue(
    input.baseline.observations,
    primary.output,
  );
  const bestValue = proposalMeasurementObservationValue(
    (input.reference ?? input.baseline).observations,
    primary.output,
  );
  if (!improves(primary, current, bestValue)) {
    violations.push(`primary metric ${primary.output} did not improve`);
  }
  for (const metric of input.definitions.filter(
    definition => definition.role === "guardrail",
  )) {
    const value = proposalMeasurementObservationValue(
      input.observations,
      metric.output,
    );
    const reference = metric.guardrail?.reference === "best"
      ? proposalMeasurementObservationValue(
          (input.reference ?? input.baseline).observations,
          metric.output,
        )
      : proposalMeasurementObservationValue(
          input.baseline.observations,
          metric.output,
        );
    if (!withinGuardrail(metric, value, reference)) {
      violations.push(`guardrail ${metric.output} regressed`);
    }
  }
  const reached = targetReached(primary, current, baselineValue);
  return {
    baseline: false,
    acceptable: violations.length === 0,
    targetReached: reached,
    scopeValid,
    summary: violations.length
      ? violations.join("; ")
      : `Primary ${primary.output} improved from ${bestValue} to ${current}`,
    violations,
  };
}

export function proposalMeasurementIdentity(input: {
  operationId: string;
  checkpointHash: string;
  observations: JsonObject;
  environmentHash: string;
  metricDefinitions: readonly ProposalMetricDefinition[];
  evaluation: ProposalMeasurementEvaluation;
}): string {
  return `measurement_${stableHash(input).slice(7, 39)}`;
}

export function proposalMeasurementObservationValue(
  observations: JsonObject,
  output: string,
): number {
  const entry = object(
    observations[output],
    `measurement observation ${output}`,
  );
  if (typeof entry.value !== "number" || !Number.isFinite(entry.value)) {
    throw new Error(`Measurement observation ${output} is invalid`);
  }
  return finiteNumber(entry.value);
}

/**
 * Reduces one bounded semantic series in durable operation chronology.
 * Contradictory evidence is returned explicitly so callers can fail closed.
 */
export function reduceProposalExperimentHistory(
  input: readonly ProposalExperimentOperationFact[],
): ProposalExperimentHistoryReduction {
  try {
    return reduceValidProposalExperimentHistory(input);
  } catch (error) {
    if (error instanceof ProposalExperimentProtocolError) {
      return {
        valid: false,
        corruption: {
          code: error.code,
          summary: error.message,
          ...(error.operationId
            ? { operationId: error.operationId }
            : {}),
        },
      };
    }
    return {
      valid: false,
      corruption: {
        code: "invalid-evidence",
        summary: safeErrorMessage(error),
      },
    };
  }
}

function reduceValidProposalExperimentHistory(
  input: readonly ProposalExperimentOperationFact[],
): ProposalExperimentHistory {
  if (input.length > DEFINITION_LIMITS.experiments * 2) {
    protocolError(
      "experiment-limit-exceeded",
      `Experiment history exceeds ${DEFINITION_LIMITS.experiments} attempts`,
    );
  }
  const facts = input.map(normalizeOperationFact).sort(
    (left, right) =>
      left.ordinal - right.ordinal
      || left.operationId.localeCompare(right.operationId),
  );
  const operationIds = new Set<string>();
  const operationOrdinals = new Set<number>();
  for (const fact of facts) {
    if (operationIds.has(fact.operationId)) {
      protocolError(
        "duplicate-operation-id",
        `Experiment history repeats operation ${fact.operationId}`,
        fact.operationId,
      );
    }
    if (operationOrdinals.has(fact.ordinal)) {
      protocolError(
        "duplicate-operation-ordinal",
        `Experiment history repeats operation ordinal ${fact.ordinal}`,
        fact.operationId,
      );
    }
    operationIds.add(fact.operationId);
    operationOrdinals.add(fact.ordinal);
  }

  const measurementIds = new Set<string>();
  const settlementIds = new Set<string>();
  const entries: ProposalExperimentHistoryEntry[] = [];
  let baselineMeasurementOperationId: string | undefined;
  let baseline: ProposalMeasurementResult | undefined;
  let latestMeasurement: ProposalMeasurementResult | undefined;
  let best: ProposalMeasurementResult | undefined;
  let measurementAttempts = 0;
  let accepted = 0;
  let rejected = 0;
  let failed = 0;
  let pending: {
    ordinal: number;
    operation: ProposalExperimentOperationFact;
    measurement?: ProposalMeasurementResult;
    settlementOperation?: ProposalExperimentOperationFact;
  } | undefined;

  for (const fact of facts) {
    if (fact.kind === "measure") {
      if (pending) {
        protocolError(
          "multiple-pending-measurements",
          "Experiment history contains multiple pending measurements",
          fact.operationId,
        );
      }
      if (measurementAttempts >= DEFINITION_LIMITS.experiments) {
        protocolError(
          "experiment-limit-exceeded",
          `Experiment history exceeds ${DEFINITION_LIMITS.experiments} attempts`,
          fact.operationId,
        );
      }
      const experimentOrdinal = measurementAttempts++;
      baselineMeasurementOperationId ??= fact.operationId;
      if (fact.status === "completed") {
        const measurement = resultCodec(
          () => normalizeProposalMeasurementResult(fact.result),
          "measurement",
          fact.operationId,
        );
        if (measurement.operationId !== fact.operationId) {
          protocolError(
            "invalid-measurement-link",
            "Measurement result names another operation",
            fact.operationId,
          );
        }
        if (measurementIds.has(measurement.measurementId)) {
          protocolError(
            "duplicate-measurement-id",
            `Experiment history repeats measurement ${measurement.measurementId}`,
            fact.operationId,
          );
        }
        measurementIds.add(measurement.measurementId);
        if (experimentOrdinal === 0) {
          if (!measurement.evaluation.baseline) {
            protocolError(
              "invalid-measurement-link",
              "The first measurement is not a baseline",
              fact.operationId,
            );
          }
          assertMeasurementPolicyEvaluation(
            measurement,
            undefined,
            undefined,
            fact.operationId,
          );
          baseline = measurement;
        } else {
          if (!baseline || !best || measurement.evaluation.baseline) {
            protocolError(
              "invalid-measurement-link",
              "A candidate measurement lacks an accepted baseline",
              fact.operationId,
            );
          }
          try {
            assertComparableProposalMeasurements(baseline, measurement);
          } catch (error) {
            protocolError(
              "invalid-measurement-link",
              safeErrorMessage(error),
              fact.operationId,
            );
          }
          if (
            measurement.baselineMeasurementId !== baseline.measurementId
            || measurement.referenceMeasurementId !== best.measurementId
          ) {
            protocolError(
              "invalid-measurement-link",
              "Candidate measurement has an invalid baseline or reference link",
              fact.operationId,
            );
          }
          assertMeasurementPolicyEvaluation(
            measurement,
            baseline,
            best,
            fact.operationId,
          );
        }
        latestMeasurement = measurement;
        pending = {
          ordinal: experimentOrdinal,
          operation: fact,
          measurement,
        };
        continue;
      }
      if (fact.status === "running" || fact.status === "waiting") {
        pending = {
          ordinal: experimentOrdinal,
          operation: fact,
        };
        continue;
      }
      const state = interruptedState(fact.status);
      if (state === "failed") failed++;
      entries.push({
        ordinal: experimentOrdinal,
        state,
        measurementOperationId: fact.operationId,
        ...(fact.failureSummary
          ? {
              failure: {
                operationId: fact.operationId,
                summary: fact.failureSummary,
              },
            }
          : {}),
        startedAt: fact.createdAt,
        updatedAt: fact.updatedAt,
        ...(fact.endedAt ? { endedAt: fact.endedAt } : {}),
      });
      continue;
    }

    if (!pending || !pending.measurement) {
      protocolError(
        "invalid-settlement-link",
        "Experiment settlement lacks its latest completed measurement",
        fact.operationId,
      );
    }
    if (pending.settlementOperation) {
      protocolError(
        "invalid-settlement-link",
        "A measurement has multiple settlement operations",
        fact.operationId,
      );
    }
    if (fact.status === "running" || fact.status === "waiting") {
      pending.settlementOperation = fact;
      continue;
    }
    if (fact.status !== "completed") {
      const state = interruptedState(fact.status);
      if (state === "failed") failed++;
      entries.push({
        ordinal: pending.ordinal,
        state,
        measurementOperationId: pending.operation.operationId,
        settlementOperationId: fact.operationId,
        measurement: pending.measurement,
        ...(fact.failureSummary
          ? {
              failure: {
                operationId: fact.operationId,
                summary: fact.failureSummary,
              },
            }
          : {}),
        startedAt: pending.operation.createdAt,
        updatedAt: fact.updatedAt,
        ...(fact.endedAt ? { endedAt: fact.endedAt } : {}),
      });
      pending = undefined;
      continue;
    }

    const settlement = resultCodec(
      () => normalizeProposalExperimentSettlementResult(fact.result),
      "settlement",
      fact.operationId,
    );
    if (settlementIds.has(settlement.experimentId)) {
      protocolError(
        "duplicate-settlement-id",
        `Experiment history repeats settlement ${settlement.experimentId}`,
        fact.operationId,
      );
    }
    settlementIds.add(settlement.experimentId);
    if (settlement.measurementId !== pending.measurement.measurementId) {
      protocolError(
        "invalid-settlement-link",
        "Experiment settlement links another measurement",
        fact.operationId,
      );
    }
    const expectedExperimentId = experimentIdentity(
      fact.operationId,
      settlement,
    );
    if (settlement.experimentId !== expectedExperimentId) {
      protocolError(
        "invalid-settlement-link",
        "Experiment settlement changed durable identity",
        fact.operationId,
      );
    }
    const baselineSettlement = pending.ordinal === 0;
    try {
      normalizeProposalExperimentReport(
        settlement.report,
        baselineSettlement ? "baseline" : "candidate",
      );
    } catch (error) {
      protocolError(
        "invalid-evidence",
        safeErrorMessage(error),
        fact.operationId,
      );
    }
    if (settlement.disposition === "accepted") {
      if (fact.restoration) {
        protocolError(
          "restoration-mismatch",
          "An accepted experiment has unexpected restoration evidence",
          fact.operationId,
        );
      }
      if (!pending.measurement.evaluation.acceptable) {
        protocolError(
          "ineligible-acceptance",
          "A policy-ineligible measurement was accepted",
          fact.operationId,
        );
      }
      if (
        settlement.finalStateHash
          !== pending.measurement.checkpoint.stateHash
      ) {
        protocolError(
          "invalid-settlement-link",
          "Accepted experiment state differs from its measured checkpoint",
          fact.operationId,
        );
      }
      best = pending.measurement;
      if (!baselineSettlement) accepted++;
    } else {
      if (baselineSettlement) {
        protocolError(
          "rejected-baseline",
          "The baseline experiment was rejected",
          fact.operationId,
        );
      }
      if (
        !best
        || pending.measurement.referenceMeasurementId
          !== best.measurementId
        || settlement.finalStateHash !== best.checkpoint.stateHash
        || !settlement.restorationReceiptHash
        || !fact.restoration
        || fact.restoration.sourceCheckpointId
          !== pending.measurement.checkpoint.checkpointId
        || fact.restoration.sourceCheckpointHash
          !== pending.measurement.checkpoint.checkpointHash
        || fact.restoration.targetCheckpointId
          !== best.checkpoint.checkpointId
        || fact.restoration.targetCheckpointHash
          !== best.checkpoint.checkpointHash
        || fact.restoration.receiptHash
          !== settlement.restorationReceiptHash
      ) {
        protocolError(
          "restoration-mismatch",
          "Rejected experiment restoration differs from the accepted reference",
          fact.operationId,
        );
      }
      rejected++;
    }
    entries.push({
      ordinal: pending.ordinal,
      state: settlement.disposition,
      measurementOperationId: pending.operation.operationId,
      settlementOperationId: fact.operationId,
      measurement: pending.measurement,
      settlement,
      startedAt: pending.operation.createdAt,
      updatedAt: fact.updatedAt,
      ...(fact.endedAt ? { endedAt: fact.endedAt } : {}),
    });
    pending = undefined;
  }

  const projectedPending = pending
    ? {
        ordinal: pending.ordinal,
        state: pending.settlementOperation
          ? "settling" as const
          : pending.measurement
            ? "awaiting-settlement" as const
            : "measuring" as const,
        measurementOperationId: pending.operation.operationId,
        measurementOperationOrdinal: pending.operation.ordinal,
        ...(pending.settlementOperation
          ? {
              settlementOperationId:
                pending.settlementOperation.operationId,
            }
          : {}),
        ...(pending.measurement
          ? { measurement: pending.measurement }
          : {}),
        startedAt: pending.operation.createdAt,
        updatedAt:
          pending.settlementOperation?.updatedAt
          ?? pending.operation.updatedAt,
      }
    : undefined;
  return {
    valid: true,
    ...(baselineMeasurementOperationId
      ? { baselineMeasurementOperationId }
      : {}),
    ...(baseline ? { baseline } : {}),
    ...(latestMeasurement ? { latestMeasurement } : {}),
    ...(best ? { best } : {}),
    ...(projectedPending ? { pending: projectedPending } : {}),
    entries,
    counts: {
      candidates: Math.max(0, measurementAttempts - 1),
      accepted,
      rejected,
      failed,
      active: projectedPending ? 1 : 0,
    },
    targetReached: best?.evaluation.targetReached ?? false,
  };
}

function normalizeOperationFact(
  value: ProposalExperimentOperationFact,
): ProposalExperimentOperationFact {
  const fact = object(value, "proposal experiment operation fact");
  exactKeys(fact, [
    "createdAt",
    "endedAt",
    "failureSummary",
    "kind",
    "operationId",
    "ordinal",
    "result",
    "restoration",
    "status",
    "updatedAt",
  ], [
    "createdAt",
    "kind",
    "operationId",
    "ordinal",
    "status",
    "updatedAt",
  ]);
  if (
    !isOperationId(fact.operationId)
    || !Number.isSafeInteger(fact.ordinal)
    || (fact.ordinal as number) < 0
    || (fact.kind !== "measure" && fact.kind !== "record-experiment")
    || ![
      "running",
      "waiting",
      "completed",
      "failed",
      "stopped",
      "cancelled",
    ].includes(String(fact.status))
    || !isIsoDate(fact.createdAt)
    || !isIsoDate(fact.updatedAt)
    || (fact.endedAt !== undefined && !isIsoDate(fact.endedAt))
    || (
      fact.failureSummary !== undefined
      && (
        typeof fact.failureSummary !== "string"
        || !isSafeText(fact.failureSummary, 16_000, 16_000)
      )
    )
    || (
      fact.status === "completed"
        ? !Object.prototype.hasOwnProperty.call(fact, "result")
        : Object.prototype.hasOwnProperty.call(fact, "result")
    )
    || (
      fact.status === "failed"
        && typeof fact.failureSummary !== "string"
    )
    || (
      fact.restoration !== undefined
      && fact.kind !== "record-experiment"
    )
  ) {
    throw new TypeError("Proposal experiment operation fact is invalid");
  }
  const restoration = fact.restoration === undefined
    ? undefined
    : normalizeExperimentRestorationFact(fact.restoration);
  return {
    operationId: fact.operationId,
    ordinal: fact.ordinal as number,
    kind: fact.kind,
    status: fact.status as ProposalExperimentOperationStatus,
    ...(Object.prototype.hasOwnProperty.call(fact, "result")
      ? { result: fact.result }
      : {}),
    ...(fact.failureSummary !== undefined
      ? { failureSummary: fact.failureSummary }
      : {}),
    ...(restoration ? { restoration } : {}),
    createdAt: fact.createdAt,
    updatedAt: fact.updatedAt,
    ...(fact.endedAt !== undefined ? { endedAt: fact.endedAt } : {}),
  };
}

function normalizeExperimentRestorationFact(
  value: unknown,
): ProposalExperimentRestorationFact {
  const restoration = object(
    value,
    "proposal experiment restoration fact",
  );
  exactKeys(restoration, [
    "receiptHash",
    "sourceCheckpointHash",
    "sourceCheckpointId",
    "targetCheckpointHash",
    "targetCheckpointId",
  ], [
    "receiptHash",
    "sourceCheckpointHash",
    "sourceCheckpointId",
    "targetCheckpointHash",
    "targetCheckpointId",
  ]);
  if (
    typeof restoration.sourceCheckpointId !== "string"
    || !/^checkpoint_[a-f0-9]{32}$/u.test(
      restoration.sourceCheckpointId,
    )
    || !isHash(restoration.sourceCheckpointHash)
    || typeof restoration.targetCheckpointId !== "string"
    || !/^checkpoint_[a-f0-9]{32}$/u.test(
      restoration.targetCheckpointId,
    )
    || !isHash(restoration.targetCheckpointHash)
    || !isHash(restoration.receiptHash)
  ) {
    throw new TypeError(
      "Proposal experiment restoration fact is invalid",
    );
  }
  return {
    sourceCheckpointId: restoration.sourceCheckpointId,
    sourceCheckpointHash: restoration.sourceCheckpointHash,
    targetCheckpointId: restoration.targetCheckpointId,
    targetCheckpointHash: restoration.targetCheckpointHash,
    receiptHash: restoration.receiptHash,
  };
}

function interruptedState(
  status: Exclude<
    ProposalExperimentOperationStatus,
    "running" | "waiting" | "completed"
  >,
): "failed" | "stopped" | "cancelled" {
  return status;
}

function improves(
  definition: NormalizedMetricDefinition,
  value: number,
  reference: number,
): boolean {
  const gain = definition.direction === "maximize"
    ? value - reference
    : reference - value;
  const relative = reference === 0
    ? gain > 0 ? Number.POSITIVE_INFINITY : 0
    : gain / Math.abs(reference);
  const required = definition.improvement;
  if (gain <= 0) return false;
  if (!required) return true;
  return (
    required.minimumAbsolute === undefined
    || gain >= required.minimumAbsolute
  ) && (
    required.minimumRelative === undefined
    || relative >= required.minimumRelative
  );
}

function withinGuardrail(
  definition: NormalizedMetricDefinition,
  value: number,
  reference: number,
): boolean {
  const guardrail = definition.guardrail;
  if (!guardrail) return true;
  const regression = definition.direction === "maximize"
    ? reference - value
    : value - reference;
  const relative = reference === 0
    ? regression > 0 ? Number.POSITIVE_INFINITY : 0
    : regression / Math.abs(reference);
  return (
    guardrail.maximumAbsoluteRegression === undefined
    || regression <= guardrail.maximumAbsoluteRegression
  ) && (
    guardrail.maximumRelativeRegression === undefined
    || relative <= guardrail.maximumRelativeRegression
  );
}

function targetReached(
  metric: ProposalMetricDefinition,
  value: number,
  baseline: number | undefined,
): boolean {
  const target = metric.target;
  if (!target) return false;
  if (target.kind === "value") {
    return metric.direction === "maximize"
      ? value >= target.value
      : value <= target.value;
  }
  if (baseline === undefined) return false;
  const gain = metric.direction === "maximize"
    ? value - baseline
    : baseline - value;
  if (target.kind === "absoluteGain") return gain >= target.value;
  const relative = baseline === 0
    ? gain > 0 ? Number.POSITIVE_INFINITY : 0
    : gain / Math.abs(baseline);
  return relative >= target.value;
}

function assertMeasurementPolicyEvaluation(
  measurement: ProposalMeasurementResult,
  baseline: ProposalMeasurementResult | undefined,
  reference: ProposalMeasurementResult | undefined,
  operationId: string,
): void {
  const expected = evaluateProposalExperimentPolicy({
    definitions: measurement.metricDefinitions,
    observations: measurement.observations,
    baseline,
    reference,
    changedPaths: measurement.checkpoint.changedPaths,
    writePaths: measurement.writePaths,
  });
  if (stableJson(expected) !== stableJson(measurement.evaluation)) {
    protocolError(
      "invalid-evidence",
      "Proposal measurement policy evaluation differs from its durable evidence",
      operationId,
    );
  }
}

function experimentIdentity(
  operationId: string,
  settlement: ProposalExperimentSettlementResult,
): string {
  return proposalExperimentSettlementIdentity(
    operationId,
    settlement.receiptHash,
  );
}

function resultCodec<T>(
  read: () => T,
  label: string,
  operationId: string,
): T {
  try {
    return read();
  } catch (error) {
    protocolError(
      "invalid-evidence",
      `Invalid proposal ${label} evidence: ${safeErrorMessage(error)}`,
      operationId,
    );
  }
}

class ProposalExperimentProtocolError extends Error {
  constructor(
    readonly code: ProposalExperimentProtocolCorruptionCode,
    message: string,
    readonly operationId?: string,
  ) {
    super(message);
    this.name = "ProposalExperimentProtocolError";
  }
}

function protocolError(
  code: ProposalExperimentProtocolCorruptionCode,
  message: string,
  operationId?: string,
): never {
  throw new ProposalExperimentProtocolError(code, message, operationId);
}

function finiteNumber(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function isExperimentPath(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && !value.startsWith("/")
    && !value.includes("\\")
    && !value.includes("//")
    && !/[\u0000-\u001f\u007f]/u.test(value)
    && !value.split("/").some(component =>
      component === "." || component === ".." || component === ".git")
    && Buffer.byteLength(value) <= 4_096;
}

function isHash(value: unknown): value is string {
  return typeof value === "string" && HASH_PATTERN.test(value);
}

function isMeasurementId(value: unknown): value is string {
  return typeof value === "string" && MEASUREMENT_ID_PATTERN.test(value);
}

function isExperimentId(value: unknown): value is string {
  return typeof value === "string" && EXPERIMENT_ID_PATTERN.test(value);
}

function isOperationId(value: unknown): value is string {
  return typeof value === "string" && OPERATION_ID_PATTERN.test(value);
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function isSafeText(
  value: string,
  maximumScalars: number,
  maximumBytes: number,
): boolean {
  return value.trim().length > 0
    && Array.from(value).length <= maximumScalars
    && Buffer.byteLength(value, "utf8") <= maximumBytes
    && !UNSAFE_TEXT_PATTERN.test(value);
}

function normalizeReportText(
  value: unknown,
  field: string,
  maximumScalars: number,
): string {
  if (typeof value !== "string") {
    throw new TypeError(`Proposal experiment ${field} is invalid`);
  }
  const normalized = value.normalize("NFC");
  if (
    !isSafeText(
      normalized,
      maximumScalars,
      maximumScalars * 4,
    )
    || [...normalized].some(scalar => {
      const codePoint = scalar.codePointAt(0)!;
      return codePoint >= 0xd800 && codePoint <= 0xdfff;
    })
  ) {
    throw new TypeError(`Proposal experiment ${field} is invalid`);
  }
  return normalized;
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return isSafeText(message, 2_000, 8_000)
    ? message
    : "Experiment evidence is invalid";
}

function object(
  value: unknown,
  label: string,
): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (
    prototype !== null
    && (
      Object.getPrototypeOf(prototype) !== null
      || Object.getOwnPropertyDescriptor(prototype, "constructor")
        ?.value?.name !== "Object"
    )
  ) {
    throw new TypeError(`${label} must be a plain object`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (
      !descriptor.enumerable
      || descriptor.get
      || descriptor.set
      || !("value" in descriptor)
    ) {
      throw new TypeError(`${label}.${key} must be an enumerable data field`);
    }
  }
  return value as Record<string, any>;
}

function exactKeys(
  value: object,
  allowed: readonly string[],
  required: readonly string[],
): void {
  const present = Object.keys(value);
  if (
    present.some(key => !allowed.includes(key))
    || required.some(key => !present.includes(key))
  ) {
    throw new TypeError("Proposal experiment value has invalid fields");
  }
}

function limits() {
  return {
    maxBytes: 4 * 1024 * 1024,
    maxDepth: 48,
    maxNodes: 50_000,
    maxStringScalars: 100_000,
  };
}
