import { deepFreezeJson } from "../definition/canonical-json.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { PROPOSAL_PHYSICAL_LIMITS } from "./settlement-contract.js";

/**
 * Selected inventory mechanism policy.
 *
 * The collector decision has one production branch: a direct transient
 * system service under the dedicated UID/GID. There is no bootstrap fallback
 * or runtime selector.
 */
export const PROPOSAL_INVENTORY_POLICY = deepFreezeJson({
  format: "pi-workflow-proposal-inventory-policy",
  formatVersion: 1,
  source: "exact-immutable-Q-to-P",
  collector: {
    mechanism: "direct-systemd-dedicated-uid",
    uid: 2_000,
    gid: 2_000,
    supplementaryGroups: "primary-only",
    capabilities: "all-five-empty",
    noNewPrivileges: true,
    delegate: false,
    childCgroups: false,
    tasksMax: 4,
    privatePids: true,
    privateNetwork: true,
    descriptors: [
      "nonblocking-pipe-read",
      "empty-durable-output",
      "private-seqpacket-control",
    ],
  },
  privilegedBoundary: {
    runner: "reviewed-one-shot-root",
    broker: "reviewed-fd-only-btrfs-send",
    collectorReleasedBeforeBroker: true,
    brokerOutput: "one-exact-nonblocking-pipe",
    sourceSideStall: "settlement-waits",
  },
  send: {
    protocolVersion: 1,
    flags: 9,
    noFileData: true,
    cloneSources: 0,
    pipeCapacityBytes: 1024 * 1024,
    maximumBytes: PROPOSAL_PHYSICAL_LIMITS.stream.maximumBytes,
    deadlineMilliseconds: 120_000,
  },
  parser: {
    mechanism: "reviewed-systemd-setpriv-bootstrap",
    manager: "system",
    uid: 1_000,
    gid: 1_000,
    supplementaryGroups: "empty",
    capabilities: "all-five-empty-before-parser",
    noNewPrivileges: true,
    temporaryBootstrapCapabilities: [
      "CAP_SETGID",
      "CAP_SETPCAP",
      "CAP_SETUID",
    ],
    protocolVersion: 1,
    tasksMax: 16,
    restrictSuidSgid: false,
    restrictSuidSgidReason:
      "systemd blocks descriptor-safe openat2 when enabled",
    rejectUnknownCommands: true,
    rejectWrite: true,
    rejectMalformed: true,
    rejectTrailingBytes: true,
    maximumCommandBytes:
      PROPOSAL_PHYSICAL_LIMITS.stream.maximumCommandBytes,
    maximumCommands: PROPOSAL_PHYSICAL_LIMITS.stream.maximumCommands,
    maximumAttributes: PROPOSAL_PHYSICAL_LIMITS.stream.maximumAttributes,
    maximumAttributesPerCommand:
      PROPOSAL_PHYSICAL_LIMITS.stream.maximumAttributesPerCommand,
    maximumAggregateAttributeBytes:
      PROPOSAL_PHYSICAL_LIMITS.stream.maximumAggregateAttributeBytes,
    maximumRetainedEvidenceBytes:
      PROPOSAL_PHYSICAL_LIMITS.stream.maximumRetainedEvidenceBytes,
  },
  paths: {
    strictUtf8: true,
    canonicalRelativePosix: true,
    dotGit: "observed-and-protected",
    workflowInternal: "reject-completeness",
    maximumCuratedPaths:
      PROPOSAL_PHYSICAL_LIMITS.path.maximumCuratedPaths,
    maximumInventoryEntries:
      PROPOSAL_PHYSICAL_LIMITS.path.maximumInventoryEntries,
    maximumPathBytes: PROPOSAL_PHYSICAL_LIMITS.path.maximumBytes,
    maximumComponentBytes:
      PROPOSAL_PHYSICAL_LIMITS.path.maximumComponentBytes,
    maximumAggregateBytes:
      PROPOSAL_PHYSICAL_LIMITS.path.maximumAggregateBytes,
  },
  comparison: {
    reader: "native-exact-immutable-state",
    timestamps: "ignored",
    extentLayout: "ignored-except-sparse-state",
    rootSemanticChange: "reject-completeness",
    maximumFileBytes: PROPOSAL_PHYSICAL_LIMITS.file.maximumBytes,
    maximumAggregateFileBytes:
      PROPOSAL_PHYSICAL_LIMITS.file.maximumAggregateInspectedBytes,
    maximumAggregateXattrBytes: 16 * 1024 * 1024,
    temporaryNames: "no-pattern-special-case",
  },
  protection: {
    dotGit: "private-git-state",
    unsupportedTypes: true,
    hardLinks: true,
    unsupportedModes: true,
    xattrs: true,
    acl: true,
    fileCapability: true,
    unsupportedInodeProperties: true,
    unsafeSymlinks: true,
  },
  completion: {
    partialInventory: "never-materialized-as-O",
    requiredReceipts: [
      "runner",
      "broker",
      "collector",
      "parser",
      "comparison",
      "process-absence",
    ],
    processRolesAbsentBeforeSettlement: [
      "send-broker",
      "collector",
      "parser",
      "launcher",
      "temporary-privilege",
    ],
  },
  productionAdmission: false,
} as unknown as JsonValue) as unknown as {
  readonly format: "pi-workflow-proposal-inventory-policy";
  readonly formatVersion: 1;
  readonly send: {
    readonly protocolVersion: 1;
    readonly flags: 9;
    readonly noFileData: true;
    readonly cloneSources: 0;
    readonly pipeCapacityBytes: number;
    readonly maximumBytes: number;
    readonly deadlineMilliseconds: number;
  };
  readonly paths: {
    readonly maximumCuratedPaths: number;
    readonly maximumInventoryEntries: number;
    readonly maximumPathBytes: number;
    readonly maximumComponentBytes: number;
    readonly maximumAggregateBytes: number;
  };
  readonly comparison: {
    readonly maximumFileBytes: number;
    readonly maximumAggregateFileBytes: number;
    readonly maximumAggregateXattrBytes: number;
  };
  readonly productionAdmission: false;
};

export const PROPOSAL_INVENTORY_POLICY_HASH = stableHash(
  PROPOSAL_INVENTORY_POLICY,
);
