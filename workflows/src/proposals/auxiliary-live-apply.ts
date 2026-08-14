import type {
  ProposalPathState,
  ProposalPublicationManifestEntry,
} from "./settlement-types.js";
import type { ProposalLiveApplyBackend } from "./live-apply-service.js";

export interface WorkflowAuxiliaryLiveApplyRoute {
  semanticPath: string;
  backend: ProposalLiveApplyBackend;
}

/** Routes each selected semantic path to its independently snapshotted root. */
export class WorkflowAuxiliaryLiveApplyBackend
implements ProposalLiveApplyBackend {
  constructor(
    readonly primary: ProposalLiveApplyBackend,
    readonly auxiliary: WorkflowAuxiliaryLiveApplyRoute[],
  ) {}

  inspectLive(
    semanticPath: string,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    const route = this.route(semanticPath);
    return route.backend.inspectLive(route.path, signal);
  }

  inspectFinal(
    semanticPath: string,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    const route = this.route(semanticPath);
    return route.backend.inspectFinal(route.path, signal);
  }

  publish(
    entry: ProposalPublicationManifestEntry,
    before: ProposalPathState,
    final: ProposalPathState,
    signal: AbortSignal,
  ): Promise<ProposalPathState> {
    const route = this.route(entry.path);
    return route.backend.publish({
      ...entry,
      path: route.path,
    }, before, final, signal);
  }

  private route(
    semanticPath: string,
  ): { backend: ProposalLiveApplyBackend; path: string } {
    for (const route of this.auxiliary) {
      if (
        semanticPath === route.semanticPath
        || semanticPath.startsWith(`${route.semanticPath}/`)
      ) {
        return {
          backend: route.backend,
          path: semanticPath === route.semanticPath
            ? "."
            : semanticPath.slice(route.semanticPath.length + 1),
        };
      }
    }
    return { backend: this.primary, path: semanticPath };
  }
}
