import fs from "node:fs";
import path from "node:path";
import type {
  ProposalPathState,
  ProposalPublicationManifestEntry,
} from "./settlement-types.js";
import { proposalPathStateFromBtrfs } from "./inventory.js";
import {
  BtrfsNativeHelper,
  BtrfsNativeHelperError,
  type BtrfsImmutablePathState,
  type BtrfsPhysicalAuthority,
} from "../workspaces/btrfs-native.js";
import { DIR } from "../runtime/held.js";

const MAXIMUM_FILE_BYTES = 512 * 1024 * 1024;

/**
 * Descriptor-relative Linux publisher for the separate live-apply stage.
 * Displaced objects remain named. Neither a value check nor an open descriptor
 * grants custody to unlink them: an editor can still write the displaced inode.
 */
export class BtrfsProposalLiveApplyBackend {
  readonly projectRoot: string | fs.promises.FileHandle;
  readonly finalRoot: string | fs.promises.FileHandle;
  readonly finalPrefix: string;

  constructor(options: {
    projectRoot: string | fs.promises.FileHandle;
    finalRoot: string | fs.promises.FileHandle;
    finalPrefix?: string;
    finalAuthority: BtrfsPhysicalAuthority;
    helper?: BtrfsNativeHelper;
  }) {
    this.projectRoot = typeof options.projectRoot === "string" ? path.resolve(options.projectRoot) : options.projectRoot;
    this.finalRoot = typeof options.finalRoot === "string" ? path.resolve(options.finalRoot) : options.finalRoot;
    this.finalPrefix = safePrefix(options.finalPrefix ?? ".");
    this.finalAuthority = structuredClone(options.finalAuthority);
    this.helper = options.helper ?? new BtrfsNativeHelper();
  }

  private readonly finalAuthority: BtrfsPhysicalAuthority;
  private readonly helper: BtrfsNativeHelper;

  async inspectLive(
    semanticPath: string,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    return proposalPathStateFromBtrfs(await this.inspectLiveRaw(
      semanticPath,
      signal,
    ));
  }

  async publish(
    entry: ProposalPublicationManifestEntry,
    before: ProposalPathState,
    final: ProposalPathState,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    signal.throwIfAborted();
    const parentRelative = path.posix.dirname(entry.path);
    const targetName = path.posix.basename(entry.path);
    const tag = entry.entryHash.slice(7, 31);
    const stageName = `.pi-live-apply-${tag}.stage`;
    const retiredName = `.pi-live-apply-${tag}.retired`;
    const stagePath = semanticChild(parentRelative, stageName);
    const retiredPath = semanticChild(parentRelative, retiredName);
    let live = await this.inspectLive(entry.path, signal);

    if (before.kind === "directory" && final.kind === "directory") {
      return this.publishDirectoryMode(entry.path, before, final, signal);
    }
    if (entry.operation === "replace"
      && (before.kind === "directory" || final.kind === "directory")) {
      throw new ProposalLiveApplyPublicationError(
        `Directory type replacement requires separate removal and creation: ${entry.path}`,
      );
    }

    if (entry.operation === "delete") {
      live = await this.recoverDeletion(
        entry.path,
        retiredPath,
        before,
        final,
        live,
        signal,
      );
      if (live.stateHash === final.stateHash) return live;
      if (live.stateHash !== before.stateHash) return live;
      if (before.kind === "directory") {
        await this.assertEmptyDirectory(entry.path, live);
      }
      try {
        await this.rename(
          parentRelative,
          targetName,
          retiredName,
          "noreplace",
          signal,
        );
      } catch (error) {
        if (!isExists(error)) throw error;
        return this.inspectLive(entry.path, signal);
      }
      const retired = await this.inspectLive(retiredPath, signal);
      if (retired.stateHash !== before.stateHash) {
        throw new ProposalLiveApplyConflictError(entry.path, retired, retiredPath);
      }
      if (before.kind === "directory") {
        await this.assertEmptyDirectory(retiredPath, retired);
      }
      return this.inspectLive(entry.path, signal);
    }

    live = await this.recoverReplacement(
      entry.path,
      stagePath,
      before,
      final,
      live,
      signal,
    );
    if (live.stateHash === final.stateHash) return live;
    if (live.stateHash !== before.stateHash) return live;
    const stage = await this.inspectLive(stagePath, signal);
    if (stage.kind !== "absent" && stage.stateHash !== final.stateHash) {
      throw new ProposalLiveApplyPublicationError(
        `Unaccounted live-apply stage ${stagePath}`,
      );
    }
    if (stage.kind === "absent") await this.createStage(entry.path, stagePath, signal);
    const staged = await this.inspectLive(stagePath, signal);
    if (staged.stateHash !== final.stateHash) {
      throw new ProposalLiveApplyPublicationError(
        `Live-apply stage for ${entry.path} differs from F`,
      );
    }
    try {
      if (entry.operation === "create") {
        await this.rename(
          parentRelative,
          stageName,
          targetName,
          "noreplace",
          signal,
        );
      } else {
        await this.rename(
          parentRelative,
          stageName,
          targetName,
          "exchange",
          signal,
        );
        const retired = await this.inspectLive(stagePath, signal);
        if (retired.stateHash !== before.stateHash) {
          // A compensating exchange would overwrite a newer target save.
          // Keep both names, and record the displaced third-state witness.
          throw new ProposalLiveApplyConflictError(entry.path, retired, stagePath);
        }
      }
    } catch (error) {
      if (!isExists(error)) throw error;
      // The target won creation. Keep the stage even if it presently equals F:
      // another writer may have replaced its name or retained a writable fd.
    }
    return this.inspectLive(entry.path, signal);
  }

