import type {
  Theme,
  ThemeColor,
} from "@earendil-works/pi-coding-agent";
import type {
  WorkflowExperimentEntryProjection,
  WorkflowExperimentSeriesFacetProjection,
  WorkflowOperationProjection,
  WorkflowProjectionIssue,
  WorkflowRunProjection,
  WorkflowSemanticFacetProjection,
  WorkflowStructureProjection,
  WorkflowWorklistFacetProjection,
} from "../projection/types.js";
import { boundedWorkflowProjectionText } from "../utils/projection-text.js";

export type WorkflowUiTheme = Pick<Theme, "fg" | "bold">;

export type WorkflowRunSignalSource =
  | "human-action"
  | "failure"
  | "projection-issue"
  | "facet"
  | "structure"
  | "operation"
  | "lifecycle";

export type WorkflowRunSignalDisposition =
  | WorkflowRunProjection["status"]
  | WorkflowOperationProjection["status"]
  | "accepted"
  | "rejected"
  | "target-reached";

export interface WorkflowRunSignal {
  run: WorkflowRunProjection;
  title: string;
  glyph: string;
  color: ThemeColor;
  headline: string;
  detail?: string;
  activity?: string;
  source: WorkflowRunSignalSource;
  disposition: WorkflowRunSignalDisposition;
  operationId?: string;
  facet?: WorkflowSemanticFacetProjection;
  elapsed: string;
  requiresAttention: boolean;
  attentionAt: number;
}

/** Derive one bounded semantic signal shared by tool receipts and ambient UI. */
export function workflowRunSignal(
  run: WorkflowRunProjection,
  now = Date.now(),
): WorkflowRunSignal {
  const current = currentOperation(run);
  const structure = current ? enclosingStructure(run, current) : undefined;
  const selection = selectSignal(run, current, structure);
  const requiresAttention = selection.source === "human-action"
    || selection.source === "failure"
    || selection.source === "projection-issue"
    || run.status === "waiting"
    || run.status === "paused"
    || run.status === "failed"
    || run.attention.length > 0;
  const activity = run.status === "running"
    && selection.source !== "failure"
    && selection.source !== "projection-issue"
    && selection.source !== "human-action"
    ? activeExecutionDetail(run, current)
    : undefined;
  const completedOperations = operationCount(run);
  const completedDetail = (
    selection.source === "lifecycle"
    || selection.source === "structure"
  )
    && run.status === "completed"
    && completedOperations > 0
    ? plural(completedOperations, "operation")
    : undefined;
  const detail = joinDistinctDetails(
    selection.headline,
    selection.detail,
    activity,
    completedDetail,
  );

  return {
    run,
    title: workflowDisplayName(run),
    ...statusPresentation(selection.disposition, requiresAttention),
    headline: clean(selection.headline, 512),
    ...(detail ? { detail: clean(detail, 1_024) } : {}),
    ...(activity ? { activity: clean(activity, 1_024) } : {}),
    source: selection.source,
    disposition: selection.disposition,
    ...(selection.operationId
      ? { operationId: selection.operationId }
      : {}),
    ...(selection.facet ? { facet: selection.facet } : {}),
    elapsed: formatWorkflowDuration(
      run.startedAt ?? run.createdAt,
      run.endedAt ?? now,
    ),
    requiresAttention,
    attentionAt: selection.attentionAt ?? time(run.updatedAt),
  };
}

/** Select the semantic facet worth retaining on a bounded overview surface. */
export function workflowDisplayFacet(
  run: WorkflowRunProjection,
  preferred?: WorkflowSemanticFacetProjection,
): WorkflowSemanticFacetProjection | undefined {
  return preferred ?? latestFacet(run.facets);
}

export function workflowProjectionIssueHeadline(
  issue: WorkflowProjectionIssue,
): string {
  const subject = issue.facetKind === "worklist"
    ? "Worklist"
    : "Experiment";
  return `${subject} semantic evidence is invalid`;
}

export function workflowDisplayName(
  run: Pick<WorkflowRunProjection, "title" | "workflowName" | "workflowId">,
): string {
  if (run.title) return clean(run.title, 192);
  return humanizeWorkflowName(
    run.workflowName
      || run.workflowId.slice(run.workflowId.lastIndexOf(":") + 1),
  );
}

