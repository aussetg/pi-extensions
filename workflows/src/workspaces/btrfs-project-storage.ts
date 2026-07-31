import fs from "node:fs";
import path from "node:path";
import type {
  RegisterWorkflowProjectBindingInput,
} from "../persistence/run-database.js";
import {
  workflowHostProjectId,
  workflowProjectBindingHash,
} from "../persistence/run-database.js";
import type {
  WorkflowProjectBindingRecord,
  WorkflowProjectGitPointerRecord,
  WorkflowSubvolumeObjectRecord,
} from "../persistence/run-database-types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  BtrfsNativeHelper,
  btrfsPhysicalAuthority,
} from "./btrfs-native.js";
import {
  WorkflowBtrfsObjectAuthorityError,
  WorkflowBtrfsObjectStore,
  mintWorkflowSubvolumeActionId,
  mintWorkflowSubvolumeObjectId,
  type WorkflowSubvolumeObjectCatalog,
} from "./btrfs-object-store.js";

const MAX_GIT_POINTER_BYTES = 8 * 1024;

export interface WorkflowBtrfsProjectCatalog
  extends WorkflowSubvolumeObjectCatalog {
  readProjectBinding(): WorkflowProjectBindingRecord | undefined;
}

export interface WorkflowBtrfsProjectAdmission {
  root: string;
  cwd: string;
  cwdRelative: string;
  authority: WorkflowProjectBindingRecord["liveAuthority"];
  gitPointer?: WorkflowProjectGitPointerRecord;
}

export interface PublishWorkflowBtrfsLaunchInput {
  projectRoot: string;
  projectCwd: string;
  actionId?: string;
  objectId?: string;
  signal?: AbortSignal;
}

export interface WorkflowBtrfsLaunchAuthority {
  binding: WorkflowProjectBindingRecord;
  launch: WorkflowSubvolumeObjectRecord;
  root: string;
  cwd: string;
}

/**
 * Admits one exact live project subvolume, persists its immutable binding,
 * and publishes the run's read-only launch object through an intent receipt.
 */
export class WorkflowBtrfsProjectStorage {
  readonly objects: WorkflowBtrfsObjectStore;

  constructor(
    readonly runDir: string,
    readonly runId: string,
    readonly catalog: WorkflowBtrfsProjectCatalog,
    readonly helper: BtrfsNativeHelper = new BtrfsNativeHelper(),
    now: () => Date = () => new Date(),
  ) {
    this.objects = new WorkflowBtrfsObjectStore(
      runDir,
      runId,
      catalog,
      helper,
      now,
    );
  }

  async publishLaunch(
    input: PublishWorkflowBtrfsLaunchInput,
  ): Promise<WorkflowBtrfsLaunchAuthority> {
    const admitted = await inspectWorkflowBtrfsProject(
      input.projectRoot,
      input.projectCwd,
      this.helper,
      input.signal,
    );
    const binding = this.catalog.readProjectBinding();
    if (!binding) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs project binding must exist before launch publication",
      );
    }
    const actionId = binding.launchActionId;
    const objectId = binding.launchObjectId;
    if ((input.actionId && input.actionId !== actionId)
      || (input.objectId && input.objectId !== objectId)) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs launch reservation changed identity",
      );
    }
    const requested = createWorkflowProjectBindingInput({
      runId: this.runId,
      admission: admitted,
      actionId,
      objectId,
      admittedAt: binding.admittedAt,
    });
    if (workflowProjectBindingHash({
      ...requested,
      liveAuthorityHash: stableHash(requested.liveAuthority),
    }) !== binding.bindingHash) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs launch request differs from its project binding",
      );
    }
    await this.validateBinding(binding, input.signal);

    const prior = this.catalog.readSubvolumeAction(binding.launchActionId);
    if (!prior) {
      await assertAbsent(
        path.join(this.objects.treesDir, binding.launchObjectId),
        "Reserved Btrfs launch target already exists without an intent",
      );
    }
    const launch = prior
      ? await this.objects.recoverSnapshot(binding.launchActionId, {
          liveSourcePath: binding.canonicalRoot,
          ...(input.signal ? { signal: input.signal } : {}),
        })
      : await this.objects.createSnapshot({
          actionId: binding.launchActionId,
          objectId: binding.launchObjectId,
          source: {
            kind: "live",
            path: binding.canonicalRoot,
            authority: binding.liveAuthority,
          },
          role: "launch",
          lifecycle: "retained",
          readOnly: true,
          ownerKind: "launch",
          ownerId: this.runId,
          ...(input.signal ? { signal: input.signal } : {}),
        });
    assertLaunch(binding, launch);
    await this.validateBinding(binding, input.signal);
    return {
      binding,
      launch,
      root: this.objects.objectPath(launch),
      cwd: path.join(
        this.objects.objectPath(launch),
        binding.cwdRelative === "." ? "" : binding.cwdRelative,
      ),
    };
  }

  async reconcile(signal?: AbortSignal): Promise<WorkflowBtrfsLaunchAuthority> {
    const binding = this.catalog.readProjectBinding();
    if (!binding) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs project binding is missing",
      );
    }
    await this.validateBinding(binding, signal);
    await this.objects.reconcile({
      liveSourcePath: action =>
        action.actionId === binding.launchActionId
          ? binding.canonicalRoot
          : undefined,
      ...(signal ? { signal } : {}),
    });
    const action = this.catalog.readSubvolumeAction(binding.launchActionId);
    const launch = this.catalog.readSubvolumeObject(binding.launchObjectId);
    if (!action || action.state !== "committed" || !launch) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs launch publication is incomplete",
      );
    }
    assertLaunch(binding, launch);
    await this.objects.validateObject(launch, signal);
    return {
      binding,
      launch,
      root: this.objects.objectPath(launch),
      cwd: path.join(
        this.objects.objectPath(launch),
        binding.cwdRelative === "." ? "" : binding.cwdRelative,
      ),
    };
  }

  async validateBinding(
    binding: WorkflowProjectBindingRecord,
    signal?: AbortSignal,
  ): Promise<void> {
    assertBindingRecord(binding);
    if (binding.runId !== this.runId) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs project binding belongs to another run",
      );
    }
    const current = await inspectProjectRoot(
      binding.canonicalRoot,
      this.helper,
      signal,
    );
    if (stableJson(current.authority) !== stableJson(binding.liveAuthority)
      || stableJson(current.gitPointer ?? null)
        !== stableJson(binding.gitPointer ?? null)
      || workflowHostProjectId({
        canonicalRoot: current.root,
        liveAuthority: current.authority,
      }) !== binding.projectId
      || binding.storageFilesystemUuid !== current.authority.filesystemUuid
      || binding.storageMetadataUuid !== current.authority.metadataUuid) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs project binding changed authority",
      );
    }
  }
}

