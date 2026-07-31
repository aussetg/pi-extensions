import { Ajv } from "ajv";
import { canonicalJsonObject } from "../definition/canonical-json.js";
import type { ParsedWorkflow, WorkflowDescriptor } from "../definition/workflow-types.js";
import type { WorkflowCausalReplay } from "./causal-replay.js";
import { WorkflowControlAuthorityRegistry } from "./control-authority.js";
import {
  evaluateWorkflowControl,
  type WorkflowHostFlow,
} from "./control-worker-host.js";
import {
  WorkflowSemanticEngine,
  WorkflowSemanticEngineCrashError,
  type WorkflowSemanticEngineFaultPoint,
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
import type { HostCommandExecutor } from "../commands/executor.js";
import type { MeasurementEnvironmentProvider } from "../measurements/environment.js";
import { WorkflowMetricSetRuntime } from "../measurements/metric-set.js";
import {
  WorkflowExperimentEffectAdapter,
  WorkflowMeasurementEffectAdapter,
  type WorkflowMeasurementLaunchWorkspace,
} from "../measurements/adapter.js";
import { WorkflowEffectProductFactory } from "../artifacts/products.js";
import { workflowArtifactManifest } from "../artifacts/manifest.js";
import { WorkflowCandidateRuntime } from "../candidates/runtime.js";
import {
  WorkflowAcceptEffectAdapter,
  WorkflowAgentEffectAdapter,
  WorkflowApplyEffectAdapter,
  WorkflowAskEffectAdapter,
  WorkflowCommandEffectAdapter,
  WorkflowRejectEffectAdapter,
  WorkflowVerificationEffectAdapter,
  assertWorkflowStaticEffectResources,
  type WorkflowAgentEffectExecutor,
  type WorkflowApplyExecutor,
  type WorkflowAskExecutor,
  type WorkflowCommandEffectExecutor,
  type WorkflowMeasurementAuthorityResolver,
  type WorkflowStaticEffectResources,
  type WorkflowVerificationExecutor,
} from "./effect-adapters.js";
import { WorkflowStructuralValueCodec } from "./structural-values.js";
import type {
  WorkflowPresentationGroupState,
  WorkflowPresentationItemDefinition,
} from "./presentation-contract.js";

export interface WorkflowExecutableRuntimeOptions {
  workflow: ParsedWorkflow;
  invocation: WorkflowInvocationSnapshot;
  database: WorkflowRunDatabase;
  authority: WorkflowControlAuthorityRegistry;
  products: WorkflowEffectProductFactory;
  candidates: WorkflowCandidateRuntime;
  resources: WorkflowStaticEffectResources;
  agent?: WorkflowAgentEffectExecutor;
  command?: WorkflowCommandEffectExecutor;
  ask?: WorkflowAskExecutor;
  verification?: WorkflowVerificationExecutor;
  apply?: WorkflowApplyExecutor;
  measurements?: WorkflowMeasurementAuthorityResolver;
  metrics?: WorkflowMetricSetRuntime;
  measurement?: {
    executor: HostCommandExecutor;
    environment: MeasurementEnvironmentProvider;
    launchWorkspace: WorkflowMeasurementLaunchWorkspace;
  };
  replay?: WorkflowCausalReplay;
  signal?: AbortSignal;
  operationAdmissionLimit?: number;
  segmentTimeoutMs?: number;
  now?: () => Date;
  faultInjector?: (
    point: WorkflowSemanticEngineFaultPoint,
    operation?: import("../persistence/run-database-types.js").WorkflowOperationRecord,
  ) => void | Promise<void>;
}

/** Connect the reviewed control process to the cursor engine and effect adapters. */
export class WorkflowExecutableRuntime {
  private readonly presentationOccurrences = new Map<string, number>();
  private activePresentation?: {
    state: WorkflowPresentationGroupState;
    encountered: Set<string>;
  };

  constructor(private readonly options: WorkflowExecutableRuntimeOptions) {
    assertWorkflowStaticEffectResources(options.workflow, options.resources);
    if (options.database.readRun().workflow.sourceHash !== options.workflow.sourceHash
      || options.database.readRun().workflow.definitionHash !== options.resources.definitionHash
      || options.database.readRun().invocationHash !== workflowInvocationIdentityHash(options.invocation)
      || options.invocation.sourceHash !== options.workflow.sourceHash
      || options.invocation.definitionHash !== options.resources.definitionHash
      || options.database.readRun().staticResourcesHash !== options.resources.hash
      || options.products.authority !== options.authority
      || options.candidates.authority !== options.authority) {
      throw new Error("Workflow executable runtime authority differs from its run");
    }
    if (options.metrics && (options.metrics.database !== options.database
      || options.metrics.products !== options.products || options.metrics.workflow !== options.workflow)) {
      throw new Error("Workflow metric runtime authority differs from its executable runtime");
    }
    this.requireExecutors();
  }

  async run(): Promise<WorkflowSemanticRunOutcome> {
    this.presentationOccurrences.clear();
    this.activePresentation = undefined;
    this.options.metrics?.beginExecution();
    const adapters = this.adapters();
    const engine = new WorkflowSemanticEngine(this.options.database, adapters, {
      candidate: this.options.candidates,
      structuralValues: new WorkflowStructuralValueCodec(
        this.options.authority,
        this.options.products,
      ),
      ...(this.options.replay ? { replay: this.options.replay } : {}),
      ...(this.options.signal ? { signal: this.options.signal } : {}),
      ...(this.options.operationAdmissionLimit !== undefined
        ? { operationAdmissionLimit: this.options.operationAdmissionLimit } : {}),
      ...(this.options.now ? { now: this.options.now } : {}),
      ...(this.options.faultInjector ? { faultInjector: this.options.faultInjector } : {}),
    });
    const outcome = await engine.run(async semantic => {
      const result = await evaluateWorkflowControl({
        workflow: this.options.workflow,
        flow: this.hostFlow(semantic),
        args: this.options.invocation.input,
        snapshot: this.options.candidates.snapshot,
        authority: this.options.authority,
        signal: this.options.signal ?? new AbortController().signal,
        rootContext: engine.currentControlContext(),
        currentContext: () => engine.currentControlContext(),
        runInContext: (context, body) => engine.runInControlContext(context, body),
        ...(this.options.metrics ? {
          metricCall: (metricSet, method, args) => this.options.metrics!.call(metricSet, method, args),
        } : {}),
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
      item: async (sourceSite, keyValue, bodyValue) => await this.presentationItem(
        sourceSite,
        keyValue,
        bodyValue,
      ),
      agent: async (sourceSite, task, invocationValue) => {
        const descriptor = this.descriptor(task, sourceSite, "agent-task");
        const invocation = plainRecord(invocationValue, "workflow agent invocation");
        const manifest = workflowArtifactManifest(this.options.products, invocation.artifacts ?? {});
        const workspace = invocation.workspace;
        const workspaceIds = workspace ? [this.options.candidates.workspace(workspace).workspaceId] : [];
        return await semantic.effect("agent", {
          sourceSite,
          descriptorSourceSite: descriptor.identity.sourceSite,
          ...(typeof invocation.title === "string" ? { title: invocation.title } : {}),
          candidateWorkspaceIds: workspaceIds,
          input: {
            descriptorSourceSite: descriptor.identity.sourceSite,
            prompt: invocation.prompt,
            artifacts: manifest,
            ...(workspace ? { workspace } : {}),
          },
        });
      },
      command: async (sourceSite, task, invocationValue) => {
        const descriptor = this.descriptor(task, sourceSite, "command-task");
        const invocation = invocationValue === undefined
          ? {} : plainRecord(invocationValue, "workflow command invocation");
        const workspace = invocation.workspace;
        const workspaceIds = workspace ? [this.options.candidates.workspace(workspace).workspaceId] : [];
        return await semantic.effect("command", {
          sourceSite,
          descriptorSourceSite: descriptor.identity.sourceSite,
          ...(typeof invocation.title === "string" ? { title: invocation.title } : {}),
          candidateWorkspaceIds: workspaceIds,
          input: {
            descriptorSourceSite: descriptor.identity.sourceSite,
            args: invocation.args ?? {},
            ...(workspace ? { workspace } : {}),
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
      metrics: (sourceSite, policy, sampling) => {
        if (!this.options.metrics) throw new Error("Workflow metric runtime is unavailable");
        return this.options.metrics.create(sourceSite, policy, sampling);
      },
      measure: async (sourceSite, profile, metrics, optionsValue) => {
        const options = optionsValue === undefined
          ? {} : plainRecord(optionsValue, "workflow measurement options");
        return await semantic.effect("measure", {
          sourceSite,
          ...(typeof options.title === "string" ? { title: options.title } : {}),
          input: {
            operationSite: sourceSite,
            profile,
            metrics,
            ...(options.candidate ? { candidate: options.candidate } : {}),
          },
        });
      },
      candidate: async (sourceSite, bodyValue, optionsValue) => {
        if (typeof bodyValue !== "function") throw new TypeError("Workflow candidate body must be a callback");
        const options = optionsValue === undefined
          ? {} : plainRecord(optionsValue, "workflow candidate options");
        return await semantic.candidate({
          sourceSite,
          ...(typeof options.title === "string" ? { title: options.title } : {}),
          body: async workspace => await (bodyValue as (workspace: unknown) => Promise<JsonValue>)(workspace),
          input: { base: options.base, writes: options.writes },
        });
      },
      verify: async (sourceSite, candidate, profile) => await semantic.effect("verify", {
        sourceSite,
        input: { candidate, profile },
      }),
      accept: async (sourceSite, candidate, evidenceValue) => {
        const evidence = plainRecord(evidenceValue, "workflow acceptance evidence");
        return await semantic.effect("accept", {
          sourceSite,
          input: {
            candidate,
            verification: evidence.verification,
            ...(evidence.measurement ? { measurement: evidence.measurement } : {}),
          },
        });
      },
      reject: async (sourceSite, candidate, evidenceValue) => {
        const evidence = plainRecord(evidenceValue, "workflow rejection evidence");
        return await semantic.effect("reject", {
          sourceSite,
          input: {
            candidate,
            reason: evidence.reason,
            ...(evidence.verification ? { verification: evidence.verification } : {}),
            ...(evidence.measurement ? { measurement: evidence.measurement } : {}),
          },
        });
      },
      recordExperiment: async (sourceSite, requestValue) => {
        const request = plainRecord(requestValue, "workflow experiment request");
        return await semantic.effect("record-experiment", {
          sourceSite,
          input: {
            candidate: request.candidate,
            measurement: request.measurement,
            learned: request.learned,
          },
        });
      },
      apply: async (sourceSite, candidate) => await semantic.effect("apply", {
        sourceSite,
        input: { candidate },
      }),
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
    if (this.activePresentation) {
      throw new TypeError("Workflow presentation groups may not be nested");
    }
    if (typeof bodyValue !== "function") {
      throw new TypeError("Workflow unroll body must be a callback");
    }
    const items = presentationItems(itemsValue);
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
    const occurrence = this.presentationOccurrences.get(sourceSite) ?? 0;
    this.presentationOccurrences.set(sourceSite, occurrence + 1);
    const state = this.presentationMutation(revision =>
      this.options.database.registerPresentationGroup({
        expectedRevision: revision,
        sourceSite,
        occurrence,
        ...(typeof options.title === "string" ? { title: options.title } : {}),
        items,
        at: this.presentationTime(),
      }));
    const context = { state, encountered: new Set<string>() };
    this.activePresentation = context;
    try {
      const result = await (
        bodyValue as () => Promise<unknown>
      )();
      context.state = this.presentationMutation(revision =>
        this.options.database.settlePresentationGroup({
          expectedRevision: revision,
          groupId: context.state.groupId,
          status: "completed",
          at: this.presentationTime(),
        }));
      return result;
    } catch (error) {
      if (error instanceof WorkflowSemanticEngineCrashError) throw error;
      try {
        context.state = this.presentationMutation(revision =>
          this.options.database.settlePresentationGroup({
            expectedRevision: revision,
            groupId: context.state.groupId,
            status: "failed",
            at: this.presentationTime(),
          }));
      } catch (settlementError) {
        throw new AggregateError(
          [error, settlementError],
          "Workflow presentation failure could not be settled",
        );
      }
      throw error;
    } finally {
      this.activePresentation = undefined;
    }
  }

  private async presentationItem(
    _sourceSite: string,
    keyValue: unknown,
    bodyValue: unknown,
  ): Promise<unknown> {
    const context = this.activePresentation;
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
        `Workflow presentation item ${keyValue} was entered more than once`,
      );
    }
    context.encountered.add(keyValue);
    context.state = this.presentationMutation(revision =>
      this.options.database.startPresentationItem({
        expectedRevision: revision,
        groupId: context.state.groupId,
        key: keyValue,
        at: this.presentationTime(),
      }));
    try {
      const result = await (
        bodyValue as () => Promise<unknown>
      )();
      context.state = this.presentationMutation(revision =>
        this.options.database.settlePresentationItem({
          expectedRevision: revision,
          groupId: context.state.groupId,
          key: keyValue,
          status: "completed",
          at: this.presentationTime(),
        }));
      return result;
    } catch (error) {
      if (error instanceof WorkflowSemanticEngineCrashError) throw error;
      try {
        context.state = this.presentationMutation(revision =>
          this.options.database.settlePresentationItem({
            expectedRevision: revision,
            groupId: context.state.groupId,
            key: keyValue,
            status: "failed",
            at: this.presentationTime(),
          }));
      } catch (settlementError) {
        throw new AggregateError(
          [error, settlementError],
          "Workflow presentation item failure could not be settled",
        );
      }
      throw error;
    }
  }

  private presentationMutation<T>(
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
    throw new Error("Workflow presentation mutation retry exhausted");
  }

  private presentationTime(): string {
    return (this.options.now?.() ?? new Date()).toISOString();
  }

  private adapters() {
    const common = {
      database: this.options.database,
      products: this.options.products,
      candidates: this.options.candidates,
      workflow: this.options.workflow,
      resources: this.options.resources,
      ...(this.options.now ? { now: this.options.now } : {}),
    };
    return [
      ...(this.options.agent ? [new WorkflowAgentEffectAdapter({ ...common, executor: this.options.agent })] : []),
      ...(this.options.command ? [new WorkflowCommandEffectAdapter({ ...common, executor: this.options.command })] : []),
      ...(this.options.ask ? [new WorkflowAskEffectAdapter({ ...common, executor: this.options.ask })] : []),
      ...(this.options.verification
        ? [new WorkflowVerificationEffectAdapter({ ...common, executor: this.options.verification })] : []),
      ...(this.options.measurement && this.options.metrics ? [new WorkflowMeasurementEffectAdapter({
        ...common,
        invocation: this.options.invocation,
        metrics: this.options.metrics,
        executor: this.options.measurement.executor,
        environment: this.options.measurement.environment,
        launchWorkspace: this.options.measurement.launchWorkspace,
      })] : []),
      new WorkflowAcceptEffectAdapter({
        ...common,
        ...((this.options.metrics ?? this.options.measurements)
          ? { measurements: this.options.metrics ?? this.options.measurements } : {}),
      }),
      new WorkflowRejectEffectAdapter({
        ...common,
        ...((this.options.metrics ?? this.options.measurements)
          ? { measurements: this.options.metrics ?? this.options.measurements } : {}),
      }),
      ...(this.options.metrics ? [new WorkflowExperimentEffectAdapter({
        database: this.options.database,
        products: this.options.products,
        candidates: this.options.candidates,
        metrics: this.options.metrics,
      })] : []),
      ...(this.options.apply ? [new WorkflowApplyEffectAdapter({ ...common, executor: this.options.apply })] : []),
    ];
  }

  private requireExecutors(): void {
    const methods = new Set(this.options.workflow.operations.map(site => site.method));
    for (const [method, available] of [
      ["agent", Boolean(this.options.agent)],
      ["command", Boolean(this.options.command)],
      ["ask", Boolean(this.options.ask)],
      ["verify", Boolean(this.options.verification)],
      ["apply", Boolean(this.options.apply)],
      ["metrics", Boolean(this.options.metrics)],
      ["measure", Boolean(this.options.measurement && this.options.metrics)],
      ["recordExperiment", Boolean(this.options.metrics)],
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
  concurrency?: number;
  errors?: "fail-fast" | "collect";
} {
  if (value === undefined) return {};
  const record = plainRecord(value, "workflow structured options");
  const result: { concurrency?: number; errors?: "fail-fast" | "collect" } = {};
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
  const validate = ajv.compile(schema);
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

function presentationItems(
  value: unknown,
): WorkflowPresentationItemDefinition[] {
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