export function humanizeWorkflowName(value: string): string {
  const local = value.slice(value.lastIndexOf(":") + 1);
  return clean(local, 192)
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/[-_]+/gu, " ")
    .replace(/(^|\s)\S/gu, part => part.toUpperCase());
}

export function operationLabel(operation: WorkflowOperationProjection): string {
  return clean(
    operation.title
      ?? (operation.descriptor?.binding
        ? humanizeWorkflowName(operation.descriptor.binding)
        : humanizeWorkflowName(operation.kind)),
    256,
  );
}

export function formatWorkflowDuration(
  start: string | number,
  end: string | number,
): string {
  const started = typeof start === "number" ? start : Date.parse(start);
  const ended = typeof end === "number" ? end : Date.parse(end);
  if (!Number.isFinite(started) || !Number.isFinite(ended)) return "—";
  const seconds = Math.max(0, Math.floor((ended - started) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  if (minutes < 60) return `${minutes}m${remainder.toString().padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${(minutes % 60).toString().padStart(2, "0")}m`;
}

export function paint(
  theme: WorkflowUiTheme | undefined,
  color: ThemeColor,
  text: string,
): string {
  return theme ? theme.fg(color, text) : text;
}

export function emphasize(
  theme: WorkflowUiTheme | undefined,
  text: string,
): string {
  return theme ? theme.bold(theme.fg("text", text)) : text;
}

export function statusPresentation(
  status: WorkflowRunSignalDisposition,
  requiresAttention = false,
): { glyph: string; color: ThemeColor } {
  if (requiresAttention) {
    if (status === "failed") return { glyph: "×", color: "error" };
    return status === "paused"
      ? { glyph: "‖", color: "warning" }
      : { glyph: "!", color: "warning" };
  }
  switch (status) {
    case "queued": return { glyph: "○", color: "dim" };
    case "running": return { glyph: "●", color: "accent" };
    case "waiting": return { glyph: "!", color: "warning" };
    case "paused": return { glyph: "‖", color: "warning" };
    case "completed": return { glyph: "✓", color: "success" };
    case "failed": return { glyph: "×", color: "error" };
    case "accepted":
    case "target-reached":
      return { glyph: "✓", color: "success" };
    case "rejected":
      return { glyph: "–", color: "warning" };
    case "stopped":
    case "cancelled":
      return { glyph: "■", color: "muted" };
  }
}

interface SignalSelection {
  source: WorkflowRunSignalSource;
  disposition: WorkflowRunSignalDisposition;
  headline: string;
  detail?: string;
  operationId?: string;
  facet?: WorkflowSemanticFacetProjection;
  attentionAt?: number;
}

function selectSignal(
  run: WorkflowRunProjection,
  current: WorkflowOperationProjection | undefined,
  structure: WorkflowStructureProjection | undefined,
): SignalSelection {
  const interaction = pendingInteraction(run);
  if (interaction) {
    const headline = interaction.title
      ? `${clean(interaction.title, 192)} · response needed`
      : "response needed";
    return {
      source: "human-action",
      disposition: "waiting",
      headline,
      operationId: interaction.operationId,
      ...(interaction.requestedAt
        ? { attentionAt: time(interaction.requestedAt) }
        : {}),
      detail: distinct(
        run.attention.find(value =>
          value.operationId === interaction.operationId)?.summary,
        headline,
      ),
    };
  }

  const failure = failureSignal(run, current);
  if (failure) return failure;

  const projectionIssue = projectionIssueSignal(run);
  if (projectionIssue) return projectionIssue;

  const pending = pendingRunAction(run, current);
  if (pending) return pending;

  if (current) {
    const facet = linkedFacet(run.facets, current.operationId);
    if (facet) return facetSignal(facet, current);
  }

  const active = activeFacet(run);
  if (active) return facetSignal(active, current);

  const retained = latestFacet(run.facets);
  if (retained) return facetSignal(retained, current);

  if (structure && current) {
    const label = structureLabel(structure, current);
    return {
      source: "structure",
      disposition: activeOperationDisposition(run, structure.status),
      headline: `${label}${structureProgress(structure)}`,
      operationId: structure.operationId,
      detail: distinct(operationLabel(current), label),
    };
  }

  if (current) {
    return {
      source: "operation",
      disposition: activeOperationDisposition(run, current.status),
      headline: operationLabel(current),
      operationId: current.operationId,
    };
  }

  const completedStructure = latestCompletedStructure(run);
  if (completedStructure) {
    const { structure: retained, operation } = completedStructure;
    const label = structureLabel(retained, operation);
    return {
      source: "structure",
      disposition: "completed",
      headline: `${label}${structureProgress(retained)}`,
      operationId: retained.operationId,
      detail: structureLaneTitleSummary(run, retained),
    };
  }

  return {
    source: "lifecycle",
    disposition: run.status,
    headline: run.privateExecution?.details === "retained-privately" && run.status === "running"
      ? "Running privately"
      : lifecycleHeadline(run.status),
    ...(run.privateExecution && privateDetail(run.privateExecution) ? { detail: privateDetail(run.privateExecution)! } : {}),
  };
}

function privateDetail(execution: NonNullable<WorkflowRunProjection["privateExecution"]>): string | undefined {
  const report = execution.report;
  if (report) {
    const agents = report.agents.length + report.agentOmittedCount;
    return `${agents} ${agents === 1 ? "agent" : "agents"} · $${report.usage.cost.toFixed(3)}`;
  }
  return execution.details === "published" ? undefined : "Execution details are retained privately.";
}

function projectionIssueSignal(
  run: WorkflowRunProjection,
): SignalSelection | undefined {
  const issue = run.projectionIssues[0];
  if (!issue) return undefined;
  const subject = workflowProjectionIssueHeadline(issue);
  return {
    source: "projection-issue",
    disposition: "failed",
    headline: "semantic projection is corrupt",
    detail: `${subject} · ${clean(issue.summary, 1_024)}`,
    ...(issue.operationId ? { operationId: issue.operationId } : {}),
  };
}

function pendingInteraction(
  run: WorkflowRunProjection,
): WorkflowRunProjection["humanInteractions"][number] | undefined {
  return run.humanInteractions
    .filter(interaction =>
      interaction.kind === "ask"
      && interaction.status === "waiting")
    .sort((left, right) =>
      time(left.requestedAt ?? left.operationId)
      - time(right.requestedAt ?? right.operationId)
      || left.operationId.localeCompare(right.operationId))[0];
}

function pendingRunAction(
  run: WorkflowRunProjection,
  current: WorkflowOperationProjection | undefined,
): SignalSelection | undefined {
  if (run.status === "paused") {
    return {
      source: "human-action",
      disposition: "paused",
      headline: current
        ? `paused · ${operationLabel(current)}`
        : "paused",
      ...(current ? { operationId: current.operationId } : {}),
      detail: distinct(run.attention[0]?.summary, "paused"),
    };
  }
  const attention = run.attention[0];
  if (run.status === "waiting" || attention) {
    const headline = clean(
      attention?.summary
        ?? (current ? operationLabel(current) : "waiting"),
      512,
    );
    return {
      source: "human-action",
      disposition: "waiting",
      headline,
      ...(attention?.operationId
        ? { operationId: attention.operationId }
        : current
          ? { operationId: current.operationId }
          : {}),
    };
  }
  return undefined;
}

function failureSignal(
  run: WorkflowRunProjection,
  current: WorkflowOperationProjection | undefined,
): SignalSelection | undefined {
  for (const attention of run.attention) {
    if (!attention.operationId) continue;
    const semantic = experimentFailure(
      run.facets,
      attention.operationId,
    );
    if (semantic) {
      return experimentFailureSignal(
        semantic.facet,
        semantic.entry,
        operationById(run, attention.operationId),
      );
    }
    const operation = operationById(run, attention.operationId);
    if (operation?.status === "failed") {
      return operationFailureSignal(operation, attention.summary);
    }
  }

  if (current?.status === "failed") {
    const semantic = experimentFailure(
      run.facets,
      current.operationId,
    );
    return semantic
      ? experimentFailureSignal(
          semantic.facet,
          semantic.entry,
          current,
        )
      : operationFailureSignal(current);
  }

  const failedOperation = [...run.operations].reverse().find(operation =>
    operation.status === "failed");
  if (failedOperation) {
    const semantic = experimentFailure(
      run.facets,
      failedOperation.operationId,
    );
    return semantic
      ? experimentFailureSignal(
          semantic.facet,
          semantic.entry,
          failedOperation,
        )
      : operationFailureSignal(failedOperation);
  }

  const semantic = latestExperimentFailure(run.facets);
  if (semantic) {
    return experimentFailureSignal(
      semantic.facet,
      semantic.entry,
      operationById(run, semantic.entry.failure!.operationId),
    );
  }

  const failedWorklist = latestFacet(run.facets.filter(
    (facet): facet is WorkflowWorklistFacetProjection =>
      facet.kind === "worklist" && facet.status === "failed",
  ));
  if (failedWorklist) {
    const label = worklistLabel(failedWorklist);
    const failedItem = [...failedWorklist.items].reverse().find(item =>
      item.status === "failed");
    return {
      source: "failure",
      disposition: "failed",
      headline: `${label} failed`,
      ...(failedItem
        ? { detail: clean(failedItem.label, 512) }
        : {}),
      facet: failedWorklist,
    };
  }

  if (run.status !== "failed") return undefined;
  const headline = clean(run.attention[0]?.summary ?? "workflow failed", 512);
  return {
    source: "failure",
    disposition: "failed",
    headline,
    ...(run.attention[0]?.operationId
      ? { operationId: run.attention[0].operationId }
      : {}),
  };
}

function operationFailureSignal(
  operation: WorkflowOperationProjection,
  attentionSummary?: string,
): SignalSelection {
  const label = operation.kind === "measure"
    ? "measurement"
    : operation.kind === "record-experiment"
      ? "settlement"
      : humanizeWorkflowName(operation.kind).toLocaleLowerCase();
  const improved = operationLabelImprovement(operation) ?? label;
  const headline = `${improved} failed`;
  return {
    source: "failure",
    disposition: "failed",
    headline,
    operationId: operation.operationId,
    detail: firstDistinct(
      headline,
      failureSummary(operation),
      attentionSummary,
    ),
  };
}

function experimentFailureSignal(
  facet: WorkflowExperimentSeriesFacetProjection,
  entry: WorkflowExperimentEntryProjection,
  operation: WorkflowOperationProjection | undefined,
): SignalSelection {
  const operationId = entry.failure!.operationId;
  const settlementFailed = entry.settlementOperationId === operationId;
  const label = operationLabelImprovement(operation)
    ?? (settlementFailed ? "settlement" : "measurement");
  const headline = `${label} failed`;
  return {
    source: "failure",
    disposition: "failed",
    headline,
    operationId,
    facet,
    detail: distinct(entry.failure!.summary, headline),
  };
}

function linkedFacet(
  facets: readonly WorkflowSemanticFacetProjection[],
  operationId: string,
): WorkflowSemanticFacetProjection | undefined {
  return latestFacet(facets.filter(facet =>
    facetOwnsOperation(facet, operationId)));
}

function facetOwnsOperation(
  facet: WorkflowSemanticFacetProjection,
  operationId: string,
): boolean {
  switch (facet.kind) {
    case "worklist":
      return false;
    case "experiment-series":
      return facet.baselineMeasurementOperationId === operationId
        || facet.active?.measurementOperationId === operationId
        || facet.active?.settlementOperationId === operationId
        || facet.baseline?.measurementOperationId === operationId
        || facet.best?.measurementOperationId === operationId
        || facet.latest?.measurementOperationId === operationId
        || facet.entries.some(entry =>
          entry.measurementOperationId === operationId
          || entry.settlementOperationId === operationId);
  }
}

function activeFacet(
  run: WorkflowRunProjection,
): WorkflowSemanticFacetProjection | undefined {
  if (run.status !== "running") return undefined;
  return latestFacet(run.facets.filter(facet => {
    switch (facet.kind) {
      case "worklist":
        return facet.status === "active";
      case "experiment-series":
        return facet.status === "active"
          && facet.active !== undefined;
    }
  }));
}

function latestFacet<T extends WorkflowSemanticFacetProjection>(
  facets: readonly T[],
): T | undefined {
  let selected: T | undefined;
  for (const facet of facets) {
    if (!selected
      || time(facet.updatedAt) > time(selected.updatedAt)
      || (
        time(facet.updatedAt) === time(selected.updatedAt)
        && facet.facetId.localeCompare(selected.facetId) > 0
      )) {
      selected = facet;
    }
  }
  return selected;
}

function facetSignal(
  facet: WorkflowSemanticFacetProjection,
  current: WorkflowOperationProjection | undefined,
): SignalSelection {
  switch (facet.kind) {
    case "worklist":
      return worklistSignal(facet);
    case "experiment-series":
      return experimentSignal(facet, current);
  }
}

function worklistSignal(
  facet: WorkflowWorklistFacetProjection,
): SignalSelection {
  const label = worklistLabel(facet);
  const activeItem = facet.activeOrdinal === undefined
    ? undefined
    : facet.items.find(item =>
        item.ordinal === facet.activeOrdinal
        && item.status === "active");
  return {
    source: facet.status === "failed" ? "failure" : "facet",
    disposition: facet.status === "active" ? "running" : facet.status,
    headline: `${label} ${facet.settledCount}/${facet.totalCount}`,
    ...(activeItem ? { detail: clean(activeItem.label, 512) } : {}),
    facet,
  };
}

function experimentSignal(
  facet: WorkflowExperimentSeriesFacetProjection,
  current: WorkflowOperationProjection | undefined,
): SignalSelection {
  const ownedOperation = current && facetOwnsOperation(
    facet,
    current.operationId,
  )
    ? current
    : undefined;
  const operationId = ownedOperation?.operationId
    ?? facet.active?.settlementOperationId
    ?? facet.active?.measurementOperationId;
  const active = facet.active
    && (
      operationId === undefined
      || facet.active.measurementOperationId === operationId
      || facet.active.settlementOperationId === operationId
    )
    ? facet.active
    : undefined;
  if (active) {
    const subject = experimentSubject(active.ordinal);
    const state = active.state === "measuring"
      ? `measuring ${subject}`
      : active.state === "settling"
        ? `settling ${subject}`
        : `${subject} measured · awaiting settlement`;
    const counter = active.completed !== undefined
      && active.total !== undefined
      ? ` · ${active.completed}/${active.total}`
      : "";
    if (facet.status === "active") {
      return {
        source: "facet",
        disposition: "running",
        headline: improveFacetHeadline(state + counter, ownedOperation),
        operationId: active.settlementOperationId
          ?? active.measurementOperationId,
        facet,
      };
    }
    return {
      source: "facet",
      disposition: facet.status,
      headline: `${state} · experiment ${facet.status}`,
      operationId: active.settlementOperationId
        ?? active.measurementOperationId,
      facet,
    };
  }

  const entry = operationId
    ? facet.entries.find(value =>
        value.measurementOperationId === operationId
        || value.settlementOperationId === operationId)
    : facet.entries.at(-1);
  if (entry) {
    return experimentEntrySignal(facet, entry, ownedOperation);
  }

  return {
    source: facet.status === "failed" ? "failure" : "facet",
    disposition: facet.status === "active" ? "running" : facet.status,
    headline: facet.status === "completed"
      ? "experiment series completed"
      : facet.status === "stopped"
        ? "experiment series stopped"
        : facet.status === "failed"
          ? "experiment series failed"
          : "experiment series active",
    ...(operationId ? { operationId } : {}),
    facet,
  };
}

function experimentEntrySignal(
  facet: WorkflowExperimentSeriesFacetProjection,
  entry: WorkflowExperimentEntryProjection,
  current: WorkflowOperationProjection | undefined,
): SignalSelection {
  if (entry.state === "failed" && entry.failure) {
    return experimentFailureSignal(facet, entry, current);
  }
  const subject = experimentSubject(entry.ordinal);
  const reachedTarget = entry.state === "accepted"
    && facet.targetReached
    && entry.measurementId !== undefined
    && facet.best?.measurementId === entry.measurementId;
  const disposition: WorkflowRunSignalDisposition = reachedTarget
    ? "target-reached"
    : entry.state;
  const headline = reachedTarget
    ? `target reached · ${subject} accepted`
    : `${subject} ${entry.state}`;
  return {
    source: "facet",
    disposition,
    headline: improveFacetHeadline(headline, current),
    operationId: entry.settlementOperationId
      ?? entry.measurementOperationId,
    facet,
    ...(entry.report?.conclusion
      ? { detail: clean(entry.report.conclusion, 512) }
      : {}),
  };
}

function experimentSubject(ordinal: number): string {
  return ordinal === 0 ? "baseline" : `candidate ${ordinal}`;
}

function improveFacetHeadline(
  headline: string,
  operation: WorkflowOperationProjection | undefined,
): string {
  const improvement = operationLabelImprovement(operation);
  return improvement ? `${headline} · ${improvement}` : headline;
}

function operationLabelImprovement(
  operation: WorkflowOperationProjection | undefined,
): string | undefined {
  return operation
    && (operation.title || operation.descriptor?.binding)
    ? operationLabel(operation)
    : undefined;
}

function worklistLabel(
  facet: WorkflowWorklistFacetProjection,
): string {
  return clean(facet.title ?? "worklist", 256);
}

function experimentFailure(
  facets: readonly WorkflowSemanticFacetProjection[],
  operationId: string,
): {
  facet: WorkflowExperimentSeriesFacetProjection;
  entry: WorkflowExperimentEntryProjection;
} | undefined {
  for (const facet of facets) {
    if (facet.kind !== "experiment-series") continue;
    const entry = facet.entries.find(value =>
      value.state === "failed"
      && value.failure?.operationId === operationId);
    if (entry) return { facet, entry };
  }
  return undefined;
}

function latestExperimentFailure(
  facets: readonly WorkflowSemanticFacetProjection[],
): {
  facet: WorkflowExperimentSeriesFacetProjection;
  entry: WorkflowExperimentEntryProjection;
} | undefined {
  let selected:
    | {
        facet: WorkflowExperimentSeriesFacetProjection;
        entry: WorkflowExperimentEntryProjection;
      }
    | undefined;
  for (const facet of facets) {
    if (facet.kind !== "experiment-series") continue;
    for (const entry of facet.entries) {
      if (entry.state !== "failed" || !entry.failure) continue;
      if (!selected
        || time(entry.updatedAt) > time(selected.entry.updatedAt)
        || (
          time(entry.updatedAt) === time(selected.entry.updatedAt)
          && entry.failure.operationId.localeCompare(
            selected.entry.failure!.operationId,
          ) > 0
        )) {
        selected = { facet, entry };
      }
    }
  }
  return selected;
}

function operationById(
  run: WorkflowRunProjection,
  operationId: string,
): WorkflowOperationProjection | undefined {
  return run.operations.find(operation =>
    operation.operationId === operationId);
}

function failureSummary(
  operation: WorkflowOperationProjection,
): string | undefined {
  const failure = operation.failure;
  if (!failure) return undefined;
  for (const key of ["summary", "message", "code"] as const) {
    if (typeof failure[key] === "string") {
      return clean(failure[key], 512);
    }
  }
  return undefined;
}

function activeOperationDisposition(
  run: WorkflowRunProjection,
  operationStatus: WorkflowOperationProjection["status"],
): WorkflowRunSignalDisposition {
  if (run.status === "stopped") return "stopped";
  return operationStatus;
}

function lifecycleHeadline(status: WorkflowRunProjection["status"]): string {
  return status === "running" ? "starting" : status;
}

function currentOperation(
  run: WorkflowRunProjection,
): WorkflowOperationProjection | undefined {
  let running: WorkflowOperationProjection | undefined;
  let waiting: WorkflowOperationProjection | undefined;
  for (const operation of run.operations) {
    if (operation.status === "running"
      && (!running || operationRanksAfter(operation, running))) {
      running = operation;
    }
    else if (operation.status === "waiting"
      && (!waiting || operationRanksAfter(operation, waiting))) {
      waiting = operation;
    }
  }
  return run.status === "waiting"
    ? waiting ?? running
    : running
      ?? waiting
      ?? (["completed", "stopped"].includes(run.status)
        ? [...run.operations].reverse().find(operation =>
            run.facets.some(facet =>
              facetOwnsOperation(facet, operation.operationId)))
        : undefined);
}

function operationRanksAfter(
  candidate: WorkflowOperationProjection,
  current: WorkflowOperationProjection,
): boolean {
  if (candidate.depth !== current.depth) return candidate.depth > current.depth;
  const candidateUpdatedAt = time(candidate.updatedAt);
  const currentUpdatedAt = time(current.updatedAt);
  return candidateUpdatedAt > currentUpdatedAt
    || (
      candidateUpdatedAt === currentUpdatedAt
      && candidate.ordinal > current.ordinal
    );
}

function enclosingStructure(
  run: WorkflowRunProjection,
  operation: WorkflowOperationProjection,
): WorkflowStructureProjection | undefined {
  let direct: WorkflowStructureProjection | undefined;
  for (const structure of run.structures) {
    if (structure.status !== "running") continue;
    if (structure.operationId === operation.operationId) {
      direct ??= structure;
      continue;
    }
    for (const lane of structure.lanes) {
      if (lane.scopeId === operation.scopeId
        || lane.operationIds.includes(operation.operationId)) {
        return structure;
      }
    }
  }
  return direct;
}

function latestCompletedStructure(
  run: WorkflowRunProjection,
): {
  structure: WorkflowStructureProjection;
  operation: WorkflowOperationProjection;
} | undefined {
  if (run.status !== "completed") return undefined;
  const completed = new Map(run.structures
    .filter(structure => structure.status === "completed")
    .map(structure => [structure.operationId, structure]));
  let selected:
    | {
        structure: WorkflowStructureProjection;
        operation: WorkflowOperationProjection;
      }
    | undefined;
  for (const operation of run.operations) {
    const structure = completed.get(operation.operationId);
    if (!structure) continue;
    if (
      !selected
      || operation.ordinal > selected.operation.ordinal
      || (
        operation.ordinal === selected.operation.ordinal
        && operation.operationId.localeCompare(
          selected.operation.operationId,
        ) > 0
      )
    ) {
      selected = { structure, operation };
    }
  }
  return selected;
}

function structureLaneTitleSummary(
  run: WorkflowRunProjection,
  structure: WorkflowStructureProjection,
): string | undefined {
  const titles: string[] = [];
  const seen = new Set<string>();
  const structureTitle = structure.title?.toLocaleLowerCase();
  for (const lane of structure.lanes) {
    let selected: WorkflowOperationProjection | undefined;
    for (const operationId of lane.operationIds) {
      const operation = operationById(run, operationId);
      if (
        !operation?.title
        || (
          selected
          && operation.ordinal >= selected.ordinal
        )
      ) {
        continue;
      }
      selected = operation;
    }
    if (!selected?.title) continue;
    const title = clean(selected.title, 256);
    const identity = title.toLocaleLowerCase();
    if (identity === structureTitle || seen.has(identity)) continue;
    seen.add(identity);
    titles.push(title);
  }
  if (!titles.length) return undefined;
  const visible = titles.slice(0, 2);
  if (titles.length > visible.length) {
    visible.push(`+${titles.length - visible.length} more`);
  }
  return visible.join(" · ");
}

function structureLabel(
  structure: WorkflowStructureProjection,
  operation: WorkflowOperationProjection,
): string {
  return clean(structure.title ?? operationLabel(operation), 256);
}

function structureProgress(structure: WorkflowStructureProjection): string {
  if (!structure.lanes.length) return "";
  let settled = 0;
  for (const lane of structure.lanes) {
    if (lane.outcome !== "active") settled++;
  }
  return ` ${settled}/${structure.lanes.length}`;
}

type AgentTelemetry = NonNullable<WorkflowRunProjection["observability"]["attempts"][number]["agent"]>;

/** What a running agent is doing now: its own progress message, else the
 * tool it runs, else whether it is thinking. Raw telemetry stays out. */
export function agentActivityText(agent: AgentTelemetry): string | undefined {
  const progress = agent.progress;
  if (progress.message) {
    const counter = progress.total ? ` (${progress.current ?? 0}/${progress.total})` : "";
    return clean(`${progress.message}${counter}`, 512);
  }
  // The newest tool start says what it is about ("read src/true.c").
  const started = [...agent.recentActivity].reverse().find(activity => activity.type === "tool-start");
  const describe = started && !started.summary.endsWith(" started") ? clean(started.summary, 256) : undefined;
  switch (agent.phase) {
    case "tool":
      if (describe && progress.currentTool && describe.startsWith(`${progress.currentTool} `)) return describe;
      return progress.currentTool ? clean(`running ${progress.currentTool}`, 256) : "running a tool";
    case "model": return "thinking";
    case "retrying": return `retrying${progress.retries ? ` (${progress.retries})` : ""}`;
    case "starting": return "starting";
    default: {
      // Between events: name the last tool it reached for.
      const last = describe ?? [...agent.recentActivity].reverse()
        .filter(activity => activity.type === "tool-start" || activity.type === "tool-end")
        .map(activity => /^(.+) (?:started|finished|failed)$/u.exec(activity.summary)?.[1])
        .find(Boolean);
      const calls = progress.toolCount ? plural(progress.toolCount, "tool call") : undefined;
      return [calls, last ? `last ${clean(last, 64)}` : undefined].filter(Boolean).join(" · ") || undefined;
    }
  }
}

function agentProgress(agent: AgentTelemetry | undefined): string | undefined {
  return agent ? agentActivityText(agent) : undefined;
}

function effectProgress(
  run: WorkflowRunProjection,
  current: WorkflowOperationProjection | undefined,
): string | undefined {
  const activeOperationIds = new Set(run.operations
    .filter(operation =>
      operation.status === "running"
      || operation.status === "waiting")
    .map(operation => operation.operationId));
  if (activeOperationIds.size === 0) return undefined;
  const currentProgress = current && activeOperationIds.has(current.operationId)
    ? run.observability.effectProgress.find(value =>
        value.operationId === current.operationId)
    : undefined;
  const progress = currentProgress
    ?? [...run.observability.effectProgress]
      .filter(value => activeOperationIds.has(value.operationId))
      .sort((left, right) =>
        time(right.updatedAt) - time(left.updatedAt)
        || right.operationId.localeCompare(left.operationId))[0];
  if (!progress) return undefined;
  const counter = progress.current !== undefined
    && progress.total !== undefined
    ? ` ${progress.current}/${progress.total}`
    : progress.current !== undefined
      ? ` ${progress.current}`
      : progress.total !== undefined
        ? ` total ${progress.total}`
        : "";
  return progress.message
    ? `${clean(progress.message, 512)}${counter}`
    : counter.trim() || "working";
}

function activeExecutionDetail(
  run: WorkflowRunProjection,
  current: WorkflowOperationProjection | undefined,
): string | undefined {
  let activeAgentCount = 0;
  let selectedAttempt:
    | WorkflowRunProjection["observability"]["attempts"][number]
    | undefined;
  for (const attempt of run.observability.attempts) {
    if (!attempt.agent
      || (
        attempt.status !== "running"
        && attempt.status !== "waiting"
      )) {
      continue;
    }
    activeAgentCount++;
    const belongsToCurrent = current
      ? attempt.operationId === current.operationId
      : false;
    const selectedBelongsToCurrent = selectedAttempt
      && current
      ? selectedAttempt.operationId === current.operationId
      : false;
    if (
      !selectedAttempt
      || (belongsToCurrent && !selectedBelongsToCurrent)
      || (belongsToCurrent === Boolean(selectedBelongsToCurrent)
        && time(attempt.agent.updatedAt)
          > time(selectedAttempt.agent!.updatedAt))
    ) {
      selectedAttempt = attempt;
    }
  }
  const agent = selectedAttempt?.agent;
  const parts: string[] = [];
  const hostProgress = effectProgress(run, current);
  if (hostProgress) parts.push(hostProgress);
  const reportedAgentProgress = agentProgress(agent);
  if (reportedAgentProgress) parts.push(reportedAgentProgress);
  if (activeAgentCount > 1) parts.push(`${activeAgentCount} agents active`);
  return parts.length ? parts.join(" · ") : undefined;
}

function operationCount(run: WorkflowRunProjection): number {
  return Object.values(run.operationCounts)
    .reduce((total, count) => total + (count ?? 0), 0);
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function firstDistinct(
  headline: string,
  ...values: Array<string | undefined>
): string | undefined {
  for (const value of values) {
    const candidate = distinct(value, headline);
    if (candidate) return candidate;
  }
  return undefined;
}

function joinDistinctDetails(
  headline: string,
  ...values: Array<string | undefined>
): string | undefined {
  const details: string[] = [];
  const seen = new Set([headline.toLocaleLowerCase()]);
  for (const value of values) {
    if (!value) continue;
    const candidate = clean(value, 1_024);
    const identity = candidate.toLocaleLowerCase();
    if (seen.has(identity)) continue;
    seen.add(identity);
    details.push(candidate);
  }
  return details.length ? details.join(" · ") : undefined;
}

function distinct(value: string | undefined, other: string): string | undefined {
  if (!value) return undefined;
  const bounded = clean(value, 1_024);
  return bounded.toLocaleLowerCase() === other.toLocaleLowerCase()
    ? undefined
    : bounded;
}

function clean(value: unknown, maximum: number): string {
  return boundedWorkflowProjectionText(value, maximum);
}

function time(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
