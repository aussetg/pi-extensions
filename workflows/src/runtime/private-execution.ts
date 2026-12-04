import fs from "node:fs";
import path from "node:path";
import { WorkflowRunDatabaseReader } from "../persistence/run-database.js";
import { readAdmittedWorkflowInvocationSnapshot, reviewedWorkflowFromInvocationSnapshot } from "../persistence/admitted-workflow-invocation.js";
import type { WorkflowStaticEffectResources, WorkflowStaticEffectBinding } from "./effect-adapters.js";
import type { WorkflowAgentDescriptor } from "../definition/workflow-types.js";
import type { SafetyConfiguration } from "./durable-types.js";
import { withPrivateWorkspace } from "./private-workspace.js";
import { copyStorageDatabase } from "./storage-admission-custody.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { agentCheckpoint } from "../evidence/agent-checkpoint.js";
import { openRootLifecycleDirectory } from "./root-directory-custody.js";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import type { PrivateCheckpointReceipt } from "./private-workspace.js";
import type { WorkflowSemanticRunOutcome } from "./semantic-engine.js";
import type { PrivateAgentAssociation, PrivateSemanticResult } from "./private-semantic.js";
import { privateAgentAccess } from "./private-agent-access.js";
import { privateCommandAuthority } from "./private-command.js";
import { privateMeasurementAuthority } from "./private-measurement-authority.js";
import { privateVerificationAuthority } from "./private-verification-authority.js";
import { publishPrivateExecutionCompletion } from "./private-execution-completion.js";
import { publishPrivateRecoveryBundle } from "./private-recovery-record.js";
import { privateLiveApplicationText, type PrivateLiveApplicationPaths } from "./private-final-settle.js";
import { STORAGE_UID } from "./identities.js";
import { READ, fd } from "./held.js";

type Workspace = Parameters<Parameters<typeof withPrivateWorkspace>[3]>[0];

export interface PrivateVerificationSummary {
  outcome: "passed" | "failed" | "error";
  checks: Array<{ name: string; outcome: "passed" | "failed" | "error" }>;
  evidenceHash: string;
}
export interface PrivateSettlementSummary {
  outcome: "applied" | "conflicted" | "rejected";
  acceptanceHash: string | null;
  applicationHash: string;
  retirementHash: string | null;
  /** Presentation only: what the live application left in the project. */
  live?: PrivateLiveApplicationPaths;
}

/** What the private launcher hands to the semantic owner for one run. */
export interface PrivateExecutionContext {
  workspace: Workspace;
  execution: fs.promises.FileHandle;
  /** Fresh writable storage, outside the project and semantic database tree. */
  agentStorage: { state: fs.promises.FileHandle; evidence: fs.promises.FileHandle };
  runId: string;
  launch: { objectId: string; authorityHash: string };
  workspaceObjectId: string;
  agentAccess: ReturnType<typeof privateAgentAccess>;
  commandAuthority: ReturnType<typeof privateCommandAuthority>;
  measurementAuthority: ReturnType<typeof privateMeasurementAuthority>;
  verificationAuthority: ReturnType<typeof privateVerificationAuthority>;
  recordVerification(summary: PrivateVerificationSummary): void;
  recordSettlement(summary: PrivateSettlementSummary): void;
  experimentSite(site: unknown): void;
  rootScopeId: string;
  requiresSettlement: boolean;
  safety: SafetyConfiguration;
  agentDefinition(site: string, hash: string): { descriptor: WorkflowAgentDescriptor; binding: WorkflowStaticEffectBinding };
  structureSite(site: string, kind: "map" | "parallel"): void;
  recordScopedAgent(capture: PrivateCheckpointReceipt, association: PrivateAgentAssociation): void;
  signal?: AbortSignal;
}

const INPUTS = ["source.flow.ts", "context/static-resources.json", "context/executable.js",
  "context/invocation.json", "context/registry-policy.json", "context/invocation-resources.json",
  "context/runtime-api.json"];

