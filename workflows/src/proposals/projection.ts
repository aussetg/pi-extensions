import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WorkflowArtifactRecord } from "../persistence/run-database-types.js";
import type { WorkflowArtifactStore } from "../artifacts/store.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  BtrfsNativeHelper,
  btrfsPhysicalAuthority,
  type BtrfsImmutablePathIdentity,
  type BtrfsImmutablePathState,
} from "../workspaces/btrfs-native.js";
import {
  proposalPhysicalAuthority,
  type WorkflowProposalBtrfsObject,
  type WorkflowProposalBtrfsSourceObject,
} from "../workspaces/btrfs-object-store.js";
import {
  PROPOSAL_HANDOFF_POLICY_HASH,
  assertProposalPath,
  createProposalFinalInspection,
  createProposalPublicationManifest,
  createProposalPublicationReceipt,
  isGitAuthorityProposalPath,
  isWorkflowInternalProposalPath,
  normalizeProposalObservedInventory,
  normalizeProposalPhysicalObjectBinding,
  normalizeProposalProtectedSet,
  normalizeProposalPublicationManifest,
  normalizeProposalSelectionRevision,
  type ProposalFinalInspection,
  type ProposalObservedChange,
  type ProposalObservedInventory,
  type ProposalPathState,
  type ProposalPhysicalObjectBinding,
  type ProposalPhysicalObjectReceipt,
  type ProposalProtectedSet,
  type ProposalPublicationEntryReceipt,
  type ProposalPublicationManifest,
  type ProposalPublicationReceipt,
  type ProposalSelectionRevision,
} from "./handoff-contract.js";
import { proposalPathStateFromBtrfs } from "./inventory.js";
import {
  PROPOSAL_PROJECTION_POLICY_HASH,
  PROPOSAL_PROJECTION_POLICY,
} from "./projection-policy.js";

const HASH = /^sha256:[a-f0-9]{64}$/u;
const CHANGE_ID = /^change_[a-f0-9]{32}$/u;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/u;

type SupportedPathState = Exclude<ProposalPathState, { kind: "unsupported" }>;

export interface ProposalProjectionPlanEntry {
  path: string;
  changeId: string;
  operation: ProposalObservedChange["operation"];
  before: SupportedPathState;
  after: SupportedPathState;
  entryHash: string;
}

export interface ProposalProjectionPlan {
  format: "pi-workflow-projection-plan";
  formatVersion: 1;
  transitionId: string;
  selectionId: string;
  selectionRevision: number;
  sourceObjectId: string;
  proposalObjectId: string;
  candidateBindingHash: string;
  finalBindingHash: string;
  manifestHash: string;
  handoffPolicyHash: string;
  projectionPolicyHash: string;
  entries: ProposalProjectionPlanEntry[];
  aggregateBytes: number;
  createdAt: string;
  planHash: string;
  wireSha256: string;
}

export interface ProposalNativePublicationEntry {
  pathBase64: string;
  changeId: string;
  beforeStateHash: string;
  sourceStateHash: string;
  resultStateHash: string;
  bytesCopied: number;
  mode: number | null;
  sourceInode: string | null;
  resultInode: string | null;
  sourceContentHash: string | null;
  resultContentHash: string | null;
}

export interface ProposalNativePublicationReceipt {
  format: "pi-workflow-native-publication";
  formatVersion: 1;
  transitionId: string;
  selectionId: string;
  publicationAttemptId: string;
  manifestHash: string;
  projectionPolicyHash: string;
  planSha256: string;
  proposalObjectId: string;
  candidateObjectId: string;
  proposalSubvolumeId: string;
  candidateSubvolumeId: string;
  publisherNamespacePid: string;
  entries: ProposalNativePublicationEntry[];
  aggregateBytesCopied: number;
  synchronized: true;
  complete: true;
  productionAdmission: false;
}

export interface ProposalPublisherBoundaryEvidence {
  format: "pi-workflow-publisher-boundary-evidence";
  formatVersion: 1;
  transitionId: string;
  selectionId: string;
  publicationAttemptId: string;
  unit: string;
  publisherHostPid: string;
  publisherExecutableHash: string;
  runnerExecutableHash: string;
  idmapExecutableHash: string;
  candidateAuthorityHash: string;
  planHash: string;
  planSha256: string;
  nativeReceiptHash: string;
  credentialsHash: string;
  mountEvidenceHash: string;
  projectionPolicyHash: string;
  publisherAbsent: true;
  unitCollected: true;
  viewsDetached: true;
  writesConfinedToManifest: true;
  checkedAt: string;
  productionAdmission: false;
  evidenceHash: string;
}

export interface ProposalPublisherExecution {
  nativeReceipt: ProposalNativePublicationReceipt;
  boundaryEvidence: ProposalPublisherBoundaryEvidence;
}

export interface ProposalPublisher {
  publish(input: {
    plan: ProposalProjectionPlan;
    planBytes: Buffer;
    publicationAttemptId: string;
    proposal: {
      binding: ProposalPhysicalObjectBinding;
      receipt: ProposalPhysicalObjectReceipt;
      path: string;
    };
    candidate: WorkflowProposalBtrfsObject;
    auxiliaryRoots?: Array<{
      semanticPath: string;
      projectRelative: string;
      proposal: WorkflowProposalBtrfsObject;
      candidate: WorkflowProposalBtrfsObject;
    }>;
    projectRelative?: string;
    evidenceDirectory: string;
    completedAt: string;
    signal?: AbortSignal;
  }): Promise<ProposalPublisherExecution>;
}

export interface ProposalPublishedArtifactEntry {
  artifactSelectionId: string;
  selectionHash: string;
  name: string;
  path: string;
  changeId: string;
  mediaType: WorkflowArtifactRecord["mediaType"];
  digest: string;
  bytes: number;
  recordHash: string;
}

export interface ProposalPublishedArtifacts {
  format: "pi-workflow-proposal-published-artifacts";
  formatVersion: 1;
  transitionId: string;
  selectionId: string;
  proposalObjectId: string;
  entries: ProposalPublishedArtifactEntry[];
  publishedAt: string;
  publicationHash: string;
}

