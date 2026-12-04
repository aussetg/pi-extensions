import type { WorkflowDescriptor } from "../definition/workflow-types.js";
import {
  assertWorkflowInvocationSnapshot,
  type WorkflowInvocationSnapshot,
  type WorkflowMeasurementResourceBinding,
} from "../persistence/workflow-invocation.js";
import {
  workflowResourceId,
  type WorkflowRunDatabaseReader,
} from "../persistence/run-database.js";
import type {
  WorkflowArtifactRecord,
  WorkflowEffectProgressRecord,
  WorkflowHumanInteractionRecord,
  WorkflowOperationRecord,
  WorkflowRunRecord,
  WorkflowScopeRecord,
} from "../persistence/run-database-types.js";
import {
  reduceProposalExperimentHistory,
  type ProposalExperimentHistory,
  type ProposalExperimentHistoryEntry,
  type ProposalExperimentOperationFact,
  type ProposalMeasurementResult,
} from "../proposals/experiment-domain.js";
import {
  readProposalExperimentRestoration,
} from "../proposals/experiment-restoration.js";
import type { WorkflowDefinitionRef } from "../registry/structured-workflows.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import {
  WORKFLOW_PROJECTION_LIMITS as LIMITS,
  type WorkflowArtifactProjection,
  type WorkflowDefinitionReviewProjection,
  type WorkflowHumanInteractionProjection,
  type WorkflowObservabilityProjection,
  type WorkflowAttemptProjection,
  type WorkflowExperimentEntryDetail,
  type WorkflowExperimentEntryProjection,
  type WorkflowExperimentEvaluationProjection,
  type WorkflowExperimentObservationSetProjection,
  type WorkflowExperimentSeriesFacetProjection,
  type WorkflowOperationProjection,
  type WorkflowProjectionIssue,
  type WorkflowResourceProjection,
  type WorkflowRunProjection,
  type WorkflowSemanticFacetProjection,
  type WorkflowStructureProjection,
  type WorkflowWorklistFacetProjection,
} from "./types.js";
import { selectWorkflowWorklistWindow } from "../runtime/worklist-contract.js";
import { boundedWorkflowProjectionText } from "../utils/projection-text.js";

/** One coherent, detached projection. */
export function readWorkflowRunProjection(
  reader: WorkflowRunDatabaseReader,
  snapshot: WorkflowInvocationSnapshot,
  options: { shortRunId?: string } = {},
): WorkflowRunProjection {
  assertWorkflowInvocationSnapshot(snapshot);
  return reader.readSnapshot(database => {
    const run = database.readRun();
    assertSnapshotRunBinding(run, snapshot);
    const waitingInteractions = database.listWaitingHumanInteractions();
    const retainedOperationIds = [
      ...(run.currentOperationId ? [run.currentOperationId] : []),
      ...(typeof run.reason?.operationId === "string"
        ? [run.reason.operationId]
        : []),
      ...waitingInteractions
        .slice(0, 30)
        .map(interaction => interaction.operationId),
    ].slice(0, 32);
    const operations = database.listOverviewOperations({
      limit: LIMITS.overviewOperations,
      retainOperationIds: retainedOperationIds,
    });
    const scopes = new Map(database.listScopes().map(scope => [scope.scopeId, scope]));
    const descriptorBySite = new Map(snapshot.descriptors.map(descriptor => [descriptor.identity.sourceSite, descriptor]));
    const projectedOperations = operations.map(operation => projectOperation(
      database, operation, scopes, descriptorBySite,
    ));
    const resources = database.listInvocationResources()
      .filter(record => record.kind === "measurement-profile")
      .map(record => projectResource(
        record.resource as WorkflowMeasurementResourceBinding,
        record.resourceId,
      ));
    const structures = projectedOperations
      .filter(operation =>
        operation.kind === "parallel" || operation.kind === "map")
      .map(operation => projectStructure(database, operation, projectedOperations));
    const effectProgressRecords = database.listEffectProgress({
      activeOnly: true,
      limit: LIMITS.overviewEffectProgress,
    });
    const semantic = projectSemanticFacets(
      database,
      run,
      effectProgressRecords,
    );
    const humanInteractions = projectHumanInteractions(
      database,
      projectedOperations,
      waitingInteractions,
    );
    const attemptRecords = database.listOverviewAttempts(LIMITS.overviewAttempts);
    const attempts = attemptRecords.map(attempt => projectAttempt(database, attempt));
    const coordinator = database.readCoordinatorTelemetry();
    const effectProgress = effectProgressRecords.map(progress => ({
      operationId: progress.operationId,
      ...(progress.message ? { message: bounded(progress.message, 512) } : {}),
      ...(progress.current !== undefined
        ? { current: progress.current }
        : {}),
      ...(progress.total !== undefined ? { total: progress.total } : {}),
      updatedAt: progress.updatedAt,
    }));
    const observabilityBody = {
      attempts,
      attemptOmittedCount: Math.max(
        0,
        database.countAttempts() - attempts.length,
      ),
      effectProgress,
      ...(coordinator
        ? { coordinator: structuredClone(coordinator) }
        : {}),
    } satisfies Omit<WorkflowObservabilityProjection, "updateToken">;
    const attention = projectAttention(
      run.reason,
      projectedOperations,
      humanInteractions,
    );
    const projection: WorkflowRunProjection = {
      runId: run.runId,
      shortRunId: options.shortRunId ?? shortRunId(run.runId),
      workflowId: run.workflow.id,
      workflowName: run.workflow.name,
      ...(snapshot.title ? { title: bounded(snapshot.title, 192) } : {}),
      description: bounded(snapshot.description, 2_000),
      revision: run.revision,
      status: run.status,
      launch: structuredClone(run.launch),
      origin: structuredClone(run.origin),
      capabilities: [...run.capabilities],
      safety: {
        concurrency: run.safety.concurrency,
        maximumAgentLaunches: run.safety.maximumAgentLaunches,
      },
      operationCounts: database.readOperationCounts(),
      operations: projectedOperations,
      operationOmittedCount: Math.max(0, database.countOperations() - projectedOperations.length),
      structures,
      facets: semantic.facets,
      worklistFacetOmittedCount: semantic.worklistFacetOmittedCount,
      projectionIssues: semantic.issues,
      resources,
      humanInteractions,
      artifacts: database.listArtifacts({ limit: LIMITS.overviewArtifacts }).map(projectArtifact),
      observability: {
        ...observabilityBody,
        updateToken: stableHash(observabilityBody),
      },
      attention,
      latestEventSequence: database.latestEventSequence(),
      createdAt: run.createdAt,
      ...(run.startedAt ? { startedAt: run.startedAt } : {}),
      updatedAt: run.updatedAt,
      ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    };
    boundProjection(projection);
    return projection;
  });
}

