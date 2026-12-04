import fs from "node:fs";
import path from "node:path";
import { executePrivateWorkspaceWorkflow, type PrivateExecutionContext } from "./private-execution.js";
import { launchPrivateScopedWorkflow, type PrivateScopedLaunchInput } from "./private-scoped-launcher.js";
import { drainPrivateGroup, onPrivateWedge } from "./private-native-process.js";
import { prepareWorkflowWorkspaceIntake } from "./workspace-intake.js";
import { workflowPrivilegedLaunchPolicyFromEnvironment, type WorkflowPrivilegedLaunchPolicy } from "./privileged-run-binding.js";
import { verifyInstalledWorkflowRelease, type VerifiedWorkflowRelease } from "./release-manifest.js";
import { BtrfsNativeHelper } from "../workspaces/btrfs-native.js";
import { checkedPrivateQuota, type PrivateQuotaObservation } from "./private-storage-quota.js";
import { ensureRootStoreDirectory, openRootDirectory } from "./root-directory-custody.js";
import { lockDirectory } from "./directory-lease.js";
import { proposalCoordinatorUnitName } from "./coordinator-identity.js";
import { sha256 } from "../utils/hashes.js";
import { HostInferenceChannel } from "./host-inference-channel.js";
import { hostInferenceRunLimits } from "../agents/host-inference-contract.js";
import { beginPrivateRunPublication, resumePrivateRunPublication } from "./private-run-publication.js";
import { onPrivateLive } from "./private-live-presentation.js";
import { withPrivateWorkspaceCompletion } from "./private-workspace.js";
import { assertPrivateSettlementAbsence } from "./private-final-settle.js";
import { privateCapsuleIds } from "./private-capsules.js";
import { privateScratchStorage } from "./private-scratch-storage.js";
import { runPrivateQuotaProgram } from "./private-quota-program.js";
import { STORAGE_UID } from "./identities.js";
import { DIR, READ, closeHandles, fd, fresh } from "./held.js";
import { recoverPrivateRun } from "./private-terminal-recovery.js";
import { readPrivateExecutionCompletion } from "./private-execution-completion.js";
import type { PrivateRunReport } from "./private-run-report.js";


const PROGRAMS = [
  "native/workflow-private-scoped-worker", "native/workflow-private-scoped-control", "native/workflow-private-command-worker",
  "native/workflow-private-quota", "native/workflow-btrfs-helper",
  "native/workflow-host-inference", "src/agents/host-inference-entry.js",
  "src/agents/private-scoped-sdk-entry.js", "src/runtime/private-scoped-control-entry.js",
];

type Quota = (input: { root: string | fs.promises.FileHandle; runId: string;
  filesystemUuid: string; metadataUuid: string; subvolumeId?: string }, operation: string) => Promise<PrivateQuotaObservation>;

/** Canonical run-ID backend. Options are trusted root startup configuration,
 * not workflow arguments. No launch callback, worker-selected executable,
 * semantic SQLite query, credential or supplied physical object is accepted. */