function assertBindingRecord(binding: WorkflowProjectBindingRecord): void {
  const relative = binding.cwdRelative === "."
    ? ""
    : binding.cwdRelative;
  const cwd = path.resolve(binding.canonicalRoot, relative);
  const escaped = path.relative(binding.canonicalRoot, cwd);
  const liveAuthorityHash = stableHash(binding.liveAuthority);
  if ((escaped === ".."
      || escaped.startsWith(`..${path.sep}`)
      || path.isAbsolute(escaped))
    || binding.liveAuthority.readOnly
    || binding.liveAuthorityHash !== liveAuthorityHash
    || binding.projectId !== workflowHostProjectId({
      canonicalRoot: binding.canonicalRoot,
      liveAuthority: binding.liveAuthority,
    })
    || binding.storageFilesystemUuid
      !== binding.liveAuthority.filesystemUuid
    || binding.storageMetadataUuid
      !== binding.liveAuthority.metadataUuid
    || binding.bindingHash !== workflowProjectBindingHash({
      runId: binding.runId,
      projectId: binding.projectId,
      canonicalRoot: binding.canonicalRoot,
      cwdRelative: binding.cwdRelative,
      liveAuthorityHash,
      ...(binding.gitPointer ? { gitPointer: binding.gitPointer } : {}),
      storageFilesystemUuid: binding.storageFilesystemUuid,
      storageMetadataUuid: binding.storageMetadataUuid,
      bootstrapVersion: binding.bootstrapVersion,
      launchActionId: binding.launchActionId,
      launchObjectId: binding.launchObjectId,
    })) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs project binding is corrupt",
    );
  }
}

export function createWorkflowProjectBindingInput(input: {
  runId: string;
  admission: WorkflowBtrfsProjectAdmission;
  actionId?: string;
  objectId?: string;
  admittedAt: string;
}): RegisterWorkflowProjectBindingInput {
  const actionId = input.actionId ?? mintWorkflowSubvolumeActionId();
  const objectId = input.objectId ?? mintWorkflowSubvolumeObjectId();
  return {
    runId: input.runId,
    projectId: workflowHostProjectId({
      canonicalRoot: input.admission.root,
      liveAuthority: input.admission.authority,
    }),
    canonicalRoot: input.admission.root,
    cwdRelative: input.admission.cwdRelative,
    liveAuthority: structuredClone(input.admission.authority),
    ...(input.admission.gitPointer
      ? { gitPointer: structuredClone(input.admission.gitPointer) }
      : {}),
    storageFilesystemUuid: input.admission.authority.filesystemUuid,
    storageMetadataUuid: input.admission.authority.metadataUuid,
    bootstrapVersion: "pi-workflow-btrfs-project-v1",
    launchActionId: actionId,
    launchObjectId: objectId,
    admittedAt: input.admittedAt,
  };
}

