import { Ajv } from "ajv";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import { boundedWorkflowProjectionText } from "../projection/run-projection.js";
import type {
  WorkflowDefinitionReviewProjection,
  WorkflowRunProjection,
} from "../projection/types.js";
import type {
  WorkflowHumanChallenge,
  WorkflowNamedClient,
  WorkflowRunSummary,
} from "../runtime/named-workflow-types.js";
import type { JsonObject, JsonSchema, JsonValue } from "../types.js";
import { renderApplyApprovalConfirmation } from "./flow-confirmations.js";
import {
  showWorkflowApplyApproval,
  type WorkflowApplyDecision,
} from "./workflow-approval-dialog.js";
import type {
  WorkflowConsoleAction,
  WorkflowConsoleAttention,
  WorkflowConsoleSnapshot,
} from "./workflow-console.js";

const REPLAY_REUSE = "Replay with durable prefix reuse";
const REPLAY_FRESH = "Start fresh without reuse";
const REPLAY_CANCEL = "Cancel";
const APPLY_APPROVE = "Approve exact candidate and apply";
const APPLY_REJECT = "Reject candidate";
const APPLY_LEAVE = "Leave waiting";
const BLOCKED_STOP = "Stop run";
const BLOCKED_LEAVE = "Leave waiting";

export type WorkflowConsoleActionOutcome =
  | { status: "committed"; message: string; runId?: string }
  | { status: "cancelled" | "unchanged" | "busy" | "failed"; message: string };

export interface WorkflowConsoleActionDispatcherOptions {
  workflows: WorkflowNamedClient;
  context: ExtensionContext;
  /**
   * Must return a fresh, project-scoped snapshot. The dispatcher resolves every
   * intent through it before touching an authoritative service.
   */
  readSnapshot: () => Promise<WorkflowConsoleSnapshot>;
  /** Receives a best-effort refresh after a committed action. */
  onSnapshot?: (snapshot: WorkflowConsoleSnapshot) => void | Promise<void>;
}

/**
 * Resolves inert console intents through the existing authoritative services.
 *
 * Dialogs are intentionally run by the host after the custom console component
 * has yielded focus. Pi's built-in dialogs replace the editor container and
 * must not be nested inside an active non-overlay custom component.
 */
export class WorkflowConsoleActionDispatcher {
  private readonly workflows: WorkflowNamedClient;
  private readonly context: ExtensionContext;
  private readonly readSnapshot: () => Promise<WorkflowConsoleSnapshot>;
  private readonly onSnapshot?: (snapshot: WorkflowConsoleSnapshot) => void | Promise<void>;
  private busy = false;

  constructor(options: WorkflowConsoleActionDispatcherOptions) {
    this.workflows = options.workflows;
    this.context = options.context;
    this.readSnapshot = options.readSnapshot;
    this.onSnapshot = options.onSnapshot;
  }

  async dispatch(action: WorkflowConsoleAction): Promise<WorkflowConsoleActionOutcome> {
    if (this.busy) {
      const outcome = {
        status: "busy",
        message: "Another workflow action is already in progress",
      } as const;
      this.notify(outcome.message, "warning");
      return outcome;
    }

    this.busy = true;
    try {
      if (action.kind === "launch") {
        await this.workflows.refreshDefinitions(this.context);
      }
      const snapshot = await this.readSnapshot();
      const outcome = await this.route(action, snapshot);
      if (outcome.status === "committed") {
        this.notify(outcome.message, "info");
        await this.refreshAfterCommit();
      } else if (outcome.status === "unchanged") {
        this.notify(outcome.message, "warning");
      }
      return outcome;
    } catch (error) {
      const outcome = {
        status: "failed",
        message: safeError(error),
      } as const;
      this.notify(outcome.message, "error");
      return outcome;
    } finally {
      this.busy = false;
    }
  }

  private async route(
    action: WorkflowConsoleAction,
    snapshot: WorkflowConsoleSnapshot,
  ): Promise<WorkflowConsoleActionOutcome> {
    if (action.kind === "launch") {
      return await this.launch(
        requireDefinition(snapshot, action.workflowId),
      );
    }
    if (action.kind === "review") {
      const attention = requireAttention(snapshot, action.attentionId);
      if (action.runId && attention.runId !== action.runId) {
        throw new Error("Workflow attention selection is stale");
      }
      return await this.review(attention, snapshot);
    }

    const run = requireRun(snapshot, action.runId);
    if (action.kind === "pause") {
      if (run.status !== "queued" && run.status !== "running") {
        throw new Error(`Workflow run is ${run.status}, not active`);
      }
      return committedSummary("Pause", await this.workflows.pause(run.runId, this.context));
    }
    if (action.kind === "resume") {
      if (run.status !== "paused") {
        throw new Error(`Workflow run is ${run.status}, not paused`);
      }
      return committedSummary("Resume", await this.workflows.resume(run.runId, this.context));
    }
    if (action.kind === "stop") return await this.stop(run);
    return await this.replay(run);
  }