export interface ProposalFinalInspectionEvidence {
  format: "pi-workflow-projection-final-evidence";
  formatVersion: 1;
  transitionId: string;
  selectionId: string;
  manifestHash: string;
  publicationReceiptHash: string;
  sourceObjectId: string;
  proposalObjectId: string;
  candidateObjectId: string;
  finalObjectId: string;
  selected: Array<{
    path: string;
    changeId: string;
    beforeStateHash: string;
    proposalStateHash: string;
    finalStateHash: string;
    dependencyPaths: string[];
    sourceIdentityHash: string | null;
    finalIdentityHash: string | null;
  }>;
  requiredPaths: Array<{
    path: string;
    expectedStateHash: string;
    finalStateHash: string;
  }>;
  selectedStatesMatch: boolean;
  unselectedProposalStateAbsent: boolean;
  globalTopologySupported: boolean;
  childSubvolumeCount: number;
  sourceRootHash: string;
  finalRootHash: string;
  projectionPolicyHash: string;
  productionAdmission: false;
  inspectedAt: string;
  evidenceHash: string;
}

export interface ProposalProjectionInspection {
  inspection: ProposalFinalInspection;
  evidence: ProposalFinalInspectionEvidence;
}

export interface ProposalProjectionObjectView {
  objectId: string;
  path: string;
  projectRelative?: string;
  receipt: {
    authority: ProposalPhysicalObjectReceipt["authority"];
    receiptHash: string;
    authorityHash: string;
    readOnly: boolean;
  };
}

export interface ProposalProjectionInspector {
  readonly executableHash: string;
  inspectPath(
    object: ProposalProjectionObjectView,
    semanticPath: string,
    signal?: AbortSignal,
  ): Promise<ProposalPathState>;
  inspectIdentity(
    object: ProposalProjectionObjectView,
    semanticPath: string,
    signal?: AbortSignal,
  ): Promise<BtrfsImmutablePathIdentity>;
  inspectRoot(
    object: ProposalProjectionObjectView,
    signal?: AbortSignal,
  ): Promise<BtrfsImmutablePathState>;
  childSubvolumeCount(
    object: ProposalProjectionObjectView,
    signal?: AbortSignal,
  ): Promise<number>;
}

/**
 * Expands curated prefix decisions into the one exact native publisher plan.
 * Curation already stores expanded change IDs; this function independently
 * checks coverage, structural closure, selected-state support, and all
 * handoff bindings.
 */
export function createProposalProjectionPlan(input: {
  selection: ProposalSelectionRevision;
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
  candidateObject: ProposalPhysicalObjectBinding;
  finalObject: ProposalPhysicalObjectBinding;
  sourceObjectId: string;
  createdAt: string;
}): {
  manifest: ProposalPublicationManifest;
  plan: ProposalProjectionPlan;
  planBytes: Buffer;
} {
  const inventory = normalizeProposalObservedInventory(input.inventory);
  const protectedSet = normalizeProposalProtectedSet(
    input.protectedSet,
    inventory,
  );
  const selection = normalizeProposalSelectionRevision(input.selection, {
    inventory,
    protectedSet,
  });
  const candidate = normalizeProposalPhysicalObjectBinding(
    input.candidateObject,
  );
  const final = normalizeProposalPhysicalObjectBinding(input.finalObject);
  const manifest = createProposalPublicationManifest({
    selection,
    inventory,
    candidateObject: candidate,
    finalObject: final,
    sourceObjectId: input.sourceObjectId,
    createdAt: input.createdAt,
  });
  const protectedIds = new Set(
    protectedSet.entries.map(entry => entry.changeId),
  );
  const changes = new Map(
    inventory.entries.map(entry => [entry.changeId, entry]),
  );
  const selectedIds = new Set(manifest.entries.map(entry => entry.changeId));
  const entries = manifest.entries.map(manifestEntry => {
    const change = changes.get(manifestEntry.changeId);
    if (!change || protectedIds.has(change.changeId)) {
      throw new ProposalProjectionError(
        "Projection manifest selects unknown or protected state",
      );
    }
    const before = supportedState(change.before, change.path, "before");
    const after = supportedState(change.after, change.path, "after");
    assertAdmittedState(before, change.path, "accepted source");
    assertAdmittedState(after, change.path, "proposal source");
    const core = {
      path: change.path,
      changeId: change.changeId,
      operation: change.operation,
      before,
      after,
    };
    return {
      ...core,
      entryHash: stableHash({
        format: "pi-workflow-projection-plan-entry",
        value: core,
      }),
    };
  });
  validateStructuralClosure(inventory.entries, entries, selectedIds);
  const aggregateBytes = entries.reduce(
    (total, entry) =>
      total + (
        entry.after.kind === "file"
          ? entry.after.bytes
          : entry.after.kind === "symlink"
            ? entry.after.targetBytes
            : 0
      ),
    0,
  );
  if (
    entries.length > PROPOSAL_PROJECTION_POLICY.limits.maximumEntries
    || aggregateBytes
      > PROPOSAL_PROJECTION_POLICY.limits.maximumAggregateBytes
  ) {
    throw new ProposalProjectionError(
      "Projection manifest exceeds its selected-state bounds",
    );
  }
  const planBody = {
    format: "pi-workflow-projection-plan" as const,
    formatVersion: 1 as const,
    transitionId: selection.transitionId,
    selectionId: selection.selectionId,
    selectionRevision: selection.revision,
    sourceObjectId: manifest.sourceObjectId,
    proposalObjectId: manifest.proposalObjectId,
    candidateBindingHash: manifest.candidateBindingHash,
    finalBindingHash: manifest.finalBindingHash,
    manifestHash: manifest.manifestHash,
    handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
    entries,
    aggregateBytes,
    createdAt: exactTime(input.createdAt),
  };
  const provisional = {
    ...planBody,
    planHash: stableHash({
      format: "pi-workflow-projection-plan-hash",
      value: planBody,
    }),
    wireSha256: "sha256:".padEnd(71, "0"),
  };
  const planBytes = encodeProjectionPlanWire(provisional);
  const plan: ProposalProjectionPlan = {
    ...provisional,
    wireSha256: sha256(planBytes),
  };
  const finalBytes = encodeProjectionPlanWire(plan);
  if (!finalBytes.equals(planBytes)) {
    throw new ProposalProjectionError(
      "Projection wire unexpectedly depends on its digest",
    );
  }
  return { manifest, plan, planBytes: finalBytes };
}