  private async recoverReplacement(
    targetPath: string,
    stagePath: string,
    before: ProposalPathState,
    final: ProposalPathState,
    live: ProposalPathState,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    const stage = await this.inspectLive(stagePath, signal);
    if (stage.kind === "absent") return live;
    if (live.stateHash === final.stateHash && stage.stateHash === before.stateHash) {
      return live;
    }
    if (live.stateHash === before.stateHash && stage.stateHash === final.stateHash) {
      return live;
    }
    if (stage.stateHash === final.stateHash && live.stateHash !== before.stateHash) {
      return live;
    }
    throw new ProposalLiveApplyConflictError(targetPath, stage, stagePath);
  }

  private async recoverDeletion(
    targetPath: string,
    retiredPath: string,
    before: ProposalPathState,
    final: ProposalPathState,
    live: ProposalPathState,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    const retired = await this.inspectLive(retiredPath, signal);
    if (retired.kind === "absent") return live;
    if (
      live.stateHash === final.stateHash
      && retired.stateHash === before.stateHash
    ) {
      if (retired.kind === "directory") await this.assertEmptyDirectory(retiredPath, retired);
      return live;
    }
    throw new ProposalLiveApplyConflictError(
      targetPath, live.stateHash === final.stateHash ? retired : live, retiredPath,
    );
  }

  private async assertEmptyDirectory(name: string, observed: ProposalPathState): Promise<void> {
    const parent = await openAnchoredParent(this.projectRoot, name);
    let directory: fs.promises.FileHandle | undefined;
    try {
      directory = await fs.promises.open(`${parent.path}/${path.posix.basename(name)}`, DIR);
      if ((await fs.promises.readdir(`/proc/self/fd/${directory.fd}/.`)).length) {
        throw new ProposalLiveApplyConflictError(name, observed, name);
      }
    } finally { await directory?.close(); await parent.handle.close(); }
  }