export async function launchPrivateWorkflow(runId: string, options: {
  policy?: WorkflowPrivilegedLaunchPolicy;
  release?: VerifiedWorkflowRelease;
  cgroupRoot?: string;
  /** Hard abort: drains everything and leaves the run for reconciliation. */
  signal?: AbortSignal;
  /** Graceful stop: authored control commits `stopped` and drains normally. */
  stop?: AbortSignal;
} = {}) {
  if (process.geteuid?.() !== 0) throw new Error("Private launcher requires root");
  if (!/^flow_[a-f0-9]{32}$/u.test(runId)) throw new Error("Invalid private launch run ID");
  const policy = options.policy ?? workflowPrivilegedLaunchPolicyFromEnvironment();
  const release = options.release ?? await verifyInstalledWorkflowRelease(
    policy.releaseRoot, policy.releaseHash, policy.releaseAttestationPath, { requireRootOwnership: true });
  const runtime = await openRootDirectory(release.root);
  const handles: fs.promises.FileHandle[] = [runtime];
  let publication: Awaited<ReturnType<typeof beginPrivateRunPublication>> | undefined;
  let report: PrivateRunReport | undefined;
  let failure: unknown;
  try {
    options.signal?.throwIfAborted();
    const programs = await verifyPrograms(release, runtime, handles);
    const groups = await openWorkerGroups(runId, options.cgroupRoot, handles);
    await ensureRootStoreDirectory("/run/pi-workflow-entry-2000");
    const identity = await openRootDirectory("/run/pi-workflow-entry-2000"); handles.push(identity);
    await lockDirectory(identity);
    const helper = new BtrfsNativeHelper({ helperPath: programs.get("native/workflow-btrfs-helper")! });
    const quota = privateQuota(programs.get("native/workflow-private-quota")!);
    const scratch = () => privateScratchStorage(programs.get("native/workflow-private-quota")!);
    const deliverCompletion = () => withPrivateWorkspaceCompletion(runId, policy, async ({ outcome, endedAt }, intake) => {
      options.signal?.throwIfAborted();
      await assertPrivateSettlementAbsence(groups);
      if (publication) {
        // Presentation only. A report failure never changes the outcome.
        if (report) try { await publication.report(report); }
        catch (error) { process.stderr.write(`Private run report was not published: ${String(error)}\n`); }
        await publication.finish(outcome, endedAt);
      }
      else await resumePrivateRunPublication(policy.bindingRoot, { runId, runHash: intake.runHash }, outcome, endedAt);
      return outcome;
    }, async workspace => {
      await assertPrivateSettlementAbsence(groups);
      const { outcome } = await recoverPrivateRun(workspace, {
        helper, groups, scratch: scratch(),
        quota: i => quota(i, "inspect-member"), ...(options.signal ? { signal: options.signal } : {}),
      });
      const saved = await readPrivateExecutionCompletion(fd(workspace.directory), { runId, admissionHash: workspace.admissionHash });
      if (publication) await publication.finish(outcome, saved.completion.endedAt);
      else await resumePrivateRunPublication(policy.bindingRoot, { runId, runHash: workspace.input.runHash }, outcome, saved.completion.endedAt);
      return outcome;
    });
    const recovered = await deliverCompletion();
    if (recovered) return recovered.result;
    const intake = await prepareWorkflowWorkspaceIntake(runId, policy, { release });
    publication = await beginPrivateRunPublication(policy.bindingRoot, { runId, runHash: intake.runHash });
    const presented = publication;
    onPrivateWedge(wedge => presented.wedged(wedge));
    onPrivateLive(live => presented.live(live));
    options.signal?.throwIfAborted();
    const setupSignal = AbortSignal.any([options.signal, options.stop].filter((value): value is AbortSignal => !!value));
    let semanticStarted = false;
    try {
      await executePrivateWorkspaceWorkflow(runId, policy, {
        helper, scratch: scratch(), setupSignal, quota: {
          ensureRunQuota: i => quota(i, "ensure"),
          inspectRunQuotaMember: i => quota(i, "inspect-member"),
        },
      }, async context => {
        setupSignal.throwIfAborted();
        semanticStarted = true;
        const result = await runWithHostInference(context, { programs, policy, runtime, identity, groups, helper,
          quota: value => quota(value, "inspect-member"), ...(options.stop ? { stop: options.stop } : {}) });
        report = result.report;
        return result;
      }, options.signal);
    } catch (error) {
      if (semanticStarted || !options.stop?.aborted || options.signal?.aborted || error !== setupSignal.reason) throw error;
      // Setup abort waits for the native helper's actual exit. No SDK or
      // control group was issued, and partial private objects stay retained.
      await assertPrivateSettlementAbsence(groups);
      const outcome = { status: "stopped" as const, failure: {
        code: "stop", summary: "Workflow stopped during workspace preparation; no agents started.",
      } };
      await publication.finish(outcome);
      return outcome;
    }
    // All SDK, inference and semantic-control groups have drained. Export
    // only the reported semantic result; execution SQLite stays private.
    const completed = await deliverCompletion();
    if (!completed) throw new Error(`Private execution of run ${runId} lost its committed terminal result`);
    return completed.result;
  } catch (error) {
    // No terminal record: an interrupted run waits for `/flow reconcile`,
    // which publishes the one immutable outcome it ends with.
    failure = error;
    throw error;
  }
  finally {
    onPrivateWedge(undefined);
    onPrivateLive(undefined);
    const errors: unknown[] = [];
    try { await publication?.close(); } catch (error) { errors.push(error); }
    try { await closeHandles(handles, "Private launcher cleanup failed"); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError([...(failure ? [failure] : []), ...errors], "Private launcher cleanup failed");
  }
}

/** A preverified release must still contain the exact process programs. */
async function verifyPrograms(release: VerifiedWorkflowRelease, runtime: fs.promises.FileHandle, handles: fs.promises.FileHandle[]) {
  const programs = new Map<string, string>();
  for (const name of PROGRAMS) {
    const record = release.manifest.files.find(f => f.path === name);
    const file = await fs.promises.open(path.join(fd(runtime), name), READ); handles.push(file);
    const stat = await file.stat();
    if (!record || !stat.isFile() || stat.nlink !== 1 || stat.uid || stat.gid || (stat.mode & 0o022)
      || stat.size !== record.bytes || sha256(await file.readFile()) !== record.sha256) {
      throw new Error(`Private release program changed: ${name}`);
    }
    programs.set(name, path.join(release.root, name));
  }
  return programs;
}

/** The parent cgroup of every worker group: `workers/` beside this owner
 * inside its issued service unit, or a fixed tree outside systemd. */
async function openWorkerGroups(runId: string, cgroupRoot: string | undefined, handles: fs.promises.FileHandle[]) {
  let ownerGroups = "/sys/fs/cgroup/pi-workflow-private";
  if (process.env.PI_WORKFLOW_COORDINATOR_UNIT) {
    const unit = proposalCoordinatorUnitName(runId);
    const membership = /^0::(\/[^\n]+)$/mu.exec(await fs.promises.readFile("/proc/self/cgroup", "utf8"))?.[1];
    if (process.env.PI_WORKFLOW_COORDINATOR_UNIT !== unit || !membership?.endsWith(`/${unit}/owner`)) {
      throw new Error("Private owner is not in its issued service subgroup");
    }
    const parent = await openRootDirectory(path.join("/sys/fs/cgroup", path.dirname(membership)));
    handles.push(parent);
    await fs.promises.writeFile(`${fd(parent)}/cgroup.subtree_control`, "+memory +pids +cpu");
    ownerGroups = path.join("/sys/fs/cgroup", path.dirname(membership), "workers");
  }
  const root = cgroupRoot ?? ownerGroups;
  if (!path.isAbsolute(root)) throw new Error("Private cgroup root must be absolute");
  await fs.promises.mkdir(root, { mode: 0o755 }).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  });
  const groups = await openRootDirectory(root); handles.push(groups);
  if ((await fs.promises.statfs(fd(groups))).type !== 0x63677270) throw new Error("Private launch requires cgroup v2");
  await fs.promises.writeFile(path.join(fd(groups), "cgroup.subtree_control"), "+memory +pids +cpu");
  return groups;
}