interface ProjectedSemanticFacets {
  facets: WorkflowSemanticFacetProjection[];
  worklistFacetOmittedCount: number;
  issues: WorkflowProjectionIssue[];
}

interface ProjectedWorklistFacets {
  facets: WorkflowWorklistFacetProjection[];
  omittedCount: number;
}

function projectSemanticFacets(
  database: WorkflowRunDatabaseReader,
  run: WorkflowRunRecord,
  effectProgress: readonly WorkflowEffectProgressRecord[],
): ProjectedSemanticFacets {
  const issues: WorkflowProjectionIssue[] = [];
  const worklists = projectWorklistFacets(database, issues);
  const facets: WorkflowSemanticFacetProjection[] = [...worklists.facets];
  const experiment = projectExperimentFacetBoundary(
    database,
    run,
    effectProgress,
    issues,
  );
  if (experiment) facets.push(experiment);
  boundSemanticFacets(facets);
  return {
    facets,
    worklistFacetOmittedCount: worklists.omittedCount,
    issues,
  };
}

function projectWorklistFacets(
  database: WorkflowRunDatabaseReader,
  issues: WorkflowProjectionIssue[],
): ProjectedWorklistFacets {
  let selection: ReturnType<typeof selectWorklists>;
  try {
    selection = selectWorklists(database.listWorklists());
  } catch (error) {
    addProjectionIssue(issues, {
      facetKind: "worklist",
      code: "invalid-worklist-index",
      summary: safeProjectionError(error),
    });
    return { facets: [], omittedCount: 0 };
  }
  const facets: WorkflowWorklistFacetProjection[] = [];
  for (const worklist of selection.worklists) {
    try {
      const state = database.readWorklistState(worklist.worklistId);
      if (!state) {
        throw new Error(
          `Workflow projection is missing worklist ${worklist.worklistId}`,
        );
      }
      const window = selectWorkflowWorklistWindow(
        state,
        LIMITS.facetWorklistItems,
      );
      facets.push({
        kind: "worklist",
        facetId: state.worklistId,
        sourceSite: state.sourceSite,
        occurrence: state.occurrence,
        ...(state.title ? { title: bounded(state.title, 192) } : {}),
        status: state.status,
        settledCount: state.settledCount,
        totalCount: state.items.length,
        ...(state.activeOrdinal !== undefined
          ? { activeOrdinal: state.activeOrdinal }
          : {}),
        omittedBefore: window.omittedBefore,
        omittedAfter: window.omittedAfter,
        items: window.items.map(item => ({
          ordinal: item.ordinal,
          key: bounded(item.key, 64),
          label: bounded(item.label, 2_000),
          status: item.status,
          updatedAt: item.updatedAt,
          ...(item.endedAt ? { endedAt: item.endedAt } : {}),
        })),
        createdAt: state.createdAt,
        updatedAt: state.updatedAt,
        ...(state.endedAt ? { endedAt: state.endedAt } : {}),
      });
    } catch (error) {
      addProjectionIssue(issues, {
        facetKind: "worklist",
        facetId: bounded(worklist.worklistId, 256),
        code: "invalid-worklist-state",
        summary: safeProjectionError(error),
      });
    }
  }
  return {
    facets,
    omittedCount: selection.omittedCount,
  };
}

function projectExperimentFacetBoundary(
  database: WorkflowRunDatabaseReader,
  run: WorkflowRunRecord,
  effectProgress: readonly WorkflowEffectProgressRecord[],
  issues: WorkflowProjectionIssue[],
): WorkflowExperimentSeriesFacetProjection | undefined {
  let operations: WorkflowOperationRecord[] = [];
  try {
    operations = database.listExperimentOperations();
    if (operations.length === 0) return undefined;
    const facts = operations.map(operation =>
      detachExperimentOperation(database, operation));
    const reduction = reduceProposalExperimentHistory(facts);
    const baselineOperationId = facts.find(fact =>
      fact.kind === "measure")?.operationId;
    const facetId = baselineOperationId
      ? experimentFacetId(baselineOperationId)
      : undefined;
    if (!reduction.valid) {
      addProjectionIssue(issues, {
        facetKind: "experiment-series",
        ...(facetId ? { facetId } : {}),
        code: reduction.corruption.code,
        summary: reduction.corruption.summary,
        ...(reduction.corruption.operationId
          ? { operationId: reduction.corruption.operationId }
          : {}),
      });
      return undefined;
    }
    if (!reduction.baselineMeasurementOperationId) {
      throw new Error(
        "Experiment history does not contain a baseline measurement",
      );
    }
    return projectExperimentFacet(
      reduction,
      facts,
      run.status,
      effectProgress,
    );
  } catch (error) {
    const baselineOperation = operations.find(operation =>
      operation.kind === "measure");
    addProjectionIssue(issues, {
      facetKind: "experiment-series",
      ...(baselineOperation
        ? {
            facetId: experimentFacetId(
              baselineOperation.operationId,
            ),
          }
        : {}),
      code: "invalid-experiment-state",
      summary: safeProjectionError(error),
    });
    return undefined;
  }
}

function detachExperimentOperation(
  database: WorkflowRunDatabaseReader,
  operation: WorkflowOperationRecord,
): ProposalExperimentOperationFact {
  if (
    operation.kind !== "measure"
    && operation.kind !== "record-experiment"
  ) {
    throw new TypeError(
      "Experiment operation index returned another operation kind",
    );
  }
  const summary = operation.failure?.summary;
  const restoration = operation.kind === "record-experiment"
    && operation.status === "completed"
    ? readProposalExperimentRestoration(
        database,
        operation.operationId,
      )
    : undefined;
  return {
    operationId: operation.operationId,
    ordinal: operation.ordinal,
    kind: operation.kind,
    status: operation.status,
    ...(operation.result !== undefined
      ? { result: structuredClone(operation.result) }
      : {}),
    ...(typeof summary === "string"
      ? { failureSummary: summary }
      : {}),
    ...(restoration ? { restoration } : {}),
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
    ...(operation.endedAt ? { endedAt: operation.endedAt } : {}),
  };
}