  private async launch(
    definition: WorkflowDefinitionReviewProjection,
  ): Promise<WorkflowConsoleActionOutcome> {
    const edited = await editJson({
      context: this.context,
      title: `Launch ${definition.title ?? definition.name}`,
      label: `${definition.workflowId} input`,
      schema: definition.inputSchema,
      maximumBytes: DEFINITION_LIMITS.invocationBytes,
      objectRequired: true,
    });
    if (!edited.committed) {
      return { status: "cancelled", message: "Workflow launch cancelled" };
    }

    const capabilities = definition.authority.capabilities.length
      ? definition.authority.capabilities.join(" · ")
      : "no effects";
    const confirmed = await this.context.ui.confirm(
      `Start ${definition.title ?? definition.name}?`,
      [
        definition.workflowId,
        `authority   ${capabilities}`,
        `concurrency ${definition.concurrency ?? 1}`,
        "ownership   durable systemd run",
        "presentation start and return to the workflow console",
      ].join("\n"),
    );
    if (!confirmed) {
      return { status: "cancelled", message: "Workflow launch cancelled" };
    }

    const result = await this.workflows.invoke(
      {
        name: definition.workflowId,
        args: edited.value as JsonObject,
        mode: "async",
      },
      "user",
      this.context,
    );
    return {
      status: "committed",
      message: `Started ${result.summary.workflowId} (${result.summary.shortRunId})`,
      runId: result.runId,
    };
  }

  private async stop(
    run: WorkflowRunProjection,
  ): Promise<WorkflowConsoleActionOutcome> {
    if (terminal(run.status)) {
      throw new Error(`Workflow run is already ${run.status}`);
    }
    const confirmed = await this.context.ui.confirm(
      `Stop ${run.title ?? run.workflowName}?`,
      [
        `${run.workflowId} · ${run.shortRunId}`,
        `status ${run.status} · revision ${run.revision}`,
        "Active effects will be stopped. Durable evidence will be retained.",
      ].join("\n"),
    );
    if (!confirmed) {
      return { status: "cancelled", message: "Workflow stop cancelled" };
    }
    return committedSummary("Stop", await this.workflows.stop(run.runId, this.context));
  }

  private async replay(
    run: WorkflowRunProjection,
  ): Promise<WorkflowConsoleActionOutcome> {
    if (!terminal(run.status)) {
      throw new Error(`Workflow run is ${run.status}, not terminal`);
    }
    const choice = await this.context.ui.select(
      `Replay ${run.title ?? run.workflowName} · ${run.shortRunId}`,
      [REPLAY_REUSE, REPLAY_FRESH, REPLAY_CANCEL],
    );
    if (choice === undefined || choice === REPLAY_CANCEL) {
      return { status: "cancelled", message: "Workflow replay cancelled" };
    }
    if (choice !== REPLAY_REUSE && choice !== REPLAY_FRESH) {
      throw new Error("Unknown workflow replay choice");
    }
    const result = await this.workflows.replay(
      {
        sourceRunRef: run.runId,
        mode: "async",
        fresh: choice === REPLAY_FRESH,
      },
      "user",
      this.context,
    );
    return {
      status: "committed",
      message: `Started replay ${result.summary.workflowId} (${result.summary.shortRunId})`,
      runId: result.runId,
    };
  }

  private async review(
    attention: WorkflowConsoleAttention,
    snapshot: WorkflowConsoleSnapshot,
  ): Promise<WorkflowConsoleActionOutcome> {
    if (!attention.runId) {
      throw new Error("Workflow attention has no run identity");
    }
    const run = requireRun(snapshot, attention.runId);
    if (attention.kind === "ask") return await this.reviewAsk(attention, run);
    if (attention.kind === "apply") return await this.reviewApply(attention, run);
    if (attention.kind === "failure") return await this.replay(run);
    return await this.reviewBlocked(attention, run);
  }

  private async reviewAsk(
    attention: WorkflowConsoleAttention,
    run: WorkflowRunProjection,
  ): Promise<WorkflowConsoleActionOutcome> {
    const prepared = await this.freshChallenge(attention, run, "ask");
    const responseSchema = plainObject(prepared.request.responseSchema);
    if (!responseSchema) {
      throw new Error("Workflow ask has no readable response schema");
    }
    const prompt = textField(prepared.request, "prompt")
      ?? "Workflow asks for human input";
    const edited = await editJson({
      context: this.context,
      title: textField(prepared.request, "title") ?? "Workflow input",
      label: prompt,
      schema: responseSchema,
      maximumBytes: DEFINITION_LIMITS.structuralValueBytes,
      objectRequired: false,
    });
    if (!edited.committed) {
      return { status: "cancelled", message: "Workflow response left waiting" };
    }
    const summary = await this.workflows.respond(
      run.runId,
      prepared.interactionId,
      prepared.token,
      edited.value,
      this.context,
    );
    return committedSummary("Response", summary);
  }