/**
 * Execute admitted scoped agents inside the existing root
 * workspace lifetime. The launcher is trusted root code, never workflow input.
 * It must expose fresh execution/SDK storage and an initially read-only project
 * view. Only the held admission can grant a writer epoch. Retain the lease
 * independently of the unprivileged semantic process, and return only after
 * authoritative whole-process-tree drain, including on rejection. No database writer, semantic engine,
 * or worker-modified SQLite/evidence parser runs here. Returned semantic facts
 * never authorize physical effects.
 *
 * Input SQLite stays immutable. Execution SQLite and evidence are root-private
 * and retained after failure; nothing is restored over the public run.
 */
export async function executePrivateWorkspaceWorkflow(
  runId: string,
  policy: Parameters<typeof withPrivateWorkspace>[1],
  storage: Parameters<typeof withPrivateWorkspace>[2],
  runSemantic: (context: PrivateExecutionContext) => Promise<PrivateSemanticResult>,
  signal?: AbortSignal,
) {
  return withPrivateWorkspace(runId, policy, storage, async workspace => {
    const base = fd(workspace.directory);
    const handles: fs.promises.FileHandle[] = [];
    let result: WorkflowSemanticRunOutcome | undefined;
    const errors: unknown[] = [];
    try {
      storage.setupSignal?.throwIfAborted();
      signal?.throwIfAborted();
      const staged = await stageExecution(workspace, runId, handles);
      const admitted = await admittedAuthorities(workspace, runId, staged.runDirectory);
      const agentStorage = await delegateStorage(workspace, staged, handles);
      storage.setupSignal?.throwIfAborted();
      const presented: { verification?: PrivateVerificationSummary; settlement?: PrivateSettlementSummary } = {};
      const { run, requiresSettlement } = admitted;
      const reported = await runSemantic({ ...admitted.authorities, workspace, execution: staged.parent, runId,
        agentStorage: { state: agentStorage[0]!.handle, evidence: agentStorage[1]!.handle },
        launch: { objectId: admitted.qName, authorityHash: workspace.admissionHash },
        workspaceObjectId: admitted.wName,
        recordVerification(summary) {
          if (!requiresSettlement || presented.verification) throw new Error("Private verification presentation is already consumed or unadmitted");
          presented.verification = structuredClone(summary);
        },
        recordSettlement(summary) {
          if (!requiresSettlement || presented.settlement) throw new Error("Private settlement presentation is already consumed or unadmitted");
          presented.settlement = structuredClone(summary);
        },
        rootScopeId: run.rootScopeId, requiresSettlement, safety: structuredClone(run.safety),
        ...(signal ? { signal } : {}) });
      signal?.throwIfAborted();
      await assertFencedCustody(workspace, runId, staged, agentStorage, handles);
      if (!reported?.outcome || !["completed", "failed", "paused", "waiting", "stopped"].includes(reported.outcome.status)) {
        throw new Error(`Private semantic process of run ${runId} returned without an outcome`);
      }
      const held = admitted.scopedAgents;
      if (reported.finalizedAgent || !Array.isArray(reported.scopedAgents)
        || reported.scopedAgents.length !== held.size
        || new Set(reported.scopedAgents.map(agent => agent.operationId)).size !== held.size
        || reported.scopedAgents.some(agent => stableHash(agent) !== stableHash(held.get(agent.operationId) ?? null))) {
        throw new Error(`Private run ${runId} reported agent evidence that differs from its held captures`);
      }
      result = settledOutcome(reported.outcome, requiresSettlement, presented.verification, presented.settlement);
      if (sha256(await fs.promises.readFile(path.join(fd(workspace.intake), "run.sqlite"))) !== staged.inputHash) {
        throw new Error(`Private execution of run ${runId} altered its admitted input database`);
      }
      await publishPrivateRecoveryBundle(base, {
        format: "pi-workflow-private-semantic-completion-intent", productionAdmission: false,
        runId, admissionHash: workspace.admissionHash, outcome: result,
        ...(presented.settlement ? { settlement: presented.settlement } : {}),
        scratch: await storage.helper.inspect(workspace.scratch),
      }, "semantic");
      await workspace.checkScratch();
      await workspace.retireScratch();
      await publishPrivateExecutionCompletion(base, { runId, admissionHash: workspace.admissionHash }, result, presented.settlement);
    } catch (error) { errors.push(error); }
    finally {
      for (const handle of handles.reverse()) {
        try { await handle.close(); } catch (error) { errors.push(error); }
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, "Private execution failed; state retained for reconciliation");
    return result!;
  });
}

/** One-shot creation of scratch/execution/<run>: a copy of the admitted
 * database and run inputs. A partial execution is reconciliation work, not
 * permission to reset the cursor or rerun an already completed effect. */
async function stageExecution(workspace: Workspace, runId: string, handles: fs.promises.FileHandle[]) {
  const hold = (handle: fs.promises.FileHandle) => { handles.push(handle); return handle; };
  const scratchBase = fd(workspace.scratch), inputRoot = fd(workspace.intake);
  const writable: fs.promises.FileHandle[] = [];
  await workspace.checkScratch();
  await fs.promises.mkdir(path.join(scratchBase, "execution"), { mode: 0o700 });
  const parent = hold(await openRootLifecycleDirectory(scratchBase, "execution"));
  await fs.promises.mkdir(path.join(fd(parent), runId), { mode: 0o700 });
  const directory = hold(await openRootLifecycleDirectory(fd(parent), runId));
  await parent.sync();
  await workspace.directory.sync();
  // Persisted invocation readers require the literal run-id basename.
  // The root-private directory stays held under this lifetime and lease.
  const runDirectory = await fs.promises.realpath(fd(directory));
  await publishTerminalEvidenceRecord(fd(workspace.directory), "execution-intent.json", {
    format: "pi-workflow-private-execution", productionAdmission: false,
    runId, admissionHash: workspace.admissionHash,
  });
  const source = hold(await fs.promises.open(path.join(inputRoot, "run.sqlite"), READ));
  const output = hold(await fs.promises.open(path.join(runDirectory, "run.sqlite"), "wx", 0o600));
  writable.push(output);
  await copyStorageDatabase(source, output);
  const inputHash = sha256(await source.readFile());
  await fs.promises.mkdir(path.join(runDirectory, "context"), { mode: 0o700 });
  for (const name of INPUTS) {
    const input = hold(await fs.promises.open(path.join(inputRoot, name), READ));
    const stat = await input.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024
      || stat.uid !== 0 || (stat.mode & 0o7777) !== 0o600) throw new Error(`Private execution input ${name} changed custody`);
    const bytes = await input.readFile();
    if (bytes.length !== stat.size) throw new Error(`Private execution input ${name} changed size`);
    const target = hold(await fs.promises.open(path.join(runDirectory, name), "wx", 0o600));
    writable.push(target);
    await target.writeFile(bytes); await target.sync();
  }
  const context = hold(await openRootLifecycleDirectory(fd(directory), "context"));
  await context.sync();
  await directory.sync();
  return { parent, directory, context, runDirectory, output, writable, inputHash };
}

