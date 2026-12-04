import { Ajv } from "ajv";
import { compileSynchronousSchema } from "../utils/synchronous-schema.js";
import { WorkflowAgentFinalizationSuspension } from "./agent-finalization-wait.js";
import {
  canonicalJsonObject,
  canonicalJsonValue,
  deepFreezeJson,
} from "../definition/canonical-json.js";
import type {
  ParsedWorkflow,
  WorkflowAgentDescriptor,
  WorkflowCommandDescriptor,
  WorkflowDescriptor,
} from "../definition/workflow-types.js";
import type {
  WorkflowArtifactRecord,
  WorkflowAttemptRecord,
  WorkflowOperationRecord,
  WorkflowRunRecord,
} from "../persistence/run-database-types.js";
import {
  WorkflowRunDatabase,
  WorkflowRunDatabaseRevisionConflictError,
} from "../persistence/run-database.js";
import type { JsonObject, JsonSchema, JsonValue } from "../types.js";
import {
  normalizeMeasurementProfile,
  type MeasurementProfileSnapshot,
} from "../measurements/profiles.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { zeroUsage } from "./durable-types.js";
import {
  WorkflowHumanSuspension,
  WorkflowSemanticDriftError,
  type WorkflowEffectAdapterContext,
  type WorkflowEffectIdentity,
  type WorkflowEffectRestoreContext,
  type WorkflowSemanticEffectAdapter,
} from "./semantic-engine.js";
import { WorkflowArtifactStore } from "../artifacts/store.js";
import { WorkflowLaunchAuthority } from "./launch-authority.js";

export interface WorkflowStaticEffectBinding {
  selector: string;
  authority: JsonObject;
  hash: string;
}

export interface WorkflowStaticEffectResources {
  definitionHash: string;
  agents: Record<string, WorkflowStaticEffectBinding>;
  commands: Record<string, WorkflowStaticEffectBinding>;
  verifications: Record<string, WorkflowStaticEffectBinding>;
  measurements: Record<string, {
    selector: string;
    profile: MeasurementProfileSnapshot;
    hash: string;
  }>;
  measurementRuntime?: {
    executor: JsonObject;
    executorHash: string;
    environment: JsonObject;
    environmentHash: string;
    hash: string;
  };
  hash: string;
}

export function workflowStaticEffectResources(input: {
  workflow: ParsedWorkflow;
  definitionHash: string;
  agents?: Record<string, { selector: string; authority: JsonObject }>;
  commands?: Record<string, { selector: string; authority: JsonObject }>;
  verifications?: Record<string, { selector: string; authority: JsonObject }>;
  measurements?: Record<string, MeasurementProfileSnapshot>;
  measurementRuntime?: { executor: JsonObject; environment: JsonObject };
}): WorkflowStaticEffectResources {
  if (!/^sha256:[a-f0-9]{64}$/u.test(input.definitionHash)) {
    throw new TypeError("Workflow static effect definition hash is invalid");
  }
  const agents = bindings(input.agents ?? {});
  const commands = bindings(input.commands ?? {});
  const verifications = bindings(input.verifications ?? {});
  const measurements = Object.fromEntries(
    Object.entries(input.measurements ?? {})
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([selector, profile]) => {
        assertPinnedMeasurementProfile(profile, selector);
        return [
          selector,
          { selector, profile: structuredClone(profile), hash: stableHash({ selector, profile }) },
        ];
      }),
  );
  const measurementRuntime = input.measurementRuntime
    ? (() => {
        const executor = canonicalJsonObject(input.measurementRuntime!.executor, limits());
        const environment = canonicalJsonObject(input.measurementRuntime!.environment, limits());
        const value = {
          executor,
          executorHash: stableHash(executor),
          environment,
          environmentHash: stableHash(environment),
        };
        return { ...value, hash: stableHash(value) };
      })()
    : undefined;

  for (const descriptor of input.workflow.descriptors) {
    const table = descriptor.kind === "agent-task" ? agents : commands;
    const binding = table[descriptor.identity.sourceSite];
    if (!binding || binding.selector !== descriptor.profile) {
      throw new Error(
        `Workflow descriptor ${descriptor.identity.sourceSite} lacks exact pinned ${descriptor.profile} authority`,
      );
    }
    const required = descriptor.kind === "agent-task"
      ? ["capsuleHash", "profileHash", "routeHash"]
      : ["profileHash", "executorHash"];
    assertHashes(binding.authority, required, `Workflow descriptor ${descriptor.identity.sourceSite}`);
  }
  for (const site of Object.keys(agents)) {
    requireDescriptor(input.workflow, site, "agent-task");
  }
  for (const site of Object.keys(commands)) {
    requireDescriptor(input.workflow, site, "command-task");
  }
  for (const profile of input.workflow.review.verificationProfiles) {
    const binding = verifications[profile];
    if (!binding || binding.selector !== profile) {
      throw new Error(`Workflow verification profile ${profile} lacks pinned authority`);
    }
    assertHashes(binding.authority, ["profileHash", "environmentHash"], `Workflow verification profile ${profile}`);
  }
  const expectedMeasurements = [...input.workflow.review.measurementProfiles].sort();
  if (Object.keys(measurements).sort().join("\0") !== expectedMeasurements.join("\0")) {
    throw new Error("Workflow static measurement profile surface differs from review");
  }
  const usesMeasurements = input.workflow.operations.some(site =>
    site.method === "measureProposal");
  if (usesMeasurements !== Boolean(measurementRuntime)) {
    throw new Error(
      usesMeasurements
        ? "Workflow measurement runtime authority is required"
        : "Workflow measurement runtime authority is unused",
    );
  }
  const body = {
    definitionHash: input.definitionHash,
    agents,
    commands,
    verifications,
    measurements,
    ...(measurementRuntime ? { measurementRuntime } : {}),
  };
  return deepFreezeJson({
    ...body,
    hash: stableHash(body),
  } as unknown as JsonValue) as unknown as WorkflowStaticEffectResources;
}