function privateQuota(program: string): Quota {
  return async (input, operation) => {
    if (typeof input.root === "string") throw new Error("Private quota requires held authority");
    const result = JSON.parse(await runPrivateQuotaProgram(program, [
      "quota", operation, input.runId, input.filesystemUuid, input.metadataUuid,
      ...(input.subvolumeId ? [input.subvolumeId] : []),
    ], input.root));
    if (!result.ok) throw new Error(`Private quota ${operation} refused for run ${input.runId}`);
    return checkedPrivateQuota({ ...result, mode: result.mode ?? "qgroup" },
      input.runId, input.filesystemUuid, undefined, operation === "inspect-member");
  };
}

/** Starts the run's host inference process in its own small cgroup, runs the
 * scoped workflow against it, and drains and removes that group on every exit. */
async function runWithHostInference(context: PrivateExecutionContext, input: {
  programs: Map<string, string>; policy: WorkflowPrivilegedLaunchPolicy;
  runtime: fs.promises.FileHandle; identity: fs.promises.FileHandle; groups: fs.promises.FileHandle;
  helper: BtrfsNativeHelper; quota: PrivateScopedLaunchInput["quota"]; stop?: AbortSignal;
}) {
  const { programs, policy, groups } = input;
  const local: fs.promises.FileHandle[] = [];
  let failure: unknown;
  let hostInference: HostInferenceChannel | undefined;
  let inferenceGroup: fs.promises.FileHandle | undefined;
  let inferenceRemoved = false;
  const inferenceGroupName = `${context.runId}-inference`;
  try {
    const capsule = await copyCapsules(context, local);
    // Provider authentication belongs to a separate ordinary-user process.
    // Give it original admission, never worker-reported model authority.
    const resources = await fs.promises.open(`${fd(context.workspace.intake)}/context/static-resources.json`, READ);
    local.push(resources);
    const journal = await fresh(context.workspace.directory, "host-inference", local);
    await fs.promises.mkdir(`${fd(groups)}/${inferenceGroupName}`);
    inferenceGroup = await fs.promises.open(`${fd(groups)}/${inferenceGroupName}`, DIR);
    local.push(inferenceGroup);
    for (const [name, value] of [["pids.max", "32"], ["memory.max", "536870912"],
      ["cgroup.max.depth", "0"], ["cgroup.max.descendants", "0"]]) {
      await fs.promises.writeFile(`${fd(inferenceGroup)}/${name}`, value!);
    }
    const inferenceLimits = hostInferenceRunLimits(context.safety);
    hostInference = new HostInferenceChannel(programs.get("native/workflow-host-inference")!, [
      programs.get("src/agents/host-inference-entry.js")!, policy.userHome, policy.agentDir, context.runId,
      JSON.stringify(inferenceLimits),
    ], { env: { PATH: "/usr/bin", LANG: "C.UTF-8" }, limits: inferenceLimits,
      descriptors: [resources.fd, journal.fd, inferenceGroup.fd] }, context.signal);
    const result = await launchPrivateScopedWorkflow(context, {
      programs, runtime: input.runtime, identity: input.identity, groups, capsule, inference: hostInference, helper: input.helper,
      async closeInference() {
        await hostInference!.close();
        await drainPrivateGroup(inferenceGroup!);
        await fs.promises.rmdir(`${fd(groups)}/${inferenceGroupName}`);
        inferenceRemoved = true;
      },
      quota: input.quota,
      ...(input.stop ? { stop: input.stop } : {}),
    });
    await hostInference.close();
    if (!inferenceRemoved) await drainPrivateGroup(inferenceGroup);
    return result;
  } catch (error) { failure = error; throw error; }
  finally {
    const errors: unknown[] = [];
    try { await hostInference?.close(); } catch (error) { errors.push(error); }
    if (inferenceGroup && !inferenceRemoved) {
      await drainPrivateGroup(inferenceGroup);
      try { await fs.promises.rmdir(`${fd(groups)}/${inferenceGroupName}`); } catch (error) { errors.push(error); }
    }
    try { await closeHandles(local, "Private input storage close failed"); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...errors], "Private inference cleanup failed");
  }
}