function projectExperimentFacet(
  history: ProposalExperimentHistory,
  facts: readonly ProposalExperimentOperationFact[],
  runStatus: WorkflowRunRecord["status"],
  effectProgress: readonly WorkflowEffectProgressRecord[],
): WorkflowExperimentSeriesFacetProjection {
  const baselineOperationId =
    history.baselineMeasurementOperationId!;
  const factsByOperation = new Map(
    facts.map(fact => [fact.operationId, fact]),
  );
  const progressByOperation = new Map(
    effectProgress.map(progress => [progress.operationId, progress]),
  );
  const definitions = history.baseline?.metricDefinitions
    ?? history.pending?.measurement?.metricDefinitions
    ?? history.latestMeasurement?.metricDefinitions
    ?? [];
  const recentEntries = history.entries.slice(
    -LIMITS.facetExperimentEntries,
  );
  const latestEntry = history.entries.at(-1);
  const pending = history.pending;
  const progressOperationId = pending?.state === "settling"
    ? pending.settlementOperationId
    : pending?.state === "measuring"
      ? pending.measurementOperationId
      : undefined;
  const progress = progressOperationId
    ? progressByOperation.get(progressOperationId)
    : undefined;
  const activeUpdatedAt = pending
    ? latestIso(pending.updatedAt, progress?.updatedAt)
    : undefined;
  return {
    kind: "experiment-series",
    facetId: experimentFacetId(baselineOperationId),
    baselineMeasurementOperationId: baselineOperationId,
    status: experimentFacetStatus(
      runStatus,
      latestEntry,
    ),
    updatedAt: latestIso(
      ...facts.map(fact => fact.updatedAt),
      ...effectProgress
        .filter(entry => factsByOperation.has(entry.operationId))
        .map(entry => entry.updatedAt),
    ),
    metrics: definitions.map(definition =>
      structuredClone(definition)),
    ...(history.baseline
      ? {
          baseline: projectObservationSet(
            history.baseline,
            factsByOperation,
          ),
        }
      : {}),
    ...(history.best
      ? {
          best: projectObservationSet(
            history.best,
            factsByOperation,
          ),
        }
      : {}),
    ...(history.latestMeasurement
      ? {
          latest: projectObservationSet(
            history.latestMeasurement,
            factsByOperation,
          ),
        }
      : {}),
    counts: structuredClone(history.counts),
    targetReached: history.targetReached,
    ...(pending
      ? {
          active: {
            ordinal: pending.ordinal,
            state: pending.state,
            ...(pending.measurement
              ? { measurementId: pending.measurement.measurementId }
              : {}),
            measurementOperationId: pending.measurementOperationId,
            ...(pending.settlementOperationId
              ? {
                  settlementOperationId:
                    pending.settlementOperationId,
                }
              : {}),
            ...(progress?.current !== undefined
              ? { completed: progress.current }
              : {}),
            ...(progress?.total !== undefined
              ? { total: progress.total }
              : {}),
            startedAt: pending.startedAt,
            updatedAt: activeUpdatedAt!,
          },
        }
      : {}),
    entries: recentEntries.map(entry =>
      projectExperimentEntry(entry, factsByOperation)),
    omittedBefore: history.entries.length - recentEntries.length,
  };
}

function experimentFacetStatus(
  runStatus: WorkflowRunRecord["status"],
  latestEntry: ProposalExperimentHistoryEntry | undefined,
): WorkflowExperimentSeriesFacetProjection["status"] {
  if (latestEntry?.state === "failed") return "failed";
  if (
    latestEntry?.state === "stopped"
    || latestEntry?.state === "cancelled"
  ) {
    return "stopped";
  }
  // Unsettled evidence remains available through facet.active, but terminal
  // workflow state always wins over that pending protocol state.
  if (runStatus === "completed") return "completed";
  if (runStatus === "failed" || runStatus === "stopped") {
    return "stopped";
  }
  return "active";
}

function projectObservationSet(
  measurement: ProposalMeasurementResult,
  factsByOperation: ReadonlyMap<
    string,
    ProposalExperimentOperationFact
  >,
): WorkflowExperimentObservationSetProjection {
  const operation = factsByOperation.get(measurement.operationId);
  if (!operation) {
    throw new Error(
      `Measurement ${measurement.measurementId} lacks its operation`,
    );
  }
  return {
    measurementId: measurement.measurementId,
    measurementOperationId: measurement.operationId,
    baselineMeasurementId: measurement.baselineMeasurementId,
    referenceMeasurementId: measurement.referenceMeasurementId,
    checkpoint: {
      checkpointId: measurement.checkpoint.checkpointId,
      objectId: measurement.checkpoint.objectId,
      stateHash: measurement.checkpoint.stateHash,
      checkpointHash: measurement.checkpoint.checkpointHash,
      changedPathCount: measurement.checkpoint.changedPaths.length,
    },
    artifactDigest: measurement.artifactDigest,
    observations: measurement.metricDefinitions.map(definition => {
      const observation = plainRecord(
        measurement.observations[definition.output],
      )
        ? measurement.observations[definition.output] as
          Record<string, unknown>
        : undefined;
      if (
        !observation
        || typeof observation.value !== "number"
        || !Array.isArray(observation.samples)
      ) {
        throw new Error(
          `Measurement observation ${definition.output} is invalid`,
        );
      }
      const samples = observation.samples as number[];
      const retained = samples.slice(
        -LIMITS.facetExperimentSamplesPerMetric,
      );
      return {
        output: definition.output,
        value: observation.value,
        samples: retained,
        sampleCount: samples.length,
        omittedSamples: samples.length - retained.length,
      };
    }),
    measuredAt: operation.endedAt ?? operation.updatedAt,
  };
}