  private async reviewApply(
    attention: WorkflowConsoleAttention,
    run: WorkflowRunProjection,
  ): Promise<WorkflowConsoleActionOutcome> {
    const prepared = await this.freshChallenge(attention, run, "apply");
    const projection = await this.workflows.open(run.runId, this.context);
    if (projection.runId !== prepared.summary.runId
      || projection.revision !== prepared.summary.revision) {
      throw new Error("Workflow apply review changed while it was being prepared");
    }
    const decision = await this.applyDecision(projection, prepared);
    if (decision === "leave") {
      return { status: "cancelled", message: "Workflow apply left waiting" };
    }
    const summary = await this.workflows.decideApproval(
      run.runId,
      decision,
      prepared.token,
      this.context,
    );
    return committedSummary(
      decision === "approve" ? "Apply approval" : "Apply rejection",
      summary,
    );
  }

  private async applyDecision(
    projection: WorkflowRunProjection,
    prepared: WorkflowHumanChallenge,
  ): Promise<WorkflowApplyDecision> {
    if (typeof this.context.ui.custom === "function") {
      return await showWorkflowApplyApproval(
        this.context,
        projection,
        prepared,
      );
    }

    // Text-mode fallback retained for hosts without custom TUI support.
    const review = renderApplyApprovalConfirmation(
      projection,
      prepared.token,
      "approve",
    ).join("\n");
    const choice = await this.context.ui.select(
      `Review exact apply\n${review}`,
      [APPLY_APPROVE, APPLY_REJECT, APPLY_LEAVE],
    );
    if (choice === undefined || choice === APPLY_LEAVE) return "leave";
    if (choice === APPLY_APPROVE) return "approve";
    if (choice === APPLY_REJECT) return "reject";
    throw new Error("Unknown workflow apply decision");
  }

  private async reviewBlocked(
    attention: WorkflowConsoleAttention,
    run: WorkflowRunProjection,
  ): Promise<WorkflowConsoleActionOutcome> {
    if (terminal(run.status)) {
      return {
        status: "unchanged",
        message: `Workflow run is already ${run.status}`,
      };
    }
    const choice = await this.context.ui.select(
      `${attention.title}\n${attention.summary}`,
      [BLOCKED_STOP, BLOCKED_LEAVE],
    );
    if (choice === undefined || choice === BLOCKED_LEAVE) {
      return { status: "cancelled", message: "Workflow left waiting" };
    }
    if (choice !== BLOCKED_STOP) throw new Error("Unknown blocked workflow choice");
    return await this.stop(run);
  }

  private async freshChallenge(
    attention: WorkflowConsoleAttention,
    run: WorkflowRunProjection,
    kind: "ask" | "apply",
  ): Promise<WorkflowHumanChallenge> {
    const prepared = await this.workflows.humanChallenge(
      run.runId,
      kind,
      this.context,
    );
    if (prepared.summary.runId !== run.runId || prepared.kind !== kind) {
      throw new Error("Workflow interaction differs from the selected attention");
    }
    if (attention.interactionId
      && prepared.interactionId !== attention.interactionId) {
      throw new Error("Workflow interaction changed before review");
    }
    return prepared;
  }

  private async refreshAfterCommit(): Promise<void> {
    try {
      const snapshot = await this.readSnapshot();
      await this.onSnapshot?.(snapshot);
    } catch (error) {
      this.notify(
        `Workflow action committed; console refresh failed: ${safeError(error)}`,
        "warning",
      );
    }
  }

  private notify(
    message: string,
    level: "info" | "warning" | "error",
  ): void {
    try {
      this.context.ui.notify(
        boundedWorkflowProjectionText(message, 2_048),
        level,
      );
    } catch {
      // Presentation failures never replace an authoritative action outcome.
    }
  }
}

interface JsonEditorOptions {
  context: ExtensionContext;
  title: string;
  label: string;
  schema: JsonSchema;
  maximumBytes: number;
  objectRequired: boolean;
}

type JsonEditorResult =
  | { committed: false }
  | { committed: true; value: JsonValue };

