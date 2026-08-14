import fs from "node:fs";
import path from "node:path";
import type {
  ProposalPathState,
  ProposalPublicationManifestEntry,
} from "./settlement-types.js";
import { proposalPathStateFromBtrfs } from "./inventory.js";
import type { ProposalLiveApplyBackend } from "./live-apply-service.js";
import {
  PROPOSAL_LIVE_APPLY_LIMITS,
} from "./live-apply.js";
import {
  BtrfsNativeHelper,
  BtrfsNativeHelperError,
  type BtrfsImmutablePathState,
  type BtrfsPhysicalAuthority,
} from "../workspaces/btrfs-native.js";

/**
 * Descriptor-relative Linux publisher for the separate live-apply stage.
 * Deterministic stage names make an interrupted exchange recoverable.
 */
export class BtrfsProposalLiveApplyBackend
implements ProposalLiveApplyBackend {
  readonly projectRoot: string;
  readonly finalRoot: string;
  readonly finalPrefix: string;

  constructor(options: {
    projectRoot: string;
    finalRoot: string;
    finalPrefix?: string;
    finalAuthority: BtrfsPhysicalAuthority;
    helper?: BtrfsNativeHelper;
  }) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.finalRoot = path.resolve(options.finalRoot);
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

  async inspectFinal(
    semanticPath: string,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    return proposalPathStateFromBtrfs(await this.inspectFinalRaw(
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

    if (entry.operation === "delete") {
      live = await this.recoverDeletion(
        entry.path,
        parentRelative,
        targetName,
        retiredName,
        retiredPath,
        before,
        final,
        live,
        signal,
      );
      if (live.stateHash === final.stateHash) return live;
      if (live.stateHash !== before.stateHash) return live;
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
        await this.rename(
          parentRelative,
          retiredName,
          targetName,
          "noreplace",
          signal,
        );
        return this.inspectLive(entry.path, signal);
      }
      await removeAnchored(this.projectRoot, retiredPath);
      return this.inspectLive(entry.path, signal);
    }

    live = await this.recoverReplacement(
      entry.path,
      parentRelative,
      targetName,
      stageName,
      stagePath,
      before,
      final,
      live,
      signal,
    );
    if (live.stateHash === final.stateHash) return live;
    if (live.stateHash !== before.stateHash) return live;
    const stage = await this.inspectLive(stagePath, signal);
    if (stage.kind !== "absent") {
      throw new ProposalLiveApplyPublicationError(
        `Unaccounted live-apply stage ${stagePath}`,
      );
    }
    await this.createStage(entry.path, stagePath, signal);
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
          await this.rename(
            parentRelative,
            stageName,
            targetName,
            "exchange",
            signal,
          );
          await removeAnchored(this.projectRoot, stagePath);
          return this.inspectLive(entry.path, signal);
        }
        await removeAnchored(this.projectRoot, stagePath);
      }
    } catch (error) {
      if (!isExists(error)) throw error;
      await removeAnchored(this.projectRoot, stagePath);
    }
    return this.inspectLive(entry.path, signal);
  }

  private async recoverReplacement(
    targetPath: string,
    parentRelative: string,
    targetName: string,
    stageName: string,
    stagePath: string,
    before: ProposalPathState,
    final: ProposalPathState,
    live: ProposalPathState,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    const stage = await this.inspectLive(stagePath, signal);
    if (stage.kind === "absent") return live;
    if (live.stateHash === final.stateHash && stage.stateHash === before.stateHash) {
      await removeAnchored(this.projectRoot, stagePath);
      return live;
    }
    if (live.stateHash === before.stateHash && stage.stateHash === final.stateHash) {
      await removeAnchored(this.projectRoot, stagePath);
      return live;
    }
    if (stage.stateHash === final.stateHash && live.stateHash !== before.stateHash) {
      await removeAnchored(this.projectRoot, stagePath);
      return live;
    }
    if (live.stateHash === final.stateHash && stage.stateHash !== before.stateHash) {
      await this.rename(
        parentRelative,
        stageName,
        targetName,
        "exchange",
        signal,
      );
      return this.inspectLive(targetPath, signal);
    }
    throw new ProposalLiveApplyPublicationError(
      `Cannot safely recover live-apply stage ${stagePath}`,
    );
  }

  private async recoverDeletion(
    targetPath: string,
    parentRelative: string,
    targetName: string,
    retiredName: string,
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
      await removeAnchored(this.projectRoot, retiredPath);
      return live;
    }
    if (
      live.stateHash === final.stateHash
      && retired.stateHash !== before.stateHash
    ) {
      await this.rename(
        parentRelative,
        retiredName,
        targetName,
        "noreplace",
        signal,
      );
      return this.inspectLive(targetPath, signal);
    }
    throw new ProposalLiveApplyPublicationError(
      `Cannot safely recover live-apply retirement ${retiredPath}`,
    );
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
        if (Number(raw.bytes) > PROPOSAL_LIVE_APPLY_LIMITS.maximumFileBytes) {
          throw new ProposalLiveApplyPublicationError(
            `Live-apply file ${finalSemanticPath} exceeds its bound`,
          );
        }
        await copyFresh(
          path.join(
            this.finalRoot,
            ...prefixed(this.finalPrefix, finalSemanticPath).split("/"),
          ),
          stagePath,
          raw.mode,
          Number(raw.uid),
          Number(raw.gid),
          signal,
        );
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

async function openAnchoredParent(
  root: string,
  semanticPath: string,
): Promise<{ handle: fs.promises.FileHandle; path: string }> {
  const parentRelative = path.posix.dirname(semanticPath);
  let handle = await fs.promises.open(
    root,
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
      if (total > PROPOSAL_LIVE_APPLY_LIMITS.maximumFileBytes) {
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
        offset += wrote.bytesWritten;
      }
    }
    await output.chown(uid, gid);
    await output.chmod(mode);
    await output.sync();
  } catch (error) {
    try { await output?.close(); } catch { /* preserve original */ }
    output = undefined;
    try { await fs.promises.rm(destination); } catch { /* preserve original */ }
    throw error;
  } finally {
    await input.close();
    await output?.close();
  }
}

async function removeAnchored(root: string, semanticPath: string): Promise<void> {
  const parent = await openAnchoredParent(root, semanticPath);
  try {
    await fs.promises.rm(path.join(parent.path, path.basename(semanticPath)), {
      recursive: false,
      force: false,
    });
    await parent.handle.sync();
  } finally {
    await parent.handle.close();
  }
}

function semanticChild(parent: string, child: string): string {
  return parent === "." ? child : `${parent}/${child}`;
}

function isExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EEXIST"
    || (error instanceof BtrfsNativeHelperError && error.errno === 17);
}