function projectExperimentEntry(
  entry: ProposalExperimentHistoryEntry,
  factsByOperation: ReadonlyMap<
    string,
    ProposalExperimentOperationFact
  >,
): WorkflowExperimentEntryProjection {
  return {
    ordinal: entry.ordinal,
    state: entry.state,
    ...(entry.measurement
      ? {
          measurementId: entry.measurement.measurementId,
          observations: projectObservationSet(
            entry.measurement,
            factsByOperation,
          ),
          evaluation: projectExperimentEvaluation(
            entry.measurement.evaluation,
          ),
        }
      : {}),
    ...(entry.settlement
      ? {
          experimentId: entry.settlement.experimentId,
          report: {
            ...(entry.settlement.report.hypothesis
              ? {
                  hypothesis: bounded(
                    entry.settlement.report.hypothesis,
                    LIMITS.facetExperimentReportFieldScalars,
                  ),
                }
              : {}),
            ...(entry.settlement.report.intervention
              ? {
                  intervention: bounded(
                    entry.settlement.report.intervention,
                    LIMITS.facetExperimentReportFieldScalars,
                  ),
                }
              : {}),
            conclusion: bounded(
              entry.settlement.report.conclusion,
              LIMITS.facetExperimentReportFieldScalars,
            ),
          },
          settlementArtifactDigest:
            entry.settlement.artifactDigest,
          ...(entry.settlement.restorationReceiptHash
            ? {
                restorationReceiptHash:
                  entry.settlement.restorationReceiptHash,
              }
            : {}),
        }
      : {}),
    measurementOperationId: entry.measurementOperationId,
    ...(entry.settlementOperationId
      ? { settlementOperationId: entry.settlementOperationId }
      : {}),
    ...(entry.failure
      ? {
          failure: {
            summary: bounded(entry.failure.summary, 2_000),
            operationId: entry.failure.operationId,
          },
        }
      : {}),
    startedAt: entry.startedAt,
    updatedAt: entry.updatedAt,
    ...(entry.endedAt ? { endedAt: entry.endedAt } : {}),
  };
}

function projectExperimentEvaluation(
  evaluation: ProposalMeasurementResult["evaluation"],
): WorkflowExperimentEvaluationProjection {
  const violations = evaluation.violations
    .slice(0, LIMITS.facetExperimentEvaluationViolations)
    .map(violation => bounded(
      violation,
      LIMITS.facetExperimentEvaluationViolationScalars,
    ));
  return {
    acceptable: evaluation.acceptable,
    targetReached: evaluation.targetReached,
    scopeValid: evaluation.scopeValid,
    summary: bounded(
      evaluation.summary,
      LIMITS.facetExperimentEvaluationSummaryScalars,
    ),
    violations,
    violationCount: evaluation.violations.length,
    omittedViolations:
      evaluation.violations.length - violations.length,
  };
}

function experimentFacetId(
  baselineMeasurementOperationId: string,
): string {
  return `experiment-series_${stableHash({
    baselineMeasurementOperationId,
  }).slice(7, 39)}`;
}

function addProjectionIssue(
  issues: WorkflowProjectionIssue[],
  issue: WorkflowProjectionIssue,
): void {
  if (issues.length >= LIMITS.projectionIssues) return;
  issues.push({
    ...issue,
    code: bounded(issue.code, 256),
    summary: bounded(
      issue.summary,
      LIMITS.projectionIssueScalars,
    ),
  });
}

function safeProjectionError(error: unknown): string {
  return error instanceof Error
    ? bounded(error.message, LIMITS.projectionIssueScalars)
    : "Semantic workflow evidence is invalid";
}

function latestIso(
  ...values: Array<string | undefined>
): string {
  const present = values.filter(
    (value): value is string => value !== undefined,
  );
  if (present.length === 0) {
    throw new Error("Semantic projection lacks an update time");
  }
  return present.reduce((latest, value) =>
    value > latest ? value : latest);
}

function projectAttempt(
  database: WorkflowRunDatabaseReader,
  attempt: ReturnType<WorkflowRunDatabaseReader["listOverviewAttempts"]>[number],
): WorkflowAttemptProjection {
  const telemetry = attempt.effect === "agent"
    ? database.readAgentTelemetry(attempt.attemptId)
    : undefined;
  const recent = telemetry
    ? database.listRecentAgentActivities(
        attempt.attemptId,
        LIMITS.overviewAgentActivities,
      )
    : [];
  return {
    attemptId: attempt.attemptId,
    operationId: attempt.operationId,
    number: attempt.number,
    effect: attempt.effect,
    ...(attempt.executionId ? { executionId: attempt.executionId } : {}),
    status: attempt.status,
    usage: structuredClone(attempt.usage),
    ...(attempt.resources ? { resources: structuredClone(attempt.resources) } : {}),
    createdAt: attempt.createdAt,
    updatedAt: attempt.updatedAt,
    ...(attempt.endedAt ? { endedAt: attempt.endedAt } : {}),
    ...(telemetry ? {
      agent: {
        phase: telemetry.phase,
        ...(telemetry.agentSessionId ? { agentSessionId: telemetry.agentSessionId } : {}),
        ...(telemetry.model ? { model: bounded(telemetry.model, 512) } : {}),
        lastEventType: telemetry.lastEventType,
        progress: structuredClone(telemetry.progress),
        recentActivity: recent.map(activity => ({
          ordinal: activity.ordinal,
          type: activity.type,
          summary: activitySummary(activity.type, activity.payload),
          at: activity.at,
        })),
        activityOmittedCount: telemetry.omittedActivityCount
          + Math.max(0, telemetry.activityCount - telemetry.omittedActivityCount - recent.length),
        updatedAt: telemetry.updatedAt,
      },
    } : {}),
  };
}

