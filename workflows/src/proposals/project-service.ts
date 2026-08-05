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
import {
  WorkflowProposalBtrfsObjectStore,
  proposalPhysicalAuthority,
  proposalPhysicalAuthorityHash,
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
import type {
  WorkflowProposalRunContext,
} from "./run-context.js";
import {
  workflowPrivilegedSourceStorageRoot,
  type WorkflowPrivilegedSourceSnapshot,
} from "../runtime/privileged-physical-broker.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { PROPOSAL_HANDOFF_POLICY_HASH } from "./handoff-contract.js";
import {
  WorkflowCompositeProposalObjectStore,
  openWorkflowAuxiliaryProposalRoots,
  type WorkflowAuxiliaryProposalRoot,
} from "../workspaces/auxiliary-root-runtime.js";
import {
  WorkflowAuxiliaryLiveApplyBackend,
} from "./auxiliary-live-apply.js";

export interface WorkflowProposalPhysicalStorage {
  root: string;
  treesDir: string;
  helper: BtrfsNativeHelper;
  objects: WorkflowProposalBtrfsObjectStore;
}

export interface WorkflowProposalProjectContext {
  projectId: string;
  agentDir: string;
  projectRoot: string;
  projectCwd: string;
  storageRoot: string;
  evidenceRoot: string;
  projectRelative: string;
  cwdRelative: string;
  database: WorkflowProposalDatabase;
  storage: WorkflowProposalPhysicalStorage;
  auxiliaryRoots: WorkflowAuxiliaryProposalRoot[];
  managed?: WorkflowManagedBtrfsProject;
  accepted: WorkflowProposalBtrfsSourceObject & {
    physicalPath: string;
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
  const primaryBackend = new BtrfsProposalLiveApplyBackend({
    projectRoot: context.projectRoot,
    finalRoot: context.storage.objects.objectPath(finalObjectId),
    finalPrefix: context.projectRelative,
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
  });
  const composite = context.storage.objects
    instanceof WorkflowCompositeProposalObjectStore
    ? context.storage.objects
    : undefined;
  const auxiliary = composite?.auxiliaryRoots.map(root => {
    const final = composite.auxiliaryObject(root, finalObjectId);
    if (!final || final.role !== "F" || !final.readOnly) {
      throw new Error(
        `Auxiliary root ${root.semanticPath} lost accepted F`,
      );
    }
    return {
      semanticPath: root.semanticPath,
      backend: new BtrfsProposalLiveApplyBackend({
        projectRoot: root.hostRoot,
        finalRoot: final.path,
        finalPrefix: root.projectRelative,
        finalAuthority: {
          format: "pi-workflow-btrfs-physical-authority" as const,
          filesystemUuid: final.receipt.authority.filesystemUuid,
          metadataUuid: final.receipt.authority.metadataUuid,
          subvolumeUuid: final.receipt.authority.subvolumeUuid,
          parentUuid: final.receipt.authority.parentUuid,
          receivedUuid: final.receipt.authority.receivedUuid,
          readOnly: true,
        },
        helper: context.storage.helper,
      }),
    };
  }) ?? [];
  return new ProposalLiveApplyService({
    database: context.database,
    objects: context.storage.objects,
    projectRoot: context.projectRoot,
    backend: auxiliary.length
      ? new WorkflowAuxiliaryLiveApplyBackend(
          primaryBackend,
          auxiliary,
        )
      : primaryBackend,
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
        evidenceRoot: storageRoot,
        projectRelative: ".",
        cwdRelative: managed.receipt.sourceBinding.cwdRelative,
        database,
        storage,
        auxiliaryRoots: [],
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
  physicalPath: string;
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
      physicalPath: input.managed.root,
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
    physicalPath: objectPath,
    path: objectPath,
    cwd: path.join(
      objectPath,
      relativeCwd === "." ? "" : relativeCwd,
    ),
  };
}

/**
 * Opens one per-run proposal epoch from the broker-created ancestor Q.
 * This path does no source-tree copy or traversal.
 */
export async function openWorkflowAncestorProposalProject(input: {
  context: WorkflowProposalRunContext;
  source: WorkflowPrivilegedSourceSnapshot;
  projectView?: { root: string; cwd: string };
  helper?: BtrfsNativeHelper;
  signal: AbortSignal;
}): Promise<WorkflowProposalProjectContext> {
  input.signal.throwIfAborted();
  const { context, source } = input;
  const runRoot = path.dirname(context.databasePath);
  const storageRoot = workflowPrivilegedSourceStorageRoot(source);
  const treesDir = path.join(storageRoot, "trees");
  if (
    source.runId !== path.basename(runRoot)
    || source.proposalContextHash !== context.contextHash
    || source.objectRoot !== path.join(treesDir, source.objectId)
    || source.projectRoot !== semanticRoot(
      source.objectRoot,
      source.projectRelative,
    )
    || source.projectCwd !== semanticRoot(
      source.projectRoot,
      source.cwdRelative,
    )
    || context.projectId
      !== workflowManagedHostProjectId(context.hostProjectRoot)
  ) {
    throw new Error("Ancestor proposal source changed semantic binding");
  }
  const [hostProjectRoot, hostProjectCwd] = await Promise.all([
    exactDirectory(context.hostProjectRoot, "proposal host project"),
    exactDirectory(context.hostProjectCwd, "proposal host cwd"),
  ]);
  await Promise.all([
    exactControlledDirectory(
      storageRoot,
      0,
      0,
      0o711,
      "ancestor storage root",
    ),
    exactControlledDirectory(
      treesDir,
      0,
      0,
      0o755,
      "ancestor object parent",
    ),
    exactControlledDirectory(
      context.evidenceRoot,
      WORKFLOW_PROPOSAL_STORAGE_UID,
      WORKFLOW_PROPOSAL_STORAGE_GID,
      0o700,
      "proposal evidence root",
    ),
  ]);
  const database = WorkflowProposalDatabase.open(context.databasePath);
  try {
    const helper = input.helper ?? new BtrfsNativeHelper();
    const inspection = await helper.inspect(source.objectRoot, input.signal);
    if (
      !inspection.readOnly
      || stableJson(inspection) !== stableJson(source.snapshot)
    ) {
      throw new Error("Ancestor proposal Q changed physical authority");
    }
    const authority = proposalPhysicalAuthority(inspection);
    const authorityHash = proposalPhysicalAuthorityHash(authority);
    const initialSource = {
      role: "Q" as const,
      objectId: source.objectId,
      receiptHash: source.receiptHash,
      authorityHash,
      acceptedLineageHash: stableHash({
        format: "pi-workflow-initial-accepted-lineage",
        projectId: context.projectId,
        objectId: source.objectId,
        receiptHash: source.receiptHash,
        authorityHash,
        policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
      }),
      readOnly: true as const,
    };
    const project = database.registerManagedProject({
      projectId: context.projectId,
      initialSource,
      registeredAt: source.createdAt,
    });
    const lineage = database.readAcceptedLineage(context.projectId);
    if (
      !lineage
      || stableJson(project.initialSource) !== stableJson(initialSource)
      || lineage.acceptedObjectId !== source.objectId
      || lineage.acceptedObjectReceiptHash !== source.receiptHash
      || lineage.acceptedAuthorityHash !== authorityHash
    ) {
      throw new Error("Ancestor proposal Q changed accepted lineage");
    }
    const auxiliaryRoots = await openWorkflowAuxiliaryProposalRoots({
      hostProjectRoot,
      roots: source.auxiliaryRoots,
      helper,
      signal: input.signal,
    });
    if (
      stableJson(auxiliaryRoots.map(root => root.semanticPath))
        !== stableJson(context.auxiliaryRoots)
    ) {
      throw new Error("Ancestor proposal auxiliary roots changed declaration");
    }
    const compositeObjects = new WorkflowCompositeProposalObjectStore(
      storageRoot,
      helper,
      auxiliaryRoots,
    );
    const projectView = input.projectView ?? {
      root: source.projectRoot,
      cwd: source.projectCwd,
    };
    await Promise.all([
      exactDirectory(projectView.root, "proposal source view"),
      exactDirectory(projectView.cwd, "proposal source view cwd"),
    ]);
    return {
      projectId: context.projectId,
      agentDir: path.dirname(path.dirname(path.dirname(
        context.databasePath,
      ))),
      projectRoot: hostProjectRoot,
      projectCwd: hostProjectCwd,
      storageRoot,
      evidenceRoot: context.evidenceRoot,
      projectRelative: source.projectRelative,
      cwdRelative: source.cwdRelative,
      database,
      storage: {
        root: storageRoot,
        treesDir,
        helper,
        objects: compositeObjects,
      },
      auxiliaryRoots,
      accepted: {
        objectId: source.objectId,
        role: "Q",
        authority,
        authorityHash,
        receiptHash: source.receiptHash,
        readOnly: true,
        physicalPath: source.objectRoot,
        path: projectView.root,
        cwd: projectView.cwd,
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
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

async function exactControlledDirectory(
  target: string,
  uid: number,
  gid: number,
  mode: number,
  label: string,
): Promise<void> {
  const [status, real] = await Promise.all([
    fs.promises.lstat(target),
    fs.promises.realpath(target),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== target
    || status.uid !== uid
    || status.gid !== gid
    || (status.mode & 0o7777) !== mode
  ) {
    throw new Error(`Unsafe ${label}`);
  }
}

function semanticRoot(root: string, relative: string): string {
  return relative === "."
    ? root
    : path.join(root, ...relative.split("/"));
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