/** Canonical, line-oriented, bounded fd protocol consumed by the C publisher. */
export function encodeProjectionPlanWire(
  plan: ProposalProjectionPlan,
): Buffer {
  const lines = [
    "pi-workflow-projection-plan-v1",
    plan.transitionId,
    plan.selectionId,
    plan.manifestHash,
    plan.projectionPolicyHash,
    String(plan.entries.length),
    String(plan.aggregateBytes),
    ...plan.entries.map(entry => [
      entry.changeId,
      operationCode(entry.operation),
      ...stateWire(entry.before),
      ...stateWire(entry.after),
      entry.before.stateHash,
      entry.after.stateHash,
      Buffer.from(entry.path, "utf8").toString("base64"),
    ].join("\t")),
  ];
  const result = Buffer.from(`${lines.join("\n")}\n`, "utf8");
  if (
    result.length < 1
    || result.length > PROPOSAL_PROJECTION_POLICY.limits.maximumPlanBytes
    || result.includes(0)
  ) {
    throw new ProposalProjectionError(
      "Projection native plan exceeds its wire bound",
    );
  }
  return result;
}

export function normalizeNativePublicationReceipt(
  input: unknown,
  binding: {
    plan: ProposalProjectionPlan;
    publicationAttemptId: string;
    candidate: {
      objectId: string;
      authority: { subvolumeId: string };
    };
  },
): ProposalNativePublicationReceipt {
  const value = exactRecord(input, "native publication receipt");
  exactKeys(value, [
    "aggregateBytesCopied",
    "candidateObjectId",
    "candidateSubvolumeId",
    "complete",
    "entries",
    "format",
    "formatVersion",
    "manifestHash",
    "planSha256",
    "productionAdmission",
    "projectionPolicyHash",
    "proposalObjectId",
    "proposalSubvolumeId",
    "publicationAttemptId",
    "publisherNamespacePid",
    "selectionId",
    "synchronized",
    "transitionId",
  ], "native publication receipt");
  const plan = binding.plan;
  if (
    value.format !== "pi-workflow-native-publication"
    || value.formatVersion !== 1
    || value.transitionId !== plan.transitionId
    || value.selectionId !== plan.selectionId
    || value.publicationAttemptId !== binding.publicationAttemptId
    || value.manifestHash !== plan.manifestHash
    || value.projectionPolicyHash !== PROPOSAL_PROJECTION_POLICY_HASH
    || value.planSha256 !== plan.wireSha256
    || value.proposalObjectId !== plan.proposalObjectId
    || value.candidateObjectId !== binding.candidate.objectId
    || value.candidateSubvolumeId
      !== binding.candidate.authority.subvolumeId
    || value.synchronized !== true
    || value.complete !== true
    || value.productionAdmission !== false
  ) {
    throw new ProposalProjectionError(
      "Native publication receipt changed exact authority",
    );
  }
  pattern(
    value.proposalSubvolumeId,
    DECIMAL,
    "native proposal subvolume id",
  );
  pattern(
    value.publisherNamespacePid,
    DECIMAL,
    "native publisher namespace PID",
  );
  nonnegative(
    value.aggregateBytesCopied,
    "native aggregate copied bytes",
  );
  if (!Array.isArray(value.entries)) {
    throw new ProposalProjectionError(
      "Native publication receipt entries are invalid",
    );
  }
  const entries = value.entries.map(normalizeNativeEntry);
  if (entries.length !== plan.entries.length) {
    throw new ProposalProjectionError(
      "Native publication receipt is incomplete",
    );
  }
  let aggregate = 0;
  for (let index = 0; index < entries.length; index++) {
    const actual = entries[index]!;
    const expected = plan.entries[index]!;
    const pathBytes = canonicalBase64(actual.pathBase64, "native path");
    if (
      pathBytes.toString("utf8") !== expected.path
      || !Buffer.from(expected.path, "utf8").equals(pathBytes)
      || actual.changeId !== expected.changeId
      || actual.beforeStateHash !== expected.before.stateHash
      || actual.sourceStateHash !== expected.after.stateHash
      || actual.resultStateHash !== expected.after.stateHash
      || actual.mode !== stateMode(expected.after)
      || actual.bytesCopied !== copiedBytes(expected.after)
      || actual.sourceContentHash !== stateDigest(expected.after)
      || actual.resultContentHash !== stateDigest(expected.after)
    ) {
      throw new ProposalProjectionError(
        `Native publication entry changed ${expected.path}`,
      );
    }
    if (
      (expected.after.kind === "file"
        || expected.after.kind === "symlink")
      && (
        actual.sourceInode === null
        || actual.resultInode === null
      )
    ) {
      throw new ProposalProjectionError(
        `Projection did not create a fresh inode for ${expected.path}`,
      );
    }
    aggregate += actual.bytesCopied;
  }
  if (aggregate !== value.aggregateBytesCopied) {
    throw new ProposalProjectionError(
      "Native publication aggregate differs from its entries",
    );
  }
  return structuredClone({
    ...value,
    entries,
  }) as unknown as ProposalNativePublicationReceipt;
}

