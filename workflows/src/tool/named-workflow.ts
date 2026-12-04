import { Type } from "typebox";
import { DEFINITION_LIMITS } from "../definition/limits.js";
import {
  WORKFLOW_RESOURCE_KEY,
  WORKFLOW_SAFE_PATH_KEY,
} from "../definition/workflow-schema.js";
import type { MeasurementProfileSnapshot } from "../measurements/profiles.js";
import type { WorkflowDefinitionRef } from "../registry/structured-workflows.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { WorkflowNamedClient } from "../runtime/named-workflow-types.js";
import { stableJson } from "../utils/stable-json.js";
import { truncateBytes } from "../utils/truncate.js";
import type { JsonObject, JsonSchema, JsonValue } from "../types.js";

export interface WorkflowNamedToolArguments {
  name: string;
  args: JsonObject;
  mode?: "await" | "async";
}

export interface WorkflowToolPresentationOwner {
  claimToolRun(runId: string): void;
  releaseToolRun(runId: string): void;
}

const resultHooks = new WeakSet<ExtensionAPI>();

/**
 * Build the session-local model tool schema after project trust and registries are known.
 */
export function workflowNamedToolParameters(options: {
  definitions: readonly WorkflowDefinitionRef[];
  measurementProfiles: readonly MeasurementProfileSnapshot[];
}) {
  const definitions = options.definitions.filter(definition => definition.exposure === "model")
    .sort((left, right) => left.id.localeCompare(right.id));
  const profileIds = [...new Set(options.measurementProfiles.map(profile => profile.id))].sort();
  const unambiguous = new Map<string, number>();
  for (const definition of options.definitions) {
    unambiguous.set(definition.name, (unambiguous.get(definition.name) ?? 0) + 1);
  }
  const branches = definitions.map(definition => ({
    type: "object",
    additionalProperties: false,
    required: ["name", "args"],
    properties: {
      name: {
        type: "string",
        enum: [definition.id, ...(unambiguous.get(definition.name) === 1 ? [definition.name] : [])],
        description: `Reviewed workflow ${definition.id}: ${definition.description}`,
      },
      args: presentInvocationSchema(definition.input, profileIds),
      mode: {
        type: "string",
        enum: ["await", "async"],
        description: "Wait until the run settles, or launch it in the background.",
      },
    },
  }));
  const schema = branches.length > 0
    ? {
        oneOf: branches,
        description: "Run one reviewed model-exposed workflow. Each branch is its exact installed input schema.",
      }
    : {
        type: "object",
        additionalProperties: false,
        not: {},
        description: "No workflows are currently exposed to the model.",
      };
  if (Buffer.byteLength(JSON.stringify(schema), "utf8") > DEFINITION_LIMITS.schemaBytes * 3) {
    throw new Error("Workflow model tool schema exceeds its session bound");
  }
  return Type.Unsafe<WorkflowNamedToolArguments>(schema);
}

