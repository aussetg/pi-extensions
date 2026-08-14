import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { PROPOSAL_PHYSICAL_LIMITS } from "./settlement-contract.js";

/**
 * This policy selects one publisher mechanism. There is no in-process publisher,
 * pathname fallback, reflink path, or second Q → F send.
 */
export const PROPOSAL_PROJECTION_POLICY = deepFreezeJson({
  format: "pi-workflow-proposal-projection-policy",
  formatVersion: 1,
  input: {
    source: "exact-immutable-P",
    curated: "writable-C-snapshot-of-exact-Q",
    selection: "exact-expanded-manifest",
    staleManifest: "reject",
  },
  publisher: {
    mechanism: "systemd-dedicated-uid-idmapped-views",
    uid: 2_000,
    gid: 2_000,
    supplementaryGroups: "primary-only",
    capabilities: "all-five-empty",
    noNewPrivileges: true,
    delegate: false,
    childCgroups: false,
    privatePids: true,
    privateNetwork: true,
    rootFilesystem: "empty-private-root-with-static-publisher",
    proposalView: "read-only-idmapped",
    curatedView: "read-write-idmapped",
    lookup: [
      "RESOLVE_BENEATH",
      "RESOLVE_NO_XDEV",
      "RESOLVE_NO_MAGICLINKS",
      "RESOLVE_NO_SYMLINKS",
    ],
    executableProtocol: "canonical-fd-plan-v1",
    runtimeFallback: false,
  },
  construction: {
    regularFiles: "fresh-inode-read-write-copy",
    reflinks: false,
    hardLinks: false,
    directories: "fresh-when-created",
    symlinks: "fresh-confined-target",
    specialObjects: false,
    copiedMetadata: ["mode-0777"],
    omittedMetadata: [
      "xattrs",
      "acls",
      "file-capabilities",
      "set-id",
      "inode-flags",
      "project-id",
      "extent-hints",
      "sparse-layout",
    ],
    ordering: [
      "remove-deepest-first",
      "directories-shallowest-first",
      "files-and-symlinks-path-order",
      "directory-modes-deepest-first",
      "verify-exact-results",
    ],
    synchronization: "selected-files-and-required-parent-directories-only",
    unselectedPaths: "not-opened-by-publisher",
  },
  admittedModes: {
    setIdAndSticky: false,
    regularFileRequiresOwnerRead: true,
    directoryRequiresOwnerReadAndSearch: true,
    symlinkMode: 0o777,
  },
  limits: {
    maximumEntries: PROPOSAL_PHYSICAL_LIMITS.file.maximumPublicationEntries,
    maximumPathBytes: PROPOSAL_PHYSICAL_LIMITS.path.maximumBytes,
    maximumComponentBytes:
      PROPOSAL_PHYSICAL_LIMITS.path.maximumComponentBytes,
    maximumFileBytes: PROPOSAL_PHYSICAL_LIMITS.file.maximumBytes,
    maximumAggregateBytes:
      PROPOSAL_PHYSICAL_LIMITS.file.maximumAggregateInspectedBytes,
    maximumSymlinkTargetBytes:
      PROPOSAL_PHYSICAL_LIMITS.file.maximumSymlinkTargetBytes,
    maximumPlanBytes: 16 * 1024 * 1024,
    maximumNativeReceiptBytes: 32 * 1024 * 1024,
    maximumDepth: 128,
    runtimeMilliseconds: 120_000,
  },
  finalInspection: {
    selectedStates: "native-Q-P-F-exact-path-comparison",
    requiredAncestorsAndDependencies: true,
    unselectedAbsence:
      "Q-snapshot-lineage-plus-manifest-confined-publisher-receipt",
    globalTopology: [
      "exact-read-only-F",
      "no-child-subvolumes",
      "root-semantics-preserved",
      "selected-state-supported",
    ],
    secondSend: false,
  },
  artifacts: {
    store: "existing-content-addressed-artifact-store",
    projectTreeAuthority: false,
    source: "exact-selected-regular-files-in-P",
  },
  failure: {
    partialCandidate: "retained-unresolved",
    finalOnFailure: false,
    unsupportedSelectedState: "reject-complete-projection",
    publisherAbsentBeforeReceipt: true,
  },
  productionAdmission: false,
} as unknown as JsonValue) as unknown as {
  readonly format: "pi-workflow-proposal-projection-policy";
  readonly formatVersion: 1;
  readonly limits: {
    readonly maximumEntries: number;
    readonly maximumPathBytes: number;
    readonly maximumComponentBytes: number;
    readonly maximumFileBytes: number;
    readonly maximumAggregateBytes: number;
    readonly maximumSymlinkTargetBytes: number;
    readonly maximumPlanBytes: number;
    readonly maximumNativeReceiptBytes: number;
    readonly maximumDepth: number;
    readonly runtimeMilliseconds: number;
  };
  readonly productionAdmission: false;
};

export const PROPOSAL_PROJECTION_POLICY_HASH = stableHash(
  PROPOSAL_PROJECTION_POLICY,
);