export function publicationReceiptFromExecution(input: {
  publicationAttemptId: string;
  manifest: ProposalPublicationManifest;
  plan: ProposalProjectionPlan;
  candidate: WorkflowProposalBtrfsObject;
  execution: ProposalPublisherExecution;
  completedAt: string;
}): ProposalPublicationReceipt {
  const manifest = normalizeProposalPublicationManifest(input.manifest);
  const boundary = normalizePublisherBoundaryEvidence(
    input.execution.boundaryEvidence,
    {
      plan: input.plan,
      candidateAuthorityHash: input.candidate.authorityHash,
    },
  );
  const native = normalizeNativePublicationReceipt(
    input.execution.nativeReceipt,
    {
      plan: input.plan,
      publicationAttemptId: input.publicationAttemptId,
      candidate: input.candidate,
    },
  );
  const entries: Array<
    Omit<ProposalPublicationEntryReceipt, "entryReceiptHash">
  > = native.entries.map(entry => ({
    path: Buffer.from(entry.pathBase64, "base64").toString("utf8"),
    changeId: entry.changeId,
    beforeStateHash: entry.beforeStateHash,
    sourceStateHash: entry.sourceStateHash,
    resultStateHash: entry.resultStateHash,
    bytesCopied: entry.bytesCopied,
    mode: entry.mode,
  }));
  return createProposalPublicationReceipt({
    publicationAttemptId: input.publicationAttemptId,
    manifest,
    publisherExecutableHash:
      boundary.publisherExecutableHash,
    candidateAuthorityHash:
      boundary.candidateAuthorityHash,
    entries,
    processEvidenceHash:
      boundary.evidenceHash,
    completedAt: input.completedAt,
  });
}

export function normalizePublisherBoundaryEvidence(
  input: unknown,
  binding?: {
    plan: ProposalProjectionPlan;
    candidateAuthorityHash: string;
  },
): ProposalPublisherBoundaryEvidence {
  const value = exactRecord(input, "publisher boundary evidence");
  exactKeys(value, [
    "candidateAuthorityHash",
    "checkedAt",
    "credentialsHash",
    "evidenceHash",
    "format",
    "formatVersion",
    "idmapExecutableHash",
    "mountEvidenceHash",
    "nativeReceiptHash",
    "planHash",
    "planSha256",
    "productionAdmission",
    "projectionPolicyHash",
    "publicationAttemptId",
    "publisherAbsent",
    "publisherExecutableHash",
    "publisherHostPid",
    "runnerExecutableHash",
    "selectionId",
    "transitionId",
    "unit",
    "unitCollected",
    "viewsDetached",
    "writesConfinedToManifest",
  ], "publisher boundary evidence");
  if (
    value.format !== "pi-workflow-publisher-boundary-evidence"
    || value.formatVersion !== 1
    || value.publisherAbsent !== true
    || value.unitCollected !== true
    || value.viewsDetached !== true
    || value.writesConfinedToManifest !== true
    || value.productionAdmission !== false
    || value.projectionPolicyHash !== PROPOSAL_PROJECTION_POLICY_HASH
  ) {
    throw new ProposalProjectionError(
      "Publisher boundary is not a complete projection success",
    );
  }
  pattern(
    value.transitionId,
    /^transition_[a-f0-9]{32}$/u,
    "publisher transition id",
  );
  pattern(
    value.selectionId,
    /^selection_[a-f0-9]{32}$/u,
    "publisher selection id",
  );
  pattern(
    value.publicationAttemptId,
    /^publication_[a-f0-9]{32}$/u,
    "publisher attempt id",
  );
  pattern(
    value.publisherHostPid,
    DECIMAL,
    "publisher host PID",
  );
  if (
    typeof value.unit !== "string"
    || !/^pi-workflow-publisher-[a-f0-9]{32}-[a-f0-9]{8}\.service$/u
      .test(value.unit)
  ) {
    throw new ProposalProjectionError("Publisher unit is invalid");
  }
  for (const field of [
    "publisherExecutableHash",
    "runnerExecutableHash",
    "idmapExecutableHash",
    "candidateAuthorityHash",
    "planHash",
    "planSha256",
    "nativeReceiptHash",
    "credentialsHash",
    "mountEvidenceHash",
    "projectionPolicyHash",
    "evidenceHash",
  ] as const) {
    pattern(value[field], HASH, `publisher boundary ${field}`);
  }
  exactTime(String(value.checkedAt));
  const { evidenceHash: _evidenceHash, ...body } = value;
  const expectedHash = stableHash({
    format: "pi-workflow-publisher-boundary-evidence-hash",
    value: body,
  });
  if (value.evidenceHash !== expectedHash) {
    throw new ProposalProjectionError(
      "Publisher boundary evidence hash changed",
    );
  }
  if (binding && (
    value.transitionId !== binding.plan.transitionId
    || value.selectionId !== binding.plan.selectionId
    || value.planHash !== binding.plan.planHash
    || value.planSha256 !== binding.plan.wireSha256
    || value.candidateAuthorityHash !== binding.candidateAuthorityHash
    || value.unit !== projectionUnitName(binding.plan)
  )) {
    throw new ProposalProjectionError(
      "Publisher boundary changed plan or proposal authority",
    );
  }
  return structuredClone(
    value,
  ) as unknown as ProposalPublisherBoundaryEvidence;
}

function projectionUnitName(plan: ProposalProjectionPlan): string {
  return `pi-workflow-publisher-${
    plan.transitionId.slice("transition_".length)
  }-${plan.selectionId.slice(
    "selection_".length,
    "selection_".length + 8,
  )}.service`;
}

/**
 * Publishes A outside C/F. Each selected regular file becomes an immutable
 * CAS body; a prefix decision becomes one logical bundle with exact leaves.
 */
