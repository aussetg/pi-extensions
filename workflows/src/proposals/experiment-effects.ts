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
import { normalizeCommandProfile } from "../commands/profiles.js";
import {
  HostMeasurementEnvironmentProvider,
  type MeasurementEnvironmentProvider,
} from "../measurements/environment.js";
import { extractMeasurementInvocation } from "../measurements/extractors.js";
import {
  aggregateMetricSamples,
  normalizeMetricDefinition,
  type NormalizedMetricDefinition,
} from "../measurements/metric-definition.js";
import type { MeasurementProfileSnapshot } from "../measurements/profiles.js";
import type {
  WorkflowEffectAdapterContext,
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
  normalizeExperimentWritePaths,
  WorkflowProposalCodingPhysicalBoundary,
} from "./coding-physical.js";
import {
  normalizeWorkspaceCheckpoint as normalizeProposalCheckpoint,
  type WorkflowWorkspaceCheckpoint,
} from "../workspaces/workspace-graph.js";

interface ProposalMeasurementInput {
  operationSite: string;
  profile: string;
  metrics: JsonObject;
  sampling?: JsonObject;
  writePaths: string[];
}

interface ProposalMetricDefinition {
  output: string;
  role: "primary" | "guardrail" | "observe";
  definition: NormalizedMetricDefinition;
}

interface ProposalMeasurementResult {
  format: "pi-workflow-proposal-measurement";
  measurementId: string;
  operationId: string;
  profileId: string;
  profileHash: string;
  environmentHash: string;
  commandHash: string;
  policyHash: string;
  samplingHash: string;
  writePaths: string[];
  writePathsHash: string;
  checkpoint: WorkflowWorkspaceCheckpoint;
  observations: JsonObject;
  baselineMeasurementId: string;
  referenceMeasurementId: string | null;
  evaluation: {
    baseline: boolean;
    acceptable: boolean;
    targetReached: boolean;
    scopeValid: boolean;
    summary: string;
    violations: string[];
  };
  artifactDigest: string;
  sampleArtifactDigests: string[];
}

interface ProposalExperimentInput {
  measurement: ProposalMeasurementResult;
  disposition: "accepted" | "rejected";
  learned: string;
}

