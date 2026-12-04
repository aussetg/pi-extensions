import { Ajv } from "ajv";
import { compileSynchronousSchema } from "../utils/synchronous-schema.js";
import { canonicalJsonObject } from "../definition/canonical-json.js";
import type { ParsedWorkflow, WorkflowDescriptor } from "../definition/workflow-types.js";
import { WorkflowControlAuthorityRegistry } from "./control-authority.js";
import {
  evaluateWorkflowControl,
  type WorkflowHostFlow,
} from "./control-worker-host.js";
import {
  WorkflowSemanticEngine,
  isWorkflowControlBoundary,
  type WorkflowSemanticEffectAdapter,
  type WorkflowSemanticEngineFaultPoint,
  type WorkflowSemanticEngineOptions,
  type WorkflowSemanticRunOutcome,
  type WorkflowSequentialFlow,
} from "./semantic-engine.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseRevisionConflictError,
  workflowInvocationIdentityHash,
} from "../persistence/run-database.js";
import type { WorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import type { JsonSchema, JsonValue } from "../types.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import { WorkflowLaunchAuthority } from "./launch-authority.js";
import {
  WorkflowAgentEffectAdapter,
  WorkflowAskEffectAdapter,
  WorkflowCommandEffectAdapter,
  assertWorkflowStaticEffectResources,
  type WorkflowAgentEffectExecutor,
  type WorkflowAskExecutor,
  type WorkflowCommandEffectExecutor,
  type WorkflowStaticEffectResources,
} from "./effect-adapters.js";
import { WorkflowStructuralValueCodec } from "./structural-values.js";
import type {
  WorkflowWorklistState,
  WorkflowWorklistItemDefinition,
} from "./worklist-contract.js";

export interface WorkflowExecutableRuntimeOptions {
  /** One owner-issued SDK per process; structured lanes are scheduled serially. */
  workflow: ParsedWorkflow;
  invocation: WorkflowInvocationSnapshot;
  database: WorkflowRunDatabase;
  authority: WorkflowControlAuthorityRegistry;
  artifacts: WorkflowArtifactStore;
  launchAuthority: WorkflowLaunchAuthority;
  resources: WorkflowStaticEffectResources;
  agent?: WorkflowAgentEffectExecutor;
  command?: WorkflowCommandEffectExecutor;
  ask?: WorkflowAskExecutor;
  experimentAdapters?: readonly WorkflowSemanticEffectAdapter[];
  signal?: AbortSignal;
  operationAdmissionLimit?: number;
  segmentTimeoutMs?: number;
  now?: () => Date;
  faultInjector?: (
    point: WorkflowSemanticEngineFaultPoint,
    operation?: import("../persistence/run-database-types.js").WorkflowOperationRecord,
  ) => void | Promise<void>;
  workspaceStructure?: NonNullable<
    WorkflowSemanticEngineOptions["workspaceStructure"]
  >;
}

/** Connect the reviewed control process to the cursor engine and effect adapters. */
export class WorkflowExecutableRuntime {
  private signal?: AbortSignal;
  private readonly worklistOccurrences = new Map<string, number>();
  private activeWorklist?: {
    state: WorkflowWorklistState;
    encountered: Set<string>;
  };

  constructor(private readonly options: WorkflowExecutableRuntimeOptions) {
    if (process.geteuid?.() === 0) throw new Error("Workflow semantics must run unprivileged");
    assertWorkflowStaticEffectResources(options.workflow, options.resources);
    if (options.database.readRun().workflow.sourceHash !== options.workflow.sourceHash
      || options.database.readRun().workflow.definitionHash !== options.resources.definitionHash
      || options.database.readRun().invocationHash !== workflowInvocationIdentityHash(options.invocation)
      || options.invocation.sourceHash !== options.workflow.sourceHash
      || options.invocation.definitionHash !== options.resources.definitionHash
      || options.database.readRun().staticResourcesHash !== options.resources.hash
      || options.artifacts.database !== options.database
      || options.artifacts.runId !== options.database.readRun().runId
      || options.launchAuthority.authority !== options.authority) {
      throw new Error("Workflow executable runtime authority differs from its run");
    }
    if (!options.database.readCompletionIntent()) this.requireExecutors();
  }

  async run(): Promise<WorkflowSemanticRunOutcome> {
    const completion = this.options.database.readCompletionIntent();
    if (completion) validateSchema(this.options.workflow.metadata.output, completion.result, "saved workflow output");
    this.worklistOccurrences.clear();
    this.activeWorklist = undefined;
    const adapters = this.adapters();
    const control = new AbortController();
    this.signal = this.options.signal
      ? AbortSignal.any([control.signal, this.options.signal]) : control.signal;
    const engine = new WorkflowSemanticEngine(this.options.database, adapters, {
      structuralValues: new WorkflowStructuralValueCodec(),
      signal: this.signal,
      ...(this.options.operationAdmissionLimit !== undefined
        ? { operationAdmissionLimit: this.options.operationAdmissionLimit } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
      ...(this.options.faultInjector ? { faultInjector: this.options.faultInjector } : {}),
      ...(this.options.workspaceStructure
        ? { workspaceStructure: this.options.workspaceStructure }
        : {}),
    });
    const outcome = await engine.run(async semantic => {
      const result = await evaluateWorkflowControl({
        workflow: this.options.workflow,
        flow: this.hostFlow(semantic),
        args: this.options.invocation.input,
        snapshot: this.options.launchAuthority.snapshot,
        authority: this.options.authority,
        signal: this.signal!,
        onControlFailure: error => control.abort(error),
        rootContext: engine.currentControlContext(),
        currentContext: () => engine.currentControlContext(),
        runInContext: (context, body) => engine.runInControlContext(context, body),
        ...(this.options.segmentTimeoutMs !== undefined ? { segmentTimeoutMs: this.options.segmentTimeoutMs } : {}),
      });
      validateSchema(this.options.workflow.metadata.output, result, "workflow output");
      return result as JsonValue;
    });
    return outcome;
  }

  private hostFlow(semantic: WorkflowSequentialFlow): WorkflowHostFlow {
    return {
      parallel: async (sourceSite, branchesValue, optionsValue) => {
        const branches = callbackRecord(branchesValue, "parallel branches");
        const options = structuredOptions(optionsValue);
        return await semantic.parallel(
          Object.fromEntries(Object.entries(branches).map(([key, body]) => [
            key,
            async () => await body(),
          ])),
          { sourceSite, ...options },
        );
      },
      map: async (sourceSite, itemsValue, bodyValue, optionsValue) => {
        if (!Array.isArray(itemsValue) || typeof bodyValue !== "function") {
          throw new TypeError("Workflow map arguments are invalid");
        }
        const options = plainRecord(optionsValue, "workflow map options");
        if (typeof options.key !== "function") throw new TypeError("Workflow map key must be a callback");
        return await semantic.map(
          itemsValue as JsonValue[],
          async (item, index) => await (bodyValue as (item: JsonValue, index: number) => Promise<unknown>)(item, index),
          {
            sourceSite,
            key: async (item, index) => await (options.key as (item: JsonValue, index: number) => Promise<string>)(item, index),
            ...structuredOptions(options),
          },
        );
      },
      unroll: async (
        sourceSite,
        itemsValue,
        bodyValue,
        optionsValue,
      ) => await this.unroll(
        sourceSite,
        itemsValue,
        bodyValue,
        optionsValue,
      ),
      item: async (sourceSite, keyValue, bodyValue) => await this.worklistItem(
        sourceSite,
        keyValue,
        bodyValue,
      ),
      agent: async (sourceSite, task, invocationValue) => {
        const descriptor = this.descriptor(task, sourceSite, "agent-task");
        const invocation = plainRecord(invocationValue, "workflow agent invocation");
        return await semantic.effect("agent", {
          sourceSite,
          descriptorSourceSite: descriptor.identity.sourceSite,
          ...(typeof invocation.title === "string" ? { title: invocation.title } : {}),
          input: {
            descriptorSourceSite: descriptor.identity.sourceSite,
            prompt: invocation.prompt,
          },
        });
      },
      command: async (sourceSite, task, invocationValue) => {
        const descriptor = this.descriptor(task, sourceSite, "command-task");
        const invocation = invocationValue === undefined
          ? {} : plainRecord(invocationValue, "workflow command invocation");
        return await semantic.effect("command", {
          sourceSite,
          descriptorSourceSite: descriptor.identity.sourceSite,
          ...(typeof invocation.title === "string" ? { title: invocation.title } : {}),
          input: {
            descriptorSourceSite: descriptor.identity.sourceSite,
            args: invocation.args ?? {},
          },
        });
      },
      ask: async (sourceSite, requestValue) => {
        const request = plainRecord(requestValue, "workflow ask request");
        return await semantic.effect("ask", {
          sourceSite,
          ...(typeof request.title === "string" ? { title: request.title } : {}),
          input: {
            prompt: request.prompt,
            responseSchema: canonicalJsonObject(request.response, schemaLimits()),
            ...(request.title !== undefined ? { title: request.title } : {}),
          },
        });
      },
      measureProposal: async (
        sourceSite,
        profile,
        metrics,
        sampling,
        writePaths,
      ) => await semantic.effect("measure", {
        sourceSite,
        input: {
          operationSite: sourceSite,
          profile,
          metrics,
          sampling,
          writePaths,
        },
      }),
      settleExperiment: async (sourceSite, requestValue) => {
        const request = exactRecord(
          requestValue,
          new Set(["measurement", "disposition", "report"]),
          "workflow experiment settlement",
        );
        return await semantic.effect("record-experiment", {
          sourceSite,
          input: {
            measurement: request.measurement,
            disposition: request.disposition,
            report: request.report,
          },
        });
      },
    };
  }

  private descriptor<K extends WorkflowDescriptor["kind"]>(
    value: unknown,
    operationSite: string,
    kind: K,
  ): Extract<WorkflowDescriptor, { kind: K }> {
    const description = this.options.authority.describe(value);
    const reviewed = this.options.workflow.operations.find(site => site.sourceSite === operationSite);
    const identity = description?.family === "descriptor"
      ? description.identity as import("../definition/workflow-language.js").WorkflowDescriptorIdentity
      : undefined;
    if (!description || !identity || identity.kind !== kind
      || reviewed?.descriptorSourceSite !== identity.sourceSite) {
      throw new TypeError(`Workflow flow.${kind === "agent-task" ? "agent" : "command"} descriptor authority is invalid`);
    }
    const descriptor = this.options.workflow.descriptors.find(
      entry => entry.identity.sourceSite === identity.sourceSite,
    );
    if (!descriptor || descriptor.kind !== kind
      || descriptor.identity.definitionHash !== identity.definitionHash) {
      throw new TypeError("Workflow descriptor differs from static review");
    }
    return descriptor as Extract<WorkflowDescriptor, { kind: K }>;
  }

  private async unroll(
    sourceSite: string,
    itemsValue: unknown,
    bodyValue: unknown,
    optionsValue: unknown,
  ): Promise<unknown> {
    if (this.activeWorklist) {
      throw new TypeError("Workflow worklists may not be nested");
    }
    if (typeof bodyValue !== "function") {
      throw new TypeError("Workflow unroll body must be a callback");
    }
    const items = worklistItems(itemsValue);
    const options = optionsValue === undefined
      ? {}
      : exactRecord(
          optionsValue,
          new Set(["title"]),
          "workflow unroll options",
        );
    if (options.title !== undefined && typeof options.title !== "string") {
      throw new TypeError("Workflow unroll title must be text");
    }
    const occurrence = this.worklistOccurrences.get(sourceSite) ?? 0;
    this.worklistOccurrences.set(sourceSite, occurrence + 1);
    const state = this.worklistMutation(revision =>
      this.options.database.registerWorklist({
        expectedRevision: revision,
        sourceSite,
        occurrence,
        ...(typeof options.title === "string" ? { title: options.title } : {}),
        items,
        at: this.worklistTime(),
      }));
    const context = { state, encountered: new Set<string>() };
    this.activeWorklist = context;
    try {
      const result = await (
        bodyValue as () => Promise<unknown>
      )();
      context.state = this.worklistMutation(revision =>
        this.options.database.settleWorklist({
          expectedRevision: revision,
          worklistId: context.state.worklistId,
          status: "completed",
          at: this.worklistTime(),
        }));
      return result;
    } catch (error) {
      if (isWorkflowControlBoundary(error) || this.signal?.aborted) throw error;
      try {
        context.state = this.worklistMutation(revision =>
          this.options.database.settleWorklist({
            expectedRevision: revision,
            worklistId: context.state.worklistId,
            status: "failed",
            at: this.worklistTime(),
          }));
      } catch (settlementError) {
        throw new AggregateError(
          [error, settlementError],
          "Workflow worklist failure could not be settled",
        );
      }
      throw error;
    } finally {
      this.activeWorklist = undefined;
    }
  }

  private async worklistItem(
    _sourceSite: string,
    keyValue: unknown,
    bodyValue: unknown,
  ): Promise<unknown> {
    const context = this.activeWorklist;
    if (!context) {
      throw new TypeError(
        "Workflow flow.item is available only inside flow.unroll",
      );
    }
    if (typeof keyValue !== "string" || typeof bodyValue !== "function") {
      throw new TypeError("Workflow item arguments are invalid");
    }
    if (context.encountered.has(keyValue)) {
      throw new TypeError(
        `Workflow worklist item ${keyValue} was entered more than once`,
      );
    }
    context.encountered.add(keyValue);
    context.state = this.worklistMutation(revision =>
      this.options.database.startWorklistItem({
        expectedRevision: revision,
        worklistId: context.state.worklistId,
        key: keyValue,
        at: this.worklistTime(),
      }));
    try {
      const result = await (
        bodyValue as () => Promise<unknown>
      )();
      context.state = this.worklistMutation(revision =>
        this.options.database.settleWorklistItem({
          expectedRevision: revision,
          worklistId: context.state.worklistId,
          key: keyValue,
          status: "completed",
          at: this.worklistTime(),
        }));
      return result;
    } catch (error) {
      if (isWorkflowControlBoundary(error) || this.signal?.aborted) throw error;
      try {
        context.state = this.worklistMutation(revision =>
          this.options.database.settleWorklistItem({
            expectedRevision: revision,
            worklistId: context.state.worklistId,
            key: keyValue,
            status: "failed",
            at: this.worklistTime(),
          }));
      } catch (settlementError) {
        throw new AggregateError(
          [error, settlementError],
          "Workflow worklist item failure could not be settled",
        );
      }
      throw error;
    }
  }

  private worklistMutation<T>(
    mutate: (revision: number) => T,
  ): T {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        return mutate(this.options.database.readRun().revision);
      } catch (error) {
        if (!(error instanceof WorkflowRunDatabaseRevisionConflictError)
          || attempt === 7) {
          throw error;
        }
      }
    }
    throw new Error("Workflow worklist mutation retry exhausted");
  }

  private worklistTime(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  private adapters() {
    const common = {
      database: this.options.database,
      artifacts: this.options.artifacts,
      launchAuthority: this.options.launchAuthority,
      workflow: this.options.workflow,
      resources: this.options.resources,
      ...(this.options.now ? { now: this.options.now } : {}),
    };
    return [
      ...(this.options.agent ? [new WorkflowAgentEffectAdapter({ ...common, executor: this.options.agent })] : []),
      ...(this.options.command ? [new WorkflowCommandEffectAdapter({ ...common, executor: this.options.command })] : []),
      ...(this.options.ask ? [new WorkflowAskEffectAdapter({ ...common, executor: this.options.ask })] : []),
      ...(this.options.experimentAdapters ?? []),
    ];
  }

  private requireExecutors(): void {
    const methods = new Set(this.options.workflow.operations.map(site => site.method));
    for (const [method, available] of [
      ["agent", Boolean(this.options.agent)],
      ["command", Boolean(this.options.command)],
      ["ask", Boolean(this.options.ask)],
      [
        "measureProposal",
        Boolean(this.options.experimentAdapters?.some(
          adapter => adapter.kind === "measure",
        )),
      ],
      [
        "settleExperiment",
        Boolean(this.options.experimentAdapters?.some(
          adapter => adapter.kind === "record-experiment",
        )),
      ],
    ] as const) {
      if (methods.has(method) && !available) throw new Error(`Workflow ${method} executor is unavailable`);
    }
  }
}

function callbackRecord(value: unknown, label: string): Record<string, () => Promise<unknown>> {
  const record = plainRecord(value, `workflow ${label}`);
  for (const [key, entry] of Object.entries(record)) {
    if (typeof entry !== "function") throw new TypeError(`Workflow ${label} ${key} is not a callback`);
  }
  return record as Record<string, () => Promise<unknown>>;
}

function structuredOptions(value: unknown): {
  title?: string;
  concurrency?: number;
  errors?: "fail-fast" | "collect";
} {
  if (value === undefined) return {};
  const record = plainRecord(value, "workflow structured options");
  const result: {
    title?: string;
    concurrency?: number;
    errors?: "fail-fast" | "collect";
  } = {};
  if (record.title !== undefined) {
    if (typeof record.title !== "string") {
      throw new TypeError("Workflow structured title must be text");
    }
    result.title = record.title;
  }
  if (record.concurrency !== undefined) {
    if (!Number.isSafeInteger(record.concurrency) || (record.concurrency as number) < 1) {
      throw new TypeError("Workflow concurrency must be a positive integer");
    }
    result.concurrency = record.concurrency as number;
  }
  if (record.errors !== undefined) {
    if (record.errors !== "fail-fast" && record.errors !== "collect") {
      throw new TypeError("Workflow structured errors policy is invalid");
    }
    result.errors = record.errors;
  }
  return result;
}

function validateSchema(schema: JsonSchema, value: unknown, label: string): void {
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  const validate = compileSynchronousSchema(ajv, schema);
  if (!validate(value)) throw new TypeError(`Invalid workflow ${label}: ${ajv.errorsText(validate.errors)}`);
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function exactRecord(
  value: unknown,
  allowed: ReadonlySet<string>,
  label: string,
): Record<string, unknown> {
  const record = plainRecord(value, label);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new TypeError(`${label} contains unknown field ${key}`);
    }
  }
  return record;
}

function worklistItems(
  value: unknown,
): WorkflowWorklistItemDefinition[] {
  if (!Array.isArray(value)) {
    throw new TypeError("Workflow unroll items must be an array");
  }
  return value.map((entry, index) => {
    const item = exactRecord(
      entry,
      new Set(["key", "label"]),
      `workflow unroll item ${index}`,
    );
    if (typeof item.key !== "string" || typeof item.label !== "string") {
      throw new TypeError(
        `Workflow unroll item ${index} requires text key and label`,
      );
    }
    return { key: item.key, label: item.label };
  });
}

function schemaLimits() {
  return { maxBytes: 1024 * 1024, maxDepth: 48, maxNodes: 50_000, maxStringScalars: 100_000 };
}