export function assertWorkflowStaticEffectResources(
  workflow: ParsedWorkflow,
  resources: WorkflowStaticEffectResources,
): void {
  if (!resources || typeof resources.hash !== "string") {
    throw new TypeError("Workflow static effect resources are invalid");
  }
  const expectedFields = [
    "agents",
    "commands",
    "definitionHash",
    "hash",
    "measurements",
    "verifications",
    ...(resources.measurementRuntime ? ["measurementRuntime"] : []),
  ].sort();
  if (Object.keys(resources).sort().join(",") !== expectedFields.join(",")) {
    throw new TypeError("Workflow static effect resources have unexpected fields");
  }
  const { hash, ...body } = resources;
  if (stableHash(body) !== hash) {
    throw new TypeError("Workflow static effect resource hash is corrupt");
  }
  const expectedAgents = workflow.descriptors
    .filter(value => value.kind === "agent-task")
    .map(value => value.identity.sourceSite)
    .sort();
  const expectedCommands = workflow.descriptors
    .filter(value => value.kind === "command-task")
    .map(value => value.identity.sourceSite)
    .sort();
  if (
    Object.keys(resources.agents).sort().join("\0") !== expectedAgents.join("\0")
    || Object.keys(resources.commands).sort().join("\0") !== expectedCommands.join("\0")
    || Object.keys(resources.verifications).sort().join("\0")
      !== [...workflow.review.verificationProfiles].sort().join("\0")
    || Object.keys(resources.measurements).sort().join("\0")
      !== [...workflow.review.measurementProfiles].sort().join("\0")
  ) {
    throw new TypeError("Workflow static effect resource surface differs from review");
  }
  for (const descriptor of workflow.descriptors) {
    const binding = (descriptor.kind === "agent-task"
      ? resources.agents
      : resources.commands)[descriptor.identity.sourceSite];
    if (
      !binding
      || binding.selector !== descriptor.profile
      || binding.hash !== stableHash({ selector: binding.selector, authority: binding.authority })
    ) {
      throw new TypeError(`Workflow descriptor ${descriptor.identity.sourceSite} has invalid pinned authority`);
    }
    const required = descriptor.kind === "agent-task"
      ? ["capsuleHash", "profileHash", "routeHash"]
      : ["profileHash", "executorHash"];
    assertHashes(binding.authority, required, `Workflow descriptor ${descriptor.identity.sourceSite}`);
  }
  for (const selector of workflow.review.verificationProfiles) {
    const binding = resources.verifications[selector];
    if (
      !binding
      || binding.selector !== selector
      || binding.hash !== stableHash({ selector: binding.selector, authority: binding.authority })
    ) {
      throw new TypeError(`Workflow verification ${selector} has invalid pinned authority`);
    }
    assertHashes(binding.authority, ["profileHash", "environmentHash"], `Workflow verification ${selector}`);
  }
  for (const selector of workflow.review.measurementProfiles) {
    const binding = resources.measurements[selector];
    if (
      !binding
      || binding.selector !== selector
      || binding.profile.id !== selector
      || binding.hash !== stableHash({ selector, profile: binding.profile })
    ) {
      throw new TypeError(`Workflow measurement ${selector} has invalid pinned authority`);
    }
    assertPinnedMeasurementProfile(binding.profile, selector);
  }
  const usesMeasurements = workflow.operations.some(site =>
    site.method === "measureProposal");
  if (usesMeasurements !== Boolean(resources.measurementRuntime)) {
    throw new TypeError("Workflow measurement runtime authority differs from review");
  }
  if (resources.measurementRuntime) {
    const runtime = resources.measurementRuntime;
    if (
      stableHash(runtime.executor) !== runtime.executorHash
      || stableHash(runtime.environment) !== runtime.environmentHash
      || stableHash({
        executor: runtime.executor,
        executorHash: runtime.executorHash,
        environment: runtime.environment,
        environmentHash: runtime.environmentHash,
      }) !== runtime.hash
    ) {
      throw new TypeError("Workflow measurement runtime authority is corrupt");
    }
  }
}