/** Read-only copies of the admitted agent capsules, owned by the storage user. */
async function copyCapsules(context: PrivateExecutionContext, local: fs.promises.FileHandle[]) {
  const capsule = await fresh(context.workspace.directory, "agent-capsule", local);
  const originals = await fs.promises.open(`${fd(context.workspace.intake)}/capsules`, DIR);
  local.push(originals);
  for (const id of privateCapsuleIds(await fs.promises.readdir(fd(originals)))) {
    const target = await fresh(capsule, id, local);
    for (const name of ["manifest.json", "models.json"]) {
      await opaqueCopy(`${fd(originals)}/${id}/${name}`, `${fd(target)}/${name}`, 0, STORAGE_UID, 0o400);
    }
    await target.chmod(0o500); await target.sync();
  }
  await capsule.sync();
  return capsule;
}

async function opaqueCopy(source: string, target: string, sourceUid: number, targetUid: number, mode = 0o600) {
  const input = await fs.promises.open(source, READ);
  try {
    const before = await input.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(sourceUid) || before.size > 1024n * 1024n) {
      throw new Error("Private opaque file refused");
    }
    const bytes = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await input.read(bytes, 0, bytes.length, 0);
    const after = await input.stat({ bigint: true });
    if (bytesRead !== Number(before.size) || after.size !== before.size || after.mtimeNs !== before.mtimeNs
      || after.ctimeNs !== before.ctimeNs) throw new Error("Private opaque file changed");
    const temporary = `${target}.pending`;
    const output = await fs.promises.open(temporary, "wx", mode);
    try { await output.writeFile(bytes.subarray(0, bytesRead)); await output.chown(targetUid, targetUid); await output.sync(); }
    finally { await output.close(); }
    await fs.promises.link(temporary, target); await fs.promises.unlink(temporary);
    const directory = await fs.promises.open(`${path.dirname(target)}/.`, DIR);
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await input.close(); }
}

