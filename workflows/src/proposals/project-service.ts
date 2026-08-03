import fs from "node:fs";
import path from "node:path";
import {
  WorkflowProposalDatabase,
} from "../persistence/run-database.js";
import {
  getAgentDir,
  workflowApplyLockRoot,
  workflowProposalDatabasePath,
  workflowProposalProjectRoot,
} from "../persistence/paths.js";
import {
  WorkflowManagedBtrfsProjectStorage,
  workflowManagedHostProjectId,
  type WorkflowManagedBtrfsProject,
} from "../workspaces/btrfs-project-storage.js";
import type {
  WorkflowProposalBtrfsSourceObject,
} from "../workspaces/btrfs-object-store.js";
import { withWorkflowApplyLock } from "../workspaces/apply-lock.js";
import { BtrfsNativeHelper } from "../workspaces/btrfs-native.js";
import {
  BtrfsProposalLiveApplyBackend,
} from "./live-apply-backend.js";
import {
  ProposalLiveApplyService,
} from "./live-apply-service.js";
import {
  WORKFLOW_PROPOSAL_STORAGE_GID,
  WORKFLOW_PROPOSAL_STORAGE_UID,
} from "../systemd/proposal-writer.js";

export interface WorkflowProposalProjectContext {
  projectId: string;
  agentDir: string;
  projectRoot: string;
  projectCwd: string;
  storageRoot: string;
  database: WorkflowProposalDatabase;
  storage: WorkflowManagedBtrfsProjectStorage;
  managed: WorkflowManagedBtrfsProject;
  accepted: WorkflowProposalBtrfsSourceObject & {
    path: string;
    cwd: string;
  };
}

export function createWorkflowProposalLiveApply(
  context: WorkflowProposalProjectContext,
  transitionId: string,
  now?: () => Date,
): ProposalLiveApplyService {
  const state = context.database.readProposalTransition(transitionId);
  const finalObjectId = state?.settlement?.acceptedObjectId;
  const finalReceipt = finalObjectId
    ? state.objectReceipts.find(entry => entry.objectId === finalObjectId)
    : undefined;
  if (
    !state
    || state.status !== "accepted"
    || !finalObjectId
    || !finalReceipt
    || finalReceipt.role !== "F"
    || !finalReceipt.readOnly
  ) {
    throw new Error("Live apply requires exact accepted F authority");
  }
  return new ProposalLiveApplyService({
    database: context.database,
    objects: context.storage.objects,
    projectRoot: context.projectRoot,
    backend: new BtrfsProposalLiveApplyBackend({
      projectRoot: context.projectRoot,
      finalRoot: context.storage.objects.objectPath(finalObjectId),
      finalAuthority: {
        format: "pi-workflow-btrfs-physical-authority",
        filesystemUuid: finalReceipt.authority.filesystemUuid,
        metadataUuid: finalReceipt.authority.metadataUuid,
        subvolumeUuid: finalReceipt.authority.subvolumeUuid,
        parentUuid: finalReceipt.authority.parentUuid,
        receivedUuid: finalReceipt.authority.receivedUuid,
        readOnly: true,
      },
      helper: context.storage.helper,
    }),
    withLock: (projectRoot, signal, body) => withWorkflowApplyLock(
      projectRoot,
      signal,
      body,
      { lockRoot: workflowApplyLockRoot(context.agentDir) },
    ),
    ...(now ? { now } : {}),
  });
}

/**
 * Open the one machine-local proposal authority shared by interactive and
 * scheduled coordinators. Only bootstrap/mutation admission takes the project
 * lock; detached reads continue concurrently.
 */
export async function openWorkflowProposalProject(input: {
  projectRoot: string;
  projectCwd: string;
  agentDir?: string;
  helper?: BtrfsNativeHelper;
  now?: () => Date;
  signal: AbortSignal;
}): Promise<WorkflowProposalProjectContext> {
  input.signal.throwIfAborted();
  const [projectRoot, projectCwd] = await Promise.all([
    exactDirectory(input.projectRoot, "proposal host project"),
    exactDirectory(input.projectCwd, "proposal host cwd"),
  ]);
  const relativeCwd = path.relative(projectRoot, projectCwd);
  if (
    relativeCwd === ".."
    || relativeCwd.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativeCwd)
  ) {
    throw new Error("Proposal cwd is outside its host project");
  }
  const projectId = workflowManagedHostProjectId(projectRoot);
  const agentDir = path.resolve(input.agentDir ?? getAgentDir());
  const storageRoot = workflowProposalProjectRoot(projectId, agentDir);
  const databasePath = workflowProposalDatabasePath(projectId, agentDir);
  let result: WorkflowProposalProjectContext | undefined;
  await withWorkflowApplyLock(projectRoot, input.signal, async () => {
    await controlledDirectory(path.dirname(storageRoot));
    await controlledDirectory(storageRoot);
    const database = openOrCreateDatabase(
      databasePath,
      input.now?.().toISOString(),
    );
    try {
      const storage = new WorkflowManagedBtrfsProjectStorage(
        storageRoot,
        database,
        input.helper,
      );
      const managed = await storage.bootstrap({
        projectRoot,
        projectCwd,
        createdAt: (input.now?.() ?? new Date()).toISOString(),
        signal: input.signal,
      });
      if (
        managed.project.projectId !== projectId
        || managed.receipt.sourceBinding.canonicalRoot !== projectRoot
      ) {
        throw new Error("Managed proposal bootstrap changed project identity");
      }
      const accepted = await acceptedSource({
        database,
        storage,
        managed,
        signal: input.signal,
      });
      result = {
        projectId,
        agentDir,
        projectRoot,
        projectCwd,
        storageRoot,
        database,
        storage,
        managed,
        accepted,
      };
    } catch (error) {
      database.close();
      throw error;
    }
  }, { lockRoot: workflowApplyLockRoot(agentDir) });
  if (!result) throw new Error("Proposal project bootstrap did not complete");
  return result;
}