function assertPinnedMeasurementProfile(
  profile: MeasurementProfileSnapshot,
  selector: string,
): void {
  if (
    !profile
    || profile.id !== selector
    || profile.id !== `${profile.namespace}:${profile.name}`
    || typeof profile.path !== "string"
    || typeof profile.hash !== "string"
  ) {
    throw new TypeError(`Workflow measurement profile ${selector} identity is invalid`);
  }
  const { id: _id, namespace, path: profilePath, hash, ...definition } = profile;
  const normalized = normalizeMeasurementProfile(definition, profilePath);
  if (
    stableJson(normalized) !== stableJson(definition)
    || stableHash({ namespace, definition }) !== hash
  ) {
    throw new TypeError(`Workflow measurement profile ${selector} snapshot is corrupt`);
  }
}

export interface WorkflowAgentExecutionRequest {
  run: WorkflowRunRecord;
  operation: WorkflowOperationRecord;
  attempt: WorkflowAttemptRecord;
  descriptor: WorkflowAgentDescriptor;
  binding: WorkflowStaticEffectBinding;
  prompt: string;
  signal: AbortSignal;
}

export interface WorkflowAgentExecutionResult {
  finish: {
    receiptId: string;
    outputSchemaHash: string;
    output: JsonObject;
    handoff: string;
  };
  published?: WorkflowArtifactRecord[];
  usage?: JsonObject;
  resources?: JsonObject;
  checkpoint: JsonObject;
}

export interface WorkflowAgentEffectExecutor {
  execute(request: WorkflowAgentExecutionRequest): Promise<WorkflowAgentExecutionResult>;
}

export class WorkflowAgentEffectExecutionError extends Error {
  constructor(
    message: string,
    readonly usage?: JsonObject,
    readonly resources?: JsonObject,
  ) {
    super(message);
    this.name = "WorkflowAgentEffectExecutionError";
  }
}

export interface WorkflowCommandExecutionRequest {
  run: WorkflowRunRecord;
  operation: WorkflowOperationRecord;
  attempt: WorkflowAttemptRecord;
  descriptor: WorkflowCommandDescriptor;
  binding: WorkflowStaticEffectBinding;
  args: Record<string, string | number | boolean>;
  signal: AbortSignal;
}

export interface WorkflowCommandExecutionResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  output: JsonValue;
  stderrPreview?: string;
  usage?: JsonObject;
  resources?: JsonObject;
  published?: WorkflowArtifactRecord[];
}

export interface WorkflowCommandEffectExecutor {
  execute(request: WorkflowCommandExecutionRequest): Promise<WorkflowCommandExecutionResult>;
}

export interface WorkflowAskExecutor {
  ask(request: {
    run: WorkflowRunRecord;
    operation: WorkflowOperationRecord;
    prompt: string;
    title?: string;
    responseSchema: JsonSchema;
    signal: AbortSignal;
  }): Promise<{ response: JsonValue; responseId: string }>;
}