export async function publishProposalArtifacts(input: {
  store: WorkflowArtifactStore;
  selection: ProposalSelectionRevision;
  inventory: ProposalObservedInventory;
  proposalRoot: string;
  publishedAt: string;
  signal?: AbortSignal;
}): Promise<ProposalPublishedArtifacts> {
  const inventory = normalizeProposalObservedInventory(input.inventory);
  const selection = normalizeProposalSelectionRevision(input.selection);
  const changes = new Map(
    inventory.entries.map(entry => [entry.changeId, entry]),
  );
  const entries: ProposalPublishedArtifactEntry[] = [];
  for (const selected of selection.artifactSelections) {
    for (const changeId of selected.changeIds) {
      input.signal?.throwIfAborted();
      const change = changes.get(changeId);
      if (!change || change.after.kind !== "file") {
        throw new ProposalProjectionError(
          "Selected artifact is not an exact proposed regular file",
        );
      }
      const source = await exactObjectPath(input.proposalRoot, change.path);
      const stored = await input.store.putFile({
        kind: "proposal-published-artifact",
        filePath: source,
        mediaType: selected.mediaType,
        maximumBytes: Math.max(1, change.after.bytes),
        createdAt: input.publishedAt,
        metadata: {
          transitionId: selection.transitionId,
          selectionId: selection.selectionId,
          artifactSelectionId: selected.artifactSelectionId,
          selectionHash: selected.selectionHash,
          name: selected.name,
          path: change.path,
          changeId,
        },
      });
      if (
        stored.record.digest !== change.after.contentHash
        || stored.record.bytes !== change.after.bytes
        || stored.record.mediaType !== selected.mediaType
      ) {
        throw new ProposalProjectionError(
          `Published artifact ${change.path} changed immutable bytes`,
        );
      }
      entries.push({
        artifactSelectionId: selected.artifactSelectionId,
        selectionHash: selected.selectionHash,
        name: selected.name,
        path: change.path,
        changeId,
        mediaType: selected.mediaType,
        digest: stored.record.digest,
        bytes: stored.record.bytes,
        recordHash: stableHash(stored.record),
      });
    }
  }
  entries.sort((left, right) =>
    utf8Compare(left.artifactSelectionId, right.artifactSelectionId)
    || utf8Compare(left.path, right.path));
  const body = {
    format: "pi-workflow-proposal-published-artifacts" as const,
    formatVersion: 1 as const,
    transitionId: selection.transitionId,
    selectionId: selection.selectionId,
    proposalObjectId: selection.proposalObjectId,
    entries,
    publishedAt: exactTime(input.publishedAt),
  };
  return {
    ...body,
    publicationHash: stableHash({
      format: "pi-workflow-proposal-published-artifacts-hash",
      value: body,
    }),
  };
}

export class BtrfsProposalProjectionInspector
implements ProposalProjectionInspector {
  readonly executableHash: string;

  constructor(readonly helper = new BtrfsNativeHelper()) {
    const bytes = fs.readFileSync(helper.helperPath);
    this.executableHash = sha256(bytes);
  }

  async inspectPath(
    object: ProposalProjectionObjectView,
    semanticPath: string,
    signal?: AbortSignal,
  ): Promise<ProposalPathState> {
    return proposalPathStateFromBtrfs(
      await this.helper.inspectImmutablePath({
        rootPath: object.path,
        expectedRoot: objectAuthority(object),
        semanticPath: prefixed(object.projectRelative ?? ".", semanticPath),
        ...(signal ? { signal } : {}),
      }),
    );
  }

  async inspectIdentity(
    object: ProposalProjectionObjectView,
    semanticPath: string,
    signal?: AbortSignal,
  ): Promise<BtrfsImmutablePathIdentity> {
    return await this.helper.inspectImmutablePathIdentity({
      rootPath: object.path,
      expectedRoot: objectAuthority(object),
      semanticPath: prefixed(object.projectRelative ?? ".", semanticPath),
      ...(signal ? { signal } : {}),
    });
  }

  async inspectRoot(
    object: ProposalProjectionObjectView,
    signal?: AbortSignal,
  ): Promise<BtrfsImmutablePathState> {
    return (object.projectRelative ?? ".") === "."
      ? await this.helper.inspectImmutableRoot({
          rootPath: object.path,
          expectedRoot: objectAuthority(object),
          ...(signal ? { signal } : {}),
        })
      : await this.helper.inspectImmutablePath({
          rootPath: object.path,
          expectedRoot: objectAuthority(object),
          semanticPath: object.projectRelative!,
          ...(signal ? { signal } : {}),
        });
  }

  async inspectRootIdentity(
    object: ProposalProjectionObjectView,
    signal?: AbortSignal,
  ): Promise<BtrfsImmutablePathIdentity> {
    return (object.projectRelative ?? ".") === "."
      ? await this.helper.inspectImmutableRootIdentity({
          rootPath: object.path,
          expectedRoot: objectAuthority(object),
          ...(signal ? { signal } : {}),
        })
      : await this.helper.inspectImmutablePathIdentity({
          rootPath: object.path,
          expectedRoot: objectAuthority(object),
          semanticPath: object.projectRelative!,
          ...(signal ? { signal } : {}),
        });
  }

  async childSubvolumeCount(
    object: ProposalProjectionObjectView,
    signal?: AbortSignal,
  ): Promise<number> {
    return (await this.helper.children(object.path, signal)).visibleCount;
  }
}

/**
 * Inspects only selected paths plus required ancestors/dependencies. The
 * absence claim for all other O entries comes from exact Q→C lineage and the
 * native publisher's manifest-confined write receipt, not a second send or
 * an unselected-tree traversal.
 */