async function acceptedSource(input: {
  database: WorkflowProposalDatabase;
  storage: WorkflowManagedBtrfsProjectStorage;
  managed: WorkflowManagedBtrfsProject;
  signal: AbortSignal;
}): Promise<WorkflowProposalBtrfsSourceObject & {
  path: string;
  cwd: string;
}> {
  const lineage = input.database.readAcceptedLineage(
    input.managed.project.projectId,
  );
  if (!lineage) {
    throw new Error("Managed proposal project lost accepted lineage");
  }
  const relativeCwd = input.managed.receipt.sourceBinding.cwdRelative;
  if (lineage.sourceTransitionId === null) {
    if (
      lineage.acceptedObjectId !== input.managed.object.objectId
      || lineage.acceptedObjectReceiptHash
        !== input.managed.object.receiptHash
      || lineage.acceptedAuthorityHash
        !== input.managed.object.authorityHash
    ) {
      throw new Error("Initial accepted proposal source changed identity");
    }
    return {
      ...input.managed.object,
      path: input.managed.root,
      cwd: path.join(
        input.managed.root,
        relativeCwd === "." ? "" : relativeCwd,
      ),
    };
  }
  const transition = input.database.readProposalTransition(
    lineage.sourceTransitionId,
  );
  const receipt = transition?.objectReceipts.find(entry =>
    entry.objectId === lineage.acceptedObjectId);
  const selectionObjects = transition?.selectionObjects.find(entry =>
    entry.finalObject.objectId === lineage.acceptedObjectId);
  if (
    !transition
    || transition.status !== "accepted"
    || !receipt
    || !selectionObjects
    || receipt.role !== "F"
    || !receipt.readOnly
    || receipt.receiptHash !== lineage.acceptedObjectReceiptHash
    || receipt.authorityHash !== lineage.acceptedAuthorityHash
  ) {
    throw new Error("Accepted proposal source lost exact F authority");
  }
  await input.storage.objects.validateObject({
    binding: selectionObjects.finalObject,
    receipt,
  }, input.signal);
  const objectPath = input.storage.objects.objectPath(
    lineage.acceptedObjectId,
  );
  return {
    objectId: lineage.acceptedObjectId,
    role: "F",
    authority: receipt.authority,
    authorityHash: receipt.authorityHash,
    receiptHash: receipt.receiptHash,
    readOnly: true,
    path: objectPath,
    cwd: path.join(
      objectPath,
      relativeCwd === "." ? "" : relativeCwd,
    ),
  };
}

function openOrCreateDatabase(
  databasePath: string,
  createdAt?: string,
): WorkflowProposalDatabase {
  try {
    return WorkflowProposalDatabase.create(databasePath, {
      ...(createdAt ? { createdAt } : {}),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return WorkflowProposalDatabase.open(databasePath);
  }
}

async function controlledDirectory(directory: string): Promise<void> {
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const [stat, real] = await Promise.all([
    fs.promises.lstat(directory),
    fs.promises.realpath(directory),
  ]);
  if (
    !stat.isDirectory()
    || stat.isSymbolicLink()
    || path.resolve(real) !== path.resolve(directory)
    || stat.uid !== WORKFLOW_PROPOSAL_STORAGE_UID
    || stat.gid !== WORKFLOW_PROPOSAL_STORAGE_GID
  ) {
    throw new Error(`Unsafe proposal storage directory ${directory}`);
  }
  await fs.promises.chmod(directory, 0o700);
}

async function exactDirectory(input: string, label: string): Promise<string> {
  const resolved = path.resolve(input);
  const [stat, real] = await Promise.all([
    fs.promises.lstat(resolved),
    fs.promises.realpath(resolved),
  ]);
  if (
    !stat.isDirectory()
    || stat.isSymbolicLink()
    || real !== resolved
  ) {
    throw new Error(`${label} is unsafe`);
  }
  return resolved;
}