export function registerWorkflowNamedTool(
  pi: ExtensionAPI,
  workflows: WorkflowNamedClient,
  options: { definitions: readonly WorkflowDefinitionRef[]; measurementProfiles: readonly MeasurementProfileSnapshot[] },
  presentation?: WorkflowToolPresentationOwner,
): void {
  if (!resultHooks.has(pi)) {
    pi.on("tool_result", event => {
      if (event.toolName !== "workflow" || !isFailedWorkflowResult(event.details)) return;
      return { isError: true };
    });
    resultHooks.add(pi);
  }
  const advertised = new Map<string, { definitionHash: string; policyHash: string }>();
  const visible = options.definitions.filter(definition => definition.exposure === "model");
  for (const definition of visible) {
    const binding = { definitionHash: definition.definitionHash, policyHash: definition.policy.hash };
    advertised.set(definition.id, binding);
    if (options.definitions.filter(candidate => candidate.name === definition.name).length === 1) {
      advertised.set(definition.name, binding);
    }
  }
  pi.registerTool({
    name: "workflow",
    label: "Workflow",
    description: "Run one reviewed TypeScript workflow by name. Arguments are validated against the exact installed definition.",
    promptSnippet: "Run a reviewed workflow by name.",
    promptGuidelines: [
      "Use workflow with a listed name and its exact argument schema.",
      "Use workflow mode=\"await\" unless the user requests background execution.",
    ],
    parameters: workflowNamedToolParameters(options),
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const mode = params.mode ?? "await";
      let ownedRunId: string | undefined;
      try {
        const binding = advertised.get(params.name);
        if (!binding) throw new Error("Workflow name was not advertised in this tool definition; refresh the workflow tool");
        const result = await workflows.invoke({
          name: params.name,
          args: params.args,
          mode,
        }, "model", ctx, {
          expectedDefinitionHash: binding.definitionHash,
          expectedPolicyHash: binding.policyHash,
          onStarted: summary => {
            if (mode !== "await") return;
            ownedRunId = summary.runId;
            try { presentation?.claimToolRun(summary.runId); } catch { /* best effort */ }
          },
          onUpdate: async summary => {
            if (signal?.aborted) return;
            let projection;
            try { projection = await workflows.open(summary.runId, ctx); }
            catch { /* retain a bounded summary when projection evidence is transiently unavailable */ }
            onUpdate?.({
              content: [{
                type: "text",
                text: `${summary.workflowId} (${summary.shortRunId}) · ${summary.status}`,
              }],
              details: {
                runId: summary.runId,
                status: summary.status,
                revision: summary.revision,
                ...(projection ? { projection } : {}),
              },
            });
          },
        });
        const projection = await workflows.open(result.runId, ctx);
        const text = truncateBytes(
          `${result.summary.workflowId} (${result.summary.shortRunId}) · ${result.status}${
            projection.projectionIssues.length ? " · evidence invalid" : ""
          }${
            projection.attention.length ? " · attention required" : ""
          }\n${stableJson({
            handoff: result.handoff,
            ...(result.result !== undefined ? { result: result.result } : {}),
            attention: projection.attention,
            projectionIssues: projection.projectionIssues,
          })}`,
          48 * 1024,
          "\n[… workflow result truncated; inspect the run by id …]",
        );
        return { content: [{ type: "text", text }], details: {
          runId: result.runId,
          status: result.status,
          handoff: result.handoff,
          projection,
          ...(result.result !== undefined ? { result: result.result } : {}),
        } };
      } finally {
        if (ownedRunId) {
          try { presentation?.releaseToolRun(ownedRunId); } catch { /* best effort */ }
        }
      }
    },
  });
}

function isFailedWorkflowResult(details: unknown): boolean {
  if (!details || typeof details !== "object" || Array.isArray(details)) return false;
  const projection = (details as { projection?: unknown }).projection;
  return Boolean(
    projection
    && typeof projection === "object"
    && !Array.isArray(projection)
    && ((projection as { status?: unknown }).status === "failed"
      || (Array.isArray((projection as { projectionIssues?: unknown }).projectionIssues)
        && (projection as { projectionIssues: unknown[] }).projectionIssues.length > 0)),
  );
}

function presentInvocationSchema(schema: JsonSchema, profileIds: readonly string[]): JsonSchema {
  const visit = (value: JsonValue): JsonValue => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    const record = value as JsonObject;
    if (record[WORKFLOW_RESOURCE_KEY] === "measurement-profile") {
      const description = typeof record.description === "string" ? `${record.description} ` : "";
      return {
        type: "string",
        enum: [...profileIds],
        description: `${description}Exact trusted measurement profile available in this session.`.trim(),
      };
    }
    const result: JsonObject = {};
    for (const [key, child] of Object.entries(record)) {
      if (key === WORKFLOW_RESOURCE_KEY || key === WORKFLOW_SAFE_PATH_KEY) continue;
      result[key] = visit(child);
    }
    return result;
  };
  return visit(structuredClone(schema) as JsonValue) as JsonSchema;
}