export async function inspectProposalProjection(input: {
  inspector: ProposalProjectionInspector;
  plan: ProposalProjectionPlan;
  inventory: ProposalObservedInventory;
  publicationReceipt: ProposalPublicationReceipt;
  boundaryEvidence: ProposalPublisherBoundaryEvidence;
  source: ProposalProjectionObjectView;
  proposal: ProposalProjectionObjectView;
  candidate: ProposalProjectionObjectView;
  final: ProposalProjectionObjectView;
  evidencePath: string;
  inspectedAt: string;
  signal?: AbortSignal;
}): Promise<ProposalProjectionInspection> {
  const inventory = normalizeProposalObservedInventory(input.inventory);
  const boundary = normalizePublisherBoundaryEvidence(
    input.boundaryEvidence,
    {
      plan: input.plan,
      candidateAuthorityHash: input.candidate.receipt.authorityHash,
    },
  );
  const manifest = input.plan.entries;
  const changeById = new Map(
    inventory.entries.map(entry => [entry.changeId, entry]),
  );
  const selected: ProposalFinalInspectionEvidence["selected"] = [];
  let selectedStatesMatch = true;
  for (const entry of manifest) {
    input.signal?.throwIfAborted();
    const change = changeById.get(entry.changeId);
    if (!change) {
      throw new ProposalProjectionError(
        "Final inspection lost a selected inventory entry",
      );
    }
    const [before, proposal, final, sourceIdentity, finalIdentity] =
      await Promise.all([
        input.inspector.inspectPath(
          input.source,
          entry.path,
          input.signal,
        ),
        input.inspector.inspectPath(
          input.proposal,
          entry.path,
          input.signal,
        ),
        input.inspector.inspectPath(
          input.final,
          entry.path,
          input.signal,
        ),
        entry.after.kind === "absent"
          ? Promise.resolve(null)
          : input.inspector.inspectIdentity(
              input.proposal,
              entry.path,
              input.signal,
            ),
        entry.after.kind === "absent"
          ? Promise.resolve(null)
          : input.inspector.inspectIdentity(
              input.final,
              entry.path,
              input.signal,
            ),
      ]);
    const matches = before.stateHash === entry.before.stateHash
      && proposal.stateHash === entry.after.stateHash
      && final.stateHash === entry.after.stateHash;
    selectedStatesMatch &&= matches;
    selected.push({
      path: entry.path,
      changeId: entry.changeId,
      beforeStateHash: before.stateHash,
      proposalStateHash: proposal.stateHash,
      finalStateHash: final.stateHash,
      dependencyPaths: change.dependencyPaths,
      sourceIdentityHash: sourceIdentity
        ? stableHash(sourceIdentity)
        : null,
      finalIdentityHash: finalIdentity ? stableHash(finalIdentity) : null,
    });
  }

  const selectedByPath = new Map(manifest.map(entry => [entry.path, entry]));
  const requiredPaths = requiredInspectionPaths(
    inventory.entries,
    manifest,
  );
  const required: ProposalFinalInspectionEvidence["requiredPaths"] = [];
  for (const semanticPath of requiredPaths) {
    const selectedEntry = selectedByPath.get(semanticPath);
    const inventoryEntry = inventory.entries.find(
      entry => entry.path === semanticPath,
    );
    const expected = selectedEntry?.after
      ?? inventoryEntry?.before
      ?? await input.inspector.inspectPath(
        input.source,
        semanticPath,
        input.signal,
      );
    const final = await input.inspector.inspectPath(
      input.final,
      semanticPath,
      input.signal,
    );
    if (expected.stateHash !== final.stateHash) {
      selectedStatesMatch = false;
    }
    required.push({
      path: semanticPath,
      expectedStateHash: expected.stateHash,
      finalStateHash: final.stateHash,
    });
  }

  const [sourceRoot, finalRoot, childSubvolumeCount] = await Promise.all([
    input.inspector.inspectRoot(input.source, input.signal),
    input.inspector.inspectRoot(input.final, input.signal),
    input.inspector.childSubvolumeCount(input.final, input.signal),
  ]);
  const sourceRootHash = rootSemanticHash(sourceRoot);
  const finalRootHash = rootSemanticHash(finalRoot);
  const globalTopologySupported = input.final.receipt.readOnly
    && !input.candidate.receipt.readOnly
    && childSubvolumeCount === 0
    && sourceRootHash === finalRootHash
    && exactSnapshotLineage(input.source, input.candidate, input.final);
  const unselectedProposalStateAbsent =
    boundary.writesConfinedToManifest
    && boundary.publisherAbsent
    && boundary.candidateAuthorityHash
      === input.publicationReceipt.candidateAuthorityHash
    && boundary.planHash === input.plan.planHash
    && exactSnapshotLineage(input.source, input.candidate, input.final);
  const evidenceBody = {
    format: "pi-workflow-projection-final-evidence" as const,
    formatVersion: 1 as const,
    transitionId: input.plan.transitionId,
    selectionId: input.plan.selectionId,
    manifestHash: input.plan.manifestHash,
    publicationReceiptHash: input.publicationReceipt.receiptHash,
    sourceObjectId: input.source.objectId,
    proposalObjectId: input.proposal.objectId,
    candidateObjectId: input.candidate.objectId,
    finalObjectId: input.final.objectId,
    selected,
    requiredPaths: required,
    selectedStatesMatch,
    unselectedProposalStateAbsent,
    globalTopologySupported,
    childSubvolumeCount,
    sourceRootHash,
    finalRootHash,
    projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
    productionAdmission: false as const,
    inspectedAt: exactTime(input.inspectedAt),
  };
  const evidence: ProposalFinalInspectionEvidence = {
    ...evidenceBody,
    evidenceHash: stableHash({
      format: "pi-workflow-projection-final-evidence-hash",
      value: evidenceBody,
    }),
  };
  await writeImmutableEvidence(input.evidencePath, evidence);
  const evidenceArtifactHash = sha256(
    Buffer.from(`${stableJson(evidence)}\n`, "utf8"),
  );
  const passes = selectedStatesMatch
    && unselectedProposalStateAbsent
    && globalTopologySupported;
  return {
    evidence,
    inspection: createProposalFinalInspection({
      transitionId: input.plan.transitionId,
      selectionId: input.plan.selectionId,
      finalObjectId: input.final.objectId,
      finalObjectReceiptHash: input.final.receipt.receiptHash,
      manifestHash: input.plan.manifestHash,
      publicationReceiptHash: input.publicationReceipt.receiptHash,
      policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
      inspectorExecutableHash: input.inspector.executableHash,
      outcome: passes ? "passed" : "failed",
      selectedStatesMatch,
      unselectedProposalStateAbsent,
      globalTopologySupported,
      evidenceArtifactHash,
      inspectedAt: input.inspectedAt,
    }),
  };
}

export function mintPublicationAttemptId(seed?: unknown): string {
  const hash = stableHash({
    format: "pi-workflow-publication-attempt-identity",
    seed: seed ?? {
      random: cryptoRandom(),
      at: new Date().toISOString(),
    },
  });
  return `publication_${hash.slice(7, 39)}`;
}

export class ProposalProjectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProposalProjectionError";
  }
}