/** Reads the admitted run once and derives every authority the owner checks
 * requests against. Nothing here trusts the execution copy's later state. */
async function admittedAuthorities(workspace: Workspace, runId: string, runDirectory: string) {
  const database = WorkflowRunDatabaseReader.open(path.join(fd(workspace.intake), "run.sqlite"));
  let run: ReturnType<WorkflowRunDatabaseReader["readRun"]>;
  try { run = database.readRun(); } finally { database.close(); }
  const snapshot = await readAdmittedWorkflowInvocationSnapshot(runDirectory);
  const workflow = reviewedWorkflowFromInvocationSnapshot(snapshot);
  const resources = JSON.parse(await fs.promises.readFile(path.join(runDirectory, "context/static-resources.json"), "utf8")) as WorkflowStaticEffectResources;
  if (run.runId !== runId || run.status !== "queued"
    || snapshot.snapshotHash !== run.workflow.snapshotHash
    || resources.hash !== run.staticResourcesHash) {
    throw new Error(`Private execution of run ${runId} differs from its admission`);
  }
  const agentAccess = privateAgentAccess(workflow, resources);
  const scopedAgents = new Map<string, PrivateAgentAssociation>();
  const site = (method: string, what: string) => (sourceSite: unknown) => {
    if (!workflow.operations.some(operation => operation.sourceSite === sourceSite && operation.method === method)) {
      throw new Error(`Private ${what} site ${String(sourceSite)} is not admitted`);
    }
  };
  const authorities = {
    agentAccess,
    commandAuthority: privateCommandAuthority(workflow, resources, run.safety),
    measurementAuthority: privateMeasurementAuthority(workflow, resources, snapshot, run.safety),
    verificationAuthority: privateVerificationAuthority(workflow, resources, run.safety),
    experimentSite: site("settleExperiment", "experiment settlement"),
    structureSite: (sourceSite: string, kind: "map" | "parallel") => site(kind, "structure")(sourceSite),
    agentDefinition(sourceSite: string, hash: string) {
      agentAccess(sourceSite, hash);
      const descriptor = workflow.descriptors.find(d => d.identity.sourceSite === sourceSite);
      if (!descriptor || descriptor.kind !== "agent-task") throw new Error(`Private agent descriptor ${sourceSite} is not admitted`);
      return structuredClone({ descriptor, binding: resources.agents[sourceSite]! });
    },
    recordScopedAgent(capture: PrivateCheckpointReceipt, association: PrivateAgentAssociation) {
      const expected = agentCheckpoint({ runId, operationId: association.operationId,
        attemptId: association.attemptId, executionId: association.executionId, capture });
      if (capture.admissionHash !== workspace.admissionHash || scopedAgents.has(association.operationId)
        || expected.checkpointId !== association.checkpointId || expected.checkpointHash !== association.checkpointHash) {
        throw new Error(`Private scoped agent ${association.operationId} differs from its held capture`);
      }
      scopedAgents.set(association.operationId, Object.freeze({ ...association }));
    },
  };
  const admitted = JSON.parse(await fs.promises.readFile(path.join(fd(workspace.directory), "admitted.json"), "utf8"));
  if (stableHash(admitted) !== workspace.admissionHash) throw new Error(`Private execution admission of run ${runId} changed`);
  return { run, authorities, scopedAgents, requiresSettlement: run.capabilities.includes("proposal-write"),
    qName: admitted.qName as string, wName: admitted.wName as string };
}

