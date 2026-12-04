import fs from "node:fs";
import type { PrivateExecutionContext } from "./private-execution.js";
import type { PrivateHeldScopeTree } from "./private-scope-workspace.js";
import type { PrivateScopeCustody, PrivateExperimentLease } from "./private-scope-custody.js";
import { privateProcessLimits, runPrivateNativeProcess } from "./private-native-process.js";
import { copyPrivateInputTree } from "./private-input-tree.js";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { privateMeasurementTree, privateMeasurementChanges } from "./private-measurement-tree.js";
import { normalizeWorkspaceCheckpoint } from "../workspaces/workspace-graph.js";
import { normalizeProposalMeasurementResult, createProposalExperimentSettlementReceipt,
  proposalExperimentSettlementIdentity, normalizeProposalExperimentReport, type ProposalMeasurementResult } from "../proposals/experiment-domain.js";
import type { BtrfsNativeHelper } from "../workspaces/btrfs-native.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { discoverPhysicalCoreTopology, physicalCoreAffinity } from "../systemd/cpu-topology.js";
import type { PrivateCommandOutputBudget } from "./private-command-budget.js";
import { assertFinalExperimentState } from "../proposals/experiment-final-state.js";
import { copyEvaluatorBundle } from "../measurements/evaluator-bundle.js";
import { measurementRuntimeIdentity } from "../measurements/runtime-identity.js";
import { fd, withHandles } from "./held.js";

type Native = Parameters<typeof runPrivateNativeProcess>[0];
type Plan = ReturnType<PrivateExecutionContext["measurementAuthority"]>;
type Tree = Awaited<ReturnType<typeof privateMeasurementTree>>;
interface Measured {
  lease: PrivateExperimentLease<PrivateHeldScopeTree>;
  result: ProposalMeasurementResult;
}
interface Evaluator { tree: fs.promises.FileHandle; identity: Awaited<ReturnType<typeof copyEvaluatorBundle>> }

export interface PrivateMeasurementInput {
  common: Pick<Native, "program" | "root" | "groups" | "lease" | "identity" | "runtime" | "capsule" | "cwdRelative" | "beforeGrant">;
  helper: BtrfsNativeHelper;
  outputBudget: PrivateCommandOutputBudget;
  /** Holds the new directory in `held`, or for the whole run when omitted. */
  fresh(parent: fs.promises.FileHandle, name: string, held?: fs.promises.FileHandle[]): Promise<fs.promises.FileHandle>;
}

/** Live root-owned experiment cursor. Control can request rejection, not pick
 * a restore source. The parser is separate from every evaluator process.
 * One experiment runs at a time; a failed one poisons the cursor. */
export class PrivateMeasurementLauncher {
  private ordinal = 0;
  private baseline?: Measured;
  private best?: Measured;
  private pending?: Measured;
  private busy = false;
  private poisoned = false;
  private original?: Tree;
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly operations = new Set<string>();
  private readonly evaluators = new Map<string, Evaluator>();
  /** Captured once per run; later checks re-hash only when a stat changed. */
  private readonly runtime = measurementRuntimeIdentity();

  constructor(private readonly context: PrivateExecutionContext,
    private readonly owner: PrivateScopeCustody<PrivateHeldScopeTree>, private readonly input: PrivateMeasurementInput) {}

  async measure(value: Record<string, unknown>, signal: AbortSignal) {
    const { context } = this;
    return await this.launch(() => withHandles("Private measurement handles did not close", async held => {
      const operationId = identifier(value.operationId);
      if (this.pending || this.operations.has(operationId) || value.scopeId !== context.rootScopeId || this.ordinal >= 33) {
        throw new Error("Private measurement requires a fresh root experiment");
      }
      const plan = context.measurementAuthority(value.site, value.profile, value.metrics, value.sampling, value.writePaths);
      const evaluator = await this.evaluator(plan);
      const runtimeIdentity = await this.runtime.check();
      const cpus = plan.profile.cpuAffinity
        ? physicalCoreAffinity(await discoverPhysicalCoreTopology(), plan.profile.cpuAffinity.physicalCores) : [];
      this.operations.add(operationId);
      const number = ++this.ordinal;
      const lease = await this.owner.measure(context.rootScopeId, operationId);
      const checkpoint = await this.checkpoint(number, operationId, lease, plan);
      const sources: fs.promises.FileHandle[] = [], sampleResults: unknown[] = [], sampleRoots: string[] = [];
      for (let sample = 0; sample < plan.sampling.warmups + plan.sampling.samples; sample++) {
        signal.throwIfAborted();
        await this.runtime.check();
        const result = await this.program(held, lease.tree, `measure-${number}-sample-${sample}`, {
          role: "command", command: plan.command,
        }, signal, [], cpus, evaluator.tree);
        await this.runtime.check();
        sources.push(result.notes); sampleResults.push(result.result); sampleRoots.push(result.evidenceRoot);
      }
      const parsed = await this.program(held, lease.tree, `measure-${number}-parser`, {
        role: "measurement-parser", plan, checkpoint, samples: sampleResults,
        executionEnvironment: { cpuAffinity: cpus, limits: plan.command.limits, resources: context.safety,
          nativeHash: sha256(await fs.promises.readFile(this.input.common.program)),
          evaluator: evaluator.identity, runtime: runtimeIdentity },
        ...(this.baseline ? { baseline: this.baseline.result } : {}), ...(this.best ? { reference: this.best.result } : {}),
      }, signal, sources);
      const result = normalizeProposalMeasurementResult(parsed.result);
      if (stableHash(result.checkpoint) !== stableHash(checkpoint)) {
        throw new Error(`Private measurement parser changed held checkpoint ${checkpoint.checkpointId}`);
      }
      for (const [index, source] of [...sources, parsed.notes].entries()) {
        const name = index === sources.length ? parsed.name : `measure-${number}-sample-${index}`;
        const target = await this.input.fresh(context.agentStorage.evidence, name, held);
        await copyPrivateInputTree(source, target);
      }
      this.pending = { lease, result };
      return { result, evidenceRoot: parsed.evidenceRoot, sampleRoots };
    }));
  }