function validateStructuralClosure(
  inventory: readonly ProposalObservedChange[],
  selected: readonly ProposalProjectionPlanEntry[],
  selectedIds: ReadonlySet<string>,
): void {
  const byPath = new Map(inventory.map(entry => [entry.path, entry]));
  for (const entry of selected) {
    const components = entry.path.split("/");
    if (components.length > PROPOSAL_PROJECTION_POLICY.limits.maximumDepth) {
      throw new ProposalProjectionError(
        `Selected path ${entry.path} exceeds projection depth`,
      );
    }
    for (let depth = 1; depth < components.length; depth++) {
      const ancestorPath = components.slice(0, depth).join("/");
      const ancestor = byPath.get(ancestorPath);
      if (!ancestor) continue;
      if (ancestor.after.kind !== "directory") {
        throw new ProposalProjectionError(
          `Selected path ${entry.path} has a non-directory proposal ancestor`,
        );
      }
      if (
        ancestor.before.kind === "absent"
        && !selectedIds.has(ancestor.changeId)
      ) {
        throw new ProposalProjectionError(
          `Selected path ${entry.path} omits required new ancestor ${ancestorPath}`,
        );
      }
    }
    if (
      entry.before.kind === "directory"
      && entry.after.kind !== "directory"
    ) {
      for (const descendant of inventory) {
        if (
          descendant.path.startsWith(`${entry.path}/`)
          && descendant.before.kind !== "absent"
          && (
            !selectedIds.has(descendant.changeId)
            || descendant.after.kind !== "absent"
          )
        ) {
          throw new ProposalProjectionError(
            `Directory replacement ${entry.path} does not select exact removal of ${descendant.path}`,
          );
        }
      }
    }
    if (entry.after.kind === "directory") {
      for (const child of inventory) {
        if (
          parentPath(child.path) === entry.path
          && !selectedIds.has(child.changeId)
          && (
            (child.before.kind === "directory")
              !== (child.after.kind === "directory")
          )
        ) {
          throw new ProposalProjectionError(
            `Selected directory ${entry.path} has an unselected link-count dependency`,
          );
        }
      }
    }
  }
}

function supportedState(
  state: ProposalPathState,
  semanticPath: string,
  side: string,
): SupportedPathState {
  if (state.kind === "unsupported") {
    throw new ProposalProjectionError(
      `Unsupported ${side} state selected at ${semanticPath}`,
    );
  }
  return state;
}

function assertAdmittedState(
  state: SupportedPathState,
  semanticPath: string,
  label: string,
): void {
  assertProposalPath(semanticPath);
  if (
    isGitAuthorityProposalPath(semanticPath)
    || isWorkflowInternalProposalPath(semanticPath)
  ) {
    throw new ProposalProjectionError(
      `${label} uses protected path ${semanticPath}`,
    );
  }
  if (state.kind === "absent") return;
  if ((state.mode & 0o7000) !== 0) {
    throw new ProposalProjectionError(
      `${label} has unsupported mode at ${semanticPath}`,
    );
  }
  if (
    state.kind === "directory"
    && (state.mode & 0o500) !== 0o500
  ) {
    throw new ProposalProjectionError(
      `${label} directory is not owner-readable/searchable at ${semanticPath}`,
    );
  }
  if (state.kind === "file") {
    if (
      (state.mode & 0o400) === 0
      || state.linkCount !== 1
      || state.sparse
      || state.bytes
        > PROPOSAL_PROJECTION_POLICY.limits.maximumFileBytes
    ) {
      throw new ProposalProjectionError(
        `${label} file is not promotable at ${semanticPath}`,
      );
    }
  }
  if (
    state.kind === "symlink"
    && (
      state.mode !== 0o777
      || state.linkCount !== 1
      || state.targetBytes < 1
      || state.targetBytes
        > PROPOSAL_PROJECTION_POLICY.limits.maximumSymlinkTargetBytes
    )
  ) {
    throw new ProposalProjectionError(
      `${label} symlink is not promotable at ${semanticPath}`,
    );
  }
}

function stateWire(state: SupportedPathState): string[] {
  if (state.kind === "absent") return ["a", "-", "-", "-"];
  if (state.kind === "directory") {
    return ["d", String(state.mode), "0", "-"];
  }
  if (state.kind === "file") {
    return [
      "f",
      String(state.mode),
      String(state.bytes),
      state.contentHash,
    ];
  }
  return [
    "l",
    String(state.mode),
    String(state.targetBytes),
    state.targetHash,
  ];
}

function operationCode(
  operation: ProposalObservedChange["operation"],
): "c" | "d" | "r" {
  return operation === "create" ? "c" : operation === "delete" ? "d" : "r";
}

function normalizeNativeEntry(input: unknown): ProposalNativePublicationEntry {
  const value = exactRecord(input, "native publication entry");
  exactKeys(value, [
    "beforeStateHash",
    "bytesCopied",
    "changeId",
    "mode",
    "pathBase64",
    "resultContentHash",
    "resultInode",
    "resultStateHash",
    "sourceContentHash",
    "sourceInode",
    "sourceStateHash",
  ], "native publication entry");
  canonicalBase64(value.pathBase64, "native publication path");
  pattern(value.changeId, CHANGE_ID, "native publication change id");
  for (const field of [
    "beforeStateHash",
    "sourceStateHash",
    "resultStateHash",
  ] as const) {
    pattern(value[field], HASH, `native publication ${field}`);
  }
  nonnegative(value.bytesCopied, "native publication copied bytes");
  if (value.mode !== null) {
    nonnegative(value.mode, "native publication mode");
    if ((value.mode as number) > 0o777) {
      throw new ProposalProjectionError("Native publication mode is invalid");
    }
  }
  for (const field of ["sourceInode", "resultInode"] as const) {
    if (value[field] !== null) {
      pattern(value[field], DECIMAL, `native publication ${field}`);
    }
  }
  for (const field of [
    "sourceContentHash",
    "resultContentHash",
  ] as const) {
    if (value[field] !== null) {
      pattern(value[field], HASH, `native publication ${field}`);
    }
  }
  return structuredClone(value) as unknown as ProposalNativePublicationEntry;
}

function copiedBytes(state: SupportedPathState): number {
  return state.kind === "file"
    ? state.bytes
    : state.kind === "symlink"
      ? state.targetBytes
      : 0;
}

function stateMode(state: SupportedPathState): number | null {
  return state.kind === "absent" ? null : state.mode;
}

function stateDigest(state: SupportedPathState): string | null {
  return state.kind === "file"
    ? state.contentHash
    : state.kind === "symlink"
      ? state.targetHash
      : null;
}