/** Only these freshly created inodes are delegated. The enclosing workspace,
 * intake, lease and physical journal remain root-only. The launcher idmaps
 * stored `STORAGE_UID` to the worker identity; it never exposes them by
 * making the root-controlled ancestry traversable. */
async function delegateStorage(workspace: Workspace, staged: Awaited<ReturnType<typeof stageExecution>>,
  handles: fs.promises.FileHandle[]) {
  const scratchBase = fd(workspace.scratch);
  const agentDirectories: { name: string; handle: fs.promises.FileHandle }[] = [];
  for (const name of ["agent-state", "agent-evidence"]) {
    await fs.promises.mkdir(path.join(scratchBase, name), { mode: 0o700 });
    const handle = await openRootLifecycleDirectory(scratchBase, name);
    handles.push(handle);
    agentDirectories.push({ name, handle });
  }
  await workspace.directory.sync();
  for (const handle of staged.writable) {
    await handle.chown(STORAGE_UID, STORAGE_UID); await handle.chmod(0o600); await handle.sync();
  }
  for (const handle of [staged.context, staged.directory, staged.parent, ...agentDirectories.map(entry => entry.handle)]) {
    await handle.chown(STORAGE_UID, STORAGE_UID); await handle.chmod(0o700); await handle.sync();
  }
  return agentDirectories;
}