  async settle(value: Record<string, unknown>, signal: AbortSignal) {
    const { context, input } = this;
    return await this.launch(async () => {
      signal.throwIfAborted();
      context.experimentSite(value.site);
      const operationId = identifier(value.operationId), measured = this.pending, best = this.best;
      if (!measured || this.operations.has(operationId) || value.scopeId !== context.rootScopeId
        || stableHash(value.measurement) !== stableHash(measured.result)
        || !["accepted", "rejected"].includes(String(value.disposition))) {
        throw new Error("Private settlement changed its held measurement");
      }
      const accepted = value.disposition === "accepted";
      if (accepted ? !measured.result.evaluation.acceptable : !best) throw new Error("Private experiment disposition is ineligible");
      const report = normalizeProposalExperimentReport(value.report, this.baseline ? "candidate" : "baseline");
      this.operations.add(operationId);
      const current = await this.owner.settleExperiment(measured.lease, operationId, accepted ? undefined : best!.lease.tree);
      const restoration = accepted ? undefined : {
        operationId, candidate: measured.lease.tree.objectName, reference: best!.lease.tree.objectName,
        current: current.objectName, stateHash: best!.result.checkpoint.stateHash, retainedPrevious: true,
      };
      const receipt = createProposalExperimentSettlementReceipt({
        measurementId: measured.result.measurementId, disposition: accepted ? "accepted" : "rejected", report,
        finalStateHash: accepted ? measured.result.checkpoint.stateHash : best!.result.checkpoint.stateHash,
        ...(restoration ? { restorationReceiptHash: stableHash(restoration) } : {}),
      });
      await publishTerminalEvidenceRecord(fd(input.common.root), `experiment-${this.ordinal}-complete.json`, {
        receipt, ...(restoration ? { restoration } : {}), disposition: "experiment-not-proposal-acceptance",
      });
      if (accepted) { this.baseline ??= measured; this.best = measured; }
      this.pending = undefined;
      const { format: _format, ...fields } = receipt;
      return { format: "pi-workflow-proposal-experiment", ...fields,
        experimentId: proposalExperimentSettlementIdentity(operationId, receipt.receiptHash) };
    });
  }

  assertComplete() {
    if (this.busy || this.poisoned || this.pending) throw new Error("Private experiments require reconciliation");
  }

  /** The final proposal must be the best measured state, if any was measured. */
  assertFinalState(stateHash: string, changedPaths: readonly string[]) {
    const best = this.best;
    if (this.busy || this.poisoned || this.pending || (this.ordinal > 0 && !best)) {
      throw new Error("Private experiments require reconciliation");
    }
    if (best) assertFinalExperimentState(best.result, stateHash, changedPaths);
    return best ? { measurementId: best.result.measurementId,
      checkpointHash: best.result.checkpoint.checkpointHash, stateHash,
      writePathsHash: best.result.writePathsHash } : null;
  }

  async close() { await Promise.allSettled([...this.tasks]); }

  private launch<T>(work: () => Promise<T>): Promise<T> {
    if (this.busy || this.poisoned) throw new Error("Private experiment is busy or requires reconciliation");
    this.busy = true;
    const task = work().catch(error => { this.poisoned = true; throw error; }).finally(() => { this.busy = false; });
    this.tasks.add(task);
    void task.finally(() => this.tasks.delete(task)).catch(() => {});
    return task;
  }

  /** One evaluator bundle per profile, copied from Q once per run. */
  private async evaluator(plan: Plan) {
    const { context, input, evaluators } = this;
    let evaluator = evaluators.get(plan.profile.hash);
    if (!evaluator) {
      const tree = await input.fresh(context.workspace.scratch, `evaluator-${evaluators.size + 1}`);
      const identity = await copyEvaluatorBundle(context.workspace.q, tree, plan.profile.evaluator!);
      evaluator = { tree, identity };
      evaluators.set(plan.profile.hash, evaluator);
      await publishTerminalEvidenceRecord(fd(input.common.root), `evaluator-${evaluators.size}.json`, identity);
    }
    return evaluator;
  }

