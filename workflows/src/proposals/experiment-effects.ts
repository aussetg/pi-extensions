import { canonicalJsonObject, canonicalJsonValue } from "../definition/canonical-json.js";
import { DEFINITION_LIMITS, FLOW_NAME_PATTERN } from "../definition/limits.js";
import type {
  WorkflowArtifactRecord,
  WorkflowOperationRecord,
} from "../persistence/run-database-types.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type { WorkflowInvocationSnapshot } from "../persistence/workflow-invocation.js";
import type { JsonObject, JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type { WorkflowArtifactStore } from "../artifacts/store.js";
import type { HostCommandExecutor } from "../commands/executor.js";
import {
  HostMeasurementEnvironmentProvider,
  measurementCommandProfile,
  type MeasurementEnvironmentProvider,
} from "../measurements/environment.js";
import { extractMeasurementInvocation } from "../measurements/extractors.js";
import {
  aggregateMetricSamples,
  normalizeMetricDefinition,
  normalizeMetricDefinitions,
  normalizeMetricSampling,
} from "../measurements/metric-definition.js";
import { runMeasurementInvocations } from "../measurements/progress.js";
import type { MeasurementProfileSnapshot } from "../measurements/profiles.js";
import type {
  WorkflowEffectAdapterContext,
  WorkflowEffectExecutionContext,
  WorkflowEffectIdentity,
  WorkflowEffectRestoreContext,
  WorkflowSemanticEffectAdapter,
} from "../runtime/semantic-engine.js";
import type {
  WorkflowStaticEffectResources,
} from "../runtime/effect-adapters.js";
import {
  WorkflowProposalCodingLifecycle,
} from "./coding-lifecycle.js";
import {
  WorkflowProposalCodingPhysicalBoundary,
} from "./coding-physical.js";
import {
  readProposalExperimentRestoration,
} from "./experiment-restoration.js";
import {
  assertComparableProposalMeasurementAuthority,
  createProposalExperimentSettlementReceipt,
  evaluateProposalExperimentPolicy,
  normalizeExperimentWritePaths,
  normalizeProposalExperimentReport,
  normalizeProposalExperimentSettlementResult,
  normalizeProposalMeasurementResult,
  proposalExperimentSettlementIdentity,
  proposalMeasurementIdentity,
  type ProposalExperimentOperationFact,
  type ProposalExperimentReport,
  type ProposalExperimentSettlementResult,
  type ProposalMeasurementResult,
  type ProposalMetricDefinition,
  reduceProposalExperimentHistory,
} from "./experiment-domain.js";

interface ProposalMeasurementInput {
  operationSite: string;
  profile: string;
  metrics: JsonObject;
  sampling?: JsonObject;
  writePaths: string[];
}

interface ProposalExperimentInput {
  measurement: ProposalMeasurementResult;
  disposition: "accepted" | "rejected";
  report: ProposalExperimentReport;
}

interface ExperimentOptions {
  database: WorkflowRunDatabase;
  artifacts: WorkflowArtifactStore;
  physical: WorkflowProposalCodingPhysicalBoundary;
  lifecycle: WorkflowProposalCodingLifecycle;
  command: HostCommandExecutor;
  resources: WorkflowStaticEffectResources;
  invocation: WorkflowInvocationSnapshot;
  environment?: MeasurementEnvironmentProvider;
}

export class WorkflowProposalMeasurementEffectAdapter
implements WorkflowSemanticEffectAdapter {
  readonly kind = "measure" as const;
  private readonly environment: MeasurementEnvironmentProvider;

  constructor(private readonly options: ExperimentOptions) {
    this.environment = options.environment
      ?? new HostMeasurementEnvironmentProvider();
    const authority = options.resources.measurementRuntime;
    if (
      !authority
      || stableHash(
        options.command.describe() as unknown as JsonObject,
      ) !== authority.executorHash
      || stableHash(
        this.environment.describe() as unknown as JsonObject,
      ) !== authority.environmentHash
    ) {
      throw new Error(
        "Proposal measurement runtime differs from launch authority",
      );
    }
  }

  semanticInput(
    context: Omit<
      WorkflowEffectAdapterContext,
      "semanticInput" | "operation"
    >,
  ): JsonValue {
    const resolved = this.resolve(context.input);
    return canonicalJsonValue({
      operationSite: resolved.input.operationSite,
      profileId: resolved.profile.id,
      profileHash: resolved.profile.hash,
      metricDefinitions: resolved.definitions,
      policyHash: resolved.policyHash,
      sampling: resolved.sampling,
      samplingHash: resolved.samplingHash,
      writePaths: resolved.input.writePaths,
      writePathsHash: resolved.writePathsHash,
    }, limits());
  }

  journalIdentity(
    context: WorkflowEffectAdapterContext & {
      operation: WorkflowOperationRecord;
    },
  ): WorkflowEffectIdentity {
    return effectIdentity(
      "proposal-measurement",
      context.semanticInput,
      context.run.contextIdentityHash,
    );
  }

  async execute(
    context: WorkflowEffectExecutionContext,
  ): Promise<JsonValue> {
    const resolved = this.resolve(context.input);
    await this.options.lifecycle.prepareWorkspace(context.signal);
    const history = durableExperimentHistory(
      this.options.database,
      context.operation.ordinal,
    );
    if (history.pending) {
      throw new Error(
        "Proposal measurement requires the prior experiment to be settled",
      );
    }
    const baseline = history.baseline;
    const reference = history.best;
    if (baseline) {
      assertComparableProposalMeasurementAuthority(baseline, {
        profileId: resolved.profile.id,
        profileHash: resolved.profile.hash,
        policyHash: resolved.policyHash,
        samplingHash: resolved.samplingHash,
        writePaths: resolved.input.writePaths,
        writePathsHash: resolved.writePathsHash,
        metricDefinitions: resolved.definitions,
      });
    }
    const checkpoint = await this.options.physical.checkpointExperiment({
      state: this.options.lifecycle.state(),
      operationId: context.operation.operationId,
      signal: context.signal,
    });
    const workspace =
      await this.options.physical.experimentCheckpointView(
        checkpoint,
        this.options.lifecycle.state(),
        context.signal,
      );
    const commandProfile = measurementCommandProfile(
      resolved.profile,
    );
    const commandHash = stableHash({
      argv: commandProfile.argv,
      env: commandProfile.env ?? {},
      timeoutMs: commandProfile.timeoutMs,
    });
    const environment = await this.environment.capture({
      profile: resolved.profile,
      workspaceAuthorityHash: checkpoint.stateHash,
      commandHash,
    });
    if (
      baseline
      && (
        baseline.profileHash !== resolved.profile.hash
        || baseline.environmentHash !== environment.hash
      )
    ) {
      throw new Error(
        "Proposal measurement environment differs from its baseline",
      );
    }

    const selectedOutputs = resolved.definitions.map(
      definition => definition.output,
    );
    const samples = Object.fromEntries(
      selectedOutputs.map(output => [output, [] as number[]]),
    );
    const sampleArtifacts: string[] = [];
    const sampleEvidence: JsonValue[] = [];
    await runMeasurementInvocations(
      resolved.sampling,
      async ordinal => {
        const executionId = `measurement_${stableHash({
          operationId: context.operation.operationId,
          ordinal,
        }).slice(7, 39)}`;
        const result = await this.options.command.execute({
          runId: context.run.runId,
          operationPath: `${context.operation.path}/sample-${ordinal}`,
          attempt: ordinal + 1,
          executionId,
          runDir: this.options.artifacts.runDir,
          workspaceRoot: workspace.root,
          cwd: workspace.cwd,
          profile: commandProfile,
          arguments: {},
          effect: "read-only",
          safety: context.run.safety,
          maximumOutputBytes: Math.min(
            commandProfile.outputLimitBytes,
            context.run.safety.outputBytes,
          ),
          inlineLimitBytes: Math.min(
            commandProfile.outputLimitBytes,
            DEFINITION_LIMITS.commandInlineBytes,
          ),
          unitKind: "measurement",
          ...(resolved.profile.cpuAffinity
            ? {
                physicalCoreAffinity:
                  resolved.profile.cpuAffinity.physicalCores,
              }
            : {}),
        }, context.signal);
        const [stdout, stderr] = await Promise.all([
          this.options.artifacts.putBytes({
            kind: "proposal-measurement-stdout",
            bytes: result.stdout,
            metadata: {
              operationId: context.operation.operationId,
              ordinal,
            },
          }),
          this.options.artifacts.putBytes({
            kind: "proposal-measurement-stderr",
            bytes: result.stderr,
            metadata: {
              operationId: context.operation.operationId,
              ordinal,
            },
          }),
        ]);
        sampleArtifacts.push(stdout.record.digest, stderr.record.digest);
        if (
          result.status !== "completed"
          || result.exitCode !== 0
          || !result.unitCleaned
          || result.stdoutEvidence.truncated
        ) {
          throw new Error(
            `Proposal measurement sample ${ordinal} failed with ${
              result.status
            }`,
          );
        }
        const extracted = extractMeasurementInvocation(
          resolved.profile,
          selectedOutputs,
          result.stdout,
        );
        sampleEvidence.push({
          ordinal,
          status: result.status,
          exitCode: result.exitCode,
          invocationHash: result.invocation.hash,
          unit: result.unit,
          unitCleaned: result.unitCleaned,
          ...(result.cgroup ? { cgroup: result.cgroup } : {}),
          ...(result.resources
            ? {
                resources: JSON.parse(
                  JSON.stringify(result.resources),
                ) as JsonObject,
              }
            : {}),
          ...(extracted.diagnostic
            ? { diagnostic: extracted.diagnostic }
            : {}),
          stdoutDigest: stdout.record.digest,
          stderrDigest: stderr.record.digest,
        });
        if (ordinal >= resolved.sampling.warmups) {
          for (const output of selectedOutputs) {
            samples[output]!.push(extracted.values[output]!);
          }
        }
      },
      update => context.reportProgress(update),
    );
    const observations = canonicalJsonObject(Object.fromEntries(
      resolved.definitions.map(definition => [
        definition.output,
        {
          value: aggregateMetricSamples(
            samples[definition.output]!,
            definition.aggregation,
          ),
          samples: samples[definition.output]!,
        },
      ]),
    ), limits());
    const evaluation = evaluateProposalExperimentPolicy({
      definitions: resolved.definitions,
      observations,
      baseline,
      reference,
      changedPaths: checkpoint.changedPaths,
      writePaths: resolved.input.writePaths,
    });
    const measurementId = proposalMeasurementIdentity({
      operationId: context.operation.operationId,
      checkpointHash: checkpoint.checkpointHash,
      observations,
      environmentHash: environment.hash,
      metricDefinitions: resolved.definitions,
      evaluation,
    });
    const evidence = await this.options.artifacts.putJson({
      kind: "proposal-measurement",
      value: {
        measurementId,
        checkpoint,
        observations,
        evaluation,
        profileId: resolved.profile.id,
        profileHash: resolved.profile.hash,
        environment,
        metricDefinitions: resolved.definitions,
        policyHash: resolved.policyHash,
        sampling: resolved.sampling,
        samplingHash: resolved.samplingHash,
        samples: sampleEvidence,
        sampleArtifactDigests: sampleArtifacts,
      } as unknown as JsonValue,
    });
    const result: ProposalMeasurementResult = {
      format: "pi-workflow-proposal-measurement",
      measurementId,
      operationId: context.operation.operationId,
      profileId: resolved.profile.id,
      profileHash: resolved.profile.hash,
      environmentHash: environment.hash,
      commandHash,
      policyHash: resolved.policyHash,
      samplingHash: resolved.samplingHash,
      metricDefinitions: resolved.definitions,
      writePaths: resolved.input.writePaths,
      writePathsHash: resolved.writePathsHash,
      checkpoint,
      observations,
      baselineMeasurementId:
        baseline?.measurementId ?? measurementId,
      referenceMeasurementId:
        reference?.measurementId ?? null,
      evaluation,
      artifactDigest: evidence.record.digest,
      sampleArtifactDigests: sampleArtifacts,
    };
    return normalizeProposalMeasurementResult(result) as unknown as JsonValue;
  }

  evidence(
    context: WorkflowEffectAdapterContext & { result: JsonValue },
  ) {
    const result = normalizeProposalMeasurementResult(context.result);
    return {
      artifacts: [
        result.artifactDigest,
        ...result.sampleArtifactDigests,
      ].map((digest, ordinal) => ({
        role: ordinal === 0
          ? "output" as const
          : "evidence" as const,
        ordinal,
        artifact: requireArtifact(this.options.database, digest),
      })),
    };
  }

  async restore(
    context: WorkflowEffectRestoreContext,
  ): Promise<unknown> {
    const result = normalizeProposalMeasurementResult(context.result);
    const state = await this.options.lifecycle.initialize(context.signal);
    if (state.status !== "accepted" && state.status !== "rejected") {
      await this.options.physical.restoreExperimentCheckpoint(
        result.checkpoint,
        state,
        context.signal,
      );
    }
    requireArtifact(this.options.database, result.artifactDigest);
    return structuredClone(result);
  }

  private resolve(value: unknown) {
    const input = measurementInput(value);
    const binding = measurementBinding(
      this.options,
      input.operationSite,
      input.profile,
    );
    const policy = canonicalJsonObject(input.metrics, limits());
    const sampling = normalizeMetricSampling(input.sampling);
    if (
      binding.admittedPolicy
      && stableJson(binding.admittedPolicy) !== stableJson(policy)
    ) {
      throw new Error(
        "Proposal metric policy differs from invocation authority",
      );
    }
    if (
      binding.admittedSampling
      && stableJson(
        normalizeMetricSampling(binding.admittedSampling),
      ) !== stableJson(sampling)
    ) {
      throw new Error(
        "Proposal metric sampling differs from invocation authority",
      );
    }
    const definitions = normalizePolicy(
      policy,
      sampling,
      binding.profile,
    );
    return {
      input,
      profile: binding.profile,
      definitions,
      sampling,
      policyHash: stableHash(definitions),
      samplingHash: stableHash(sampling),
      writePathsHash: stableHash(input.writePaths),
    };
  }
}

export class WorkflowProposalExperimentEffectAdapter
implements WorkflowSemanticEffectAdapter {
  readonly kind = "record-experiment" as const;

  constructor(private readonly options: ExperimentOptions) {}

  semanticInput(
    context: Omit<
      WorkflowEffectAdapterContext,
      "semanticInput" | "operation"
    >,
  ): JsonValue {
    const input = experimentInput(context.input);
    const durable = requireMeasurement(
      this.options.database,
      input.measurement,
    );
    return canonicalJsonValue({
      measurementId: durable.measurementId,
      checkpointHash: durable.checkpoint.checkpointHash,
      disposition: input.disposition,
      report: input.report,
    }, limits());
  }

  journalIdentity(
    context: WorkflowEffectAdapterContext & {
      operation: WorkflowOperationRecord;
    },
  ): WorkflowEffectIdentity {
    return {
      ...effectIdentity(
        "proposal-experiment",
        context.semanticInput,
        context.run.contextIdentityHash,
      ),
      replayPolicy: "immutable",
    };
  }

  async execute(
    context: WorkflowEffectAdapterContext & {
      operation: WorkflowOperationRecord;
    },
  ): Promise<JsonValue> {
    const input = experimentInput(context.input);
    const measurement = requireMeasurement(
      this.options.database,
      input.measurement,
    );
    const history = durableExperimentHistory(
      this.options.database,
      context.operation.ordinal,
    );
    if (
      !history.pending
      || !history.pending.measurement
      || history.pending.measurement.measurementId
        !== measurement.measurementId
      || this.options.database.listOperationsBetween({
        afterOrdinal: history.pending.measurementOperationOrdinal,
        beforeOrdinal: context.operation.ordinal,
        limit: 1,
      }).length > 0
    ) {
      throw new Error(
        "Proposal experiment must immediately settle its latest measurement",
      );
    }
    const reference = history.best;
    let finalStateHash = measurement.checkpoint.stateHash;
    let restorationReceiptHash: string | undefined;
    if (input.disposition === "accepted") {
      if (!measurement.evaluation.acceptable) {
        throw new Error(
          "Host rejected acceptance of a policy-ineligible experiment",
        );
      }
    } else {
      if (!reference) {
        throw new Error("The baseline experiment cannot be rejected");
      }
      const restored = await this.options.physical.restoreExperiment({
        state: this.options.lifecycle.state(),
        reference: reference.checkpoint,
        candidate: measurement.checkpoint,
        writePaths: measurement.writePaths,
        operationId: context.operation.operationId,
        signal: context.signal,
      });
      finalStateHash = restored.stateHash;
      restorationReceiptHash = restored.receiptHash;
    }
    const receipt = createProposalExperimentSettlementReceipt({
      measurementId: measurement.measurementId,
      disposition: input.disposition,
      report: input.report,
      finalStateHash,
      ...(restorationReceiptHash
        ? { restorationReceiptHash }
        : {}),
    });
    const experimentId = proposalExperimentSettlementIdentity(
      context.operation.operationId,
      receipt.receiptHash,
    );
    const settlement = {
      format: "pi-workflow-proposal-experiment" as const,
      experimentId,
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
    };
    const artifact = await this.options.artifacts.putJson({
      kind: "proposal-experiment",
      value: settlement as unknown as JsonValue,
    });
    const result: ProposalExperimentSettlementResult = {
      ...settlement,
      artifactDigest: artifact.record.digest,
    };
    return normalizeProposalExperimentSettlementResult(
      result,
    ) as unknown as JsonValue;
  }

  evidence(
    context: WorkflowEffectAdapterContext & { result: JsonValue },
  ) {
    const result = normalizeProposalExperimentSettlementResult(
      context.result,
    );
    return {
      artifacts: [{
        role: "output" as const,
        ordinal: 0,
        artifact: requireArtifact(
          this.options.database,
          result.artifactDigest,
        ),
      }],
    };
  }

  restore(context: WorkflowEffectRestoreContext): unknown {
    const result = normalizeProposalExperimentSettlementResult(
      context.result,
    );
    const restoration = readProposalExperimentRestoration(
      this.options.database,
      context.operation.operationId,
    );
    if (
      result.disposition === "accepted"
        ? restoration !== undefined
        : !restoration
          || restoration.receiptHash
            !== result.restorationReceiptHash
    ) {
      throw new Error(
        "Proposal experiment restoration evidence differs from its result",
      );
    }
    requireArtifact(this.options.database, result.artifactDigest);
    return structuredClone(result);
  }
}

function measurementBinding(
  options: ExperimentOptions,
  operationSite: string,
  selector: string,
): {
  profile: MeasurementProfileSnapshot;
  admittedPolicy?: JsonObject;
  admittedSampling?: JsonObject;
} {
  const staticBinding = options.resources.measurements[selector];
  if (staticBinding) {
    return { profile: staticBinding.profile };
  }
  for (const resource of options.invocation.resources) {
    if (
      resource.identity.selector !== selector
      || resource.profile.id !== selector
    ) continue;
    const use = resource.uses.find(
      candidate => candidate.operationSite === operationSite,
    );
    if (!use) continue;
    return {
      profile: resource.profile,
      admittedPolicy: use.policy,
      ...(use.sampling
        ? { admittedSampling: use.sampling }
        : {}),
    };
  }
  throw new Error(
    `Measurement profile ${selector} lacks invocation authority`,
  );
}

function normalizePolicy(
  policy: JsonObject,
  sampling: { warmups: number; samples: number },
  profile: MeasurementProfileSnapshot,
): ProposalMetricDefinition[] {
  const primary = object(policy.primary, "primary metric");
  const definitions: ProposalMetricDefinition[] = [
    metricDefinition(primary, "primary", sampling, profile),
  ];
  for (const [field, role] of [
    ["guardrails", "guardrail"],
    ["observe", "observe"],
  ] as const) {
    const values = policy[field];
    if (values === undefined) continue;
    if (!Array.isArray(values) || values.length > 8) {
      throw new TypeError(`Metric ${field} must be a bounded array`);
    }
    for (const value of values) {
      definitions.push(metricDefinition(
        object(value, `${field} metric`),
        role,
        sampling,
        profile,
      ));
    }
  }
  if (
    new Set(definitions.map(value => value.output)).size
      !== definitions.length
  ) {
    throw new TypeError("Metric outputs must be unique");
  }
  return normalizeMetricDefinitions(definitions);
}

function metricDefinition(
  policy: Record<string, unknown>,
  role: "primary" | "guardrail" | "observe",
  sampling: { warmups: number; samples: number },
  profile: MeasurementProfileSnapshot,
): ProposalMetricDefinition {
  const output = policy.output;
  if (
    typeof output !== "string"
    || !FLOW_NAME_PATTERN.test(output)
    || !profile.outputs[output]
  ) {
    throw new TypeError(
      `Measurement profile lacks metric output ${String(output)}`,
    );
  }
  return normalizeMetricDefinition(policy, role, sampling);
}

function durableExperimentHistory(
  database: WorkflowRunDatabase,
  beforeOrdinal: number,
): Extract<
  ReturnType<typeof reduceProposalExperimentHistory>,
  { valid: true }
> {
  const operations = database.listExperimentOperations({ beforeOrdinal });
  const reduction = reduceProposalExperimentHistory(
    operations.map(operation =>
      detachExperimentOperation(database, operation)),
  );
  if (!reduction.valid) {
    throw new Error(
      `Proposal experiment history is corrupt: ${
        reduction.corruption.summary
      }`,
    );
  }
  return reduction;
}

function requireMeasurement(
  database: WorkflowRunDatabase,
  input: ProposalMeasurementResult,
): ProposalMeasurementResult {
  const operation = database.readOperation(input.operationId);
  if (
    !operation
    || operation.kind !== "measure"
    || operation.status !== "completed"
    || operation.result === undefined
  ) {
    throw new TypeError(
      "Proposal measurement lacks completed host authority",
    );
  }
  const durable = normalizeProposalMeasurementResult(operation.result);
  if (stableJson(durable) !== stableJson(input)) {
    throw new TypeError("Proposal measurement changed durable evidence");
  }
  return durable;
}

function measurementInput(value: unknown): ProposalMeasurementInput {
  const input = object(value, "proposal measurement input");
  exactKeys(input, [
    "metrics",
    "operationSite",
    "profile",
    "sampling",
    "writePaths",
  ], ["operationSite", "profile", "metrics", "writePaths"]);
  if (
    typeof input.operationSite !== "string"
    || typeof input.profile !== "string"
  ) {
    throw new TypeError("Proposal measurement input is incomplete");
  }
  return {
    operationSite: input.operationSite,
    profile: input.profile,
    metrics: canonicalJsonObject(input.metrics, limits()),
    ...(input.sampling !== undefined
      ? {
          sampling: canonicalJsonObject(
            input.sampling,
            limits(),
          ),
        }
      : {}),
    writePaths: normalizeExperimentWritePaths(input.writePaths),
  };
}

function experimentInput(value: unknown): ProposalExperimentInput {
  const input = object(value, "proposal experiment input");
  exactKeys(input, [
    "disposition",
    "measurement",
    "report",
  ], ["measurement", "disposition", "report"]);
  if (
    input.disposition !== "accepted"
    && input.disposition !== "rejected"
  ) {
    throw new TypeError("Proposal experiment disposition is invalid");
  }
  const measurement = normalizeProposalMeasurementResult(
    input.measurement,
  );
  return {
    measurement,
    disposition: input.disposition,
    report: normalizeProposalExperimentReport(
      input.report,
      measurement.evaluation.baseline ? "baseline" : "candidate",
    ),
  };
}

function effectIdentity(
  kind: string,
  semanticInput: JsonValue,
  contextIdentityHash: string,
): WorkflowEffectIdentity {
  return {
    semanticKey: stableHash({
      kind,
      semanticInput,
      contextIdentityHash,
    }),
    completionAuthority: "host-effect",
    replayPolicy: "immutable",
  };
}

function requireArtifact(
  database: WorkflowRunDatabase,
  digest: string,
): WorkflowArtifactRecord {
  const artifact = database.readArtifact(digest);
  if (!artifact) {
    throw new Error(`Proposal experiment artifact ${digest} is missing`);
  }
  return artifact;
}

function detachExperimentOperation(
  database: WorkflowRunDatabase,
  operation: WorkflowOperationRecord,
): ProposalExperimentOperationFact {
  if (
    operation.kind !== "measure"
    && operation.kind !== "record-experiment"
  ) {
    throw new TypeError(
      "Experiment operation query returned another operation kind",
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

function object(
  value: unknown,
  label: string,
): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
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