function requiredInspectionPaths(
  inventory: readonly ProposalObservedChange[],
  selected: readonly ProposalProjectionPlanEntry[],
): string[] {
  const result = new Set<string>();
  for (const entry of selected) {
    const components = entry.path.split("/");
    for (let depth = 1; depth < components.length; depth++) {
      result.add(components.slice(0, depth).join("/"));
    }
    const change = inventory.find(
      candidate => candidate.changeId === entry.changeId,
    );
    for (const dependency of change?.dependencyPaths ?? []) {
      result.add(dependency);
    }
  }
  for (const entry of selected) result.delete(entry.path);
  return [...result].sort(utf8Compare);
}

function rootSemanticHash(state: BtrfsImmutablePathState): string {
  if (state.kind !== "directory") {
    throw new ProposalProjectionError(
      "Projection object root is not a directory",
    );
  }
  const {
    linkCount: _linkCount,
    ...semantic
  } = state;
  return stableHash(semantic);
}

function objectAuthority(
  object: ProposalProjectionObjectView,
): ReturnType<typeof btrfsPhysicalAuthority> {
  const authority = object.receipt.authority;
  return {
    format: "pi-workflow-btrfs-physical-authority",
    filesystemUuid: authority.filesystemUuid,
    metadataUuid: authority.metadataUuid,
    subvolumeUuid: authority.subvolumeUuid,
    parentUuid: authority.parentUuid,
    receivedUuid: authority.receivedUuid,
    readOnly: object.receipt.readOnly,
  };
}

function exactSnapshotLineage(
  source: ProposalProjectionObjectView,
  candidate: ProposalProjectionObjectView,
  final: ProposalProjectionObjectView,
): boolean {
  const q = source.receipt.authority;
  const c = candidate.receipt.authority;
  const f = final.receipt.authority;
  return q.filesystemUuid === c.filesystemUuid
    && q.filesystemUuid === f.filesystemUuid
    && q.metadataUuid === c.metadataUuid
    && q.metadataUuid === f.metadataUuid
    && c.parentUuid === q.subvolumeUuid
    && f.parentUuid === c.subvolumeUuid
    && c.receivedUuid === "00000000-0000-0000-0000-000000000000"
    && f.receivedUuid === "00000000-0000-0000-0000-000000000000";
}

export function projectionObjectView(
  object: WorkflowProposalBtrfsObject,
  projectRelative = ".",
): ProposalProjectionObjectView {
  return {
    objectId: object.objectId,
    path: object.path,
    projectRelative,
    receipt: {
      authority: proposalPhysicalAuthority(object.inspection),
      receiptHash: object.receiptHash,
      authorityHash: object.authorityHash,
      readOnly: object.readOnly,
    },
  };
}

export function projectionSourceView(
  source: WorkflowProposalBtrfsSourceObject & { path: string },
  projectRelative = ".",
): ProposalProjectionObjectView {
  return {
    objectId: source.objectId,
    path: source.path,
    projectRelative,
    receipt: {
      authority: source.authority,
      receiptHash: source.receiptHash,
      authorityHash: source.authorityHash,
      readOnly: source.readOnly,
    },
  };
}

function prefixed(projectRelative: string, semanticPath: string): string {
  return projectRelative === "."
    ? semanticPath
    : path.posix.join(projectRelative, semanticPath);
}

async function exactObjectPath(
  rootInput: string,
  semanticPath: string,
): Promise<string> {
  assertProposalPath(semanticPath);
  const root = path.resolve(rootInput);
  const [status, real] = await Promise.all([
    fs.promises.lstat(root),
    fs.promises.realpath(root),
  ]);
  if (!status.isDirectory() || status.isSymbolicLink() || real !== root) {
    throw new ProposalProjectionError("Artifact proposal root is unsafe");
  }
  const components = semanticPath.split("/");
  let current = root;
  for (let index = 0; index < components.length - 1; index++) {
    current = path.join(current, components[index]!);
    const ancestor = await fs.promises.lstat(current);
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink()) {
      throw new ProposalProjectionError(
        "Artifact path traverses a symlink or non-directory",
      );
    }
  }
  return path.join(root, ...components);
}

async function writeImmutableEvidence(
  target: string,
  value: unknown,
): Promise<void> {
  const parent = path.dirname(path.resolve(target));
  const parentStatus = await fs.promises.lstat(parent);
  if (
    !parentStatus.isDirectory()
    || parentStatus.isSymbolicLink()
    || await fs.promises.realpath(parent) !== parent
  ) {
    throw new ProposalProjectionError(
      "Projection evidence parent is unsafe",
    );
  }
  const handle = await fs.promises.open(
    target,
    fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(`${stableJson(value)}\n`, "utf8");
    await handle.sync();
    await handle.chmod(0o400);
  } finally {
    await handle.close();
  }
  const directory = await fs.promises.open(parent, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function parentPath(value: string): string {
  const at = value.lastIndexOf("/");
  return at < 0 ? "" : value.slice(0, at);
}

function exactTime(value: string): string {
  if (
    !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new ProposalProjectionError("Projection time is invalid");
  }
  return value;
}

function canonicalBase64(value: unknown, label: string): Buffer {
  if (typeof value !== "string" || value.length % 4 !== 0) {
    throw new ProposalProjectionError(`${label} is invalid base64`);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new ProposalProjectionError(`${label} is not canonical base64`);
  }
  return bytes;
}

function exactRecord(
  input: unknown,
  label: string,
): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ProposalProjectionError(`${label} is not an object`);
  }
  return input as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
  label: string,
): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (
    actual.length !== wanted.length
    || actual.some((key, index) => key !== wanted[index])
  ) {
    throw new ProposalProjectionError(`${label} fields are not exact`);
  }
}

function pattern(
  value: unknown,
  expected: RegExp,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !expected.test(value)) {
    throw new ProposalProjectionError(`${label} is invalid`);
  }
}

function nonnegative(
  value: unknown,
  label: string,
): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new ProposalProjectionError(`${label} is invalid`);
  }
}

function utf8Compare(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function cryptoRandom(): string {
  return crypto.randomBytes(32).toString("hex");
}
