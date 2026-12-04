import fs from "node:fs";
import { extractMeasurementInvocation } from "../measurements/extractors.js";
import { aggregateMetricSamples } from "../measurements/metric-definition.js";
import { HostMeasurementEnvironmentProvider } from "../measurements/environment.js";
import { evaluateProposalExperimentPolicy, proposalMeasurementIdentity, normalizeProposalMeasurementResult,
  assertComparableProposalMeasurementAuthority, type ProposalMeasurementResult } from "../proposals/experiment-domain.js";
import type { privateMeasurementAuthority } from "./private-measurement-authority.js";
import type { WorkflowWorkspaceCheckpoint } from "../workspaces/workspace-graph.js";
import { canonicalJson } from "../definition/canonical-json.js";
import { sha256, stableHash } from "../utils/hashes.js";
import type { JsonObject, JsonValue } from "../types.js";

export interface PrivateMeasurementParserInput {
  plan: ReturnType<ReturnType<typeof privateMeasurementAuthority>>;
  checkpoint: WorkflowWorkspaceCheckpoint;
  baseline?: ProposalMeasurementResult;
  reference?: ProposalMeasurementResult;
  samples: { status: string; exitCode: number }[];
  executionEnvironment: JsonObject;
}

/** A separate parser namespace, after ALL evaluator groups drain. Never run
 * evaluator/project code in the process interpreting policy and observations. */
export async function parsePrivateMeasurement(input: PrivateMeasurementParserInput) {
  const { plan, checkpoint, baseline, reference } = input;
  const commandHash = stableHash({ argv: plan.command.invocation.argv,
    env: plan.command.invocation.env, timeoutMs: plan.command.invocation.timeoutMs });
  const host = await new HostMeasurementEnvironmentProvider().capture({
    profile: plan.profile, workspaceAuthorityHash: checkpoint.stateHash, commandHash,
  });
  const data = { host: host.data, execution: input.executionEnvironment };
  const environment = { data, hash: stableHash(data) };
  const policyHash = stableHash(plan.definitions), samplingHash = stableHash(plan.sampling);
  const writePathsHash = stableHash(plan.writePaths);
  if (baseline) {
    assertComparableProposalMeasurementAuthority(baseline, {
      profileId: plan.profile.id, profileHash: plan.profile.hash, policyHash,
      samplingHash, writePaths: plan.writePaths, writePathsHash, metricDefinitions: plan.definitions,
    });
    if (baseline.environmentHash !== environment.hash || baseline.commandHash !== commandHash) {
      throw new Error("Private measurement environment changed");
    }
  }
  const outputs = plan.definitions.map(d => d.output);
  const samples = Object.fromEntries(outputs.map(output => [output, [] as number[]]));
  const sampleArtifactDigests: string[] = [];
  const total = plan.sampling.warmups + plan.sampling.samples;
  if (input.samples.length !== total) throw new Error("Private measurement sample count changed");
  const diagnostics: unknown[] = [];
  for (let ordinal = 0; ordinal < total; ordinal++) {
    const result = input.samples[ordinal]!;
    const stdout = fs.readFileSync(`/inputs/sample-${ordinal}/stdout`);
    const stderr = fs.readFileSync(`/inputs/sample-${ordinal}/stderr`);
    sampleArtifactDigests.push(sha256(stdout), sha256(stderr));
    if (result.status !== "completed" || result.exitCode !== 0) throw new Error("Private measurement sample failed");
    const extracted = extractMeasurementInvocation(plan.profile, outputs, stdout);
    diagnostics.push({ ordinal, diagnostic: extracted.diagnostic ?? null });
    if (ordinal >= plan.sampling.warmups) for (const output of outputs) samples[output]!.push(extracted.values[output]!);
  }
  const observations: JsonObject = Object.fromEntries(plan.definitions.map(d => [d.output, {
    value: aggregateMetricSamples(samples[d.output]!, d.aggregation), samples: samples[d.output]!,
  }]));
  const evaluation = evaluateProposalExperimentPolicy({
    definitions: plan.definitions, observations, ...(baseline ? { baseline } : {}),
    ...(reference ? { reference } : {}), changedPaths: checkpoint.changedPaths, writePaths: plan.writePaths,
  });
  const measurementId = proposalMeasurementIdentity({
    operationId: checkpoint.operationId, checkpointHash: checkpoint.checkpointHash,
    observations, environmentHash: environment.hash, metricDefinitions: plan.definitions, evaluation,
  });
  const evidence = { measurementId, checkpoint, observations, evaluation, environment, diagnostics,
    profileId: plan.profile.id, profileHash: plan.profile.hash, commandHash, policyHash, samplingHash,
    metricDefinitions: plan.definitions, writePaths: plan.writePaths, sampleArtifactDigests };
  const bytes = Buffer.from(canonicalJson(evidence as unknown as JsonValue, {
    maxBytes: 2 * 1024 * 1024, maxDepth: 48, maxNodes: 50_000, maxStringScalars: 200_000,
  }));
  fs.writeFileSync("/evidence/measurement.json", bytes, { flag: "wx", mode: 0o600 });
  const file = fs.openSync("/evidence/measurement.json", "r");
  try { fs.fsyncSync(file); } finally { fs.closeSync(file); }
  return normalizeProposalMeasurementResult({
    format: "pi-workflow-proposal-measurement", measurementId, operationId: checkpoint.operationId,
    profileId: plan.profile.id, profileHash: plan.profile.hash, environmentHash: environment.hash,
    commandHash, policyHash, samplingHash, metricDefinitions: plan.definitions,
    writePaths: plan.writePaths, writePathsHash, checkpoint, observations,
    baselineMeasurementId: baseline?.measurementId ?? measurementId,
    referenceMeasurementId: reference?.measurementId ?? null, evaluation,
    artifactDigest: sha256(bytes), sampleArtifactDigests,
  });
}