interface AdapterOptions {
  database: WorkflowRunDatabase;
  artifacts: WorkflowArtifactStore;
  launchAuthority: WorkflowLaunchAuthority;
  workflow: ParsedWorkflow;
  resources: WorkflowStaticEffectResources;
  now?: () => Date;
}

interface AgentInput {
  descriptorSourceSite: string;
  prompt: string;
}

interface StoredAgentResult {
  finishReceiptId: string;
  output: JsonObject;
  handoff: string;
  checkpoint: JsonObject;
  artifactDigest: string;
  publishedDigests: string[];
}

export class WorkflowAgentEffectAdapter implements WorkflowSemanticEffectAdapter {
  readonly kind = "agent" as const;
  private readonly now: () => Date;
  private readonly resolved = new Map<
    string,
    ReturnType<WorkflowAgentEffectAdapter["resolve"]>
  >();

  constructor(
    private readonly options: AdapterOptions & { executor?: WorkflowAgentEffectExecutor },
  ) {
    this.now = options.now ?? (() => new Date());
  }

  semanticInput(
    context: Omit<WorkflowEffectAdapterContext, "semanticInput" | "operation">,
  ): JsonValue {
    return this.resolve(context.input).semanticInput;
  }

  async journalIdentity(
    context: WorkflowEffectAdapterContext & { operation: WorkflowOperationRecord },
  ): Promise<WorkflowEffectIdentity> {
    const resolved = this.resolve(context.input);
    this.resolved.set(context.operation.operationId, resolved);
    return identity(
      "agent",
      resolved.semanticInput,
      "finish-work",
      workflowAgentReplayPolicy(resolved.descriptor, resolved.binding),
    );
  }

  async execute(
    context: WorkflowEffectAdapterContext & { operation: WorkflowOperationRecord },
  ): Promise<JsonValue> {
    if (!this.options.executor) throw new Error("Private continuation cannot execute the SDK");
    const resolved = this.resolved.get(context.operation.operationId)
      ?? this.resolve(context.input);
    const attempt = await admitAttempt(
      this.options.database,
      context.operation,
      "agent",
      this.now,
    );
    let observedUsage: JsonObject | undefined;
    let observedResources: JsonObject | undefined;
    try {
      const executed = await this.options.executor.execute({
        run: context.run,
        operation: context.operation,
        attempt,
        descriptor: resolved.descriptor,
        binding: resolved.binding,
        prompt: resolved.prompt,
        signal: context.signal,
      });
      observedUsage = executed.usage;
      observedResources = executed.resources;
      if (executed.finish.outputSchemaHash !== stableHash(resolved.descriptor.output)) {
        throw new Error("Workflow agent completion lacks its exact finish receipt");
      }
      boundedText(executed.finish.receiptId, "agent finish receipt", 512);
      validateSchema(resolved.descriptor.output, executed.finish.output, "agent output");
      const output = canonicalJsonObject(executed.finish.output, limits());
      const outputArtifact = await this.options.artifacts.putJson({
        kind: "agent-output",
        value: output,
      });
      const publishedDigests = (executed.published ?? []).map(record =>
        requireStoredArtifact(this.options.database, record).digest);
      const result: StoredAgentResult = {
        finishReceiptId: executed.finish.receiptId,
        output,
        handoff: boundedText(
          executed.finish.handoff,
          "agent handoff",
          16_000,
        ),
        checkpoint: canonicalJsonObject(executed.checkpoint, limits()),
        artifactDigest: outputArtifact.record.digest,
        publishedDigests,
      };
      await finishAttempt(
        this.options.database,
        attempt,
        "completed",
        executed.usage,
        executed.resources,
        this.now,
      );
      return result as unknown as JsonValue;
    } catch (error) {
      if (error instanceof WorkflowHumanSuspension || error instanceof WorkflowAgentFinalizationSuspension) throw error;
      const usage = error instanceof WorkflowAgentEffectExecutionError
        ? error.usage
        : observedUsage;
      const resources = error instanceof WorkflowAgentEffectExecutionError
        ? error.resources
        : observedResources;
      await finishAttempt(
        this.options.database,
        attempt,
        "failed",
        usage,
        resources,
        this.now,
      ).catch(() => undefined);
      throw error;
    }
  }