function activitySummary(type: string, payload: JsonObject): string {
  const text = (key: string) => typeof payload[key] === "string"
    ? bounded(payload[key] as string, 512)
    : undefined;
  if (type === "model-start") return `Model turn ${payload.turn ?? "?"} · ${text("model") ?? "unknown model"}`;
  if (type === "model-end") return `Model turn ${payload.turn ?? "?"} ended${text("stopReason") ? ` · ${text("stopReason")}` : ""}`;
  if (type === "tool-start") {
    const preview = text("preview");
    return preview ? `${text("toolName") ?? "Tool"} ${bounded(preview, 160)}` : `${text("toolName") ?? "Tool"} started`;
  }
  if (type === "tool-end") return `${text("toolName") ?? "Tool"} ${payload.isError === true ? "failed" : "finished"}`;
  if (type === "progress") {
    const message = text("message") ?? "Progress reported";
    return payload.current !== undefined && payload.total !== undefined
      ? `${message} · ${payload.current}/${payload.total}`
      : message;
  }
  if (type === "result-log") return `Result · ${text("message") ?? "logged"}`;
  if (type === "artifact-published") return `Artifact published${text("name") ? ` · ${text("name")}` : ""}`;
  if (type === "provider-retry") return `Provider retry${text("message") ? ` · ${text("message")}` : ""}`;
  if (type === "compaction-start") return "Compacting context";
  if (type === "compaction-end") return `Context compacted · ${payload.summaryBytes ?? 0} B`;
  if (type === "finish-requested") return "Final result requested";
  if (type === "finish-committed") return "Final result committed";
  if (type === "termination") return `Worker ${text("outcome") ?? "ended"}`;
  if (type === "session-open") return payload.resumed === true ? "Session resumed" : "Session opened";
  if (type === "execution-start") return "Worker started";
  if (type === "cancel-requested") return `Cancellation requested · ${text("reason") ?? "unknown"}`;
  return bounded(type.replaceAll("-", " "), 512);
}

export function projectWorkflowDefinitionReview(
  ref: WorkflowDefinitionRef,
  snapshot?: WorkflowInvocationSnapshot,
): WorkflowDefinitionReviewProjection {
  if (snapshot) {
    assertWorkflowInvocationSnapshot(snapshot);
    if (snapshot.workflowId !== ref.id || snapshot.definitionHash !== ref.definitionHash
      || snapshot.sourceHash !== ref.sourceHash) {
      throw new Error("Workflow launch review does not bind the installed definition");
    }
  }
  const review = ref.parsed.review;
  return {
    workflowId: ref.id,
    name: ref.name,
    ...(ref.title ? { title: bounded(ref.title, 192) } : {}),
    description: bounded(ref.description, 2_000),
    exposure: ref.exposure,
    policyHash: ref.policy.hash,
    definitionHash: ref.definitionHash,
    sourceHash: ref.sourceHash,
    inputSchema: structuredClone(ref.input),
    outputSchema: structuredClone(ref.output),
    ...(ref.concurrency !== undefined ? { concurrency: ref.concurrency } : {}),
    authority: {
      capabilities: [...review.capabilities],
      descriptors: ref.parsed.descriptors.map(descriptor => ({
        binding: descriptor.binding,
        kind: descriptor.kind,
        profile: descriptor.profile,
        ...(descriptor.kind === "agent-task" ? {
          access: descriptor.access,
          network: descriptor.network,
        } : { effect: descriptor.effect }),
        sourceSite: descriptor.identity.sourceSite,
      })),
      verificationProfiles: [...review.verificationProfiles],
      measurementProfiles: [...review.measurementProfiles],
      dynamicResources: structuredClone(review.dynamicResources),
      humanInteractionSites: [...review.humanInteractionSites],
      suspiciousUnboundedLoops: structuredClone(review.suspiciousUnboundedLoops),
    },
    ...(snapshot ? {
      launchBinding: {
        snapshotHash: snapshot.snapshotHash,
        authority: snapshot.launch.authority,
        projectTrusted: snapshot.launch.projectTrusted,
        resources: snapshot.resources.map(resource => projectResource(resource)),
      },
    } : {}),
  };
}

function projectOperation(
  database: WorkflowRunDatabaseReader,
  operation: WorkflowOperationRecord,
  scopes: ReadonlyMap<string, WorkflowScopeRecord>,
  descriptors: ReadonlyMap<string, WorkflowDescriptor>,
): WorkflowOperationProjection {
  const scope = scopes.get(operation.scopeId);
  if (!scope) throw new Error(`Workflow projection is missing scope ${operation.scopeId}`);
  const descriptor = operation.descriptorSourceSite
    ? descriptors.get(operation.descriptorSourceSite)
    : undefined;
  const call = database.readOperationBoundary(operation.operationId);
  const links = database.listOperationArtifacts(operation.operationId)
    .filter(link => link.role === "output" || link.role === "evidence")
    .slice(0, 16);
  const checkpoint = operation.checkpointId
    ? database.readPhysicalWorkspaceCheckpoint(operation.checkpointId)
    : undefined;
  return {
    operationId: operation.operationId,
    ...(scope.ownerOperationId ? { parentOperationId: scope.ownerOperationId } : {}),
    scopeId: scope.scopeId,
    scopePath: bounded(scope.path, 1_024),
    scopeKind: scope.kind,
    ...(scope.laneKey ? { laneKey: bounded(scope.laneKey, 128) } : {}),
    depth: scopeDepth(scope, scopes),
    cursor: operation.cursor,
    ordinal: operation.ordinal,
    path: bounded(operation.path, 1_024),
    kind: operation.kind,
    status: operation.status,
    sourceSite: operation.sourceSite,
    ...(operation.descriptorSourceSite ? { descriptorSourceSite: operation.descriptorSourceSite } : {}),
    ...(descriptor ? { descriptor: {
      binding: descriptor.binding,
      kind: descriptor.kind,
      profile: descriptor.profile,
      ...(descriptor.kind === "agent-task" ? {
        access: descriptor.access,
        network: descriptor.network,
      } : { effect: descriptor.effect }),
    } } : {}),
    ...(operation.title ? { title: bounded(operation.title, 512) } : {}),
    ...(handoffPreview(database, operation)),
    ...(call?.replay ? { replay: {
      sourceRunId: call.replay.sourceRunId,
      sourceOperationId: call.replay.sourceOperationId,
      sourceScopePath: call.replay.sourceScopePath,
      sourceCursor: call.replay.sourceCursor,
    } } : {}),
    outputArtifacts: links.map(link => projectArtifact(link.artifact)),
    ...(checkpoint ? { checkpoint: {
      checkpointId: checkpoint.checkpointId,
      objectId: checkpoint.objectId,
      stateHash: checkpoint.stateHash,
      checkpointHash: checkpoint.checkpointHash,
      changedPathCount: checkpoint.changedPaths.length,
    } } : {}),
    ...(operation.failure
      ? {
          failure: boundedJson(
            operation.failure,
            8 * 1024,
          ) as JsonObject,
        }
      : {}),
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
    ...(operation.endedAt ? { endedAt: operation.endedAt } : {}),
  };
}

