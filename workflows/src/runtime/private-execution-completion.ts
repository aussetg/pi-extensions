import fs from "node:fs";
import { stableHash, sha256 } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import type { WorkflowSemanticRunOutcome } from "./semantic-engine.js";
import type { PrivateSettlementSummary } from "./private-execution.js";
import { readRootLifecycleRecord } from "./root-directory-custody.js";
import { publishTerminalEvidenceFile, publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { PRIVATE_RUN_PUBLICATION_BYTES } from "./private-run-publication.js";
import { READ } from "./held.js";

const FORMAT = "pi-workflow-private-execution-complete";
type Identity = { runId: string; admissionHash: string };
export interface PrivateExecutionCompletion extends Identity {
  format: typeof FORMAT;
  productionAdmission: false;
  endedAt: string;
  status: WorkflowSemanticRunOutcome["status"];
  disposition: "accepted-applied-retired" | "semantic-outcome-not-workspace-acceptance";
  settlement?: PrivateSettlementSummary;
  outcomeHash: string;
  outcomeBytes: number;
  outcomeFileHash: string;
}

/** Only the drained execution owner writes this result. The small completion
 * marker commits it last. A result file alone never permits continuation. */
export async function publishPrivateExecutionCompletion(
  base: string, identity: Identity, outcome: WorkflowSemanticRunOutcome,
  settlement?: PrivateSettlementSummary,
): Promise<PrivateExecutionCompletion> {
  const content = Buffer.from(`${stableJson(outcome)}\n`);
  if (content.length > PRIVATE_RUN_PUBLICATION_BYTES) throw new Error("Private execution result exceeds its byte bound");
  const completion: PrivateExecutionCompletion = {
    format: FORMAT, productionAdmission: false, ...identity,
    endedAt: new Date().toISOString(), status: outcome.status,
    disposition: settlement?.outcome === "applied"
      ? "accepted-applied-retired" : "semantic-outcome-not-workspace-acceptance",
    ...(settlement ? { settlement: structuredClone(settlement) } : {}),
    outcomeHash: stableHash(outcome), outcomeBytes: content.length, outcomeFileHash: sha256(content),
  };
  await publishTerminalEvidenceFile({
    target: `${base}/execution-outcome.json`, content, bytes: content.length, hash: completion.outcomeFileHash,
  });
  await publishTerminalEvidenceRecord(base, "execution-complete.json", completion);
  return completion;
}

/** Delivery evidence only. Does not reopen a semantic DB, authorize physical
 * effects, infer process absence, or adopt older hash-only completions. */
export async function readPrivateExecutionCompletion(base: string, identity: Identity) {
  const completion = await readRootLifecycleRecord(base, "execution-complete.json") as PrivateExecutionCompletion | undefined;
  if (!completion) throw new Error("Private execution has no committed result; reconciliation required");
  const expectedKeys = "admissionHash,disposition,endedAt,format,outcomeBytes,outcomeFileHash,outcomeHash,productionAdmission,runId,status"
    + (completion.settlement ? ",settlement" : "");
  if (Object.keys(completion).sort().join(",") !== expectedKeys.split(",").sort().join(",")
    || completion.format !== FORMAT || completion.productionAdmission !== false
    || completion.runId !== identity.runId || completion.admissionHash !== identity.admissionHash
    || !["completed", "failed", "waiting", "paused", "stopped"].includes(completion.status)
    || typeof completion.endedAt !== "string" || !Number.isFinite(Date.parse(completion.endedAt))
    || new Date(completion.endedAt).toISOString() !== completion.endedAt
    || !Number.isSafeInteger(completion.outcomeBytes) || completion.outcomeBytes < 1
    || completion.outcomeBytes > PRIVATE_RUN_PUBLICATION_BYTES
    || !/^sha256:[a-f0-9]{64}$/u.test(completion.outcomeHash)
    || !/^sha256:[a-f0-9]{64}$/u.test(completion.outcomeFileHash)
    || completion.disposition !== (completion.settlement?.outcome === "applied"
      ? "accepted-applied-retired" : "semantic-outcome-not-workspace-acceptance")
    || (completion.settlement?.outcome === "applied" && (!completion.settlement.acceptanceHash
      || !completion.settlement.retirementHash || completion.status !== "completed"))) {
    throw new Error("Private execution completion changed identity or disposition");
  }
  const file = await fs.promises.open(`${base}/execution-outcome.json`, READ);
  let outcome: WorkflowSemanticRunOutcome;
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.uid || before.gid || before.nlink !== 1n
      || (before.mode & 0o7777n) !== 0o600n || before.size !== BigInt(completion.outcomeBytes)) {
      throw new Error("Private execution result changed custody or size");
    }
    const content = Buffer.alloc(completion.outcomeBytes + 1);
    let used = 0;
    while (used < content.length) {
      const { bytesRead } = await file.read(content, used, content.length - used, used);
      if (!bytesRead) break;
      used += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    const bytes = content.subarray(0, used);
    if (used !== completion.outcomeBytes || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
      || sha256(bytes) !== completion.outcomeFileHash) throw new Error("Private execution result changed content");
    outcome = JSON.parse(bytes.toString("utf8"));
    if (`${stableJson(outcome)}\n` !== bytes.toString("utf8")
      || stableHash(outcome) !== completion.outcomeHash || outcome.status !== completion.status
      || (outcome.status === "completed" ? outcome.result === undefined : !outcome.failure)) {
      throw new Error("Private execution result changed committed outcome");
    }
  } finally { await file.close(); }
  return { completion, outcome };
}