  evidence(
    context: WorkflowEffectAdapterContext & {
      operation: WorkflowOperationRecord;
      result: JsonValue;
    },
  ) {
    const result = storedAgent(context.result);
    const outputs = artifactLinks(this.options.database, [result.artifactDigest]);
    const evidence = artifactLinks(
      this.options.database,
      result.publishedDigests,
    ).map((link, ordinal) => ({
      ...link,
      role: "evidence" as const,
      ordinal,
    }));
    return { artifacts: [...outputs, ...evidence] };
  }

  restore(context: WorkflowEffectRestoreContext): unknown {
    const result = storedAgent(context.result);
    return deepFreezeJson({
      output: structuredClone(result.output),
    } as unknown as JsonValue);
  }

  private resolve(value: unknown) {
    const input = plainRecord(value, "workflow agent input") as unknown as AgentInput;
    exactKeys(
      input as unknown as object,
      ["descriptorSourceSite", "prompt"],
      "workflow agent input",
    );
    const descriptor = requireDescriptor(
      this.options.workflow,
      input.descriptorSourceSite,
      "agent-task",
    );
    const binding = this.options.resources.agents[input.descriptorSourceSite];
    if (!binding || binding.selector !== descriptor.profile) {
      throw new Error("Workflow agent binding is unavailable");
    }
    const prompt = boundedText(input.prompt, "agent prompt", 128 * 1024);
    return {
      descriptor,
      binding,
      prompt,
      semanticInput: canonicalJsonValue({
        descriptorSourceSite: descriptor.identity.sourceSite,
        descriptorHash: descriptor.identity.definitionHash,
        bindingHash: binding.hash,
        prompt,
      }, limits()),
    };
  }
}

export function workflowAgentReplayPolicy(
  _descriptor: WorkflowAgentDescriptor,
  _binding: WorkflowStaticEffectBinding,
): "immutable" | "never" {
  return "immutable";
}

interface CommandInput {
  descriptorSourceSite: string;
  args: Record<string, string | number | boolean>;
}

interface StoredCommandResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  output: JsonValue;
  stderrPreview?: string;
  artifactDigest: string;
  publishedDigests?: string[];
}

export class WorkflowCommandEffectAdapter implements WorkflowSemanticEffectAdapter {
  readonly kind = "command" as const;
  private readonly now: () => Date;
  private readonly resolved = new Map<
    string,
    ReturnType<WorkflowCommandEffectAdapter["resolve"]>
  >();

  constructor(
    private readonly options: AdapterOptions & { executor: WorkflowCommandEffectExecutor },
  ) {
    this.now = options.now ?? (() => new Date());
  }

  semanticInput(
    context: Omit<WorkflowEffectAdapterContext, "semanticInput" | "operation">,
  ): JsonValue {
    return this.resolve(context.input).semanticInput;
  }

  async journalIdentity(
    context: WorkflowEffectAdapterContext & { operation: WorkflowOperationRecord },
  ): Promise<WorkflowEffectIdentity> {
    const resolved = this.resolve(context.input);
    this.resolved.set(context.operation.operationId, resolved);
    return identity(
      "command",
      resolved.semanticInput,
      "host-effect",
      "immutable",
    );
  }

  async execute(
    context: WorkflowEffectAdapterContext & { operation: WorkflowOperationRecord },
  ): Promise<JsonValue> {
    const resolved = this.resolved.get(context.operation.operationId)
      ?? this.resolve(context.input);
    const attempt = await admitAttempt(
      this.options.database,
      context.operation,
      "command",
      this.now,
    );
    try {
      const executed = await this.options.executor.execute({
        run: context.run,
        operation: context.operation,
        attempt,
        descriptor: resolved.descriptor,
        binding: resolved.binding,
        args: resolved.args,
        signal: context.signal,
      });
      if (!executed.ok && !resolved.descriptor.allowFailure) {
        throw new Error(
          `Workflow command ${resolved.descriptor.profile} exited ${executed.exitCode}`,
        );
      }
      const output = commandOutput(resolved.descriptor, executed);
      const publicResult = canonicalJsonObject({
        ok: executed.ok,
        exitCode: executed.exitCode,
        durationMs: executed.durationMs,
        output,
        ...(executed.stderrPreview !== undefined
          ? { stderrPreview: executed.stderrPreview }
          : {}),
      }, limits());
      const outputArtifact = await this.options.artifacts.putJson({
        kind: "command-result",
        value: publicResult,
      });
      const result: StoredCommandResult = {
        ok: executed.ok,
        exitCode: executed.exitCode,
        durationMs: executed.durationMs,
        output,
        ...(executed.stderrPreview !== undefined
          ? { stderrPreview: executed.stderrPreview }
          : {}),
        artifactDigest: outputArtifact.record.digest,
        ...(executed.published?.length ? { publishedDigests: executed.published.map(record =>
          requireStoredArtifact(this.options.database, record).digest) } : {}),
      };
      await finishAttempt(
        this.options.database,
        attempt,
        "completed",
        executed.usage,
        executed.resources,
        this.now,
      );
      return result as unknown as JsonValue;
    } catch (error) {
      await finishAttempt(
        this.options.database,
        attempt,
        "failed",
        undefined,
        undefined,
        this.now,
      ).catch(() => undefined);
      throw error;
    }
  }