  /** Existing directories keep their inode and all selected/unselected children.
   * Only a mode change is implemented; other metadata changes refuse. */
  private async publishDirectoryMode(
    name: string, before: ProposalPathState, final: Extract<ProposalPathState, { kind: "directory" }>,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    const parent = await openAnchoredParent(this.projectRoot, name);
    let directory: fs.promises.FileHandle | undefined;
    try {
      directory = await fs.promises.open(`${parent.path}/${path.posix.basename(name)}`, DIR);
      const raw = await this.inspectLiveRaw(name, signal);
      const live = proposalPathStateFromBtrfs(raw);
      if (live.stateHash === final.stateHash || live.stateHash !== before.stateHash) return live;
      if (raw.kind !== "directory"
        || proposalPathStateFromBtrfs({ ...raw, mode: final.mode }).stateHash !== final.stateHash) {
        throw new ProposalLiveApplyPublicationError(`Unsupported directory metadata change: ${name}`);
      }
      const held = await directory.stat();
      const target = `${parent.path}/${path.posix.basename(name)}`;
      const named = await fs.promises.lstat(target);
      if (held.dev !== named.dev || held.ino !== named.ino
        || held.uid !== Number(raw.uid) || held.gid !== Number(raw.gid)
        || (held.mode & 0o7777) !== raw.mode) {
        throw new ProposalLiveApplyConflictError(name, live);
      }
      signal.throwIfAborted();
      await directory.chmod(final.mode);
      await directory.sync(); await parent.handle.sync();
      const post = await fs.promises.lstat(target);
      const observed = await this.inspectLive(name, signal);
      if (held.dev !== post.dev || held.ino !== post.ino) {
        throw new ProposalLiveApplyConflictError(name, observed);
      }
      return observed;
    } finally { await directory?.close(); await parent.handle.close(); }
  }

  private async createStage(
    finalSemanticPath: string,
    stageSemanticPath: string,
    signal: AbortSignal,
  ): Promise<void> {
    const raw = await this.inspectFinalRaw(finalSemanticPath, signal);
    const parent = await openAnchoredParent(this.projectRoot, stageSemanticPath);
    try {
      const stagePath = path.join(parent.path, path.basename(stageSemanticPath));
      if (raw.kind === "file") {
        if (Number(raw.bytes) > MAXIMUM_FILE_BYTES) {
          throw new ProposalLiveApplyPublicationError(
            `Live-apply file ${finalSemanticPath} exceeds its bound`,
          );
        }
        const source = await openAnchoredParent(this.finalRoot, prefixed(this.finalPrefix, finalSemanticPath));
        try {
          await copyFresh(path.join(source.path, path.basename(finalSemanticPath)), stagePath,
            raw.mode, Number(raw.uid), Number(raw.gid), signal);
        } finally { await source.handle.close(); }
      } else if (raw.kind === "directory") {
        await fs.promises.mkdir(stagePath, { mode: raw.mode });
        await fs.promises.chown(
          stagePath,
          Number(raw.uid),
          Number(raw.gid),
        );
        await fs.promises.chmod(stagePath, raw.mode);
      } else if (raw.kind === "symlink") {
        const target = Buffer.from(raw.targetBase64, "base64");
        await fs.promises.symlink(
          target,
          stagePath,
        );
        await fs.promises.lchown(
          stagePath,
          Number(raw.uid),
          Number(raw.gid),
        );
      } else {
        throw new ProposalLiveApplyPublicationError(
          `Live apply does not admit ${raw.kind} at ${finalSemanticPath}`,
        );
      }
      await parent.handle.sync();
    } finally {
      await parent.handle.close();
    }
  }

  private inspectLiveRaw(
    semanticPath: string,
    signal: AbortSignal,
  ): Promise<BtrfsImmutablePathState> {
    return this.helper.inspectHostPath({
      rootPath: this.projectRoot,
      semanticPath,
      signal,
    });
  }

  private inspectFinalRaw(
    semanticPath: string,
    signal: AbortSignal,
  ): Promise<BtrfsImmutablePathState> {
    return this.helper.inspectImmutablePath({
      rootPath: this.finalRoot,
      expectedRoot: this.finalAuthority,
      semanticPath: prefixed(this.finalPrefix, semanticPath),
      signal,
    });
  }