export async function inspectWorkflowBtrfsProject(
  rootInput: string,
  cwdInput: string,
  helper: BtrfsNativeHelper = new BtrfsNativeHelper(),
  signal?: AbortSignal,
): Promise<WorkflowBtrfsProjectAdmission> {
  const root = await inspectProjectRoot(rootInput, helper, signal);
  const cwd = await realDirectory(cwdInput, "Btrfs project cwd");
  const relative = path.relative(root.root, cwd);
  if (relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs project cwd escapes its exact project root",
    );
  }
  return {
    ...root,
    cwd,
    cwdRelative: relative ? relative.split(path.sep).join("/") : ".",
  };
}

async function inspectProjectRoot(
  rootInput: string,
  helper: BtrfsNativeHelper,
  signal?: AbortSignal,
): Promise<{
  root: string;
  authority: WorkflowProjectBindingRecord["liveAuthority"];
  gitPointer?: WorkflowProjectGitPointerRecord;
}> {
  const root = await realDirectory(rootInput, "Btrfs project root");
  signal?.throwIfAborted();
  const inspected = await helper.inspect(root, signal);
  const authority = btrfsPhysicalAuthority(inspected);
  if (authority.readOnly) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs live project is read-only",
    );
  }
  const children = await helper.children(root, signal);
  if (children.hasChildren) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs project contains nested subvolume authority",
    );
  }
  const gitPointer = await readGitPointer(root);
  return {
    root,
    authority,
    ...(gitPointer ? { gitPointer } : {}),
  };
}

async function readGitPointer(
  root: string,
): Promise<WorkflowProjectGitPointerRecord | undefined> {
  const gitFile = path.join(root, ".git");
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(
      gitFile,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs projects require an external Git database, not an in-tree .git directory",
    );
  }
  let bytes: Buffer;
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()
      || before.size < 1n
      || before.size > BigInt(MAX_GIT_POINTER_BYTES)) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs projects require an external Git database, not an in-tree .git directory",
      );
    }
    bytes = await handle.readFile();
    const [after, linked] = await Promise.all([
      handle.stat({ bigint: true }),
      fs.promises.lstat(gitFile, { bigint: true }),
    ]);
    if (bytes.length !== Number(before.size)
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs
      || after.dev !== linked.dev
      || after.ino !== linked.ino
      || !linked.isFile()
      || linked.isSymbolicLink()
      || Buffer.from(bytes.toString("utf8"), "utf8").compare(bytes) !== 0) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs project Git pointer changed while admitted",
      );
    }
  } finally {
    await handle.close();
  }
  const match = /^gitdir: (\/[^\n\u0000]+)\n$/u.exec(bytes.toString("utf8"));
  if (!match) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs project Git pointer must contain one absolute path",
    );
  }
  const gitDir = path.resolve(match[1]!);
  if (gitDir !== match[1]) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs project Git pointer path is not canonical",
    );
  }
  const relative = path.relative(root, gitDir);
  if (!relative
    || (relative !== ".."
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative))) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs project Git directory must be outside the project",
    );
  }
  await realDirectory(gitDir, "Btrfs project Git directory");
  return {
    bytesBase64: bytes.toString("base64"),
    hash: sha256(bytes),
    gitDir,
  };
}

async function realDirectory(input: string, label: string): Promise<string> {
  const requested = path.resolve(input);
  const [status, real] = await Promise.all([
    fs.promises.lstat(requested),
    fs.promises.realpath(requested),
  ]);
  if (!status.isDirectory() || status.isSymbolicLink() || real !== requested) {
    throw new WorkflowBtrfsObjectAuthorityError(`${label} is unsafe`);
  }
  return real;
}

async function assertAbsent(target: string, message: string): Promise<void> {
  try {
    await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new WorkflowBtrfsObjectAuthorityError(message);
}

function assertLaunch(
  binding: WorkflowProjectBindingRecord,
  launch: WorkflowSubvolumeObjectRecord,
): void {
  if (launch.objectId !== binding.launchObjectId
    || launch.creationActionId !== binding.launchActionId
    || launch.role !== "launch"
    || launch.lifecycle !== "retained"
    || launch.sourceObjectId !== undefined
    || !launch.authority.readOnly
    || launch.authority.parentUuid !== binding.liveAuthority.subvolumeUuid
    || launch.authority.filesystemUuid
      !== binding.storageFilesystemUuid
    || launch.authority.metadataUuid
      !== binding.storageMetadataUuid) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Btrfs launch object differs from its project binding",
    );
  }
}