  evidence(context: WorkflowEffectAdapterContext & { result: JsonValue }) {
    return {
      artifacts: artifactLinks(
        this.options.database,
        [storedCommand(context.result).artifactDigest, ...(storedCommand(context.result).publishedDigests ?? [])],
      ),
    };
  }

  restore(context: WorkflowEffectRestoreContext): unknown {
    const result = storedCommand(context.result);
    return deepFreezeJson({
      ok: result.ok,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      output: structuredClone(result.output),
      ...(result.stderrPreview !== undefined
        ? { stderrPreview: result.stderrPreview }
        : {}),
    } as unknown as JsonValue);
  }

  private resolve(value: unknown) {
    const input = plainRecord(value, "workflow command input") as unknown as CommandInput;
    exactKeys(
      input as unknown as object,
      ["descriptorSourceSite", "args"],
      "workflow command input",
    );
    const descriptor = requireDescriptor(
      this.options.workflow,
      input.descriptorSourceSite,
      "command-task",
    );
    const binding = this.options.resources.commands[input.descriptorSourceSite];
    if (!binding || binding.selector !== descriptor.profile) {
      throw new Error("Workflow command binding is unavailable");
    }
    const args = scalarArguments(input.args);
    return {
      descriptor,
      binding,
      args,
      semanticInput: canonicalJsonValue({
        descriptorSourceSite: descriptor.identity.sourceSite,
        descriptorHash: descriptor.identity.definitionHash,
        bindingHash: binding.hash,
        args,
      }, limits()),
    };
  }
}

export class WorkflowAskEffectAdapter implements WorkflowSemanticEffectAdapter {
  readonly kind = "ask" as const;

  constructor(
    private readonly options: AdapterOptions & { executor: WorkflowAskExecutor },
  ) {}

  semanticInput(
    context: Omit<WorkflowEffectAdapterContext, "semanticInput" | "operation">,
  ): JsonValue {
    return askInput(context.input).semanticInput;
  }

  journalIdentity(
    context: WorkflowEffectAdapterContext & { operation: WorkflowOperationRecord },
  ): WorkflowEffectIdentity {
    return identity("ask", context.semanticInput, "host-effect", "immutable");
  }

  async execute(
    context: WorkflowEffectAdapterContext & { operation: WorkflowOperationRecord },
  ): Promise<JsonValue> {
    const input = askInput(context.input);
    const answered = await this.options.executor.ask({
      run: context.run,
      operation: context.operation,
      prompt: input.prompt,
      ...(input.title ? { title: input.title } : {}),
      responseSchema: input.responseSchema,
      signal: context.signal,
    });
    boundedText(answered.responseId, "ask response id", 512);
    validateSchema(input.responseSchema, answered.response, "ask response");
    return { responseId: answered.responseId, response: answered.response };
  }

  restore(context: WorkflowEffectRestoreContext): unknown {
    const value = plainRecord(context.result, "workflow ask result");
    exactKeys(value, ["response", "responseId"], "workflow ask result");
    return structuredClone(value.response);
  }
}

function bindings(
  input: Record<string, { selector: string; authority: JsonObject }>,
): Record<string, WorkflowStaticEffectBinding> {
  return Object.fromEntries(
    Object.entries(input)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([site, value]) => [
        site,
        {
          selector: value.selector,
          authority: structuredClone(value.authority),
          hash: stableHash({ selector: value.selector, authority: value.authority }),
        },
      ]),
  );
}