  private rename(
    parentRelative: string,
    fromName: string,
    toName: string,
    mode: "exchange" | "noreplace",
    signal: AbortSignal,
  ): Promise<void> {
    return this.helper.renameWithinHost({
      rootPath: this.projectRoot,
      parentRelative,
      fromName,
      toName,
      mode,
      signal,
    });
  }
}

function safePrefix(value: string): string {
  if (
    value !== "."
    && (
      !value
      || path.posix.isAbsolute(value)
      || value.split("/").some(component =>
        !component || component === "." || component === "..")
    )
  ) {
    throw new TypeError("Live-apply final prefix is unsafe");
  }
  return value;
}

function prefixed(prefix: string, semanticPath: string): string {
  return prefix === "."
    ? semanticPath
    : path.posix.join(prefix, semanticPath);
}

export class ProposalLiveApplyPublicationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProposalLiveApplyPublicationError";
  }
}

/** The observed value may be a displaced inode, while the target already has F.
 * Callers must persist the witness rather than infer success from the target. */
export class ProposalLiveApplyConflictError extends ProposalLiveApplyPublicationError {
  constructor(
    readonly path: string,
    readonly observed: ProposalPathState,
    readonly retainedPath?: string,
  ) {
    super(`Live publication requires reconciliation at ${path}${retainedPath ? `; retained ${retainedPath}` : ""}`);
    this.name = "ProposalLiveApplyConflictError";
  }
}

async function openAnchoredParent(
  root: string | fs.promises.FileHandle,
  semanticPath: string,
): Promise<{ handle: fs.promises.FileHandle; path: string }> {
  const parentRelative = path.posix.dirname(semanticPath);
  let handle = await fs.promises.open(
    typeof root === "string" ? root : `/proc/self/fd/${root.fd}/.`,
    fs.constants.O_RDONLY
      | fs.constants.O_DIRECTORY
      | fs.constants.O_NOFOLLOW,
  );
  try {
    if (parentRelative !== ".") {
      for (const component of parentRelative.split("/")) {
        const next = await fs.promises.open(
          `/proc/self/fd/${handle.fd}/${component}`,
          fs.constants.O_RDONLY
            | fs.constants.O_DIRECTORY
            | fs.constants.O_NOFOLLOW,
        );
        await handle.close();
        handle = next;
      }
    }
    return { handle, path: `/proc/self/fd/${handle.fd}` };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function copyFresh(
  source: string,
  destination: string,
  mode: number,
  uid: number,
  gid: number,
  signal: AbortSignal,
): Promise<void> {
  const input = await fs.promises.open(
    source,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  let output: fs.promises.FileHandle | undefined;
  try {
    output = await fs.promises.open(
      destination,
      fs.constants.O_WRONLY
        | fs.constants.O_CREAT
        | fs.constants.O_EXCL
        | fs.constants.O_NOFOLLOW,
      mode,
    );
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    while (true) {
      signal.throwIfAborted();
      const read = await input.read(buffer, 0, buffer.length, null);
      if (read.bytesRead === 0) break;
      total += read.bytesRead;
      if (total > MAXIMUM_FILE_BYTES) {
        throw new ProposalLiveApplyPublicationError(
          "Live-apply file changed beyond its byte bound",
        );
      }
      let offset = 0;
      while (offset < read.bytesRead) {
        const wrote = await output.write(
          buffer,
          offset,
          read.bytesRead - offset,
          null,
        );
        if (wrote.bytesWritten === 0) throw new ProposalLiveApplyPublicationError("Live-apply stage write made no progress");
        offset += wrote.bytesWritten;
      }
    }
    await output.chown(uid, gid);
    await output.chmod(mode);
    await output.sync();
  } finally {
    // Do not unlink on failure. Even an acquired name may now be a foreign
    // replacement, and an exclusive-open failure never acquired it at all.
    await input.close();
    await output?.close();
  }
}

function semanticChild(parent: string, child: string): string {
  return parent === "." ? child : `${parent}/${child}`;
}

function isExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EEXIST"
    || (error instanceof BtrfsNativeHelperError && error.errno === 17);
}
