import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deepFreezeJson } from "../definition/canonical-json.js";
import {
  workflowHostProjectId,
  workflowProjectBindingHash,
  type RegisterWorkflowManagedProjectInput,
  type RegisterWorkflowProjectBindingInput,
} from "../persistence/run-database.js";
import type {
  WorkflowAcceptedLineageRecord,
  WorkflowManagedProjectRecord,
  WorkflowProjectBindingRecord,
  WorkflowProjectGitPointerRecord,
  WorkflowSubvolumeObjectRecord,
} from "../persistence/run-database-types.js";
import {
  PROPOSAL_HANDOFF_LIMITS,
  PROPOSAL_HANDOFF_POLICY_HASH,
  assertProposalPath,
  isGitAuthorityProposalPath,
  isWorkflowInternalProposalPath,
} from "../proposals/handoff-contract.js";
import {
  WORKFLOW_PROPOSAL_STORAGE_GID,
  WORKFLOW_PROPOSAL_STORAGE_UID,
} from "../systemd/proposal-writer.js";
import type {
  ProposalSourceCheckpointReference,
  ProposalTransitionReservation,
} from "../proposals/handoff-types.js";
import type { JsonValue } from "../types.js";
import { sha256, stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import {
  BtrfsNativeHelper,
  ZERO_BTRFS_UUID,
  btrfsPhysicalAuthority,
  type BtrfsBootstrapConstruction,
  type BtrfsBootstrapGitState,
  type BtrfsBootstrapResult,
  type BtrfsBootstrapSourceIdentity,
  type BtrfsSubvolumeInspection,
} from "./btrfs-native.js";
import {
  WorkflowBtrfsObjectAuthorityError,
  WorkflowBtrfsObjectStore,
  WorkflowProposalBtrfsObjectStore,
  mintWorkflowSubvolumeActionId,
  mintWorkflowSubvolumeObjectId,
  proposalPhysicalAuthority,
  proposalPhysicalAuthorityHash,
  type WorkflowProposalBtrfsSourceObject,
  type WorkflowSubvolumeObjectCatalog,
} from "./btrfs-object-store.js";

const MAX_GIT_POINTER_BYTES = 8 * 1024;
const BOOTSTRAP_ID = /^bootstrap_[a-f0-9]{32}$/u;
const OBJECT_ID = /^obj_[a-f0-9]{32}$/u;
const PROJECT_ID = /^project_[a-f0-9]{32}$/u;
const TRANSITION_ID = /^transition_[a-f0-9]{32}$/u;
const HASH = /^sha256:[a-f0-9]{64}$/u;
const MAX_BOOTSTRAP_RECORD_BYTES = 256 * 1024;
const MAX_BOOTSTRAP_ATTEMPTS = 128;
const MAX_AUXILIARY_ROOTS = 64;

const WORKFLOW_BTRFS_BOOTSTRAP_POLICY_VALUE = {
  format: "pi-workflow-btrfs-bootstrap-policy",
  formatVersion: 1,
  source: {
    rootMayBeOrdinaryDirectory: true,
    admittedKinds: ["directory", "regular-file", "symbolic-link"],
    rootGit: "omit-and-bind",
    nestedGit: "reject",
    nestedMountOrSubvolume: "reject",
    escapingSymlink: "reject",
  },
  construction: {
    destinationInodes: "fresh",
    regularFileCopy: "read-write-no-reflink",
    preserveHardLinks: false,
    preserveXattrs: false,
    preserveAcls: false,
    preserveCapabilities: false,
    preserveOwnership: false,
    preserveSpecialObjects: false,
    admittedModeMask: 0o777,
    requiredDirectoryOwnerMode: 0o500,
    requiredFileOwnerMode: 0o400,
    controlledParentMode: 0o700,
    controlledParentXattrs: "empty",
  },
  final: {
    role: "Q",
    readOnly: true,
    receivedUuid: "zero",
    nestedSubvolumes: "absent",
    manifest: "source-copy-equals-frozen-destination",
  },
  limits: {
    maximumEntries: 100_000,
    maximumDepth: 128,
    maximumFileBytes: PROPOSAL_HANDOFF_LIMITS.file.maximumBytes,
    maximumAggregateBytes:
      PROPOSAL_HANDOFF_LIMITS.file.maximumAggregateInspectedBytes,
    maximumSymlinkTargetBytes:
      PROPOSAL_HANDOFF_LIMITS.file.maximumSymlinkTargetBytes,
    maximumGitPointerBytes: MAX_GIT_POINTER_BYTES,
    maximumAttemptsPerProject: MAX_BOOTSTRAP_ATTEMPTS,
    maximumAuxiliaryRootsPerEpoch: MAX_AUXILIARY_ROOTS,
  },
  failure: {
    partialObject: "visible-orphan-never-resumed-without-receipt",
    automaticDeletion: false,
  },
} as const;

export const WORKFLOW_BTRFS_BOOTSTRAP_POLICY = deepFreezeJson(
  WORKFLOW_BTRFS_BOOTSTRAP_POLICY_VALUE as unknown as JsonValue,
) as unknown as typeof WORKFLOW_BTRFS_BOOTSTRAP_POLICY_VALUE;

export const WORKFLOW_BTRFS_BOOTSTRAP_POLICY_HASH = stableHash(
  WORKFLOW_BTRFS_BOOTSTRAP_POLICY,
);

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

export interface WorkflowManagedProjectCatalog {
  readManagedProject(projectId: string): WorkflowManagedProjectRecord | undefined;
  readAcceptedLineage(
    projectId: string,
  ): WorkflowAcceptedLineageRecord | undefined;
  registerManagedProject(
    input: RegisterWorkflowManagedProjectInput,
  ): WorkflowManagedProjectRecord;
}

export type WorkflowManagedHostGitAuthority =
  | { kind: "absent" }
  | {
      kind: "directory";
      identity: BtrfsBootstrapSourceIdentity;
    }
  | {
      kind: "pointer";
      identity: BtrfsBootstrapSourceIdentity;
      bytesBase64: string;
      hash: string;
      gitDir: string;
    };

export interface WorkflowBtrfsBootstrapSourceBinding {
  format: "pi-workflow-btrfs-bootstrap-source";
  formatVersion: 1;
  projectId: string;
  canonicalRoot: string;
  cwdRelative: string;
  identity: BtrfsBootstrapSourceIdentity;
  gitAuthority: WorkflowManagedHostGitAuthority;
  bindingHash: string;
}

export interface WorkflowBtrfsBootstrapIntent {
  format: "pi-workflow-btrfs-bootstrap-intent";
  formatVersion: 1;
  bootstrapId: string;
  projectId: string;
  objectId: string;
  role: "Q";
  canonicalRoot: string;
  cwdRelative: string;
  expectedGit:
    | { kind: "absent" }
    | { kind: "directory" }
    | {
        kind: "pointer";
        bytesBase64: string;
        hash: string;
        gitDir: string;
      };
  handoffPolicyHash: string;
  bootstrapPolicyHash: string;
  createdAt: string;
  intentHash: string;
}

export interface WorkflowBtrfsBootstrapReceipt {
  format: "pi-workflow-btrfs-bootstrap-receipt";
  formatVersion: 1;
  bootstrapId: string;
  projectId: string;
  objectId: string;
  role: "Q";
  readOnly: true;
  sourceBinding: WorkflowBtrfsBootstrapSourceBinding;
  sourceBindingHash: string;
  construction: BtrfsBootstrapConstruction;
  inspection: BtrfsSubvolumeInspection;
  inspectionHash: string;
  authority: ReturnType<typeof proposalPhysicalAuthority>;
  authorityHash: string;
  rootStateHash: string;
  handoffPolicyHash: string;
  bootstrapPolicyHash: string;
  createdAt: string;
  receiptHash: string;
}

export interface WorkflowManagedBtrfsProject {
  project: WorkflowManagedProjectRecord;
  receipt: WorkflowBtrfsBootstrapReceipt;
  source: ProposalSourceCheckpointReference;
  object: WorkflowProposalBtrfsSourceObject;
  root: string;
  cwd: string;
}

export type WorkflowBtrfsBootstrapFaultPoint =
  | "after-intent"
  | "after-q"
  | "after-receipt"
  | "after-registration";

export interface WorkflowBtrfsBootstrapReconciliation {
  bootstrapId: string;
  projectId: string;
  objectId: string;
  classification: "absent" | "orphaned" | "referenced";
  objectExists: boolean;
  receiptExists: boolean;
  readOnly: boolean | null;
  classificationHash: string;
}

export interface WorkflowAuxiliaryRootMapping {
  semanticPath: string;
  hostPath: string;
}

export interface WorkflowAuxiliaryRootIdentity {
  canonicalPath: string;
  device: string;
  inode: string;
  mode: number;
  uid: number;
  gid: number;
}

export interface WorkflowAuxiliaryRootDeclaration {
  format: "pi-workflow-auxiliary-roots";
  formatVersion: 1;
  projectId: string;
  transitionId: string;
  source: ProposalSourceCheckpointReference;
  writableObjectId: string;
  writableBindingHash: string;
  mappings: Array<{
    semanticPath: string;
    access: "read-write";
    host: WorkflowAuxiliaryRootIdentity;
    mappingHash: string;
  }>;
  handoffPolicyHash: string;
  bootstrapPolicyHash: string;
  declaredAt: string;
  declarationHash: string;
}

/**
 * One-time ordinary-user bootstrap for the proposal lifecycle.
 *
 * Intent and receipt files are immutable and synchronized outside Q. A Q
 * that exists without a receipt is never inferred from its contents: startup
 * reports it as an orphan. The current accepted lineage is the only
 * relationship authority after registration.
 */
export class WorkflowManagedBtrfsProjectStorage {
  readonly root: string;
  readonly treesDir: string;
  readonly bootstrapDir: string;
  readonly auxiliaryDir: string;
  readonly objects: WorkflowProposalBtrfsObjectStore;

  constructor(
    root: string,
    readonly catalog: WorkflowManagedProjectCatalog,
    readonly helper: BtrfsNativeHelper = new BtrfsNativeHelper(),
    private readonly faultInjector?: (
      point: WorkflowBtrfsBootstrapFaultPoint,
    ) => void,
  ) {
    this.root = path.resolve(root);
    this.treesDir = path.join(this.root, "trees");
    this.bootstrapDir = path.join(this.root, "bootstrap");
    this.auxiliaryDir = path.join(this.root, "auxiliary");
    this.objects = new WorkflowProposalBtrfsObjectStore(
      this.root,
      this.helper,
    );
  }

  async bootstrap(input: {
    projectRoot: string;
    projectCwd: string;
    bootstrapId?: string;
    objectId?: string;
    createdAt: string;
    signal?: AbortSignal;
  }): Promise<WorkflowManagedBtrfsProject> {
    input.signal?.throwIfAborted();
    assertIsoTime(input.createdAt, "bootstrap creation time");
    const admission = await inspectManagedBootstrapSource(
      input.projectRoot,
      input.projectCwd,
    );
    assertDisjointRoots(
      admission.root,
      this.root,
      "Managed storage must remain outside the host project",
    );
    await this.initialize();
    const projectId = workflowManagedHostProjectId(admission.root);
    const existingProject = this.catalog.readManagedProject(projectId);
    if (existingProject) {
      return await this.readReferencedProject(
        admission,
        existingProject,
        input.signal,
      );
    }

    const bootstrapId = input.bootstrapId ?? mintWorkflowBootstrapId();
    assertPattern(bootstrapId, BOOTSTRAP_ID, "bootstrap id");
    const expectedObjectId = deriveWorkflowBootstrapObjectId(bootstrapId);
    if (input.objectId && input.objectId !== expectedObjectId) {
      throw new TypeError(
        "Bootstrap Q object id is not derived from its attempt",
      );
    }
    const objectId = input.objectId ?? expectedObjectId;
    const intent = createBootstrapIntent({
      bootstrapId,
      projectId,
      objectId,
      admission,
      createdAt: input.createdAt,
    });
    await writeCanonicalRecord(
      this.intentPath(bootstrapId),
      intent,
      normalizeBootstrapIntent,
    );
    this.fault("after-intent");

    const receiptPath = this.receiptPath(bootstrapId);
    const receipt = await readOptionalCanonicalRecord(
      receiptPath,
      normalizeBootstrapReceipt,
    );
    if (receipt) {
      return await this.registerReceipt(admission, receipt, input.signal);
    }
    if (await pathExists(this.objects.objectPath(objectId))) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Bootstrap ${bootstrapId} has an unreceipted Q orphan`,
      );
    }

    const result = await this.helper.bootstrap({
      sourcePath: admission.root,
      parentPath: this.treesDir,
      name: objectId,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    this.fault("after-q");
    const gitAuthority = bindBootstrapGit(admission.git, result.rootGit);
    const sourceBinding = createBootstrapSourceBinding({
      projectId,
      admission,
      sourceIdentity: result.sourceRoot,
      gitAuthority,
    });
    const inspection = bootstrapInspection(result);
    const authority = proposalPhysicalAuthority(inspection);
    const authorityHash = proposalPhysicalAuthorityHash(authority);
    const rootState = await this.helper.inspectImmutableRoot({
      rootPath: this.objects.objectPath(objectId),
      expectedRoot: btrfsPhysicalAuthority(inspection),
      ...(input.signal ? { signal: input.signal } : {}),
    });
    const receiptBody = {
      format: "pi-workflow-btrfs-bootstrap-receipt" as const,
      formatVersion: 1 as const,
      bootstrapId,
      projectId,
      objectId,
      role: "Q" as const,
      readOnly: true as const,
      sourceBinding,
      sourceBindingHash: sourceBinding.bindingHash,
      construction: result.construction,
      inspection,
      inspectionHash: stableHash({
        format: "pi-workflow-btrfs-bootstrap-inspection",
        objectId,
        inspection,
      }),
      authority,
      authorityHash,
      rootStateHash: stableHash({
        format: "pi-workflow-btrfs-bootstrap-root-state",
        objectId,
        state: rootState,
      }),
      handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
      bootstrapPolicyHash: WORKFLOW_BTRFS_BOOTSTRAP_POLICY_HASH,
      createdAt: input.createdAt,
    };
    const createdReceipt = normalizeBootstrapReceipt({
      ...receiptBody,
      receiptHash: stableHash({
        format: "pi-workflow-btrfs-bootstrap-receipt-hash",
        value: receiptBody,
      }),
    });
    await writeCanonicalRecord(
      receiptPath,
      createdReceipt,
      normalizeBootstrapReceipt,
    );
    this.fault("after-receipt");
    return await this.registerReceipt(
      admission,
      createdReceipt,
      input.signal,
    );
  }

  async reconcileBootstrap(
    signal?: AbortSignal,
  ): Promise<WorkflowBtrfsBootstrapReconciliation[]> {
    await this.initialize();
    const intentNames = (await fs.promises.readdir(this.bootstrapDir))
      .filter(name => name.endsWith(".intent.json"))
      .sort(compareUtf8);
    if (intentNames.length > MAX_BOOTSTRAP_ATTEMPTS) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Bootstrap journal exceeds its attempt limit",
      );
    }
    const result: WorkflowBtrfsBootstrapReconciliation[] = [];
    for (const name of intentNames) {
      signal?.throwIfAborted();
      const intent = await readCanonicalRecord(
        path.join(this.bootstrapDir, name),
        normalizeBootstrapIntent,
      );
      const receipt = await readOptionalCanonicalRecord(
        this.receiptPath(intent.bootstrapId),
        normalizeBootstrapReceipt,
      );
      if (
        name !== `${intent.bootstrapId}.intent.json`
        || (receipt && (
          receipt.bootstrapId !== intent.bootstrapId
          || receipt.projectId !== intent.projectId
          || receipt.objectId !== intent.objectId
        ))
      ) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Bootstrap ${intent.bootstrapId} journal binding changed`,
        );
      }
      const objectPath = this.objects.objectPath(intent.objectId);
      const objectExists = await pathExists(objectPath);
      let readOnly: boolean | null = null;
      if (objectExists) {
        try {
          readOnly = (await this.helper.inspect(objectPath, signal)).readOnly;
        } catch {
          readOnly = null;
        }
      }
      const project = this.catalog.readManagedProject(intent.projectId);
      let classification: WorkflowBtrfsBootstrapReconciliation[
        "classification"
      ] = objectExists ? "orphaned" : "absent";
      if (project) {
        if (
          !receipt
          || !objectExists
          || !sameInitialSource(project.initialSource, sourceFromReceipt(
            receipt,
          ))
        ) {
          throw new WorkflowBtrfsObjectAuthorityError(
            `Managed project ${intent.projectId} lost exact bootstrap Q`,
          );
        }
        await this.validateBootstrapQ(receipt, signal);
        classification = "referenced";
        readOnly = true;
      } else if (receipt && !objectExists) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Bootstrap ${intent.bootstrapId} receipt lost Q`,
        );
      }
      const body = {
        bootstrapId: intent.bootstrapId,
        projectId: intent.projectId,
        objectId: intent.objectId,
        classification,
        objectExists,
        receiptExists: Boolean(receipt),
        readOnly,
      };
      result.push({
        ...body,
        classificationHash: stableHash({
          format: "pi-workflow-btrfs-bootstrap-classification",
          value: body,
        }),
      });
    }
    return result;
  }

  async declareAuxiliaryRoots(input: {
    reservation: ProposalTransitionReservation;
    mappings: WorkflowAuxiliaryRootMapping[];
    declaredAt: string;
  }): Promise<WorkflowAuxiliaryRootDeclaration> {
    await this.initialize();
    assertIsoTime(input.declaredAt, "auxiliary-root declaration time");
    const { reservation } = input;
    if (
      !TRANSITION_ID.test(reservation.transitionId)
      || reservation.writableObject.role !== "W"
      || reservation.writableObject.objectId
        !== reservation.writableObject.storageName
      || reservation.writableObject.transitionId
        !== reservation.transitionId
      || reservation.writableObject.sourceObjectId
        !== reservation.source.objectId
      || reservation.policyHash !== PROPOSAL_HANDOFF_POLICY_HASH
    ) {
      throw new TypeError("Auxiliary roots require an exact W reservation");
    }
    const project = this.catalog.readManagedProject(reservation.projectId);
    const accepted = this.catalog.readAcceptedLineage(
      reservation.projectId,
    );
    if (
      !project
      || !accepted
      || !sourceMatchesAcceptedLineage(reservation.source, accepted)
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Auxiliary roots are not bound to current accepted Q",
      );
    }
    if (
      !Array.isArray(input.mappings)
      || input.mappings.length > MAX_AUXILIARY_ROOTS
    ) {
      throw new TypeError("Auxiliary-root declaration exceeds its limit");
    }
    const bootstrap = await this.findProjectReceipt(project);
    const mappings = await Promise.all(input.mappings.map(async mapping => {
      assertProposalPath(mapping.semanticPath, "auxiliary semantic path");
      if (
        isGitAuthorityProposalPath(mapping.semanticPath)
        || isWorkflowInternalProposalPath(mapping.semanticPath)
      ) {
        throw new TypeError(
          "Auxiliary root cannot cover Git or workflow authority",
        );
      }
      const host = await inspectAuxiliaryRoot(mapping.hostPath);
      assertDisjointRoots(
        bootstrap.sourceBinding.canonicalRoot,
        host.canonicalPath,
        "Auxiliary root must be outside the host project",
      );
      assertDisjointRoots(
        this.root,
        host.canonicalPath,
        "Auxiliary root must be outside managed storage",
      );
      const core = {
        semanticPath: mapping.semanticPath,
        access: "read-write" as const,
        host,
      };
      return {
        ...core,
        mappingHash: stableHash({
          format: "pi-workflow-auxiliary-root-mapping",
          value: core,
        }),
      };
    }));
    mappings.sort((left, right) =>
      compareUtf8(left.semanticPath, right.semanticPath));
    assertNoOverlappingMappings(mappings);
    const body = {
      format: "pi-workflow-auxiliary-roots" as const,
      formatVersion: 1 as const,
      projectId: reservation.projectId,
      transitionId: reservation.transitionId,
      source: structuredClone(reservation.source),
      writableObjectId: reservation.writableObject.objectId,
      writableBindingHash: reservation.writableObject.bindingHash,
      mappings,
      handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
      bootstrapPolicyHash: WORKFLOW_BTRFS_BOOTSTRAP_POLICY_HASH,
      declaredAt: input.declaredAt,
    };
    const declaration = normalizeAuxiliaryRootDeclaration({
      ...body,
      declarationHash: stableHash({
        format: "pi-workflow-auxiliary-roots-hash",
        value: body,
      }),
    });
    await writeCanonicalRecord(
      path.join(
        this.auxiliaryDir,
        `${reservation.transitionId}.json`,
      ),
      declaration,
      normalizeAuxiliaryRootDeclaration,
    );
    return declaration;
  }

  async readAuxiliaryRoots(
    transitionId: string,
  ): Promise<WorkflowAuxiliaryRootDeclaration | undefined> {
    await this.initialize();
    assertPattern(
      transitionId,
      TRANSITION_ID,
      "auxiliary transition id",
    );
    return await readOptionalCanonicalRecord(
      path.join(this.auxiliaryDir, `${transitionId}.json`),
      normalizeAuxiliaryRootDeclaration,
    );
  }

  async validateAuxiliaryRoots(
    declarationInput: WorkflowAuxiliaryRootDeclaration,
  ): Promise<WorkflowAuxiliaryRootDeclaration> {
    const declaration = normalizeAuxiliaryRootDeclaration(
      declarationInput,
    );
    const stored = await this.readAuxiliaryRoots(
      declaration.transitionId,
    );
    if (!stored || stableJson(stored) !== stableJson(declaration)) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Auxiliary-root declaration changed durable identity",
      );
    }
    const project = this.catalog.readManagedProject(declaration.projectId);
    const accepted = this.catalog.readAcceptedLineage(
      declaration.projectId,
    );
    if (
      !project
      || !accepted
      || !sourceMatchesAcceptedLineage(declaration.source, accepted)
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Auxiliary-root declaration no longer names current accepted Q",
      );
    }
    for (const mapping of declaration.mappings) {
      const current = await inspectAuxiliaryRoot(
        mapping.host.canonicalPath,
      );
      if (stableJson(current) !== stableJson(mapping.host)) {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Auxiliary root ${mapping.semanticPath} changed physical identity`,
        );
      }
    }
    return stored;
  }

  private async initialize(): Promise<void> {
    await createControlledDirectory(this.root, "managed storage root");
    await createControlledDirectory(
      this.treesDir,
      "managed object parent",
      true,
    );
    await createControlledDirectory(
      this.bootstrapDir,
      "bootstrap journal",
    );
    await createControlledDirectory(
      this.auxiliaryDir,
      "auxiliary journal",
    );
  }

  private async registerReceipt(
    admission: ManagedBootstrapAdmission,
    receipt: WorkflowBtrfsBootstrapReceipt,
    signal?: AbortSignal,
  ): Promise<WorkflowManagedBtrfsProject> {
    if (
      receipt.projectId !== workflowManagedHostProjectId(admission.root)
      || receipt.sourceBinding.canonicalRoot !== admission.root
      || receipt.sourceBinding.cwdRelative !== admission.cwdRelative
      || !sameExpectedGit(receipt.sourceBinding.gitAuthority, admission.git)
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Bootstrap receipt differs from its host source",
      );
    }
    await assertBootstrapSourceStillBound(
      admission,
      receipt.sourceBinding,
    );
    await this.validateBootstrapQ(receipt, signal);
    const source = sourceFromReceipt(receipt);
    const project = this.catalog.registerManagedProject({
      projectId: receipt.projectId,
      initialSource: source,
      registeredAt: receipt.createdAt,
    });
    this.fault("after-registration");
    if (
      !sameInitialSource(project.initialSource, source)
      || project.policyHash !== PROPOSAL_HANDOFF_POLICY_HASH
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Managed accepted lineage differs from bootstrap Q",
      );
    }
    return managedProjectResult(
      project,
      receipt,
      source,
      this.objects.objectPath(receipt.objectId),
    );
  }

  private async readReferencedProject(
    admission: ManagedBootstrapAdmission,
    project: WorkflowManagedProjectRecord,
    signal?: AbortSignal,
  ): Promise<WorkflowManagedBtrfsProject> {
    const receipt = await this.findProjectReceipt(project);
    if (
      receipt.sourceBinding.canonicalRoot !== admission.root
      || receipt.sourceBinding.cwdRelative !== admission.cwdRelative
      || !sameExpectedGit(receipt.sourceBinding.gitAuthority, admission.git)
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Host project changed its managed bootstrap binding",
      );
    }
    await assertBootstrapSourceStillBound(
      admission,
      receipt.sourceBinding,
    );
    await this.validateBootstrapQ(receipt, signal);
    return managedProjectResult(
      project,
      receipt,
      project.initialSource,
      this.objects.objectPath(receipt.objectId),
    );
  }

  private async findProjectReceipt(
    project: WorkflowManagedProjectRecord,
  ): Promise<WorkflowBtrfsBootstrapReceipt> {
    const names = (await fs.promises.readdir(this.bootstrapDir))
      .filter(name => name.endsWith(".receipt.json"))
      .sort(compareUtf8);
    if (names.length > MAX_BOOTSTRAP_ATTEMPTS) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Bootstrap journal exceeds its receipt limit",
      );
    }
    const matching: WorkflowBtrfsBootstrapReceipt[] = [];
    for (const name of names) {
      const receipt = await readCanonicalRecord(
        path.join(this.bootstrapDir, name),
        normalizeBootstrapReceipt,
      );
      if (
        receipt.projectId === project.projectId
        && sameInitialSource(
          project.initialSource,
          sourceFromReceipt(receipt),
        )
      ) {
        matching.push(receipt);
      }
    }
    if (matching.length !== 1) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Managed project ${project.projectId} has ${matching.length} bootstrap receipts`,
      );
    }
    return matching[0]!;
  }

  private async validateBootstrapQ(
    receipt: WorkflowBtrfsBootstrapReceipt,
    signal?: AbortSignal,
  ): Promise<void> {
    const objectPath = this.objects.objectPath(receipt.objectId);
    const inspection = await this.helper.inspect(objectPath, signal);
    if (
      stableJson(inspection) !== stableJson(receipt.inspection)
      || proposalPhysicalAuthorityHash(
        proposalPhysicalAuthority(inspection),
      ) !== receipt.authorityHash
      || stableJson(proposalPhysicalAuthority(inspection))
        !== stableJson(receipt.authority)
      || !inspection.readOnly
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Bootstrap Q ${receipt.objectId} changed physical authority`,
      );
    }
    const children = await this.helper.children(objectPath, signal);
    if (children.hasChildren) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Bootstrap Q ${receipt.objectId} contains nested subvolumes`,
      );
    }
    const state = await this.helper.inspectImmutableRoot({
      rootPath: objectPath,
      expectedRoot: btrfsPhysicalAuthority(inspection),
      ...(signal ? { signal } : {}),
    });
    if (
      stableHash({
        format: "pi-workflow-btrfs-bootstrap-root-state",
        objectId: receipt.objectId,
        state,
      }) !== receipt.rootStateHash
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        `Bootstrap Q ${receipt.objectId} changed root state`,
      );
    }
    if (receipt.sourceBinding.cwdRelative !== ".") {
      const identity = await this.helper.inspectImmutablePathIdentity({
        rootPath: objectPath,
        expectedRoot: btrfsPhysicalAuthority(inspection),
        semanticPath: receipt.sourceBinding.cwdRelative,
        ...(signal ? { signal } : {}),
      });
      if (identity.kind !== "directory") {
        throw new WorkflowBtrfsObjectAuthorityError(
          `Bootstrap Q ${receipt.objectId} lost its project cwd`,
        );
      }
    }
  }

  private intentPath(bootstrapId: string): string {
    assertPattern(bootstrapId, BOOTSTRAP_ID, "bootstrap id");
    return path.join(this.bootstrapDir, `${bootstrapId}.intent.json`);
  }

  private receiptPath(bootstrapId: string): string {
    assertPattern(bootstrapId, BOOTSTRAP_ID, "bootstrap id");
    return path.join(this.bootstrapDir, `${bootstrapId}.receipt.json`);
  }

  private fault(point: WorkflowBtrfsBootstrapFaultPoint): void {
    this.faultInjector?.(point);
  }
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
    const binding = this.catalog.readProjectBinding();
    if (!binding) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Btrfs project binding must exist before launch publication",
      );
    }
    const admitted = await inspectWorkflowBtrfsProject(
      input.projectRoot,
      input.projectCwd,
      this.helper,
      input.signal,
      binding.bootstrapFormat === "pi-workflow-proposal-source",
    );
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
      bootstrapFormat: binding.bootstrapFormat,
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
      binding.bootstrapFormat === "pi-workflow-proposal-source",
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
      !== (binding.bootstrapFormat === "pi-workflow-proposal-source")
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
      bootstrapFormat: binding.bootstrapFormat,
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
  bootstrapFormat?:
    | "pi-workflow-btrfs-project"
    | "pi-workflow-proposal-source"
    | "pi-workflow-ancestor-source";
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
    bootstrapFormat:
      input.bootstrapFormat ?? "pi-workflow-btrfs-project",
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
  allowReadOnly = false,
): Promise<WorkflowBtrfsProjectAdmission> {
  const root = await inspectProjectRoot(
    rootInput,
    helper,
    signal,
    allowReadOnly,
  );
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
  allowReadOnly = false,
): Promise<{
  root: string;
  authority: WorkflowProjectBindingRecord["liveAuthority"];
  gitPointer?: WorkflowProjectGitPointerRecord;
}> {
  const root = await realDirectory(rootInput, "Btrfs project root");
  signal?.throwIfAborted();
  const inspected = await helper.inspect(root, signal);
  const authority = btrfsPhysicalAuthority(inspected);
  if (authority.readOnly && !allowReadOnly) {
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

type ManagedBootstrapExpectedGit =
  | { kind: "absent" }
  | { kind: "directory" }
  | {
      kind: "pointer";
      bytesBase64: string;
      hash: string;
      gitDir: string;
    };

interface ManagedBootstrapAdmission {
  root: string;
  cwd: string;
  cwdRelative: string;
  git: ManagedBootstrapExpectedGit;
}

export function workflowManagedHostProjectId(canonicalRoot: string): string {
  const root = path.resolve(canonicalRoot);
  if (root !== canonicalRoot) {
    throw new TypeError("Managed host project root is not canonical");
  }
  return `project_${stableHash({
    format: "pi-workflow-managed-host-project",
    canonicalRoot: root,
  }).slice(7, 39)}`;
}

export function mintWorkflowBootstrapId(): string {
  return `bootstrap_${crypto.randomBytes(16).toString("hex")}`;
}

export function deriveWorkflowBootstrapObjectId(
  bootstrapId: string,
): string {
  assertPattern(bootstrapId, BOOTSTRAP_ID, "bootstrap id");
  return `obj_${stableHash({
    format: "pi-workflow-bootstrap-q-identity",
    bootstrapId,
    role: "Q",
    handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    bootstrapPolicyHash: WORKFLOW_BTRFS_BOOTSTRAP_POLICY_HASH,
  }).slice(7, 39)}`;
}

async function inspectManagedBootstrapSource(
  rootInput: string,
  cwdInput: string,
): Promise<ManagedBootstrapAdmission> {
  const root = await realDirectory(
    rootInput,
    "managed bootstrap source root",
  );
  const cwd = await realDirectory(
    cwdInput,
    "managed bootstrap source cwd",
  );
  const relative = path.relative(root, cwd);
  if (
    relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Managed bootstrap cwd escapes its source root",
    );
  }
  const cwdRelative = relative
    ? relative.split(path.sep).join("/")
    : ".";
  if (cwdRelative.split("/").includes(".git")) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Managed bootstrap cwd enters host Git authority",
    );
  }
  return {
    root,
    cwd,
    cwdRelative,
    git: await inspectManagedHostGit(root),
  };
}

async function inspectManagedHostGit(
  root: string,
): Promise<ManagedBootstrapExpectedGit> {
  const gitPath = path.join(root, ".git");
  let status: fs.Stats;
  try {
    status = await fs.promises.lstat(gitPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "absent" };
    }
    throw error;
  }
  if (status.isSymbolicLink()) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Host Git authority cannot be a symbolic link",
    );
  }
  if (status.isDirectory()) return { kind: "directory" };
  if (!status.isFile() || status.size < 1 || status.size > MAX_GIT_POINTER_BYTES) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Host .git must be a directory or bounded Git pointer",
    );
  }
  const handle = await fs.promises.open(
    gitPath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  let bytes: Buffer;
  try {
    const before = await handle.stat({ bigint: true });
    bytes = await handle.readFile();
    const [after, linked] = await Promise.all([
      handle.stat({ bigint: true }),
      fs.promises.lstat(gitPath, { bigint: true }),
    ]);
    if (
      !before.isFile()
      || bytes.length !== Number(before.size)
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs
      || after.dev !== linked.dev
      || after.ino !== linked.ino
      || !linked.isFile()
      || linked.isSymbolicLink()
      || !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Host Git pointer changed while inspected",
      );
    }
  } finally {
    await handle.close();
  }
  const match = /^gitdir: ([^\n\u0000]+)\n$/u.exec(bytes.toString("utf8"));
  if (!match) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Host Git pointer has invalid contents",
    );
  }
  const gitDir = await realDirectory(
    path.resolve(root, match[1]!),
    "host Git pointer target",
  );
  assertDisjointRoots(
    root,
    gitDir,
    "Host Git pointer target must be outside the project",
  );
  return {
    kind: "pointer",
    bytesBase64: bytes.toString("base64"),
    hash: sha256(bytes),
    gitDir,
  };
}

function createBootstrapIntent(input: {
  bootstrapId: string;
  projectId: string;
  objectId: string;
  admission: ManagedBootstrapAdmission;
  createdAt: string;
}): WorkflowBtrfsBootstrapIntent {
  const body = {
    format: "pi-workflow-btrfs-bootstrap-intent" as const,
    formatVersion: 1 as const,
    bootstrapId: input.bootstrapId,
    projectId: input.projectId,
    objectId: input.objectId,
    role: "Q" as const,
    canonicalRoot: input.admission.root,
    cwdRelative: input.admission.cwdRelative,
    expectedGit: structuredClone(input.admission.git),
    handoffPolicyHash: PROPOSAL_HANDOFF_POLICY_HASH,
    bootstrapPolicyHash: WORKFLOW_BTRFS_BOOTSTRAP_POLICY_HASH,
    createdAt: input.createdAt,
  };
  return normalizeBootstrapIntent({
    ...body,
    intentHash: stableHash({
      format: "pi-workflow-btrfs-bootstrap-intent-hash",
      value: body,
    }),
  });
}

function createBootstrapSourceBinding(input: {
  projectId: string;
  admission: ManagedBootstrapAdmission;
  sourceIdentity: BtrfsBootstrapSourceIdentity;
  gitAuthority: WorkflowManagedHostGitAuthority;
}): WorkflowBtrfsBootstrapSourceBinding {
  const body = {
    format: "pi-workflow-btrfs-bootstrap-source" as const,
    formatVersion: 1 as const,
    projectId: input.projectId,
    canonicalRoot: input.admission.root,
    cwdRelative: input.admission.cwdRelative,
    identity: structuredClone(input.sourceIdentity),
    gitAuthority: structuredClone(input.gitAuthority),
  };
  return normalizeBootstrapSourceBinding({
    ...body,
    bindingHash: stableHash({
      format: "pi-workflow-btrfs-bootstrap-source-hash",
      value: body,
    }),
  });
}

function bindBootstrapGit(
  expected: ManagedBootstrapExpectedGit,
  actual: BtrfsBootstrapGitState,
): WorkflowManagedHostGitAuthority {
  if (expected.kind === "absent" && actual.kind === "absent") {
    return { kind: "absent" };
  }
  if (expected.kind === "directory" && actual.kind === "directory") {
    return {
      kind: "directory",
      identity: structuredClone(actual.identity),
    };
  }
  if (
    expected.kind === "pointer"
    && actual.kind === "file"
    && expected.bytesBase64 === actual.bytesBase64
    && expected.hash === actual.sha256
  ) {
    return {
      kind: "pointer",
      identity: structuredClone(actual.identity),
      bytesBase64: actual.bytesBase64,
      hash: actual.sha256,
      gitDir: expected.gitDir,
    };
  }
  throw new WorkflowBtrfsObjectAuthorityError(
    "Host Git authority changed during bootstrap",
  );
}

function bootstrapInspection(
  result: BtrfsBootstrapResult,
): BtrfsSubvolumeInspection {
  const {
    construction: _construction,
    createIoctlErrno: _createIoctlErrno,
    rootGit: _rootGit,
    sourceRoot: _sourceRoot,
    ...inspection
  } = result;
  return inspection;
}

function sourceFromReceipt(
  receipt: WorkflowBtrfsBootstrapReceipt,
): ProposalSourceCheckpointReference {
  const acceptedLineageHash = stableHash({
    format: "pi-workflow-initial-accepted-lineage",
    projectId: receipt.projectId,
    objectId: receipt.objectId,
    receiptHash: receipt.receiptHash,
    authorityHash: receipt.authorityHash,
    policyHash: receipt.handoffPolicyHash,
  });
  return {
    role: "Q",
    objectId: receipt.objectId,
    receiptHash: receipt.receiptHash,
    authorityHash: receipt.authorityHash,
    acceptedLineageHash,
    readOnly: true,
  };
}

function managedProjectResult(
  project: WorkflowManagedProjectRecord,
  receipt: WorkflowBtrfsBootstrapReceipt,
  source: ProposalSourceCheckpointReference,
  root: string,
): WorkflowManagedBtrfsProject {
  const cwd = path.join(
    root,
    receipt.sourceBinding.cwdRelative === "."
      ? ""
      : receipt.sourceBinding.cwdRelative,
  );
  return {
    project,
    receipt,
    source,
    object: {
      objectId: receipt.objectId,
      role: "Q",
      authority: structuredClone(receipt.authority),
      authorityHash: receipt.authorityHash,
      receiptHash: receipt.receiptHash,
      readOnly: true,
    },
    root,
    cwd,
  };
}

function sameInitialSource(
  left: ProposalSourceCheckpointReference,
  right: ProposalSourceCheckpointReference,
): boolean {
  return stableJson(left) === stableJson(right);
}

function normalizeProposalSource(
  input: unknown,
): ProposalSourceCheckpointReference {
  const value = objectRecord(input, "auxiliary source checkpoint");
  exactRecordKeys(value, [
    "acceptedLineageHash",
    "authorityHash",
    "objectId",
    "readOnly",
    "receiptHash",
    "role",
  ], "auxiliary source checkpoint");
  if (value.role !== "Q" || value.readOnly !== true) {
    throw new TypeError("Auxiliary source is not immutable Q");
  }
  assertPattern(value.objectId, OBJECT_ID, "auxiliary source object id");
  assertHash(value.receiptHash, "auxiliary source receipt hash");
  assertHash(value.authorityHash, "auxiliary source authority hash");
  assertHash(
    value.acceptedLineageHash,
    "auxiliary accepted-lineage hash",
  );
  return structuredClone(value) as unknown as ProposalSourceCheckpointReference;
}

function sourceMatchesAcceptedLineage(
  sourceInput: ProposalSourceCheckpointReference,
  accepted: WorkflowAcceptedLineageRecord,
): boolean {
  const source = normalizeProposalSource(sourceInput);
  return source.objectId === accepted.acceptedObjectId
    && source.receiptHash === accepted.acceptedObjectReceiptHash
    && source.authorityHash === accepted.acceptedAuthorityHash
    && source.acceptedLineageHash === accepted.lineageHash;
}

function sameExpectedGit(
  bound: WorkflowManagedHostGitAuthority,
  expected: ManagedBootstrapExpectedGit,
): boolean {
  if (bound.kind !== expected.kind) return false;
  if (bound.kind === "absent" || bound.kind === "directory") return true;
  return expected.kind === "pointer"
    && bound.bytesBase64 === expected.bytesBase64
    && bound.hash === expected.hash
    && bound.gitDir === expected.gitDir;
}

async function assertBootstrapSourceStillBound(
  admission: ManagedBootstrapAdmission,
  binding: WorkflowBtrfsBootstrapSourceBinding,
): Promise<void> {
  const root = await fs.promises.lstat(admission.root, { bigint: true });
  if (
    !root.isDirectory()
    || root.isSymbolicLink()
    || root.ino.toString() !== binding.identity.inode
  ) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Host project root changed bootstrap identity",
    );
  }
  if (binding.gitAuthority.kind === "absent") return;
  const git = await fs.promises.lstat(
    path.join(admission.root, ".git"),
    { bigint: true },
  );
  if (
    git.isSymbolicLink()
    || git.ino.toString() !== binding.gitAuthority.identity.inode
    || (binding.gitAuthority.kind === "directory" && !git.isDirectory())
    || (binding.gitAuthority.kind === "pointer" && !git.isFile())
  ) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Host Git authority changed bootstrap identity",
    );
  }
}

function normalizeBootstrapIntent(
  input: unknown,
): WorkflowBtrfsBootstrapIntent {
  const value = objectRecord(input, "bootstrap intent");
  exactRecordKeys(value, [
    "bootstrapId",
    "bootstrapPolicyHash",
    "canonicalRoot",
    "createdAt",
    "cwdRelative",
    "expectedGit",
    "format",
    "formatVersion",
    "handoffPolicyHash",
    "intentHash",
    "objectId",
    "projectId",
    "role",
  ], "bootstrap intent");
  if (
    value.format !== "pi-workflow-btrfs-bootstrap-intent"
    || value.formatVersion !== 1
    || value.role !== "Q"
  ) {
    throw new TypeError("Bootstrap intent has another format");
  }
  assertPattern(value.bootstrapId, BOOTSTRAP_ID, "bootstrap id");
  assertPattern(value.projectId, PROJECT_ID, "bootstrap project id");
  assertPattern(value.objectId, OBJECT_ID, "bootstrap object id");
  if (
    value.objectId !== deriveWorkflowBootstrapObjectId(value.bootstrapId)
    || typeof value.canonicalRoot !== "string"
    || path.resolve(value.canonicalRoot) !== value.canonicalRoot
    || typeof value.cwdRelative !== "string"
    || !validBootstrapCwd(value.cwdRelative)
  ) {
    throw new TypeError("Bootstrap intent identity is invalid");
  }
  normalizeExpectedGit(value.expectedGit);
  assertCurrentPolicies(value);
  assertIsoTime(value.createdAt, "bootstrap creation time");
  assertHash(value.intentHash, "bootstrap intent hash");
  const { intentHash: _intentHash, ...body } = value;
  if (value.intentHash !== stableHash({
    format: "pi-workflow-btrfs-bootstrap-intent-hash",
    value: body,
  })) {
    throw new TypeError("Bootstrap intent hash changed");
  }
  return structuredClone(value) as unknown as WorkflowBtrfsBootstrapIntent;
}

function normalizeBootstrapReceipt(
  input: unknown,
): WorkflowBtrfsBootstrapReceipt {
  const value = objectRecord(input, "bootstrap receipt");
  exactRecordKeys(value, [
    "authority",
    "authorityHash",
    "bootstrapId",
    "bootstrapPolicyHash",
    "construction",
    "createdAt",
    "format",
    "formatVersion",
    "handoffPolicyHash",
    "inspection",
    "inspectionHash",
    "objectId",
    "projectId",
    "readOnly",
    "receiptHash",
    "role",
    "rootStateHash",
    "sourceBinding",
    "sourceBindingHash",
  ], "bootstrap receipt");
  if (
    value.format !== "pi-workflow-btrfs-bootstrap-receipt"
    || value.formatVersion !== 1
    || value.role !== "Q"
    || value.readOnly !== true
  ) {
    throw new TypeError("Bootstrap receipt has another format");
  }
  assertPattern(value.bootstrapId, BOOTSTRAP_ID, "bootstrap id");
  assertPattern(value.projectId, PROJECT_ID, "bootstrap project id");
  assertPattern(value.objectId, OBJECT_ID, "bootstrap object id");
  if (value.objectId !== deriveWorkflowBootstrapObjectId(value.bootstrapId)) {
    throw new TypeError("Bootstrap receipt object id changed");
  }
  const sourceBinding = normalizeBootstrapSourceBinding(value.sourceBinding);
  if (
    sourceBinding.projectId !== value.projectId
    || value.sourceBindingHash !== sourceBinding.bindingHash
  ) {
    throw new TypeError("Bootstrap source binding changed");
  }
  normalizeBootstrapConstruction(value.construction);
  const inspection = normalizeBootstrapInspection(value.inspection);
  const authority = proposalPhysicalAuthority(inspection);
  if (
    !inspection.readOnly
    || value.inspectionHash !== stableHash({
      format: "pi-workflow-btrfs-bootstrap-inspection",
      objectId: value.objectId,
      inspection,
    })
    || value.authorityHash !== proposalPhysicalAuthorityHash(authority)
    || stableJson(value.authority) !== stableJson(authority)
  ) {
    throw new TypeError("Bootstrap Q physical evidence changed");
  }
  assertHash(value.rootStateHash, "bootstrap root-state hash");
  assertCurrentPolicies(value);
  assertIsoTime(value.createdAt, "bootstrap receipt time");
  assertHash(value.receiptHash, "bootstrap receipt hash");
  const { receiptHash: _receiptHash, ...body } = value;
  if (value.receiptHash !== stableHash({
    format: "pi-workflow-btrfs-bootstrap-receipt-hash",
    value: body,
  })) {
    throw new TypeError("Bootstrap receipt hash changed");
  }
  return structuredClone(value) as unknown as WorkflowBtrfsBootstrapReceipt;
}

function normalizeBootstrapSourceBinding(
  input: unknown,
): WorkflowBtrfsBootstrapSourceBinding {
  const value = objectRecord(input, "bootstrap source binding");
  exactRecordKeys(value, [
    "bindingHash",
    "canonicalRoot",
    "cwdRelative",
    "format",
    "formatVersion",
    "gitAuthority",
    "identity",
    "projectId",
  ], "bootstrap source binding");
  if (
    value.format !== "pi-workflow-btrfs-bootstrap-source"
    || value.formatVersion !== 1
  ) {
    throw new TypeError("Bootstrap source binding has another format");
  }
  assertPattern(value.projectId, PROJECT_ID, "bootstrap source project id");
  if (
    typeof value.canonicalRoot !== "string"
    || path.resolve(value.canonicalRoot) !== value.canonicalRoot
    || workflowManagedHostProjectId(value.canonicalRoot) !== value.projectId
    || typeof value.cwdRelative !== "string"
    || !validBootstrapCwd(value.cwdRelative)
  ) {
    throw new TypeError("Bootstrap source path binding is invalid");
  }
  normalizeBootstrapIdentity(value.identity);
  normalizeBoundGit(value.gitAuthority);
  assertHash(value.bindingHash, "bootstrap source binding hash");
  const { bindingHash: _bindingHash, ...body } = value;
  if (value.bindingHash !== stableHash({
    format: "pi-workflow-btrfs-bootstrap-source-hash",
    value: body,
  })) {
    throw new TypeError("Bootstrap source binding hash changed");
  }
  return structuredClone(
    value,
  ) as unknown as WorkflowBtrfsBootstrapSourceBinding;
}

function normalizeBootstrapIdentity(
  input: unknown,
): BtrfsBootstrapSourceIdentity {
  const value = objectRecord(input, "bootstrap source identity");
  exactRecordKeys(value, [
    "deviceMajor",
    "deviceMinor",
    "gid",
    "inode",
    "mode",
    "mountId",
    "subvolumeId",
    "uid",
  ], "bootstrap source identity");
  for (const field of [
    "deviceMajor",
    "deviceMinor",
    "gid",
    "inode",
    "mountId",
    "subvolumeId",
    "uid",
  ]) {
    if (
      typeof value[field] !== "string"
      || !/^(?:0|[1-9][0-9]*)$/u.test(value[field])
    ) {
      throw new TypeError("Bootstrap source identity is invalid");
    }
    if (BigInt(value[field]) > 0xffff_ffff_ffff_ffffn) {
      throw new TypeError("Bootstrap source identity exceeds uint64");
    }
  }
  if (
    value.inode === "0"
    || value.mountId === "0"
    || BigInt(value.deviceMajor as string) > 0xffff_ffffn
    || BigInt(value.deviceMinor as string) > 0xffff_ffffn
    || !Number.isSafeInteger(value.mode)
    || (value.mode as number) < 0
    || (value.mode as number) > 0o7777
  ) {
    throw new TypeError("Bootstrap source identity is invalid");
  }
  return structuredClone(value) as unknown as BtrfsBootstrapSourceIdentity;
}

function normalizeExpectedGit(input: unknown): ManagedBootstrapExpectedGit {
  const value = objectRecord(input, "bootstrap expected Git state");
  if (value.kind === "absent" || value.kind === "directory") {
    exactRecordKeys(value, ["kind"], "bootstrap expected Git state");
    return { kind: value.kind };
  }
  exactRecordKeys(value, [
    "bytesBase64",
    "gitDir",
    "hash",
    "kind",
  ], "bootstrap expected Git state");
  if (
    value.kind !== "pointer"
    || typeof value.bytesBase64 !== "string"
    || typeof value.hash !== "string"
    || typeof value.gitDir !== "string"
  ) {
    throw new TypeError("Bootstrap expected Git state is invalid");
  }
  const bytes = canonicalBase64(value.bytesBase64, "Git pointer");
  if (
    bytes.length < 1
    || bytes.length > MAX_GIT_POINTER_BYTES
    || value.hash !== sha256(bytes)
    || path.resolve(value.gitDir) !== value.gitDir
  ) {
    throw new TypeError("Bootstrap expected Git pointer is invalid");
  }
  return structuredClone(value) as ManagedBootstrapExpectedGit;
}

function normalizeBoundGit(
  input: unknown,
): WorkflowManagedHostGitAuthority {
  const value = objectRecord(input, "bound host Git authority");
  if (value.kind === "absent") {
    exactRecordKeys(value, ["kind"], "bound host Git authority");
    return { kind: "absent" };
  }
  if (value.kind === "directory") {
    exactRecordKeys(
      value,
      ["identity", "kind"],
      "bound host Git authority",
    );
    return {
      kind: "directory",
      identity: normalizeBootstrapIdentity(value.identity),
    };
  }
  exactRecordKeys(value, [
    "bytesBase64",
    "gitDir",
    "hash",
    "identity",
    "kind",
  ], "bound host Git authority");
  if (
    value.kind !== "pointer"
    || typeof value.bytesBase64 !== "string"
    || typeof value.hash !== "string"
    || typeof value.gitDir !== "string"
  ) {
    throw new TypeError("Bound host Git authority is invalid");
  }
  const bytes = canonicalBase64(value.bytesBase64, "Git pointer");
  if (
    bytes.length < 1
    || bytes.length > MAX_GIT_POINTER_BYTES
    || value.hash !== sha256(bytes)
    || path.resolve(value.gitDir) !== value.gitDir
  ) {
    throw new TypeError("Bound host Git pointer is invalid");
  }
  return {
    kind: "pointer",
    identity: normalizeBootstrapIdentity(value.identity),
    bytesBase64: value.bytesBase64,
    hash: value.hash,
    gitDir: value.gitDir,
  };
}

function normalizeBootstrapConstruction(
  input: unknown,
): BtrfsBootstrapConstruction {
  const value = objectRecord(input, "bootstrap construction");
  exactRecordKeys(value, [
    "bytes",
    "directories",
    "entries",
    "files",
    "format",
    "manifestHash",
    "symlinks",
  ], "bootstrap construction");
  if (value.format !== "pi-workflow-btrfs-bootstrap-construction") {
    throw new TypeError("Bootstrap construction has another format");
  }
  const counts = [
    value.entries,
    value.directories,
    value.files,
    value.symlinks,
    value.bytes,
  ];
  if (counts.some(count =>
    typeof count !== "string" || !/^(?:0|[1-9][0-9]*)$/u.test(count))) {
    throw new TypeError("Bootstrap construction count is invalid");
  }
  const entries = BigInt(value.entries as string);
  const directories = BigInt(value.directories as string);
  const files = BigInt(value.files as string);
  const symlinks = BigInt(value.symlinks as string);
  if (
    entries < 1n
    || directories < 1n
    || entries !== directories + files + symlinks
    || entries > 100_000n
    || BigInt(value.bytes as string) > 4_294_967_296n
  ) {
    throw new TypeError("Bootstrap construction exceeds its limits");
  }
  assertHash(value.manifestHash, "bootstrap manifest hash");
  return structuredClone(value) as unknown as BtrfsBootstrapConstruction;
}

function normalizeBootstrapInspection(
  input: unknown,
): BtrfsSubvolumeInspection {
  const value = objectRecord(input, "bootstrap inspection");
  exactRecordKeys(value, [
    "changeTransaction",
    "creationTransaction",
    "filesystemUuid",
    "format",
    "generation",
    "metadataUuid",
    "parentUuid",
    "readOnly",
    "receivedUuid",
    "rootItemFlags",
    "subvolumeId",
    "subvolumeUuid",
  ], "bootstrap inspection");
  const inspection = structuredClone(
    value,
  ) as unknown as BtrfsSubvolumeInspection;
  btrfsPhysicalAuthority(inspection);
  if (
    !inspection.readOnly
    || inspection.parentUuid !== ZERO_BTRFS_UUID
    || inspection.receivedUuid !== ZERO_BTRFS_UUID
  ) {
    throw new TypeError("Bootstrap inspection is not immutable");
  }
  return inspection;
}

function normalizeAuxiliaryRootDeclaration(
  input: unknown,
): WorkflowAuxiliaryRootDeclaration {
  const value = objectRecord(input, "auxiliary-root declaration");
  exactRecordKeys(value, [
    "bootstrapPolicyHash",
    "declarationHash",
    "declaredAt",
    "format",
    "formatVersion",
    "handoffPolicyHash",
    "mappings",
    "projectId",
    "source",
    "transitionId",
    "writableBindingHash",
    "writableObjectId",
  ], "auxiliary-root declaration");
  if (
    value.format !== "pi-workflow-auxiliary-roots"
    || value.formatVersion !== 1
  ) {
    throw new TypeError("Auxiliary-root declaration has another format");
  }
  assertPattern(value.projectId, PROJECT_ID, "auxiliary project id");
  assertPattern(value.transitionId, TRANSITION_ID, "auxiliary transition id");
  normalizeProposalSource(value.source);
  assertPattern(value.writableObjectId, OBJECT_ID, "auxiliary W object id");
  assertHash(value.writableBindingHash, "auxiliary W binding hash");
  assertCurrentPolicies(value);
  assertIsoTime(value.declaredAt, "auxiliary declaration time");
  if (!Array.isArray(value.mappings)
    || value.mappings.length > MAX_AUXILIARY_ROOTS) {
    throw new TypeError("Auxiliary-root mappings exceed their limit");
  }
  const mappings = value.mappings.map(normalizeAuxiliaryMapping);
  for (let index = 0; index < mappings.length; index++) {
    if (
      stableJson(mappings[index]) !== stableJson(value.mappings[index])
      || (index > 0
        && compareUtf8(
          mappings[index - 1]!.semanticPath,
          mappings[index]!.semanticPath,
        ) >= 0)
    ) {
      throw new TypeError("Auxiliary-root mappings are not canonical");
    }
  }
  assertNoOverlappingMappings(mappings);
  assertHash(value.declarationHash, "auxiliary declaration hash");
  const { declarationHash: _declarationHash, ...body } = value;
  if (value.declarationHash !== stableHash({
    format: "pi-workflow-auxiliary-roots-hash",
    value: body,
  })) {
    throw new TypeError("Auxiliary-root declaration hash changed");
  }
  return structuredClone(value) as unknown as WorkflowAuxiliaryRootDeclaration;
}

function normalizeAuxiliaryMapping(
  input: unknown,
): WorkflowAuxiliaryRootDeclaration["mappings"][number] {
  const value = objectRecord(input, "auxiliary-root mapping");
  exactRecordKeys(
    value,
    ["access", "host", "mappingHash", "semanticPath"],
    "auxiliary-root mapping",
  );
  assertProposalPath(value.semanticPath, "auxiliary semantic path");
  if (
    isGitAuthorityProposalPath(value.semanticPath)
    || isWorkflowInternalProposalPath(value.semanticPath)
    || value.access !== "read-write"
  ) {
    throw new TypeError("Auxiliary semantic path is protected");
  }
  const host = normalizeAuxiliaryIdentity(value.host);
  assertHash(value.mappingHash, "auxiliary mapping hash");
  const core = {
    semanticPath: value.semanticPath,
    access: "read-write" as const,
    host,
  };
  if (value.mappingHash !== stableHash({
    format: "pi-workflow-auxiliary-root-mapping",
    value: core,
  })) {
    throw new TypeError("Auxiliary-root mapping hash changed");
  }
  return { ...core, mappingHash: value.mappingHash };
}

function normalizeAuxiliaryIdentity(
  input: unknown,
): WorkflowAuxiliaryRootIdentity {
  const value = objectRecord(input, "auxiliary-root identity");
  exactRecordKeys(value, [
    "canonicalPath",
    "device",
    "gid",
    "inode",
    "mode",
    "uid",
  ], "auxiliary-root identity");
  if (
    typeof value.canonicalPath !== "string"
    || path.resolve(value.canonicalPath) !== value.canonicalPath
    || typeof value.device !== "string"
    || typeof value.inode !== "string"
    || !/^[1-9][0-9]*$/u.test(value.device)
    || !/^[1-9][0-9]*$/u.test(value.inode)
    || !Number.isSafeInteger(value.mode)
    || (value.mode as number) < 0
    || (value.mode as number) > 0o7777
    || !Number.isSafeInteger(value.uid)
    || (value.uid as number) < 0
    || !Number.isSafeInteger(value.gid)
    || (value.gid as number) < 0
  ) {
    throw new TypeError("Auxiliary-root identity is invalid");
  }
  return structuredClone(value) as unknown as WorkflowAuxiliaryRootIdentity;
}

async function inspectAuxiliaryRoot(
  input: string,
): Promise<WorkflowAuxiliaryRootIdentity> {
  const canonicalPath = await realDirectory(input, "auxiliary root");
  const handle = await fs.promises.open(
    canonicalPath,
    fs.constants.O_RDONLY
      | fs.constants.O_DIRECTORY
      | fs.constants.O_NOFOLLOW,
  );
  try {
    const before = await handle.stat({ bigint: true });
    const linked = await fs.promises.lstat(canonicalPath, { bigint: true });
    const after = await handle.stat({ bigint: true });
    if (
      !before.isDirectory()
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.ctimeNs !== after.ctimeNs
      || before.dev !== linked.dev
      || before.ino !== linked.ino
      || !linked.isDirectory()
      || linked.isSymbolicLink()
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Auxiliary root changed while inspected",
      );
    }
    return {
      canonicalPath,
      device: before.dev.toString(),
      inode: before.ino.toString(),
      mode: Number(before.mode & 0o7777n),
      uid: Number(before.uid),
      gid: Number(before.gid),
    };
  } finally {
    await handle.close();
  }
}

function assertNoOverlappingMappings(
  mappings: WorkflowAuxiliaryRootDeclaration["mappings"],
): void {
  const hostPaths = new Set<string>();
  for (let index = 0; index < mappings.length; index++) {
    const current = mappings[index]!;
    if (hostPaths.has(current.host.canonicalPath)) {
      throw new TypeError("Auxiliary-root host paths contain duplicates");
    }
    hostPaths.add(current.host.canonicalPath);
    for (let other = 0; other < index; other++) {
      const prior = mappings[other]!;
      if (
        current.semanticPath.startsWith(`${prior.semanticPath}/`)
        || prior.semanticPath.startsWith(`${current.semanticPath}/`)
      ) {
        throw new TypeError("Auxiliary semantic paths overlap");
      }
      try {
        assertDisjointRoots(
          prior.host.canonicalPath,
          current.host.canonicalPath,
          "Auxiliary host roots overlap",
        );
      } catch (error) {
        throw new TypeError(
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }
}

async function assertControlledDirectory(
  input: string,
  label: string,
  allowRootCustody = false,
): Promise<void> {
  const [status, real] = await Promise.all([
    fs.promises.lstat(input),
    fs.promises.realpath(input),
  ]);
  if (
    !status.isDirectory()
    || status.isSymbolicLink()
    || real !== input
    || (status.mode & 0o7777) !== 0o700
    || !(
      (
        status.uid === WORKFLOW_PROPOSAL_STORAGE_UID
        && status.gid === WORKFLOW_PROPOSAL_STORAGE_GID
      )
      || (
        allowRootCustody
        && status.uid === 0
        && status.gid === 0
      )
    )
  ) {
    throw new WorkflowBtrfsObjectAuthorityError(`${label} is not controlled`);
  }
}

async function createControlledDirectory(
  input: string,
  label: string,
  allowRootCustody = false,
): Promise<void> {
  try {
    await fs.promises.mkdir(input, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  await assertControlledDirectory(input, label, allowRootCustody);
}

function assertDisjointRoots(
  leftInput: string,
  rightInput: string,
  message: string,
): void {
  const left = path.resolve(leftInput);
  const right = path.resolve(rightInput);
  const leftToRight = path.relative(left, right);
  const rightToLeft = path.relative(right, left);
  if (
    !leftToRight
    || (!leftToRight.startsWith(`..${path.sep}`)
      && leftToRight !== ".."
      && !path.isAbsolute(leftToRight))
    || (!rightToLeft.startsWith(`..${path.sep}`)
      && rightToLeft !== ".."
      && !path.isAbsolute(rightToLeft))
  ) {
    throw new WorkflowBtrfsObjectAuthorityError(message);
  }
}

async function writeCanonicalRecord<T>(
  target: string,
  value: T,
  normalize: (input: unknown) => T,
): Promise<void> {
  const normalized = normalize(value);
  const bytes = Buffer.from(`${stableJson(normalized)}\n`, "utf8");
  if (bytes.length > MAX_BOOTSTRAP_RECORD_BYTES) {
    throw new TypeError("Managed physical record exceeds its byte limit");
  }
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(
      target,
      fs.constants.O_WRONLY
        | fs.constants.O_CREAT
        | fs.constants.O_EXCL
        | fs.constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readCanonicalRecord(target, normalize);
    if (stableJson(existing) !== stableJson(normalized)) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Managed physical record changed immutable identity",
      );
    }
    return;
  }
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const parent = await fs.promises.open(
    path.dirname(target),
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
  );
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

async function readCanonicalRecord<T>(
  target: string,
  normalize: (input: unknown) => T,
): Promise<T> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  let bytes: Buffer;
  try {
    const before = await handle.stat({ bigint: true });
    if (
      !before.isFile()
      || before.isSymbolicLink()
      || before.nlink !== 1n
      || (before.mode & 0o7777n) !== 0o600n
      || before.uid !== BigInt(WORKFLOW_PROPOSAL_STORAGE_UID)
      || before.gid !== BigInt(WORKFLOW_PROPOSAL_STORAGE_GID)
      || before.size < 2n
      || before.size > BigInt(MAX_BOOTSTRAP_RECORD_BYTES)
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Managed physical record is unsafe",
      );
    }
    bytes = await handle.readFile();
    const [after, linked] = await Promise.all([
      handle.stat({ bigint: true }),
      fs.promises.lstat(target, { bigint: true }),
    ]);
    if (
      BigInt(bytes.length) !== before.size
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs
      || before.ctimeNs !== after.ctimeNs
      || after.dev !== linked.dev
      || after.ino !== linked.ino
      || !linked.isFile()
      || linked.isSymbolicLink()
    ) {
      throw new WorkflowBtrfsObjectAuthorityError(
        "Managed physical record changed while read",
      );
    }
  } finally {
    await handle.close();
  }
  const text = bytes.toString("utf8");
  if (
    !Buffer.from(text, "utf8").equals(bytes)
    || !text.endsWith("\n")
    || text.slice(0, -1).includes("\n")
  ) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Managed physical record encoding is invalid",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(0, -1));
  } catch (error) {
    throw new WorkflowBtrfsObjectAuthorityError(
      `Managed physical record JSON is invalid: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const normalized = normalize(parsed);
  if (`${stableJson(normalized)}\n` !== text) {
    throw new WorkflowBtrfsObjectAuthorityError(
      "Managed physical record is not canonical",
    );
  }
  return normalized;
}

