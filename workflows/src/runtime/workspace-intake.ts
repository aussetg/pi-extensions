import fs from "node:fs";
import path from "node:path";
import { prepareWorkflowPrivilegedWorkspaceInput, readPrivilegedProposalInvocation,
  type WorkflowPrivilegedLaunchPolicy } from "./privileged-run-binding.js";
import type { VerifiedWorkflowRelease } from "./release-manifest.js";
import { openRootDirectory } from "./root-directory-custody.js";
import { lockDirectory } from "./directory-lease.js";
import { copyStorageDatabase, storagePathIdentity } from "./storage-admission-custody.js";
import { publishTerminalEvidenceRecord } from "./terminal-evidence-files.js";
import { parseWorkflowRunProject, WORKFLOW_RUN_PROJECT_FILE } from "../persistence/run-project-root.js";
import { stableJson } from "../utils/stable-json.js";
import crypto from "node:crypto";
import { stableHash } from "../utils/hashes.js";
import { privateCapsuleIds } from "./private-capsules.js";
import { DIR, READ, fd } from "./held.js";
import { STORAGE_UID } from "./identities.js";

const FILES = ["source.flow.ts", "context/static-resources.json", "context/executable.js", "context/invocation.json",
  "context/registry-policy.json", "context/invocation-resources.json",
  "context/runtime-api.json", WORKFLOW_RUN_PROJECT_FILE] as const;

/** Bounds and stable metadata apply to the held source, not a reopened name. */
async function copyInput(source: fs.promises.FileHandle, target: string, mode = 0o600) {
  const before = await source.stat({ bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.uid !== 1000n || before.gid !== 1000n
    || (before.mode & 0o7777n) !== BigInt(mode) || before.size < 1n || before.size > 4n * 1024n * 1024n) {
    throw new Error("Workspace intake file changed custody or size");
  }
  const output = await fs.promises.open(target, "wx", 0o600);
  const digest = crypto.createHash("sha256");
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (offset < Number(before.size)) {
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset);
      if (!bytesRead) throw new Error("Workspace intake source shortened");
      digest.update(buffer.subarray(0, bytesRead));
      let written = 0;
      while (written < bytesRead) {
        const result = await output.write(buffer, written, bytesRead - written, offset + written);
        if (!result.bytesWritten) throw new Error("Workspace intake copy made no progress");
        written += result.bytesWritten;
      }
      offset += bytesRead;
    }
    const after = await source.stat({ bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error("Workspace intake source changed while copying");
    }
    await output.sync();
    return `sha256:${digest.digest("hex")}`;
  } finally { await output.close(); }
}

/** Root-private input custody only. No snapshot, quota, public DB publication,
 * ordinary admission seal, worker issuance or installed caller.
 * Every prior attempt, including an empty directory, requires explicit recovery.
 */
