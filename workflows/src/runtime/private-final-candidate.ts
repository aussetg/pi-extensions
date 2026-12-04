import fs from "node:fs";
import type { PrivateExecutionContext } from "./private-execution.js";
import type { PrivateFinalWorkspace } from "./private-scope-workspace.js";
import type { PrivateFinalProposal, PrivateFinalEnvironment } from "./private-final-plan.js";
import type { PrivateCommandOutputBudget } from "./private-command-budget.js";
import { privateProcessLimits, runPrivateNativeProcess } from "./private-native-process.js";
import { privateMeasurementTree } from "./private-measurement-tree.js";
import { publishTerminalEvidenceFile, publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { STORAGE_UID } from "./identities.js";
import { READ, fd } from "./held.js";

/* Final settlement, stage 2 of 3: candidate. A contained publisher copies the
 * selection into a fresh C, the owner seals it as F, and the admitted
 * verification commands each run against their own writable F derivative. */

export type PrivateFinalCandidate = Awaited<ReturnType<typeof constructPrivateFinalCandidate>>;

/** No supplied object ID can select C/F. This continuation consumes the live
 * workspace owner's fresh C, runs a contained publisher, drains it, then asks
 * that same owner for an independently imported F and verifies its whole tree. */
export async function constructPrivateFinalCandidate(
  context: PrivateExecutionContext, proposal: PrivateFinalProposal,
  inventoryHash: string, storage: PrivateFinalWorkspace, environment: PrivateFinalEnvironment,
) {
  const base = fd(context.workspace.directory), planHash = stableHash(proposal.plan);
  const curated = await storage.curate();
  const state = await environment.fresh(context.workspace.scratch, "final-publisher-state");
  const execution = await environment.fresh(state, "execution");
  const notes = await environment.fresh(context.workspace.scratch, "final-publisher-notes");
  const inputs = await environment.fresh(context.workspace.scratch, "final-publisher-inputs");
  const incoming = await environment.fresh(inputs, "incoming");
  const incomingProposal = await environment.fresh(incoming, "proposal");
  await environment.fresh(incomingProposal, "workspace");
  const file = await fs.promises.open(`${fd(inputs)}/plan.json`, "wx", 0o400);
  try { await file.writeFile(`${stableJson(proposal.plan)}\n`); await file.chown(STORAGE_UID, STORAGE_UID); await file.sync(); }
  finally { await file.close(); }
  await inputs.sync();
  const published = await runPrivateNativeProcess({
    ...environment.common, runId: context.runId, admissionHash: context.workspace.admissionHash,
    entry: "src/runtime/private-command-entry.js", name: `${context.runId}-final-publisher`,
    execution, project: curated.handle, state, evidence: notes, inputs,
    mounts: [{ source: proposal.proposal.handle, destination: "/inputs/incoming/proposal/workspace" }],
    cwdRelative: ".", configuration: { role: "proposal-publisher", planHash },
    grant: { access: "write", role: "proposal-publisher", objectName: curated.objectName },
    cpuAffinity: [], limits: privateProcessLimits(context.safety, 120_000, "helper"),
    ...(context.signal ? { signal: context.signal } : {}),
    async message() { throw new Error("Private publisher cannot request services"); },
    async afterDrain(value, fence) {
      const result = value as { planHash?: string; selectedPaths?: number; copiedBytes?: number };
      if (fence.cancelled || !result || result.planHash !== planHash
        || result.selectedPaths !== proposal.plan.entries.filter(e => e.action === "select").length
        || !Number.isSafeInteger(result.copiedBytes) || result.copiedBytes! < 0
        || result.copiedBytes! > 256 * 1024 * 1024) throw new Error("Private publisher did not complete exact selection");
      const record = { result, issuanceHash: fence.issuanceHash, inventoryHash,
        curatedObjectName: curated.objectName, proposalObjectName: proposal.proposal.objectName,
        processAbsence: true, disposition: "published-not-accepted" };
      await publishTerminalEvidenceRecord(`${base}/final-settlement`, "publisher-complete.json", record);
      return record;
    },
  });
  await environment.common.beforeGrant();
  const final = await storage.seal(curated);
  const actual = await privateMeasurementTree(final, environment.helper, context.workspace.ignored, context.workspace.ignorePolicy);
  if (actual.hash !== proposal.plan.selectedTreeHash) throw new Error("Private F differs from complete fixed selection");
  await environment.common.beforeGrant();
  const receipt = {
    format: "pi-workflow-private-final-candidate", productionAdmission: false,
    runId: context.runId, admissionHash: context.workspace.admissionHash,
    inventoryHash, publisherHash: stableHash(published), planHash,
    curated: { objectName: curated.objectName, inspection: curated.inspection },
    final: { objectName: final.objectName, inspection: final.inspection },
    expectedTreeHash: proposal.plan.selectedTreeHash, actualTreeHash: actual.hash,
    disposition: "verified-candidate-not-accepted",
  };
  context.signal?.throwIfAborted();
  await publishTerminalEvidenceRecord(`${base}/final-settlement`, "candidate-complete.json", receipt);
  return { curated, final, tree: actual, receipt };
}

export function privateVerificationCommandOutcome(
  status: string, exitCode: number, events: { pids: string; memory: string },
): "passed" | "failed" | "error" {
  if (status !== "completed" || exitCode < 0
    || !/^max 0$/mu.test(events.pids) || !/^oom 0$/mu.test(events.memory)
    || !/^oom_kill 0$/mu.test(events.memory)) return "error";
  return exitCode === 0 ? "passed" : "failed";
}

/** Commands are fixed by original admission. Each check gets a new writable F
 * derivative, no P/evidence mounts, no host services, and fresh observed drain.
 * A passing result is verification evidence, never physical acceptance. */
export async function verifyPrivateFinalCandidate(
  context: PrivateExecutionContext, candidate: PrivateFinalCandidate, storage: PrivateFinalWorkspace,
  environment: PrivateFinalEnvironment, budget: PrivateCommandOutputBudget,
) {
  const plan = context.verificationAuthority;
  if (!context.requiresSettlement || !plan) throw new Error("Private final verification is not admitted");
  const journal = `${fd(context.workspace.directory)}/final-settlement`;
  const started = Date.now(), candidateHash = stableHash(candidate.receipt), planHash = stableHash(plan);
  await publishTerminalEvidenceRecord(journal, "verification-intent.json", {
    runId: context.runId, admissionHash: context.workspace.admissionHash, candidateHash,
    planHash, profileHash: plan.profile.hash, bindingHash: plan.bindingHash,
    checks: plan.checks.map(check => ({ name: check.name, notApplicable: check.notApplicable })),
    productionAdmission: false,
  });
  const checks: Array<{ name: string; outcome: "passed" | "failed" | "error"; evidenceHash: string }> = [];
  async function checkFinal() {
    await environment.common.beforeGrant();
    if ((await privateMeasurementTree(candidate.final, environment.helper, context.workspace.ignored, context.workspace.ignorePolicy)).hash !== candidate.tree.hash) {
      throw new Error("Private verification changed immutable F");
    }
  }
  for (const [index, planned] of plan.checks.entries()) {
    context.signal?.throwIfAborted();
    const remaining = plan.maximumAttemptMs - (Date.now() - started);
    if (remaining <= 0) throw new Error("Private verification exhausted its attempt deadline");
    await checkFinal();
    const name = `verification-${index + 1}`;
    let evidence: Record<string, unknown>, outcome: "passed" | "failed" | "error" = "passed";
    const admittedCommand = planned.command;
    if (!admittedCommand) {
      evidence = { name: planned.name, notApplicable: planned.notApplicable, planHash, candidateHash };
    } else {
      const command = structuredClone(admittedCommand);
      command.limits.timeoutMs = Math.min(command.limits.timeoutMs, remaining);
      const completed = await storage.verify(candidate.final, async (derivative, scratch) => {
        const scratchRoot = await environment.fresh(scratch.handle, `runtime-${context.runId}-${index + 1}`);
        const state = await environment.fresh(scratchRoot, "state");
        const execution = await environment.fresh(state, "execution");
        const notes = await environment.fresh(scratchRoot, "notes");
        const inputs = await environment.fresh(scratchRoot, "inputs");
        const account = budget.reserve(command.limits.outputBytes);
        return runPrivateNativeProcess({
          ...environment.common, runId: context.runId, admissionHash: context.workspace.admissionHash,
          entry: "src/runtime/private-command-entry.js", name: `${context.runId}-${name}`,
          execution, project: derivative.handle, state, evidence: notes, inputs, mounts: [],
          cwdRelative: context.workspace.cwdRelative, configuration: { role: "verification", command },
          grant: { access: "write", role: "verification", objectName: derivative.objectName },
          cpuAffinity: [], limits: privateProcessLimits(context.safety, command.limits.timeoutMs + 10_000),
          ...(context.signal ? { signal: context.signal } : {}),
          async message() { throw new Error("Private verification cannot request host services"); },
          async afterDrain(value, fence) {
            const result = value as { status?: string; exitCode?: number;
              streams?: Array<{ name: string; bytes: number; hash: string }> };
            if (fence.cancelled || !result || !["completed", "timed-out", "output-limited"].includes(result.status!)
              || !Number.isInteger(result.exitCode) || result.exitCode! < -1 || result.exitCode! > 255
              || !Array.isArray(result.streams) || result.streams.length !== 2) {
              throw new Error("Private verification lacks its drained command result");
            }
            let total = 0;
            for (const [index, stream] of ["stdout", "stderr"].entries()) {
              const expected = result.streams[index]!;
              const file = await fs.promises.open(`${fd(notes)}/${stream}`, READ);
              try {
                const stat = await file.stat();
                if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== STORAGE_UID || stat.gid !== STORAGE_UID
                  || (stat.mode & 0o7777) !== 0o600 || expected.name !== stream
                  || expected.bytes !== stat.size || (total += stat.size) > command.limits.outputBytes) {
                  throw new Error("Private verification output lost custody or exceeded its bound");
                }
                const bytes = await file.readFile();
                if (bytes.length !== stat.size || sha256(bytes) !== expected.hash) {
                  throw new Error("Private verification output changed exact bytes");
                }
                await publishTerminalEvidenceFile({ target: `${journal}/${name}-${stream}`,
                  content: bytes, bytes: bytes.length, hash: sha256(bytes) });
              } finally { await file.close(); }
            }
            return { result, outputBudget: await account(notes), issuanceHash: fence.issuanceHash,
              derivativeObjectName: derivative.objectName, finalObjectName: candidate.final.objectName,
              scratchObjectName: scratch.objectName,
              resourceEvents: {
                pids: await fs.promises.readFile(`${fd(fence.group)}/pids.events`, "utf8"),
                memory: await fs.promises.readFile(`${fd(fence.group)}/memory.events`, "utf8"),
              },
              processAbsence: true, proposalExposed: false, verificationWritesIncluded: false };
          },
        });
      });
      outcome = privateVerificationCommandOutcome(completed.result.status!, completed.result.exitCode!, completed.resourceEvents);
      evidence = { name: planned.name, planHash, candidateHash, command, ...completed };
    }
    await checkFinal();
    const record = { ...evidence, outcome, disposition: "verification-not-acceptance" };
    await publishTerminalEvidenceRecord(journal, `${name}-complete.json`, record);
    checks.push({ name: planned.name, outcome, evidenceHash: stableHash(record) });
  }
  const outcome = checks.some(check => check.outcome === "error") ? "error"
    : checks.some(check => check.outcome === "failed") ? "failed" : "passed";
  if (Date.now() - started > plan.maximumAttemptMs) throw new Error("Private verification exhausted its attempt deadline");
  const receipt = { format: "pi-workflow-private-final-verification", productionAdmission: false,
    runId: context.runId, admissionHash: context.workspace.admissionHash, candidateHash, planHash,
    finalObjectName: candidate.final.objectName, finalTreeHash: candidate.tree.hash, checks, outcome,
    disposition: "verification-not-acceptance" };
  context.signal?.throwIfAborted();
  await publishTerminalEvidenceRecord(journal, "verification-complete.json", receipt);
  context.signal?.throwIfAborted();
  context.recordVerification({ outcome, evidenceHash: stableHash(receipt),
    checks: checks.map(({ name, outcome }) => ({ name, outcome })) });
  return receipt;
}