function requireDescriptor<K extends WorkflowDescriptor["kind"]>(
  workflow: ParsedWorkflow,
  sourceSite: string,
  kind: K,
): Extract<WorkflowDescriptor, { kind: K }> {
  const descriptor = workflow.descriptors.find(
    value => value.identity.sourceSite === sourceSite,
  );
  if (!descriptor || descriptor.kind !== kind) {
    throw new Error(`Workflow ${kind} descriptor ${sourceSite} is unavailable`);
  }
  return descriptor as Extract<WorkflowDescriptor, { kind: K }>;
}

function assertHashes(
  authority: JsonObject,
  names: readonly string[],
  label: string,
): void {
  if (names.some(name =>
    typeof authority[name] !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(authority[name] as string))) {
    throw new Error(`${label} has invalid pinned hashes`);
  }
}

function identity(
  kind: "agent" | "command" | "ask",
  semanticInput: JsonValue,
  completionAuthority: "finish-work" | "host-effect",
  replayPolicy: "immutable" | "never",
): WorkflowEffectIdentity {
  return {
    semanticKey: stableHash({ kind, semanticInput }),
    completionAuthority,
    replayPolicy,
  };
}

async function admitAttempt(
  database: WorkflowRunDatabase,
  operation: WorkflowOperationRecord,
  effect: "agent" | "command",
  now: () => Date,
): Promise<WorkflowAttemptRecord> {
  const attemptId = `attempt_${stableHash({
    runId: operation.runId,
    operationId: operation.operationId,
    effect,
  }).slice(7, 39)}`;
  const existing = database.readAttempt(attemptId);
  if (existing) {
    if (existing.status !== "running" && existing.status !== "waiting") {
      throw new WorkflowSemanticDriftError(
        `Workflow attempt ${attemptId} is ${existing.status} without an effect settlement; requires reconciliation`,
        operation.path,
      );
    }
    return existing;
  }
  return await revisionRetry(() => database.insertAttempt(
    database.readRun().revision,
    {
      attemptId,
      runId: operation.runId,
      operationId: operation.operationId,
      number: 1,
      effect,
      executionId: `execution_${stableHash({ attemptId }).slice(7, 39)}`,
      status: "running",
      usage: zeroUsage() as unknown as JsonObject,
      createdAt: timestamp(now),
      updatedAt: timestamp(now),
    },
  ));
}

async function finishAttempt(
  database: WorkflowRunDatabase,
  attempt: WorkflowAttemptRecord,
  status: "completed" | "failed",
  usage: JsonObject | undefined,
  resources: JsonObject | undefined,
  now: () => Date,
): Promise<void> {
  await revisionRetry(() => database.completeAttempt({
      expectedRevision: database.readRun().revision,
      attemptId: attempt.attemptId,
      status,
      usage: usage ?? zeroUsage() as unknown as JsonObject,
      ...(resources ? { resources } : {}),
      at: timestamp(now),
    }));
}

function artifactLinks(
  database: WorkflowRunDatabase,
  digests: readonly string[],
) {
  return digests.map((digest, ordinal) => {
    const artifact = database.readArtifact(digest);
    if (!artifact) {
      throw new Error(`Workflow operation artifact ${digest} is unavailable`);
    }
    return {
      role: ordinal === 0 ? "output" as const : "evidence" as const,
      ordinal,
      artifact,
    };
  });
}

function requireStoredArtifact(
  database: WorkflowRunDatabase,
  record: WorkflowArtifactRecord,
): WorkflowArtifactRecord {
  const stored = database.readArtifact(record.digest);
  if (
    !stored
    || stored.runId !== database.readRun().runId
    || stableJson(stored) !== stableJson(record)
  ) {
    throw new Error(
      `Workflow published artifact ${record.digest} is not bound to this run`,
    );
  }
  return stored;
}