async function readOptionalCanonicalRecord<T>(
  target: string,
  normalize: (input: unknown) => T,
): Promise<T | undefined> {
  try {
    return await readCanonicalRecord(target, normalize);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function assertCurrentPolicies(value: Record<string, unknown>): void {
  if (
    value.handoffPolicyHash !== PROPOSAL_HANDOFF_POLICY_HASH
    || value.bootstrapPolicyHash !== WORKFLOW_BTRFS_BOOTSTRAP_POLICY_HASH
  ) {
    throw new TypeError("Managed physical record uses another policy");
  }
}

function assertPattern(
  value: unknown,
  pattern: RegExp,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function assertHash(value: unknown, label: string): asserts value is string {
  assertPattern(value, HASH, label);
}

function assertIsoTime(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== "string"
    || !Number.isFinite(Date.parse(value))
    || new Date(value).toISOString() !== value
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
}

function objectRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} is not an object`);
  }
  return value as Record<string, unknown>;
}

function exactRecordKeys(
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
    throw new TypeError(`${label} contains unexpected fields`);
  }
}

function canonicalBase64(value: string, label: string): Buffer {
  if (value.length % 4 !== 0) {
    throw new TypeError(`${label} is not canonical base64`);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new TypeError(`${label} is not canonical base64`);
  }
  return bytes;
}

function validBootstrapCwd(value: string): boolean {
  if (
    !value
    || value.startsWith("/")
    || value.endsWith("/")
    || value.includes("\\")
  ) {
    return false;
  }
  if (value === ".") return true;
  return !value.split("/").some(component =>
    !component
    || component === "."
    || component === ".."
    || component === ".git"
    || component.startsWith(".pi-workflow-"));
}

function compareUtf8(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}
