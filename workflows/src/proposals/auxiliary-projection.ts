import type {
  ProposalPathState,
} from "./settlement-types.js";
import {
  BtrfsProposalProjectionInspector,
  projectionObjectView,
  projectionSourceView,
  type ProposalProjectionInspector,
  type ProposalProjectionObjectView,
} from "./projection.js";
import type {
  BtrfsImmutablePathIdentity,
  BtrfsImmutablePathState,
} from "../workspaces/btrfs-native.js";
import {
  WorkflowCompositeProposalObjectStore,
  type WorkflowAuxiliaryProposalRoot,
} from "../workspaces/auxiliary-root-runtime.js";
import { proposalPathStateFromBtrfs } from "./inventory.js";

/**
 * Routes semantic inspection through each independently snapshotted root.
 * The physical object ID is intentionally shared across root stores; the
 * semantic path selects the only admissible store.
 */
export class WorkflowAuxiliaryProjectionInspector
implements ProposalProjectionInspector {
  readonly executableHash: string;

  constructor(
    private readonly delegate: BtrfsProposalProjectionInspector,
    private readonly objects: WorkflowCompositeProposalObjectStore,
  ) {
    this.executableHash = delegate.executableHash;
  }

  inspectPath(
    object: ProposalProjectionObjectView,
    semanticPath: string,
    signal?: AbortSignal,
  ): Promise<ProposalPathState> {
    const routed = this.route(object, semanticPath);
    if (routed.root) {
      return this.delegate.inspectRoot(routed.object, signal)
        .then(proposalPathStateFromBtrfs);
    }
    return this.delegate.inspectPath(
      routed.object,
      routed.semanticPath!,
      signal,
    );
  }

  inspectIdentity(
    object: ProposalProjectionObjectView,
    semanticPath: string,
    signal?: AbortSignal,
  ): Promise<BtrfsImmutablePathIdentity> {
    const routed = this.route(object, semanticPath);
    if (routed.root) {
      return this.delegate.inspectRootIdentity(
        routed.object,
        signal,
      );
    }
    return this.delegate.inspectIdentity(
      routed.object,
      routed.semanticPath!,
      signal,
    );
  }

  inspectRoot(
    object: ProposalProjectionObjectView,
    signal?: AbortSignal,
  ): Promise<BtrfsImmutablePathState> {
    return this.delegate.inspectRoot(object, signal);
  }

  async childSubvolumeCount(
    object: ProposalProjectionObjectView,
    signal?: AbortSignal,
  ): Promise<number> {
    let count = await this.delegate.childSubvolumeCount(object, signal);
    for (const root of this.objects.auxiliaryRoots) {
      const routed = this.auxiliaryObject(root, object);
      count += await this.delegate.childSubvolumeCount(routed, signal);
    }
    return count;
  }

  private route(
    object: ProposalProjectionObjectView,
    semanticPath: string,
  ): {
    object: ProposalProjectionObjectView;
    semanticPath?: string;
    root: boolean;
  } {
    for (const root of this.objects.auxiliaryRoots) {
      if (
        semanticPath === root.semanticPath
        || semanticPath.startsWith(`${root.semanticPath}/`)
      ) {
        return {
          object: this.auxiliaryObject(root, object),
          ...(semanticPath === root.semanticPath
            ? {}
            : {
                semanticPath:
                  semanticPath.slice(root.semanticPath.length + 1),
              }),
          root: semanticPath === root.semanticPath,
        };
      }
    }
    return { object, semanticPath, root: false };
  }

  private auxiliaryObject(
    root: WorkflowAuxiliaryProposalRoot,
    object: ProposalProjectionObjectView,
  ): ProposalProjectionObjectView {
    if (object.objectId === root.source.objectId) {
      return projectionSourceView(
        root.source,
        root.projectRelative,
      );
    }
    const auxiliary = this.objects.auxiliaryObject(
      root,
      object.objectId,
    );
    if (!auxiliary) {
      throw new Error(
        `Auxiliary root ${root.semanticPath} lost object ${object.objectId}`,
      );
    }
    return projectionObjectView(auxiliary, root.projectRelative);
  }
}