/** The launcher has fenced all semantic writers. Retain the original
 * database inode, but never parse worker-modified SQLite or evidence as
 * root. Even a valid-looking schema can contain hostile queries. */
async function assertFencedCustody(workspace: Workspace, runId: string, staged: Awaited<ReturnType<typeof stageExecution>>,
  agentStorage: { name: string; handle: fs.promises.FileHandle }[], handles: fs.promises.FileHandle[]) {
  const directoryRead = READ | fs.constants.O_DIRECTORY;
  const named = await fs.promises.open(path.join(fd(staged.parent), runId), directoryRead);
  handles.push(named);
  for (const { name, handle } of agentStorage) {
    const namedAgent = await fs.promises.open(path.join(fd(workspace.scratch), name), directoryRead);
    handles.push(namedAgent);
    const originalAgent = await handle.stat(), currentAgent = await namedAgent.stat();
    if (originalAgent.dev !== currentAgent.dev || originalAgent.ino !== currentAgent.ino
      || currentAgent.uid !== STORAGE_UID || currentAgent.gid !== STORAGE_UID
      || (currentAgent.mode & 0o7777) !== 0o700) {
      throw new Error(`Private agent storage ${name} of run ${runId} changed custody`);
    }
  }
  const originalDirectory = await staged.directory.stat(), namedDirectory = await named.stat();
  if (originalDirectory.dev !== namedDirectory.dev || originalDirectory.ino !== namedDirectory.ino) {
    throw new Error(`Private semantic directory of run ${runId} changed custody`);
  }
  const original = await staged.output.stat();
  for (const suffix of ["", "-wal", "-shm"]) {
    let stat;
    try { stat = await fs.promises.lstat(path.join(fd(named), `run.sqlite${suffix}`)); }
    catch (error) { if (suffix && (error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== STORAGE_UID || stat.gid !== STORAGE_UID
      || (stat.mode & 0o7777) !== 0o600 || stat.size > 256 * 1024 * 1024
      || (!suffix && (stat.dev !== original.dev || stat.ino !== original.ino))) {
      throw new Error(`Private semantic database run.sqlite${suffix} of run ${runId} changed custody`);
    }
  }
}

/** Authored completion alone is insufficient for a writer run. Report
 * completion only after held-owner acceptance, exact live application and
 * retirement; otherwise the run waits with the reason. */
function settledOutcome(outcome: WorkflowSemanticRunOutcome, requiresSettlement: boolean,
  verification?: PrivateVerificationSummary, settlement?: PrivateSettlementSummary): WorkflowSemanticRunOutcome {
  if (!requiresSettlement || outcome.status !== "completed") return outcome;
  if (settlement?.outcome === "applied") {
    // Preserve the authored result verbatim, including falsy values.
    if (!settlement.retirementHash) throw new Error("Private applied run lacks retirement");
    return outcome;
  }
  const conflicted = settlement?.outcome === "conflicted";
  const refused = settlement?.outcome === "rejected" && verification?.outcome === "passed";
  const unverified = verification && verification.outcome !== "passed";
  return { status: "waiting", failure: {
    code: conflicted ? "private-proposal-live-conflict"
      : refused ? "private-proposal-selection-rejected"
      : unverified ? "private-proposal-verification-failed" : "private-proposal-awaiting-settlement",
    message: conflicted ? `Private proposal was accepted, but live files conflict; resolve them by hand.${privateLiveApplicationText(settlement?.live)}`
      : refused ? "Private proposal selection was refused; no files were accepted or applied."
      : unverified ? "Private proposal verification did not pass; no files were accepted or applied."
      : "Private proposal settlement did not complete; retained state requires reconciliation.",
    retryable: false, semanticResult: outcome.result,
    ...(verification ? { verification: { ...verification } } : {}),
    ...(settlement ? { settlement: { ...settlement } } : {}),
    disposition: settlement?.acceptanceHash ? "accepted-not-applied" : "captured-not-accepted",
  } };
}