function projectStructure(
  database: WorkflowRunDatabaseReader,
  operation: WorkflowOperationProjection,
  operations: readonly WorkflowOperationProjection[],
): WorkflowStructureProjection {
  const children = database.listChildScopes(operation.operationId);
  const join = database.readStructuralJoin(operation.operationId);
  const joinByScope = new Map(join?.lanes.map(lane => [lane.scopeId, lane.outcome]) ?? []);
  return {
    operationId: operation.operationId,
    kind: operation.kind as WorkflowStructureProjection["kind"],
    path: operation.path,
    ...(operation.title ? { title: operation.title } : {}),
    status: operation.status,
    outputOrder: join
      ? [...join.outputOrder]
      : children.map(child => child.laneKey!),
    lanes: children.map(child => ({
      key: child.laneKey!,
      scopeId: child.scopeId,
      scopePath: child.path,
      scopeKind: child.kind as Exclude<WorkflowScopeRecord["kind"], "root">,
      outcome: joinByScope.get(child.scopeId)
        ?? (child.status === "active" ? "active" : child.status === "completed" ? "success" : child.status === "failed" ? "failure" : "cancelled"),
      operationIds: operations.filter(entry => entry.scopeId === child.scopeId).map(entry => entry.operationId),
    })),
  };
}

function projectHumanInteractions(
  database: WorkflowRunDatabaseReader,
  operations: readonly WorkflowOperationProjection[],
  waiting: readonly WorkflowHumanInteractionRecord[],
): WorkflowHumanInteractionProjection[] {
  const waitingByOperation = new Map(waiting.map(interaction => [
    interaction.operationId,
    interaction,
  ]));
  const asks = operations.filter(operation => operation.kind === "ask").map(operation => {
    const result = database.readOperation(operation.operationId)?.result;
    const interaction = waitingByOperation.get(operation.operationId);
    const responseId = interaction?.interactionId
      ?? (plainRecord(result) && typeof result.responseId === "string"
        ? result.responseId
        : undefined);
    return {
      operationId: operation.operationId,
      kind: "ask" as const,
      status: operation.status,
      ...(operation.title ? { title: operation.title } : {}),
      ...(interaction ? {
        interactionId: bounded(interaction.interactionId, 512),
        request: boundedJson(interaction.request, 32 * 1024) as JsonObject,
        requestedAt: interaction.requestedAt,
      } : {}),
      ...(responseId ? { responseId: bounded(responseId, 512) } : {}),
    };
  });
  const askOperationIds = new Set(asks.map(ask => ask.operationId));
  const omittedWaitingAsks = waiting
    .filter(interaction => interaction.kind === "ask"
      && !askOperationIds.has(interaction.operationId))
    .map(interaction => ({
      operationId: interaction.operationId,
      kind: "ask" as const,
      status: "waiting" as const,
      interactionId: bounded(interaction.interactionId, 512),
      responseId: bounded(interaction.interactionId, 512),
      request: boundedJson(interaction.request, 32 * 1024) as JsonObject,
      requestedAt: interaction.requestedAt,
    }));
  return [...asks, ...omittedWaitingAsks];
}

function projectResource(
  resource: WorkflowMeasurementResourceBinding,
  resourceId = workflowResourceId(resource.inputPath, resource.bindingHash),
): WorkflowResourceProjection {
  return {
    resourceId,
    kind: "measurement-profile",
    inputPath: resource.inputPath,
    selector: resource.identity.selector,
    snapshotHash: resource.identity.snapshotHash,
    bindingHash: resource.bindingHash,
    outputs: resource.uses.flatMap(use => use.outputs.map(output => ({
      operationSite: use.operationSite,
      output: output.output,
      role: output.role,
    }))),
  };
}

function projectAttention(
  reason: JsonObject | undefined,
  operations: readonly WorkflowOperationProjection[],
  human: readonly WorkflowHumanInteractionProjection[],
): WorkflowRunProjection["attention"] {
  const result: WorkflowRunProjection["attention"] = [];
  if (reason) result.push({
    code: typeof reason.code === "string" ? bounded(reason.code, 256) : "run-attention",
    summary: typeof reason.summary === "string" ? bounded(reason.summary) : "Workflow requires attention",
    ...(typeof reason.operationId === "string" ? { operationId: reason.operationId } : {}),
  });
  for (const interaction of human.filter(value =>
    value.status === "waiting")) {
    result.push({
      code: `${interaction.kind}-waiting`,
      summary: `${interaction.kind} requires a human response`,
      operationId: interaction.operationId,
    });
  }
  const remaining = Math.max(0, 32 - result.length);
  for (const operation of operations
    .filter(value => value.status === "failed")
    .slice(-remaining)) {
    result.push({
      code: "operation-failed",
      summary: `${operation.title ?? operation.kind} failed`,
      operationId: operation.operationId,
    });
  }
  return result.slice(0, 32);
}

function projectArtifact(record: WorkflowArtifactRecord): WorkflowArtifactProjection {
  return {
    digest: record.digest,
    kind: bounded(record.kind, 256),
    mediaType: record.mediaType,
    bytes: record.bytes,
    createdAt: record.createdAt,
  };
}

function scopeDepth(
  scope: WorkflowScopeRecord,
  scopes: ReadonlyMap<string, WorkflowScopeRecord>,
): number {
  let depth = 0;
  let current = scope;
  const seen = new Set([scope.scopeId]);
  while (current.parentScopeId) {
    const parent = scopes.get(current.parentScopeId);
    if (!parent || seen.has(parent.scopeId) || depth >= 32) break;
    seen.add(parent.scopeId);
    depth++;
    current = parent;
  }
  return depth;
}