export async function prepareWorkflowWorkspaceIntake(
  runId: string,
  policy: WorkflowPrivilegedLaunchPolicy,
  options: {
    release?: VerifiedWorkflowRelease;
    onStage?: (stage: "directory" | "intent" | "copied" | "validated") => void;
  } = {},
) {
  const prepared = await prepareWorkflowPrivilegedWorkspaceInput(runId, policy,
    options.release ? { preverifiedRelease: options.release } : {});
  let staging: fs.promises.FileHandle | undefined;
  let parent: fs.promises.FileHandle | undefined;
  let context: fs.promises.FileHandle | undefined;
  let failure: unknown;
  const cleanupErrors: unknown[] = [];
  try {
    const runStatus = await prepared.directoryHandle.stat();
    const inputStatus = await prepared.databaseHandle.stat();
    if (runStatus.uid !== STORAGE_UID || runStatus.gid !== STORAGE_UID || (runStatus.mode & 0o7777) !== 0o700
      || inputStatus.uid !== STORAGE_UID || inputStatus.gid !== STORAGE_UID || (inputStatus.mode & 0o7777) !== 0o600) {
      throw new Error("Workspace intake requires fresh storage-owned input");
    }
    parent = await openRootDirectory(prepared.policy.bindingRoot);
    const target = path.join(fd(parent), `${runId}.workspace-intake`);
      await fs.promises.mkdir(target, { mode: 0o700 });
      staging = await fs.promises.open(target, DIR);
      const st = await staging.stat();
      if (st.uid !== 0 || st.gid !== 0 || (st.mode & 0o7777) !== 0o700) {
        throw new Error("Workspace intake directory changed custody");
      }
      await lockDirectory(staging);
      await parent.sync();
    options.onStage?.("directory");
    const base = fd(staging);
    const intent = {
      format: "pi-workflow-workspace-intake", productionAdmission: false,
      disposition: "storage-unadmitted",
      runId, runDirectory: prepared.runDirectory,
      runHash: stableHash(prepared.run),
      inputDirectory: prepared.directoryIdentity, inputDatabase: prepared.databaseIdentity,
      snapshotHash: prepared.run.workflow.snapshotHash,
      projectBindingHash: prepared.projectBinding.bindingHash,
      releaseHash: prepared.policy.releaseHash,
    };
    await publishTerminalEvidenceRecord(base, "intent.json", intent);
    options.onStage?.("intent");
    const output = await fs.promises.open(path.join(base, "run.sqlite"), "wx", 0o600);
    try {
      const validated = await fs.promises.open(prepared.validationDatabasePath, READ);
      try { await copyStorageDatabase(validated, output); } finally { await validated.close(); }
    } finally { await output.close(); }
    context = await fs.promises.open(path.join(fd(prepared.directoryHandle), "context"), DIR);
    const ctx = await context.stat();
    if (ctx.uid !== STORAGE_UID || ctx.gid !== STORAGE_UID || (ctx.mode & 0o7777) !== 0o700) {
      throw new Error("Workspace intake context changed custody");
    }
    await fs.promises.mkdir(path.join(base, "context"), { mode: 0o700 });
    const hashes: Record<string, string> = {};
    for (const name of FILES) {
      const input = await fs.promises.open(path.join(
        fd(name.startsWith("context/") ? context : prepared.directoryHandle), path.basename(name)), READ);
      try { hashes[name] = await copyInput(input, path.join(base, name)); }
      finally { await input.close(); }
    }
    // Every admitted role may have its own model-only capsule.
    // Copy fixed opaque bytes; the unprivileged SDK validates their meaning.
    const resources = await fs.promises.open(path.join(fd(prepared.directoryHandle), "resources"), DIR);
    try {
      const names = privateCapsuleIds(await fs.promises.readdir(fd(resources)));
      await fs.promises.mkdir(path.join(base, "capsules"), { mode: 0o700 });
      for (const id of names) {
        const capsule = await fs.promises.open(path.join(fd(resources), id), DIR);
        try {
          const stat = await capsule.stat();
          if (stat.uid !== STORAGE_UID || stat.gid !== STORAGE_UID || (stat.mode & 0o7777) !== 0o500) {
            throw new Error("Private capsule directory changed custody");
          }
          if (stableJson((await fs.promises.readdir(fd(capsule))).sort()) !== '["manifest.json","models.json"]') {
            throw new Error("Private intake does not admit extension capsules");
          }
          const target = path.join(base, "capsules", id);
          await fs.promises.mkdir(target, { mode: 0o700 });
          for (const name of ["manifest.json", "models.json"]) {
            const file = await fs.promises.open(path.join(fd(capsule), name), READ);
            try { hashes[`capsules/${id}/${name}`] = await copyInput(file, path.join(target, name), 0o400); }
            finally { await file.close(); }
          }
          const directory = await fs.promises.open(target, DIR);
          try { await directory.sync(); } finally { await directory.close(); }
        } finally { await capsule.close(); }
      }
      const directory = await fs.promises.open(path.join(base, "capsules"), DIR);
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await resources.close(); }
    const privateContext = await fs.promises.open(path.join(base, "context"), DIR);
    try { await privateContext.sync(); } finally { await privateContext.close(); }
    await staging.sync();
    options.onStage?.("copied");
    // Reconstruct/review only private copies. Never reopen public source here.
    if (stableJson(storagePathIdentity(await fs.promises.lstat(target)))
      !== stableJson(storagePathIdentity(await staging.stat()))) throw new Error("Workspace intake name changed identity");
    // Last component is the real private directory, not the fd symlink itself.
    const invocation = await readPrivilegedProposalInvocation(target, prepared.release);
    const projectRoot = parseWorkflowRunProject(
      await fs.promises.readFile(path.join(base, WORKFLOW_RUN_PROJECT_FILE), "utf8"), prepared.projectBinding);
    const projectCwd = path.join(prepared.projectBinding.canonicalRoot, prepared.projectBinding.cwdRelative);
    const inside = (root: string, target: string) => target === root || target.startsWith(`${root}/`);
    if (!["workspace", "settlement"].includes(invocation.proposalAuthority)
      || invocation.workflowId !== prepared.run.workflow.id
      || invocation.snapshotHash !== prepared.run.workflow.snapshotHash
      || invocation.definitionHash !== prepared.run.workflow.definitionHash
      || stableJson(invocation.capabilities) !== stableJson(prepared.run.capabilities)
      || !inside(prepared.policy.userHome, projectRoot)) {
      throw new Error("Workspace intake changed reviewed project authority");
    }
    const linked = await fs.promises.lstat(prepared.runDirectory);
    const linkedContext = await fs.promises.lstat(path.join(fd(prepared.directoryHandle), "context"));
    if (linked.isSymbolicLink() || await fs.promises.realpath(prepared.runDirectory) !== prepared.runDirectory
      || stableJson(storagePathIdentity(linked)) !== stableJson(prepared.directoryIdentity)
      || stableJson(storagePathIdentity(linkedContext)) !== stableJson(storagePathIdentity(ctx))) {
      throw new Error("Workspace intake input name changed identity");
    }
    const digest = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(path.join(base, "run.sqlite"), { highWaterMark: 64 * 1024 })) {
      digest.update(chunk);
    }
    const databaseHash = `sha256:${digest.digest("hex")}`;
    const receipt = { ...intent, inputs: hashes, databaseHash, projectRoot, projectCwd,
      projectRelative: path.relative(prepared.projectBinding.canonicalRoot, projectRoot) || "." };
    await publishTerminalEvidenceRecord(base, "input.json", receipt);
    options.onStage?.("validated");
    return structuredClone(receipt);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    for (const dispose of [
      () => context?.close(), () => staging?.close(), () => parent?.close(), () => prepared.dispose(),
    ]) {
      try { await dispose(); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) throw new AggregateError(
      [...(failure === undefined ? [] : [failure]), ...cleanupErrors],
      "Workspace intake and cleanup failed", { cause: failure ?? cleanupErrors[0] });
  }
}