async function editJson(options: JsonEditorOptions): Promise<JsonEditorResult> {
  const ajv = new Ajv({
    strict: false,
    allErrors: true,
    allowUnionTypes: true,
    validateFormats: false,
  });
  const validate = ajv.compile(options.schema);
  let source = JSON.stringify(defaultJsonValue(options.schema), null, 2);
  for (;;) {
    const edited = await options.context.ui.editor(
      boundedWorkflowProjectionText(options.title, 192),
      source,
    );
    if (edited === undefined) return { committed: false };
    source = edited;
    let value: JsonValue;
    let issue: string | undefined;
    if (Buffer.byteLength(edited) > options.maximumBytes) {
      issue = `${options.label} exceeds ${options.maximumBytes} bytes`;
    } else {
      try {
        value = JSON.parse(edited) as JsonValue;
        if (options.objectRequired && !plainObject(value)) {
          issue = `${options.label} must be a JSON object`;
        } else if (!validate(value)) {
          issue = `${options.label} is invalid: ${ajv.errorsText(validate.errors)}`;
        } else {
          return { committed: true, value };
        }
      } catch (error) {
        issue = `${options.label} is not valid JSON: ${safeError(error)}`;
      }
    }
    options.context.ui.notify(
      boundedWorkflowProjectionText(issue, 2_048),
      "warning",
    );
  }
}

function defaultJsonValue(schema: JsonSchema, depth = 0): JsonValue {
  if (depth >= 16) return null;
  if (isJsonValue(schema.default)) return structuredClone(schema.default);
  if (isJsonValue(schema.const)) return structuredClone(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length
    && isJsonValue(schema.enum[0])) {
    return structuredClone(schema.enum[0]);
  }
  const alternative = firstSchema(schema.oneOf) ?? firstSchema(schema.anyOf);
  if (alternative) return defaultJsonValue(alternative, depth + 1);

  const type = Array.isArray(schema.type)
    ? schema.type.find(value => value !== "null")
    : schema.type;
  if (type === "object" || (type === undefined && plainObject(schema.properties))) {
    const properties = plainObject(schema.properties) ?? {};
    const required = new Set(
      Array.isArray(schema.required)
        ? schema.required.filter((value): value is string =>
          typeof value === "string")
        : [],
    );
    const result = Object.create(null) as JsonObject;
    for (const [name, candidate] of Object.entries(properties)) {
      const property = plainObject(candidate);
      if (!property) continue;
      if (required.has(name) || property.default !== undefined) {
        result[name] = defaultJsonValue(property, depth + 1);
      }
    }
    return result;
  }
  if (type === "array") {
    const item = plainObject(schema.items);
    const count = typeof schema.minItems === "number"
      && Number.isSafeInteger(schema.minItems)
      ? Math.max(0, Math.min(16, schema.minItems))
      : 0;
    return item
      ? Array.from({ length: count }, () => defaultJsonValue(item, depth + 1))
      : [];
  }
  if (type === "boolean") return false;
  if (type === "integer" || type === "number") {
    return typeof schema.minimum === "number" && Number.isFinite(schema.minimum)
      ? schema.minimum
      : 0;
  }
  if (type === "null") return null;
  return "";
}

function firstSchema(value: JsonValue | undefined): JsonSchema | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const candidate of value) {
    const schema = plainObject(candidate);
    if (schema) return schema;
  }
  return undefined;
}

function requireRun(
  snapshot: WorkflowConsoleSnapshot,
  runId: string,
): WorkflowRunProjection {
  const run = snapshot.runs.find(candidate => candidate.runId === runId);
  if (!run) {
    throw new Error("Workflow run is no longer available in this project console");
  }
  return run;
}

function requireDefinition(
  snapshot: WorkflowConsoleSnapshot,
  workflowId: string,
): WorkflowDefinitionReviewProjection {
  const definition = snapshot.definitions.find(candidate =>
    candidate.workflowId === workflowId);
  if (!definition) {
    throw new Error("Workflow definition is no longer available in this project console");
  }
  return definition;
}

function requireAttention(
  snapshot: WorkflowConsoleSnapshot,
  attentionId: string,
): WorkflowConsoleAttention {
  const attention = snapshot.attention.find(candidate =>
    candidate.id === attentionId);
  if (!attention) {
    throw new Error("Workflow attention changed before the action began");
  }
  return attention;
}

function committedSummary(
  action: string,
  summary: WorkflowRunSummary,
): WorkflowConsoleActionOutcome {
  return {
    status: "committed",
    message: `${action} committed for ${summary.workflowId} (${summary.shortRunId})`,
    runId: summary.runId,
  };
}

function terminal(status: WorkflowRunProjection["status"]): boolean {
  return status === "completed"
    || status === "failed"
    || status === "stopped";
}

function plainObject(value: JsonValue | undefined): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : undefined;
}

function textField(
  value: JsonObject,
  key: string,
): string | undefined {
  return typeof value[key] === "string"
    ? boundedWorkflowProjectionText(value[key], 32_000)
    : undefined;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null
    || typeof value === "string"
    || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!value || typeof value !== "object") return false;
  return Object.values(value).every(isJsonValue);
}

function safeError(error: unknown): string {
  return boundedWorkflowProjectionText(
    error instanceof Error ? error.message : String(error),
    2_048,
  );
}