function assertSnapshotRunBinding(
  run: ReturnType<WorkflowRunDatabaseReader["readRun"]>,
  snapshot: WorkflowInvocationSnapshot,
): void {
  if (run.workflow.id !== snapshot.workflowId
    || run.workflow.sourceHash !== snapshot.sourceHash
    || run.workflow.definitionHash !== snapshot.definitionHash
    || run.workflow.snapshotHash !== snapshot.snapshotHash
    || run.workflow.runtimeApiHash !== snapshot.runtimeApiHash
    || run.resourcesHash !== snapshot.resourcesHash
    || run.launch.authority !== snapshot.launch.authority
    || run.origin.authority !== snapshot.launch.authority
    || run.launch.exposure !== snapshot.exposure
    || run.launch.policyHash !== snapshot.launch.policyHash
    || run.launch.projectTrusted !== snapshot.launch.projectTrusted) {
    throw new Error("Workflow projection snapshot differs from run identity");
  }
}

function boundProjection(projection: WorkflowRunProjection): void {
  boundSemanticFacets(
    projection.facets as WorkflowSemanticFacetProjection[],
  );
  while (bytes(projection) > LIMITS.projectionBytes
    && projection.observability.attempts.some(attempt => attempt.agent?.recentActivity.length)) {
    const attempt = projection.observability.attempts.find(value =>
      value.agent?.recentActivity.length);
    if (!attempt?.agent) break;
    attempt.agent.recentActivity.shift();
    attempt.agent.activityOmittedCount++;
  }
  while (bytes(projection) > LIMITS.projectionBytes
    && projection.observability.attempts.length > 1) {
    const terminal = projection.observability.attempts.findIndex(attempt =>
      !["running", "waiting"].includes(attempt.status));
    if (terminal < 0) break;
    projection.observability.attempts.splice(terminal, 1);
    projection.observability.attemptOmittedCount++;
  }
  while (bytes(projection) > LIMITS.projectionBytes) {
    const attempt = projection.observability.attempts.find(value =>
      value.resources !== undefined);
    if (!attempt) break;
    delete attempt.resources;
  }
  while (bytes(projection) > LIMITS.projectionBytes) {
    const attempt = projection.observability.attempts.find(value =>
      !plainRecord(value.usage)
      || value.usage.detailOmitted !== true);
    if (!attempt) break;
    attempt.usage = { detailOmitted: true };
  }
  while (bytes(projection) > LIMITS.projectionBytes && projection.artifacts.length > 0) projection.artifacts.pop();
  while (bytes(projection) > LIMITS.projectionBytes && projection.structures.length > 0) projection.structures.pop();
  while (bytes(projection) > LIMITS.projectionBytes && projection.resources.length > 0) projection.resources.pop();
  while (
    bytes(projection) > LIMITS.projectionBytes
    && removeOldOverviewOperation(projection)
  ) {
    // Keep reducing old generic terminal records.
  }
  while (bytes(projection) > LIMITS.projectionBytes) {
    const interaction = projection.humanInteractions.find(value =>
      value.request?.detailOmitted !== true);
    if (!interaction) break;
    interaction.request = { detailOmitted: true };
  }
  while (
    bytes(projection) > LIMITS.projectionBytes
    && removeOverviewOperationArtifact(projection)
  ) {
    // Artifact identities remain available from the artifact inspector.
  }
  while (
    bytes(projection) > LIMITS.projectionBytes
    && tightenOverviewOperationText(projection)
  ) {
    // Overview labels remain explicitly ellipsized.
  }
  if (bytes(projection) > LIMITS.projectionBytes) {
    throw new Error(`Workflow projection exceeds ${LIMITS.projectionBytes} bytes after bounded reduction`);
  }
}

function boundSemanticFacets(
  facets: WorkflowSemanticFacetProjection[],
): void {
  while (
    bytes(facets) > LIMITS.facetBytes
    && removeOldExperimentSamples(facets)
  ) {
    // Sample omission is represented on each observation.
  }
  while (
    bytes(facets) > LIMITS.facetBytes
    && removeOldExperimentDetail(facets, "report")
  ) {
    // Detail omission is named on each entry.
  }
  while (
    bytes(facets) > LIMITS.facetBytes
    && removeOldExperimentDetail(facets, "evaluation")
  ) {
    // Detail omission is named on each entry.
  }
  while (
    bytes(facets) > LIMITS.facetBytes
    && removeOldExperimentDetail(facets, "observations")
  ) {
    // Aggregate entry detail is duplicated in retained reference state.
  }
  while (
    bytes(facets) > LIMITS.facetBytes
    && removeReferenceSamples(facets)
  ) {
    // Baseline, best, and latest identities and aggregates remain present.
  }
  while (
    bytes(facets) > LIMITS.facetBytes
    && removeWorklistItem(facets)
  ) {
    // Item omission remains explicit on its worklist.
  }
  while (
    bytes(facets) > LIMITS.facetBytes
    && removeOldExperimentEntry(facets)
  ) {
    // Exact terminal omission is retained on the series.
  }
  if (bytes(facets) > LIMITS.facetBytes) {
    throw new Error(
      `Workflow semantic facets exceed ${LIMITS.facetBytes} bytes`,
    );
  }
}

function removeOldExperimentSamples(
  facets: readonly WorkflowSemanticFacetProjection[],
): boolean {
  for (const facet of facets) {
    if (facet.kind !== "experiment-series") continue;
    for (const entry of facet.entries) {
      if (!entry.observations) continue;
      for (const observation of entry.observations.observations) {
        const samples = observation.samples as number[];
        if (samples.length === 0) continue;
        samples.shift();
        observation.omittedSamples++;
        return true;
      }
    }
  }
  return false;
}

function removeOldExperimentDetail(
  facets: readonly WorkflowSemanticFacetProjection[],
  detail: WorkflowExperimentEntryDetail,
): boolean {
  for (const facet of facets) {
    if (facet.kind !== "experiment-series") continue;
    for (const entry of facet.entries) {
      if (detail === "report" && entry.report) {
        delete entry.report;
        noteExperimentDetailOmission(entry, detail);
        return true;
      }
      if (detail === "evaluation" && entry.evaluation) {
        delete entry.evaluation;
        noteExperimentDetailOmission(entry, detail);
        return true;
      }
      if (detail === "observations" && entry.observations) {
        delete entry.observations;
        noteExperimentDetailOmission(entry, detail);
        return true;
      }
    }
  }
  return false;
}

