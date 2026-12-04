import fs from "node:fs";
import type { WorkflowSemanticEffectAdapter } from "./semantic-engine.js";
import type { WorkflowRunDatabase } from "../persistence/run-database.js";
import type { WorkflowArtifactStore } from "../artifacts/store.js";
import { normalizeProposalMeasurementResult, normalizeProposalExperimentSettlementResult } from "../proposals/experiment-domain.js";
import { canonicalJsonValue } from "../definition/canonical-json.js";
import { stableHash, sha256 } from "../utils/hashes.js";
import type { JsonValue } from "../types.js";
import { privateMeasurementAssociation } from "../evidence/private-measurement.js";

/** Semantic bookkeeping only. Root holds pending/best trees and the separate
 * parser's actual result; SQLite or an authored measurement cannot select W. */
export function privateExperimentAdapters(input: {
  rpc(value: unknown, signal?: AbortSignal): Promise<unknown>;
  database: WorkflowRunDatabase;
  artifacts: WorkflowArtifactStore;
}): WorkflowSemanticEffectAdapter[] {
  return (["measure", "record-experiment"] as const).map(kind => ({
    kind,
    semanticInput(context) {
      return canonicalJsonValue(context.input, {
        maxBytes: 2 * 1024 * 1024, maxDepth: 48, maxNodes: 50_000, maxStringScalars: 200_000,
      });
    },
    journalIdentity(context) {
      return { semanticKey: stableHash({ kind, input: context.semanticInput }),
        completionAuthority: "host-effect" as const, replayPolicy: "immutable" as const };
    },
    async execute(context) {
      context.signal.throwIfAborted();
      const value = context.semanticInput as Record<string, JsonValue>;
      if (kind === "record-experiment") {
        const measurement = normalizeProposalMeasurementResult(value.measurement);
        const operation = input.database.readOperation(measurement.operationId);
        if (operation?.kind !== "measure" || operation.status !== "completed"
          || stableHash(operation.result) !== stableHash(measurement)
          || input.database.listOperationsBetween({ afterOrdinal: operation.ordinal,
            beforeOrdinal: context.operation.ordinal, limit: 1 }).length) {
          throw new Error("Private experiment must immediately settle its completed measurement");
        }
      }
      const returned = await input.rpc({ ...value, kind: kind === "measure" ? "measure" : "settle-experiment",
        site: context.operation.sourceSite, operationId: context.operation.operationId, scopeId: context.operation.scopeId });
      context.signal.throwIfAborted();
      if (kind === "record-experiment") {
        const artifact = await input.artifacts.putJson({ kind: "proposal-experiment", value: returned as JsonValue });
        return normalizeProposalExperimentSettlementResult({
          ...(returned as object), artifactDigest: artifact.record.digest,
        }) as unknown as JsonValue;
      }
      const response = returned as { result: unknown; evidenceRoot: string; sampleRoots: string[] };
      const result = normalizeProposalMeasurementResult(response.result);
      const evidence = await fs.promises.readFile(`${response.evidenceRoot}/measurement.json`);
      if (sha256(evidence) !== result.artifactDigest) throw new Error("Private measurement artifact changed");
      await input.artifacts.putJson({ kind: "proposal-measurement", value: JSON.parse(evidence.toString()),
        metadata: { privateMeasurement: privateMeasurementAssociation(result) } });
      const digests: string[] = [];
      for (const root of response.sampleRoots) {
        for (const stream of ["stdout", "stderr"]) {
          const bytes = await fs.promises.readFile(`${root}/${stream}`);
          const existing = input.database.readArtifact(sha256(bytes));
          const artifact = existing ? await input.artifacts.read(existing)
            : await input.artifacts.putBytes({ kind: "private-command-stream", bytes, createdAt: context.run.createdAt });
          digests.push(artifact.record.digest);
        }
      }
      if (stableHash(digests) !== stableHash(result.sampleArtifactDigests)) throw new Error("Private measurement sample evidence changed");
      return result as unknown as JsonValue;
    },
    evidence(context) {
      const result = kind === "measure" ? normalizeProposalMeasurementResult(context.result)
        : normalizeProposalExperimentSettlementResult(context.result);
      const digests = [result.artifactDigest, ...("sampleArtifactDigests" in result ? result.sampleArtifactDigests : [])];
      return { artifacts: [...new Set(digests)].map((digest, ordinal) => {
        const artifact = input.database.readArtifact(digest);
        if (!artifact) throw new Error("Private experiment artifact missing");
        return { role: ordinal === 0 ? "output" as const : "evidence" as const, ordinal, artifact };
      }) };
    },
    restore(context) {
      // Restore the semantic value of a committed call, never a physical tree.
      // The private owner is live-only; interrupted execution cannot resume.
      return kind === "measure" ? normalizeProposalMeasurementResult(context.result)
        : normalizeProposalExperimentSettlementResult(context.result);
    },
  }));
}