interface ProposalExperimentResult {
  format: "pi-workflow-proposal-experiment";
  experimentId: string;
  measurementId: string;
  disposition: "accepted" | "rejected";
  learned: string;
  stateHash: string;
  receiptHash: string;
  artifactDigest: string;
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
      policy: resolved.policy,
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
    context: WorkflowEffectAdapterContext & {
      operation: WorkflowOperationRecord;
    },
  ): Promise<JsonValue> {
    const resolved = this.resolve(context.input);
    await this.options.lifecycle.prepareProducer(context.signal);
    const history = proposalExperimentHistory(
      this.options.database,
      context.operation.ordinal,
    );
    if (history.pending) {
      throw new Error(
        "Proposal measurement requires the prior experiment to be settled",
      );
    }
    const prior = history.accepted;
    const baseline = prior[0];
    const reference = prior.at(-1);
    if (baseline) {
      assertComparableMeasurement(
        baseline,
        resolved,
      );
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
    const total = resolved.sampling.warmups
      + resolved.sampling.samples;
    for (let ordinal = 0; ordinal < total; ordinal++) {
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
          `Proposal measurement sample ${ordinal} failed with ${result.status}`,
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
    }
    const observations = canonicalJsonObject(Object.fromEntries(
      resolved.definitions.map(definition => [
        definition.output,
        {
          value: aggregateMetricSamples(
            samples[definition.output]!,
            definition.definition.sampling.aggregate,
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
    const measurementId = `measurement_${stableHash({
      operationId: context.operation.operationId,
      checkpointHash: checkpoint.checkpointHash,
      observations,
      environmentHash: environment.hash,
    }).slice(7, 39)}`;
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
        policy: resolved.policy,
        sampling: resolved.sampling,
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
    return result as unknown as JsonValue;
  }

  evidence(
    context: WorkflowEffectAdapterContext & { result: JsonValue },
  ) {
    const result = measurementResult(context.result);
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
    const result = measurementResult(context.result);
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
    const sampling = normalizeSampling(input.sampling);
    if (
      binding.admittedPolicy
      && stableJson(binding.admittedPolicy) !== stableJson(policy)
    ) {
      throw new Error(
        "Proposal metric policy differs from invocation authority",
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
      policy,
      definitions,
      sampling,
      policyHash: stableHash(policy),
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
      learned: input.learned,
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
      replayPolicy: "never",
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
    const history = proposalExperimentHistory(
      this.options.database,
      context.operation.ordinal,
    );
    if (
      !history.pending
      || history.pending.measurement.measurementId
        !== measurement.measurementId
      || history.intervening.length > 0
    ) {
      throw new Error(
        "Proposal experiment must immediately settle its latest measurement",
      );
    }
    const reference = history.accepted.at(-1);
    let stateHash = measurement.checkpoint.stateHash;
    let receiptHash: string;
    if (input.disposition === "accepted") {
      if (!measurement.evaluation.acceptable) {
        throw new Error(
          "Host rejected acceptance of a policy-ineligible experiment",
        );
      }
      receiptHash = stableHash({
        format: "pi-workflow-proposal-experiment-acceptance",
        operationId: context.operation.operationId,
        measurementId: measurement.measurementId,
        checkpointHash: measurement.checkpoint.checkpointHash,
      });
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
      stateHash = restored.stateHash;
      receiptHash = restored.receiptHash;
    }
    const experimentId = `experiment_${stableHash({
      operationId: context.operation.operationId,
      measurementId: measurement.measurementId,
      disposition: input.disposition,
      learned: input.learned,
      receiptHash,
    }).slice(7, 39)}`;
    const artifact = await this.options.artifacts.putJson({
      kind: "proposal-experiment",
      value: {
        experimentId,
        measurementId: measurement.measurementId,
        disposition: input.disposition,
        learned: input.learned,
        stateHash,
        receiptHash,
      },
    });
    const result: ProposalExperimentResult = {
      format: "pi-workflow-proposal-experiment",
      experimentId,
      measurementId: measurement.measurementId,
      disposition: input.disposition,
      learned: input.learned,
      stateHash,
      receiptHash,
      artifactDigest: artifact.record.digest,
    };
    return result as unknown as JsonValue;
  }

  evidence(
    context: WorkflowEffectAdapterContext & { result: JsonValue },
  ) {
    const result = experimentResult(context.result);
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
    const result = experimentResult(context.result);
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
  return definitions;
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
  const definition = normalizeMetricDefinition({
    ...(policy.title !== undefined ? { title: policy.title } : {}),
    direction: policy.direction,
    ...(policy.unit !== undefined ? { unit: policy.unit } : {}),
    primary: role === "primary",
    ...(policy.format !== undefined ? { format: policy.format } : {}),
    ...(policy.target !== undefined ? { target: policy.target } : {}),
    sampling: {
      ...sampling,
      aggregate: policy.aggregate ?? "median",
    },
    ...(policy.improvement !== undefined
      ? { improvement: policy.improvement }
      : {}),
    ...(role === "guardrail"
      ? {
          guardrail: {
            reference: policy.reference,
            ...(policy.maximumAbsoluteRegression !== undefined
              ? {
                  maximumAbsoluteRegression:
                    policy.maximumAbsoluteRegression,
                }
              : {}),
            ...(policy.maximumRelativeRegression !== undefined
              ? {
                  maximumRelativeRegression:
                    policy.maximumRelativeRegression,
                }
              : {}),
          },
        }
      : {}),
  }, output);
  return { output, role, definition };
}

export function evaluateProposalExperimentPolicy(input: {
  definitions: ProposalMetricDefinition[];
  observations: JsonObject;
  baseline?: ProposalMeasurementResult;
  reference?: ProposalMeasurementResult;
  changedPaths: readonly string[];
  writePaths: readonly string[];
}): ProposalMeasurementResult["evaluation"] {
  const scopeValid = input.changedPaths.every(path =>
    input.writePaths.some(prefix =>
      path === prefix || path.startsWith(`${prefix}/`)));
  if (!input.baseline) {
    return {
      baseline: true,
      acceptable: scopeValid,
      targetReached: targetReached(
        input.definitions[0]!,
        observation(input.observations, input.definitions[0]!.output),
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
  if (!scopeValid) violations.push(
    "changes outside admitted write paths",
  );
  const primary = input.definitions[0]!;
  const current = observation(input.observations, primary.output);
  const baselineValue = observation(
    input.baseline.observations,
    primary.output,
  );
  const bestValue = observation(
    (input.reference ?? input.baseline).observations,
    primary.output,
  );
  if (!improves(primary.definition, current, bestValue)) {
    violations.push(`primary metric ${primary.output} did not improve`);
  }
  for (const metric of input.definitions.filter(
    definition => definition.role === "guardrail",
  )) {
    const value = observation(input.observations, metric.output);
    const reference = metric.definition.guardrail?.reference === "best"
      ? observation(
          (input.reference ?? input.baseline).observations,
          metric.output,
        )
      : observation(input.baseline.observations, metric.output);
    if (!withinGuardrail(metric.definition, value, reference)) {
      violations.push(`guardrail ${metric.output} regressed`);
    }
  }
  const reached = targetReached(
    primary,
    current,
    baselineValue,
  );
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
  const target = metric.definition.target;
  if (!target) return false;
  if (target.kind === "value") {
    return metric.definition.direction === "maximize"
      ? value >= target.value
      : value <= target.value;
  }
  if (baseline === undefined) return false;
  const gain = metric.definition.direction === "maximize"
    ? value - baseline
    : baseline - value;
  if (target.kind === "absoluteGain") return gain >= target.value;
  const relative = baseline === 0
    ? gain > 0 ? Number.POSITIVE_INFINITY : 0
    : gain / Math.abs(baseline);
  return relative >= target.value;
}

function proposalExperimentHistory(
  database: WorkflowRunDatabase,
  beforeOrdinal: number,
): {
  accepted: ProposalMeasurementResult[];
  pending?: {
    measurement: ProposalMeasurementResult;
    ordinal: number;
  };
  intervening: WorkflowOperationRecord[];
} {
  const accepted: ProposalMeasurementResult[] = [];
  let pending: {
    measurement: ProposalMeasurementResult;
    ordinal: number;
  } | undefined;
  const intervening: WorkflowOperationRecord[] = [];
  const operations = database.listOperations()
    .filter(operation => operation.ordinal < beforeOrdinal)
    .sort((left, right) => left.ordinal - right.ordinal);
  for (const operation of operations) {
    if (
      operation.kind === "measure"
      && operation.status === "completed"
      && operation.result !== undefined
    ) {
      if (pending) {
        throw new Error(
          "Proposal measurement history contains an unsettled experiment",
        );
      }
      pending = {
        measurement: measurementResult(operation.result),
        ordinal: operation.ordinal,
      };
      continue;
    }
    if (
      operation.kind === "record-experiment"
      && operation.status === "completed"
      && operation.result !== undefined
    ) {
      if (!pending) {
        throw new Error(
          "Proposal experiment history lacks a measured predecessor",
        );
      }
      const experiment = experimentResult(operation.result);
      if (
        experiment.measurementId
          !== pending.measurement.measurementId
      ) {
        throw new Error(
          "Proposal experiment settled another measurement",
        );
      }
      if (experiment.disposition === "accepted") {
        accepted.push(pending.measurement);
      }
      pending = undefined;
      intervening.length = 0;
      continue;
    }
    if (pending) intervening.push(operation);
  }
  return {
    accepted,
    ...(pending ? { pending } : {}),
    intervening,
  };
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
  const durable = measurementResult(operation.result);
  if (stableJson(durable) !== stableJson(input)) {
    throw new TypeError("Proposal measurement changed durable evidence");
  }
  return durable;
}

function assertComparableMeasurement(
  baseline: ProposalMeasurementResult,
  current: {
    profile: MeasurementProfileSnapshot;
    policyHash: string;
    samplingHash: string;
    writePathsHash: string;
  },
): void {
  if (
    baseline.profileHash !== current.profile.hash
    || baseline.policyHash !== current.policyHash
    || baseline.samplingHash !== current.samplingHash
    || baseline.writePathsHash !== current.writePathsHash
  ) {
    throw new Error(
      "Proposal measurement authority differs from baseline",
    );
  }
}

function measurementCommandProfile(
  profile: MeasurementProfileSnapshot,
) {
  const definition = normalizeCommandProfile({
    name: `measure-${profile.name}`.slice(0, 64),
    description: `Pinned evaluator ${profile.id}`,
    argv: profile.argv,
    ...(profile.env ? { env: profile.env } : {}),
    timeoutMs: profile.timeoutMs,
    outputLimitBytes: 8 * 1024 * 1024,
    effects: ["read-only"],
  });
  return {
    ...definition,
    id: `builtin:${definition.name}` as const,
    namespace: "builtin" as const,
    path: `<measurement:${profile.id}>`,
    hash: stableHash({ namespace: "builtin", definition }),
  };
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
    "learned",
    "measurement",
  ], ["measurement", "disposition", "learned"]);
  if (
    input.disposition !== "accepted"
    && input.disposition !== "rejected"
  ) {
    throw new TypeError("Proposal experiment disposition is invalid");
  }
  if (
    typeof input.learned !== "string"
    || !input.learned.trim()
    || Buffer.byteLength(input.learned) > 8_000
  ) {
    throw new TypeError("Proposal experiment learning is invalid");
  }
  return {
    measurement: measurementResult(input.measurement),
    disposition: input.disposition,
    learned: input.learned,
  };
}

function measurementResult(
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
  const hashes = [
    result.profileHash,
    result.environmentHash,
    result.commandHash,
    result.policyHash,
    result.samplingHash,
    result.writePathsHash,
    result.artifactDigest,
  ];
  if (
    result.format !== "pi-workflow-proposal-measurement"
    || typeof result.measurementId !== "string"
    || !/^measurement_[a-f0-9]{32}$/u.test(result.measurementId)
    || typeof result.operationId !== "string"
    || !/^operation_[a-f0-9]{32}$/u.test(result.operationId)
    || typeof result.profileId !== "string"
    || !/^(?:builtin|user|project):[a-z][a-z0-9_-]{0,63}$/u
      .test(result.profileId)
    || hashes.some(hash =>
      typeof hash !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(hash))
    || !Array.isArray(result.sampleArtifactDigests)
    || result.sampleArtifactDigests.length > 160
    || result.sampleArtifactDigests.some(digest =>
      typeof digest !== "string"
      || !/^sha256:[a-f0-9]{64}$/u.test(digest))
    || typeof result.baselineMeasurementId !== "string"
    || !/^measurement_[a-f0-9]{32}$/u
      .test(result.baselineMeasurementId)
    || (
      result.referenceMeasurementId !== null
      && (
        typeof result.referenceMeasurementId !== "string"
        || !/^measurement_[a-f0-9]{32}$/u
          .test(result.referenceMeasurementId)
      )
    )
  ) {
    throw new TypeError("Proposal measurement result is invalid");
  }
  const checkpoint = normalizeProposalCheckpoint(result.checkpoint);
  const observations = canonicalJsonObject(
    result.observations,
    limits(),
  );
  const writePaths = normalizeExperimentWritePaths(result.writePaths);
  const evaluation = measurementEvaluation(result.evaluation);
  if (
    checkpoint.operationId !== result.operationId
    || result.writePathsHash !== stableHash(writePaths)
    || (
      evaluation.baseline
        ? result.baselineMeasurementId !== result.measurementId
          || result.referenceMeasurementId !== null
        : result.baselineMeasurementId === result.measurementId
          || result.referenceMeasurementId === null
    )
    || result.measurementId !== `measurement_${stableHash({
      operationId: result.operationId,
      checkpointHash: checkpoint.checkpointHash,
      observations,
      environmentHash: result.environmentHash,
    }).slice(7, 39)}`
  ) {
    throw new TypeError("Proposal measurement result changed identity");
  }
  return structuredClone({
    ...result,
    checkpoint,
    observations,
    writePaths,
    evaluation,
  }) as unknown as ProposalMeasurementResult;
}

function experimentResult(
  value: unknown,
): ProposalExperimentResult {
  const result = object(value, "proposal experiment result");
  exactKeys(result, [
    "artifactDigest",
    "disposition",
    "experimentId",
    "format",
    "learned",
    "measurementId",
    "receiptHash",
    "stateHash",
  ], [
    "artifactDigest",
    "disposition",
    "experimentId",
    "format",
    "learned",
    "measurementId",
    "receiptHash",
    "stateHash",
  ]);
  if (
    result.format !== "pi-workflow-proposal-experiment"
    || typeof result.experimentId !== "string"
    || !/^experiment_[a-f0-9]{32}$/u.test(result.experimentId)
    || typeof result.measurementId !== "string"
    || !/^measurement_[a-f0-9]{32}$/u.test(result.measurementId)
    || (
      result.disposition !== "accepted"
      && result.disposition !== "rejected"
    )
    || typeof result.learned !== "string"
    || !result.learned.trim()
    || Buffer.byteLength(result.learned) > 8_000
    || typeof result.stateHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(result.stateHash)
    || typeof result.receiptHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(result.receiptHash)
    || typeof result.artifactDigest !== "string"
    || !/^sha256:[a-f0-9]{64}$/u.test(result.artifactDigest)
  ) {
    throw new TypeError("Proposal experiment result is invalid");
  }
  return structuredClone(result) as unknown as
    ProposalExperimentResult;
}

function measurementEvaluation(
  value: unknown,
): ProposalMeasurementResult["evaluation"] {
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
    || !evaluation.summary
    || Buffer.byteLength(evaluation.summary) > 8_000
    || !Array.isArray(evaluation.violations)
    || evaluation.violations.length > 16
    || evaluation.violations.some(violation =>
      typeof violation !== "string"
      || !violation
      || Buffer.byteLength(violation) > 2_000)
  ) {
    throw new TypeError("Proposal measurement evaluation is invalid");
  }
  return structuredClone(evaluation) as
    ProposalMeasurementResult["evaluation"];
}

function normalizeSampling(value: unknown): {
  warmups: number;
  samples: number;
} {
  const input = value === undefined
    ? { warmups: 0, samples: 1 }
    : object(value, "proposal sampling");
  exactKeys(input, ["warmups", "samples"], ["warmups", "samples"]);
  if (
    !Number.isSafeInteger(input.warmups)
    || (input.warmups as number) < 0
    || (input.warmups as number) > 16
    || !Number.isSafeInteger(input.samples)
    || (input.samples as number) < 1
    || (input.samples as number) > 64
  ) {
    throw new TypeError("Proposal sampling is outside limits");
  }
  return {
    warmups: input.warmups as number,
    samples: input.samples as number,
  };
}

function observation(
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
  return entry.value;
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