  /** The measured tree as a workspace checkpoint, relative to original Q. */
  private async checkpoint(number: number, operationId: string, lease: Measured["lease"], plan: Plan) {
    const { context, input } = this;
    this.original ??= await privateMeasurementTree({ objectName: context.launch.objectId,
      handle: context.workspace.q, inspection: await input.helper.inspect(context.workspace.q) }, input.helper,
      context.workspace.ignored, context.workspace.ignorePolicy);
    const manifest = await privateMeasurementTree(lease.tree, input.helper, context.workspace.ignored, context.workspace.ignorePolicy);
    const changedPaths = privateMeasurementChanges(this.original, manifest);
    const checkpointBody = {
      format: "pi-workflow-workspace-checkpoint", checkpointId: `checkpoint_${stableHash({
        operationId, objectName: lease.tree.objectName,
      }).slice(7, 39)}`, operationId, scopeId: context.rootScopeId, objectId: lease.tree.objectName,
      stateHash: manifest.hash, inventoryHash: stableHash(manifest.states), changedPaths,
      roots: [{ semanticPath: ".", objectParent: "/private-snapshot", projectRelative: ".",
        path: `/private-snapshot/${lease.tree.objectName}`, inspection: lease.tree.inspection,
        authorityHash: context.workspace.admissionHash, receiptHash: stableHash(lease.tree.inspection) }],
      createdAt: new Date().toISOString(),
    };
    const checkpoint = normalizeWorkspaceCheckpoint({ ...checkpointBody, checkpointHash: stableHash(checkpointBody) });
    // The checkpoint binds the manifest hash and changed paths; the full
    // manifest of a real project does not fit a lifecycle record.
    await publishTerminalEvidenceRecord(fd(input.common.root), `measure-${number}-inventory.json`, {
      checkpoint, manifestHash: manifest.hash, manifestEntries: Object.keys(manifest.states).length,
      originalHash: this.original.hash, planHash: stableHash(plan),
    });
    return checkpoint;
  }

  /** One evaluator or parser process against `tree`. Neither authored control
   * nor an SDK can modify raw evaluator evidence before the separate parser
   * consumes it. Export copies only afterward. */
  private async program(held: fs.promises.FileHandle[], tree: PrivateHeldScopeTree, name: string,
    configuration: Record<string, unknown>, signal: AbortSignal, sources: readonly fs.promises.FileHandle[] = [],
    cpus: readonly number[] = [], evaluator?: fs.promises.FileHandle) {
    const { context, input } = this;
    const state = await input.fresh(context.workspace.scratch, `${name}-state`, held);
    const notes = await input.fresh(context.workspace.scratch, `${name}-notes`, held);
    const execution = await input.fresh(state, "execution", held);
    const inputs = await input.fresh(context.workspace.scratch, `scope-${name}-inputs`, held);
    if (evaluator) {
      const target = await input.fresh(inputs, "evaluator", held);
      await copyPrivateInputTree(evaluator, target);
    }
    for (const [index, source] of sources.entries()) {
      const target = await input.fresh(inputs, `sample-${index}`, held);
      await copyPrivateInputTree(source, target);
    }
    const command = configuration.command as { limits: { timeoutMs: number; outputBytes: number } } | undefined;
    const accountOutput = command ? input.outputBudget.reserve(command.limits.outputBytes) : undefined;
    const result = await runPrivateNativeProcess({
      ...input.common, runId: context.runId, admissionHash: context.workspace.admissionHash,
      entry: "src/runtime/private-command-entry.js", name: `${context.runId}-${name}`,
      execution, project: tree.handle, state, evidence: notes, inputs, mounts: [],
      configuration, grant: { access: "read", role: configuration.role, objectName: tree.objectName },
      cpuAffinity: cpus, signal,
      limits: command ? privateProcessLimits(context.safety, command.limits.timeoutMs + 10_000)
        : privateProcessLimits(context.safety, 30_000, "helper"),
      async message() { throw new Error("Private evaluator cannot request host services"); },
      async afterDrain(result, fence) {
        if (fence.cancelled) throw new Error("Private measurement interrupted");
        const outputBudget = await accountOutput?.(notes);
        await publishTerminalEvidenceRecord(fd(input.common.root), `${name}-complete.json`, {
          objectName: tree.objectName, issuanceHash: fence.issuanceHash, result,
          outputBudget: outputBudget ?? null,
          disposition: "measurement-not-proposal-acceptance",
        });
        return result;
      },
    });
    return { result, notes, name, evidenceRoot: `/evidence/${name}` };
  }
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^operation_[a-f0-9]{32}$/u.test(value)) throw new Error("Private experiment operation refused");
  return value;
}