function noteExperimentDetailOmission(
  entry: WorkflowExperimentEntryProjection,
  detail: WorkflowExperimentEntryDetail,
): void {
  entry.detailOmitted = [
    ...new Set([...(entry.detailOmitted ?? []), detail]),
  ];
}

function removeReferenceSamples(
  facets: readonly WorkflowSemanticFacetProjection[],
): boolean {
  for (const facet of facets) {
    if (facet.kind !== "experiment-series") continue;
    const references = [
      facet.baseline,
      facet.best,
      facet.latest,
    ].filter(
      (
        reference,
      ): reference is WorkflowExperimentObservationSetProjection =>
        reference !== undefined,
    );
    const seen = new Set<string>();
    for (const reference of references) {
      if (seen.has(reference.measurementId)) continue;
      seen.add(reference.measurementId);
      for (const observation of reference.observations) {
        const samples = observation.samples as number[];
        if (samples.length === 0) continue;
        samples.shift();
        observation.omittedSamples++;
        return true;
      }
    }
  }
  return false;
}

function removeOldExperimentEntry(
  facets: readonly WorkflowSemanticFacetProjection[],
): boolean {
  for (const facet of facets) {
    if (
      facet.kind !== "experiment-series"
      || facet.entries.length === 0
    ) {
      continue;
    }
    (facet.entries as WorkflowExperimentEntryProjection[]).shift();
    facet.omittedBefore++;
    return true;
  }
  return false;
}

function removeWorklistItem(
  facets: readonly WorkflowSemanticFacetProjection[],
): boolean {
  for (const facet of facets) {
    if (facet.kind !== "worklist" || facet.items.length <= 1) {
      continue;
    }
    const items = facet.items as Array<
      WorkflowWorklistFacetProjection["items"][number]
    >;
    const activeIndex = facet.activeOrdinal === undefined
      ? -1
      : items.findIndex(item =>
          item.ordinal === facet.activeOrdinal);
    if (activeIndex > 0 || activeIndex < 0) {
      items.shift();
      facet.omittedBefore++;
    } else {
      items.pop();
      facet.omittedAfter++;
    }
    return true;
  }
  return false;
}

function removeOldOverviewOperation(
  projection: WorkflowRunProjection,
): boolean {
  const attention = new Set(
    projection.attention.flatMap(entry =>
      entry.operationId ? [entry.operationId] : []),
  );
  const recent = new Set(
    projection.operations.slice(-16).map(entry => entry.operationId),
  );
  const index = projection.operations.findIndex(operation =>
    operation.status !== "running"
    && operation.status !== "waiting"
    && !attention.has(operation.operationId)
    && !recent.has(operation.operationId));
  if (index < 0) return false;
  const [removed] = projection.operations.splice(index, 1);
  if (!removed) return false;
  projection.operationOmittedCount++;
  const retained = new Set(
    projection.operations.map(operation => operation.operationId),
  );
  projection.structures = projection.structures
    .filter(structure => retained.has(structure.operationId))
    .map(structure => ({
      ...structure,
      lanes: structure.lanes.map(lane => ({
        ...lane,
        operationIds: lane.operationIds.filter(operationId =>
          retained.has(operationId)),
      })),
    }));
  return true;
}

function removeOverviewOperationArtifact(
  projection: WorkflowRunProjection,
): boolean {
  for (const operation of projection.operations) {
    if (operation.outputArtifacts.length === 0) continue;
    operation.outputArtifacts.pop();
    return true;
  }
  return false;
}

function tightenOverviewOperationText(
  projection: WorkflowRunProjection,
): boolean {
  for (const operation of projection.operations) {
    if (operation.title && Array.from(operation.title).length > 128) {
      operation.title = bounded(operation.title, 128);
      return true;
    }
    if (Array.from(operation.path).length > 256) {
      operation.path = bounded(operation.path, 256);
      return true;
    }
    if (Array.from(operation.scopePath).length > 256) {
      operation.scopePath = bounded(operation.scopePath, 256);
      return true;
    }
  }
  return false;
}

function bytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value), "utf8"); }
function boundedJson(value: JsonValue, maximumBytes = 16 * 1024): JsonValue {
  const copy = structuredClone(value);
  const serialized = JSON.stringify(copy);
  const size = Buffer.byteLength(serialized, "utf8");
  return size <= maximumBytes ? copy : { detailOmitted: true, bytes: size };
}
function shortRunId(runId: string): string { return runId.replace(/^flow_test_/u, "").slice(0, 12); }

function selectWorklists(
  worklists: ReturnType<WorkflowRunDatabaseReader["listWorklists"]>,
): {
  worklists: ReturnType<WorkflowRunDatabaseReader["listWorklists"]>;
  omittedCount: number;
} {
  if (worklists.length <= LIMITS.facetWorklists) {
    return { worklists, omittedCount: 0 };
  }
  const selected = new Set<string>();
  for (const worklist of worklists) {
    if (worklist.status === "active") selected.add(worklist.worklistId);
  }
  for (let index = worklists.length - 1;
    index >= 0 && selected.size < LIMITS.facetWorklists;
    index--) {
    selected.add(worklists[index]!.worklistId);
  }
  const retained = worklists.filter(worklist =>
    selected.has(worklist.worklistId));
  return {
    worklists: retained,
    omittedCount: worklists.length - retained.length,
  };
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export { boundedWorkflowProjectionText } from "../utils/projection-text.js";

function bounded(value: string, maximum: number = LIMITS.textScalars): string {
  return boundedWorkflowProjectionText(value, maximum);
}

/** The start of what an agent told its successors. Presentation only. */
function handoffPreview(
  database: WorkflowRunDatabaseReader,
  operation: { operationId: string; kind: string; status: string },
): { handoff?: string } {
  if (operation.kind !== "agent" || operation.status !== "completed") return {};
  const handoff = database.readAgentHandoff(operation.operationId)?.handoff;
  return handoff ? { handoff: bounded(handoff.trim(), 600) } : {};
}