function storedAgent(value: JsonValue): StoredAgentResult {
  const result = plainRecord(value, "workflow stored agent result") as unknown as StoredAgentResult;
  exactKeys(
    result,
    ["finishReceiptId", "output", "handoff", "checkpoint", "artifactDigest", "publishedDigests"],
    "workflow stored agent result",
  );
  if (
    typeof result.finishReceiptId !== "string"
    || typeof result.handoff !== "string"
    || typeof result.artifactDigest !== "string"
    || !Array.isArray(result.publishedDigests)
    || !result.output
    || typeof result.output !== "object"
    || !result.checkpoint
    || typeof result.checkpoint !== "object"
    || Array.isArray(result.checkpoint)
  ) {
    throw new Error("Workflow stored agent result is invalid");
  }
  return result;
}

function storedCommand(value: JsonValue): StoredCommandResult {
  const result = plainRecord(value, "workflow stored command result") as unknown as StoredCommandResult;
  exactKeys(
    result,
    ["ok", "exitCode", "durationMs", "output", "stderrPreview", "artifactDigest", "publishedDigests"],
    "workflow stored command result",
    true,
  );
  if (typeof result.artifactDigest !== "string") {
    throw new Error("Workflow stored command result is invalid");
  }
  return result;
}

function validateSchema(schema: JsonSchema, value: unknown, label: string): void {
  const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
  const validate = compileSynchronousSchema(ajv, schema);
  if (!validate(value)) {
    throw new TypeError(`Invalid workflow ${label}: ${ajv.errorsText(validate.errors)}`);
  }
}

function boundedText(value: unknown, label: string, maximum: number): string {
  if (
    typeof value !== "string"
    || !value.trim()
    || Buffer.byteLength(value) > maximum
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`Workflow ${label} is invalid`);
  }
  return value;
}

function plainRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: object,
  allowed: readonly string[],
  label: string,
  optional = false,
): void {
  const actual = Object.keys(value).sort();
  const permitted = new Set(allowed);
  if (
    actual.some(key => !permitted.has(key))
    || (!optional && actual.length !== allowed.length)
  ) {
    throw new TypeError(`${label} contains unexpected fields`);
  }
}

function timestamp(now: () => Date): string {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError("Workflow effect clock is invalid");
  }
  return value.toISOString();
}

async function revisionRetry<T>(body: () => T | Promise<T>): Promise<T> {
  for (let retry = 0; retry < 16; retry++) {
    try {
      return await body();
    } catch (error) {
      if (error instanceof WorkflowRunDatabaseRevisionConflictError) continue;
      throw error;
    }
  }
  throw new Error("Workflow effect lifecycle exceeded revision retries");
}

function commandOutput(
  descriptor: WorkflowCommandDescriptor,
  result: WorkflowCommandExecutionResult,
): JsonValue {
  if (descriptor.output === "summary") {
    return {
      status: result.ok ? "completed" : "failed",
      exitCode: result.exitCode,
    };
  }
  if (descriptor.output === "text") return result.output;
  return result.output;
}

function scalarArguments(
  value: unknown,
): Record<string, string | number | boolean> {
  const record = plainRecord(value, "workflow command arguments");
  const result: Record<string, string | number | boolean> = {};
  for (const [key, item] of Object.entries(record)) {
    if (
      typeof item !== "string"
      && typeof item !== "number"
      && typeof item !== "boolean"
    ) {
      throw new TypeError(`Workflow command argument ${key} is not scalar`);
    }
    result[key] = item;
  }
  return result;
}

function askInput(value: unknown): {
  prompt: string;
  responseSchema: JsonSchema;
  title?: string;
  semanticInput: JsonValue;
} {
  const input = plainRecord(value, "workflow ask input");
  exactKeys(input, ["prompt", "responseSchema", "title"], "workflow ask input", true);
  const prompt = boundedText(input.prompt, "ask prompt", 128 * 1024);
  if (!input.responseSchema || typeof input.responseSchema !== "object") {
    throw new TypeError("Workflow ask response schema is invalid");
  }
  const title = input.title === undefined
    ? undefined
    : boundedText(input.title, "ask title", 192);
  return {
    prompt,
    responseSchema: input.responseSchema as JsonSchema,
    ...(title ? { title } : {}),
    semanticInput: canonicalJsonValue({
      prompt,
      responseSchema: input.responseSchema,
      ...(title ? { title } : {}),
    }, limits()),
  };
}

function limits() {
  return {
    maxBytes: 2 * 1024 * 1024,
    maxDepth: 48,
    maxNodes: 50_000,
    maxStringScalars: 200_000,
  };
}
