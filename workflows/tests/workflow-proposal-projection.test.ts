import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkflowProposalDatabase,
} from "../src/persistence/run-database.js";
import {
  createProposalCommandAttempt,
  createProposalMessage,
  createProposalObservedInventory,
  createProposalPathState,
  createProposalPhysicalObjectReceipt,
  createProposalProtectedSet,
  createProposalPublicationReceipt,
  createProposalSelectionRevision,
  createProposalTransitionCommand,
  createProposalTransitionReservation,
  deriveProposalObjectBinding,
  type ProposalCommandKind,
  type ProposalCommandPayloads,
  type ProposalObservedInventory,
  type ProposalPathState,
  type ProposalPhysicalAuthority,
  type ProposalProtectedSet,
  type ProposalPublicationManifest,
  type ProposalSelectionRevision,
  type ProposalTransitionState,
} from "../src/proposals/handoff-contract.js";
import {
  createProposalProjectionPlan,
  inspectProposalProjection,
  publishProposalArtifacts,
  type ProposalProjectionInspector,
  type ProposalProjectionObjectView,
  type ProposalPublisher,
  type ProposalPublisherBoundaryEvidence,
} from "../src/proposals/projection.js";
import {
  PROPOSAL_PROJECTION_POLICY_HASH,
} from "../src/proposals/projection-policy.js";
import {
  WorkflowProposalProjectionService,
} from "../src/proposals/projection-service.js";
import {
  proposalPhysicalAuthorityHash,
  type WorkflowProposalBtrfsObject,
  type WorkflowProposalBtrfsObjectStore,
  type WorkflowProposalBtrfsSourceObject,
} from "../src/workspaces/btrfs-object-store.js";
import type {
  BtrfsImmutablePathIdentity,
  BtrfsImmutablePathState,
  BtrfsSubvolumeInspection,
} from "../src/workspaces/btrfs-native.js";
import { sha256, stableHash } from "../src/utils/hashes.js";

const at = "2026-08-04T12:00:00.000Z";
const roots: string[] = [];
const databases: WorkflowProposalDatabase[] = [];

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("trusted proposal projection plan", () => {
  it("expands exactly promoted state and binds one canonical native plan", () => {
    const fixture = selectionFixture();
    const result = createProposalProjectionPlan({
      selection: fixture.selection,
      inventory: fixture.inventory,
      protectedSet: fixture.protectedSet,
      candidateObject: fixture.candidate,
      finalObject: fixture.final,
      sourceObjectId: source().objectId,
      createdAt: at,
    });
    expect(PROPOSAL_PROJECTION_POLICY_HASH).toBe(
      "sha256:60ba4d2cf24a6609bdd741bf3e447c4edf5719ed912c2ed905d1969c6e7ef294",
    );
    expect(result.plan.entries.map(entry => entry.path)).toEqual([
      "lib",
      "lib/deep",
      "lib/deep/value.ts",
      "src/main.ts",
    ]);
    expect(result.plan.entries.map(entry => entry.path)).not.toContain(
      "cache/index",
    );
    expect(result.plan.entries.map(entry => entry.path)).not.toContain(
      ".git/config",
    );
    expect(result.plan.wireSha256).toBe(sha256(result.planBytes));
    expect(result.plan.projectionPolicyHash)
      .toBe(PROPOSAL_PROJECTION_POLICY_HASH);
    expect(result.planBytes.toString("utf8")).not.toContain("src/main.ts");
    expect(result.planBytes.toString("utf8"))
      .toContain(Buffer.from("src/main.ts").toString("base64"));
  });

  it("rejects missing ancestors, destructive overlap, and unadmitted modes", () => {
    const missing = structuralFixture({
      directoryDecision: "discard",
      fileDecision: "promote",
    });
    expect(() => projectFixture(missing)).toThrow(/required new ancestor/iu);

    const destructive = directoryReplacementFixture(false);
    expect(() => projectFixture(destructive))
      .toThrow(/does not select exact removal/iu);

    const unreadable = structuralFixture({
      directoryDecision: "promote",
      fileDecision: "promote",
      fileMode: 0o200,
    });
    expect(() => projectFixture(unreadable)).toThrow(/not promotable/iu);
  });

  it("rejects stale selection manifests before any publisher authority", () => {
    const fixture = selectionFixture();
    const staleCandidate = deriveProposalObjectBinding({
      transitionId: fixture.selection.transitionId,
      role: "C",
      selectionRevision: 2,
      selectionId: "selection_ffffffffffffffffffffffffffffffff",
      sourceObjectId: source().objectId,
    });
    expect(() => createProposalProjectionPlan({
      selection: fixture.selection,
      inventory: fixture.inventory,
      protectedSet: fixture.protectedSet,
      candidateObject: staleCandidate,
      finalObject: fixture.final,
      sourceObjectId: source().objectId,
      createdAt: at,
    })).toThrow(/binding|selection/iu);
  });
});

describe("trusted proposal projection inspection", () => {
  it("inspects only selected and required paths and derives unselected absence from construction", async () => {
    const fixture = selectionFixture();
    const { manifest, plan } = projectFixture(fixture);
    const qAuthority = authority("1", "1");
    const candidateAuthority = childAuthority(
      qAuthority,
      "c",
      "32",
    );
    const finalAuthority = childAuthority(
      candidateAuthority,
      "f",
      "33",
    );
    const finalReceipt = physicalReceipt(
      fixture.final,
      finalAuthority,
      true,
    );
    const candidateReceipt = physicalReceipt(
      fixture.candidate,
      candidateAuthority,
      false,
    );
    const publication = publicationFor(
      manifest,
      plan,
      candidateReceipt.authorityHash,
    );
    const boundary = boundaryFor(
      plan,
      candidateReceipt.authorityHash,
    );
    const inspector = new MemoryInspector(
      fixture.inventory,
      new Set(plan.entries.map(entry => entry.path)),
    );
    const root = await temporaryRoot("inspection");
    const result = await inspectProposalProjection({
      inspector,
      plan,
      inventory: fixture.inventory,
      publicationReceipt: publication,
      boundaryEvidence: boundary,
      source: objectView(source().objectId, qAuthority, true, root),
      proposal: objectView(
        fixture.inventory.proposalObjectId,
        authority("2", "2"),
        true,
        root,
      ),
      candidate: {
        objectId: fixture.candidate.objectId,
        path: root,
        receipt: {
          authority: candidateReceipt.authority,
          receiptHash: candidateReceipt.receiptHash,
          authorityHash: candidateReceipt.authorityHash,
          readOnly: false,
        },
      },
      final: {
        objectId: fixture.final.objectId,
        path: root,
        receipt: {
          authority: finalReceipt.authority,
          receiptHash: finalReceipt.receiptHash,
          authorityHash: finalReceipt.authorityHash,
          readOnly: true,
        },
      },
      evidencePath: path.join(root, "inspection.json"),
      inspectedAt: at,
    });
    expect(result.inspection).toMatchObject({
      outcome: "passed",
      selectedStatesMatch: true,
      unselectedProposalStateAbsent: true,
      globalTopologySupported: true,
    });
    expect(inspector.paths).not.toContain("cache/index");
    expect(inspector.paths).not.toContain(".git/config");
    expect(await fs.promises.readFile(
      path.join(root, "inspection.json"),
      "utf8",
    )).toContain(PROPOSAL_PROJECTION_POLICY_HASH);
  });
});

describe("proposal artifact publication", () => {
  it("publishes exact selected regular-file bytes outside C/F", async () => {
    const fixture = selectionFixture();
    const root = await temporaryRoot("artifacts");
    await fs.promises.writeFile(path.join(root, "report.json"), "new\n");
    const records: Array<Record<string, unknown>> = [];
    const store = {
      putFile: async (input: {
        filePath: string;
        mediaType: "application/json";
        metadata: Record<string, unknown>;
      }) => {
        const bytes = await fs.promises.readFile(input.filePath);
        records.push(input);
        return {
          bodyPath: input.filePath,
          record: {
            digest: sha256(bytes),
            runId: "run_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            kind: "proposal-published-artifact",
            mediaType: input.mediaType,
            bytes: bytes.length,
            bodyPath: "artifacts/body",
            metadata: input.metadata,
            createdAt: at,
          },
        };
      },
    };
    const published = await publishProposalArtifacts({
      store: store as never,
      selection: fixture.selection,
      inventory: fixture.inventory,
      proposalRoot: root,
      publishedAt: at,
    });
    expect(published.entries).toMatchObject([{
      name: "report",
      path: "report.json",
      mediaType: "application/json",
      digest: sha256(Buffer.from("new\n")),
    }]);
    expect(records).toHaveLength(1);
    expect(records[0]!.metadata).toMatchObject({
      selectionId: fixture.selection.selectionId,
      path: "report.json",
    });
    await expect(fs.promises.lstat(
      path.join(root, "src/main.ts"),
    )).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("physical projection coordinator", () => {
  it("constructs F as Q plus exactly S and stops before verification", async () => {
    const fixture = await serviceFixture("success");
    const result = await fixture.service.project({
      transitionId: fixture.state.reservation.transitionId,
      source: fixture.source,
      proposal: fixture.proposal,
      evidenceDirectory: fixture.evidence,
      publicationAttemptId:
        "publication_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(result.state.status).toBe("curating");
    expect(result.state.publicationReceipts).toHaveLength(1);
    expect(result.state.finalInspections).toHaveLength(1);
    expect(result.state.verifications).toEqual([]);
    expect(result.state.acknowledgements).toEqual([]);
    expect(result.state.settlement).toBeNull();
    await expect(fs.promises.readFile(
      path.join(result.final.path, "src/main.ts"),
      "utf8",
    )).resolves.toBe("export const value = 2;\n");
    await expect(fs.promises.readFile(
      path.join(result.final.path, "kept.txt"),
      "utf8",
    )).resolves.toBe("accepted\n");
    await expect(fs.promises.lstat(
      path.join(result.final.path, "cache/noise.log"),
    )).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.promises.lstat(
      path.join(result.final.path, ".git/config"),
    )).rejects.toMatchObject({ code: "ENOENT" });
    expect(result.finalInspection.outcome).toBe("passed");
  });

  it("retains an interrupted partial C and creates neither F nor publication evidence", async () => {
    const fixture = await serviceFixture("interrupted", true);
    await expect(fixture.service.project({
      transitionId: fixture.state.reservation.transitionId,
      source: fixture.source,
      proposal: fixture.proposal,
      evidenceDirectory: fixture.evidence,
      publicationAttemptId:
        "publication_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    })).rejects.toThrow(/injected publisher interruption/iu);
    const state = fixture.database.readProposalTransition(
      fixture.state.reservation.transitionId,
    )!;
    expect(state.objectReceipts.filter(entry => entry.role === "C"))
      .toHaveLength(1);
    expect(state.objectReceipts.filter(entry => entry.role === "F"))
      .toHaveLength(0);
    expect(state.publicationReceipts).toEqual([]);
    expect(state.finalInspections).toEqual([]);
    expect(await fs.promises.readFile(
      path.join(
        fixture.objectsRoot,
        state.selectionObjects.at(-1)!.candidateObject.objectId,
        "partial",
      ),
      "utf8",
    )).toBe("retained unresolved\n");
  });
});

function selectionFixture(): ProjectionFixture {
  const transitionId = "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const proposalObjectId = "obj_22222222222222222222222222222222";
  const absent = createProposalPathState({ kind: "absent" });
  const directory = directoryState(0o755, "d");
  const oldFile = fileState("old\n", 0o644, "o");
  const newFile = fileState("new\n", 0o644, "n");
  const inventory = createProposalObservedInventory({
    transitionId,
    sourceObjectId: source().objectId,
    proposalObjectId,
    collectorReceiptHash: hash("1"),
    parserReceiptHash: hash("2"),
    comparisonReceiptHash: hash("3"),
    entries: [
      { path: "src/main.ts", before: oldFile, after: newFile },
      { path: "lib", before: absent, after: directory },
      { path: "lib/deep", before: absent, after: directory },
      {
        path: "lib/deep/value.ts",
        before: absent,
        after: newFile,
      },
      { path: "cache/index", before: absent, after: newFile },
      { path: ".git/config", before: absent, after: newFile },
      { path: "report.json", before: absent, after: newFile },
    ],
    createdAt: at,
  });
  const byPath = new Map(inventory.entries.map(entry => [entry.path, entry]));
  const git = byPath.get(".git/config")!;
  const protectedSet = createProposalProtectedSet({
    inventory,
    entries: [{
      changeId: git.changeId,
      reasons: ["private-git-state"],
    }],
    createdAt: at,
  });
  const promoted = [
    "src/main.ts",
    "lib",
    "lib/deep",
    "lib/deep/value.ts",
  ].map(value => byPath.get(value)!);
  const selection = createProposalSelectionRevision({
    inventory,
    protectedSet,
    revision: 1,
    parentSelectionId: null,
    receiverSessionId: "session:receiver",
    projectDecisions: [
      {
        action: "promote",
        scope: "prefix",
        path: "lib",
        changeIds: promoted.slice(1).map(entry => entry.changeId),
        reason: "Promote the exact new library tree.",
      },
      {
        action: "promote",
        scope: "exact",
        path: "src/main.ts",
        changeIds: [promoted[0]!.changeId],
        reason: "Promote the source edit.",
      },
      {
        action: "discard",
        scope: "exact",
        path: "cache/index",
        changeIds: [byPath.get("cache/index")!.changeId],
        reason: "Discard cache noise.",
      },
      {
        action: "protected",
        scope: "exact",
        path: ".git/config",
        changeIds: [git.changeId],
        reason: "Private Git state is protected.",
      },
    ],
    artifactSelections: [{
      scope: "exact",
      path: "report.json",
      changeIds: [byPath.get("report.json")!.changeId],
      name: "report",
      mediaType: "application/json",
      reason: "Publish the report outside project state.",
    }],
    createdAt: at,
  });
  const candidate = deriveProposalObjectBinding({
    transitionId,
    role: "C",
    selectionRevision: 1,
    selectionId: selection.selectionId,
    sourceObjectId: source().objectId,
  });
  const final = deriveProposalObjectBinding({
    transitionId,
    role: "F",
    selectionRevision: 1,
    selectionId: selection.selectionId,
    sourceObjectId: candidate.objectId,
  });
  return { inventory, protectedSet, selection, candidate, final };
}

interface ProjectionFixture {
  inventory: ProposalObservedInventory;
  protectedSet: ProposalProtectedSet;
  selection: ProposalSelectionRevision;
  candidate: ReturnType<typeof deriveProposalObjectBinding>;
  final: ReturnType<typeof deriveProposalObjectBinding>;
}

function structuralFixture(options: {
  directoryDecision: "promote" | "discard";
  fileDecision: "promote" | "discard";
  fileMode?: number;
}): ProjectionFixture {
  const transitionId = "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const absent = createProposalPathState({ kind: "absent" });
  const inventory = createProposalObservedInventory({
    transitionId,
    sourceObjectId: source().objectId,
    proposalObjectId: "obj_22222222222222222222222222222222",
    collectorReceiptHash: hash("1"),
    parserReceiptHash: hash("2"),
    comparisonReceiptHash: hash("3"),
    entries: [
      { path: "new", before: absent, after: directoryState(0o755, "d") },
      {
        path: "new/file",
        before: absent,
        after: fileState(
          "value\n",
          options.fileMode ?? 0o644,
          "f",
        ),
      },
    ],
    createdAt: at,
  });
  const protectedSet = createProposalProtectedSet({
    inventory,
    entries: [],
    createdAt: at,
  });
  const selection = createProposalSelectionRevision({
    inventory,
    protectedSet,
    revision: 1,
    parentSelectionId: null,
    receiverSessionId: "session:receiver",
    projectDecisions: inventory.entries.map(entry => ({
      action: entry.path === "new"
        ? options.directoryDecision
        : options.fileDecision,
      scope: "exact",
      path: entry.path,
      changeIds: [entry.changeId],
      reason: "Exercise structural closure.",
    })),
    artifactSelections: [],
    createdAt: at,
  });
  return withObjects(inventory, protectedSet, selection);
}

function directoryReplacementFixture(
  selectDescendant: boolean,
): ProjectionFixture {
  const transitionId = "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const absent = createProposalPathState({ kind: "absent" });
  const inventory = createProposalObservedInventory({
    transitionId,
    sourceObjectId: source().objectId,
    proposalObjectId: "obj_22222222222222222222222222222222",
    collectorReceiptHash: hash("1"),
    parserReceiptHash: hash("2"),
    comparisonReceiptHash: hash("3"),
    entries: [
      {
        path: "tree",
        before: directoryState(0o755, "b"),
        after: fileState("replacement\n", 0o644, "a"),
      },
      {
        path: "tree/old",
        before: fileState("old\n", 0o644, "o"),
        after: absent,
      },
    ],
    createdAt: at,
  });
  const protectedSet = createProposalProtectedSet({
    inventory,
    entries: [],
    createdAt: at,
  });
  const selection = createProposalSelectionRevision({
    inventory,
    protectedSet,
    revision: 1,
    parentSelectionId: null,
    receiverSessionId: "session:receiver",
    projectDecisions: inventory.entries.map(entry => ({
      action: entry.path === "tree" || selectDescendant
        ? "promote" : "discard",
      scope: "exact",
      path: entry.path,
      changeIds: [entry.changeId],
      reason: "Exercise exact directory replacement.",
    })),
    artifactSelections: [],
    createdAt: at,
  });
  return withObjects(inventory, protectedSet, selection);
}

function withObjects(
  inventory: ProposalObservedInventory,
  protectedSet: ProposalProtectedSet,
  selection: ProposalSelectionRevision,
): ProjectionFixture {
  const candidate = deriveProposalObjectBinding({
    transitionId: inventory.transitionId,
    role: "C",
    selectionRevision: selection.revision,
    selectionId: selection.selectionId,
    sourceObjectId: inventory.sourceObjectId,
  });
  const final = deriveProposalObjectBinding({
    transitionId: inventory.transitionId,
    role: "F",
    selectionRevision: selection.revision,
    selectionId: selection.selectionId,
    sourceObjectId: candidate.objectId,
  });
  return { inventory, protectedSet, selection, candidate, final };
}

function projectFixture(fixture: ProjectionFixture) {
  return createProposalProjectionPlan({
    selection: fixture.selection,
    inventory: fixture.inventory,
    protectedSet: fixture.protectedSet,
    candidateObject: fixture.candidate,
    finalObject: fixture.final,
    sourceObjectId: source().objectId,
    createdAt: at,
  });
}

class MemoryInspector implements ProposalProjectionInspector {
  readonly executableHash = hash("i");
  readonly paths: string[] = [];
  private readonly entries: Map<string, ProposalObservedInventory["entries"][number]>;
  private readonly directory = directoryState(0o755, "d");

  constructor(
    inventory: ProposalObservedInventory,
    readonly selected: ReadonlySet<string>,
  ) {
    this.entries = new Map(inventory.entries.map(entry => [entry.path, entry]));
  }

  async inspectPath(
    object: ProposalProjectionObjectView,
    semanticPath: string,
  ): Promise<ProposalPathState> {
    this.paths.push(semanticPath);
    const entry = this.entries.get(semanticPath);
    if (!entry) return this.directory;
    if (object.objectId === source().objectId) return entry.before;
    return object.objectId.startsWith("obj_")
      && object.receipt.readOnly
      && object.objectId !== source().objectId
      ? this.selected.has(semanticPath) ? entry.after : entry.before
      : entry.after;
  }

  async inspectIdentity(
    object: ProposalProjectionObjectView,
    semanticPath: string,
  ): Promise<BtrfsImmutablePathIdentity> {
    return {
      format: "pi-workflow-btrfs-path-identity",
      kind: "file",
      inode: stableHash({ object: object.objectId, semanticPath })
        .slice(7, 23),
      subvolumeId: object.receipt.authority.subvolumeId,
      mountId: "1",
      deviceMajor: "1",
      deviceMinor: "1",
    };
  }

  async inspectRoot(): Promise<BtrfsImmutablePathState> {
    return rootState();
  }

  async childSubvolumeCount(): Promise<number> {
    return 0;
  }
}

async function serviceFixture(
  label: string,
  interrupt = false,
): Promise<{
  database: WorkflowProposalDatabase;
  state: ProposalTransitionState;
  service: WorkflowProposalProjectionService;
  source: WorkflowProposalBtrfsSourceObject & { path: string };
  proposal: {
    binding: ProposalTransitionState["reservation"]["proposalObject"];
    receipt: ReturnType<typeof createProposalPhysicalObjectReceipt>;
    path: string;
  };
  evidence: string;
  objectsRoot: string;
}> {
  const root = await temporaryRoot(`service-${label}`);
  const q = path.join(root, "Q");
  const p = path.join(root, "P");
  const objectsRoot = path.join(root, "objects");
  const evidence = path.join(root, "evidence");
  await Promise.all([
    fs.promises.mkdir(path.join(q, "src"), { recursive: true }),
    fs.promises.mkdir(path.join(p, "src"), { recursive: true }),
    fs.promises.mkdir(path.join(p, "cache"), { recursive: true }),
    fs.promises.mkdir(path.join(p, ".git"), { recursive: true }),
    fs.promises.mkdir(objectsRoot),
    fs.promises.mkdir(evidence, { mode: 0o700 }),
  ]);
  await Promise.all([
    fs.promises.writeFile(path.join(q, "src/main.ts"), "export const value = 1;\n"),
    fs.promises.writeFile(path.join(q, "kept.txt"), "accepted\n"),
    fs.promises.writeFile(path.join(p, "src/main.ts"), "export const value = 2;\n"),
    fs.promises.writeFile(path.join(p, "kept.txt"), "accepted\n"),
    fs.promises.writeFile(path.join(p, "cache/noise.log"), "noise\n"),
    fs.promises.writeFile(path.join(p, ".git/config"), "private\n"),
  ]);
  const database = WorkflowProposalDatabase.create(
    path.join(root, "proposal.sqlite"),
    { createdAt: at },
  );
  databases.push(database);
  database.registerManagedProject({
    projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    initialSource: source(),
    registeredAt: at,
  });
  let state = database.reserveProposalTransition(
    createProposalTransitionReservation({
      transitionId: "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      source: source(),
      producerTaskId: "task:projection",
      producerSessionId: "session:producer",
      reservedAt: at,
    }),
  );
  let sequence = 0;
  const apply = <K extends ProposalCommandKind>(
    kind: K,
    payload: ProposalCommandPayloads[K],
    inventoryArtifacts?: ReturnType<
      WorkflowProposalDatabase["stageProposalInventoryArtifacts"]
    >,
  ): void => {
    sequence++;
    const command = createProposalTransitionCommand({
      commandId: `command_${sequence.toString(16).padStart(32, "0")}`,
      transitionId: state.reservation.transitionId,
      expectedRevision: state.revision,
      kind,
      payload,
      issuedAt: at,
    });
    const result = database.applyProposalCommand({
      attempt: createProposalCommandAttempt({
        attemptId:
          `attempt_${sequence.toString(16).padStart(32, "0")}`,
        command,
        attemptedAt: at,
      }),
      ...(inventoryArtifacts ? { inventoryArtifacts } : {}),
    });
    if (result.attempt.outcome !== "applied") {
      throw new Error(`Fixture command failed: ${result.attempt.failureClass}`);
    }
    state = result.state;
  };
  const message = createProposalMessage({
    transitionId: state.reservation.transitionId,
    proposalObjectId: state.reservation.proposalObject.objectId,
    kind: "producer-handoff",
    senderRole: "producer",
    senderSessionId: state.reservation.producerSessionId,
    causalParentIds: [],
    body: {
      summary: "Project the source edit.",
      details: "Cache and private Git state are noise.",
      intendedPaths: [{ path: "src/main.ts", scope: "exact" }],
      artifactPaths: [],
      noisePaths: [
        { path: "cache", scope: "prefix" },
        { path: ".git", scope: "prefix" },
      ],
      checks: [],
      unresolvedQuestions: [],
    },
    createdAt: at,
  });
  apply("record-message", { message });
  const qAuthority = authority("1", "10");
  const pAuthority = {
    ...authority("2", "20"),
    filesystemUuid: qAuthority.filesystemUuid,
    metadataUuid: qAuthority.metadataUuid,
  };
  const pReceipt = physicalReceipt(
    state.reservation.proposalObject,
    pAuthority,
    true,
  );
  apply("record-object", { receipt: pReceipt });
  const beforeMain = fileState("export const value = 1;\n", 0o644, "1");
  const afterMain = fileState("export const value = 2;\n", 0o644, "2");
  const absent = createProposalPathState({ kind: "absent" });
  const noise = fileState("noise\n", 0o644, "n");
  const git = fileState("private\n", 0o644, "g");
  const inventory = createProposalObservedInventory({
    transitionId: state.reservation.transitionId,
    sourceObjectId: source().objectId,
    proposalObjectId: state.reservation.proposalObject.objectId,
    collectorReceiptHash: hash("4"),
    parserReceiptHash: hash("5"),
    comparisonReceiptHash: hash("6"),
    entries: [
      { path: "src/main.ts", before: beforeMain, after: afterMain },
      { path: "cache/noise.log", before: absent, after: noise },
      { path: ".git/config", before: absent, after: git },
    ],
    createdAt: at,
  });
  const byPath = new Map(inventory.entries.map(entry => [entry.path, entry]));
  const protectedSet = createProposalProtectedSet({
    inventory,
    entries: [{
      changeId: byPath.get(".git/config")!.changeId,
      reasons: ["private-git-state"],
    }],
    createdAt: at,
  });
  const staged = database.stageProposalInventoryArtifacts({
    inventory,
    protectedSet,
    createdAt: at,
  });
  apply("record-inventory", { inventory, protectedSet }, staged);
  const selection = createProposalSelectionRevision({
    inventory,
    protectedSet,
    revision: 1,
    parentSelectionId: null,
    receiverSessionId: "session:receiver",
    projectDecisions: [
      {
        action: "promote",
        scope: "exact",
        path: "src/main.ts",
        changeIds: [byPath.get("src/main.ts")!.changeId],
        reason: "Keep the source edit.",
      },
      {
        action: "discard",
        scope: "exact",
        path: "cache/noise.log",
        changeIds: [byPath.get("cache/noise.log")!.changeId],
        reason: "Discard cache noise.",
      },
      {
        action: "protected",
        scope: "exact",
        path: ".git/config",
        changeIds: [byPath.get(".git/config")!.changeId],
        reason: "Private Git state cannot enter F.",
      },
    ],
    artifactSelections: [],
    createdAt: at,
  });
  apply("record-selection", { selection });
  const sourceObject: WorkflowProposalBtrfsSourceObject & { path: string } = {
    objectId: source().objectId,
    role: "Q",
    authority: qAuthority,
    authorityHash: proposalPhysicalAuthorityHash(qAuthority),
    receiptHash: source().receiptHash,
    readOnly: true,
    path: q,
  };
  const objectStore = new FakeObjectStore(objectsRoot);
  const publisher = new FakePublisher(interrupt);
  const inspector = new FilesystemFixtureInspector(
    inventory,
    source().objectId,
    state.reservation.proposalObject.objectId,
  );
  const service = new WorkflowProposalProjectionService(
    database,
    objectStore as unknown as WorkflowProposalBtrfsObjectStore,
    publisher,
    inspector,
    undefined,
    (() => {
      let tick = 0;
      return () => new Date(Date.parse(at) + tick++ * 1_000);
    })(),
  );
  return {
    database,
    state,
    service,
    source: sourceObject,
    proposal: {
      binding: state.reservation.proposalObject,
      receipt: pReceipt,
      path: p,
    },
    evidence,
    objectsRoot,
  };
}

class FakeObjectStore {
  constructor(readonly root: string) {}

  async createSnapshot(input: {
    binding: ReturnType<typeof deriveProposalObjectBinding>;
    source: WorkflowProposalBtrfsSourceObject & { path?: string };
    createdAt: string;
  }): Promise<WorkflowProposalBtrfsObject> {
    const sourcePath = input.source.path;
    if (!sourcePath) throw new Error("Fake snapshot source has no path");
    const target = path.join(this.root, input.binding.objectId);
    await fs.promises.cp(sourcePath, target, {
      recursive: true,
      dereference: false,
    });
    const physical = childAuthority(
      input.source.authority,
      input.binding.role === "C" ? "c" : "f",
      input.binding.role === "C" ? "30" : "31",
    );
    const receipt = physicalReceipt(
      input.binding,
      physical,
      input.binding.expectedReadOnly,
      input.createdAt,
    );
    return {
      objectId: input.binding.objectId,
      role: input.binding.role,
      authority: physical,
      authorityHash: receipt.authorityHash,
      receiptHash: receipt.receiptHash,
      readOnly: receipt.readOnly,
      binding: input.binding,
      receipt,
      inspection: inspectionFor(physical, receipt.readOnly),
      snapshotIoctlErrno: 0,
      path: target,
    };
  }
}

class FakePublisher implements ProposalPublisher {
  constructor(readonly interrupt: boolean) {}

  async publish(input: Parameters<ProposalPublisher["publish"]>[0]) {
    if (this.interrupt) {
      await fs.promises.writeFile(
        path.join(input.candidate.path, "partial"),
        "retained unresolved\n",
      );
      throw new Error("injected publisher interruption");
    }
    const entries = [];
    let inode = 100;
    for (const entry of input.plan.entries) {
      const target = path.join(input.candidate.path, entry.path);
      const sourcePath = path.join(input.proposal.path, entry.path);
      if (entry.after.kind === "absent") {
        await fs.promises.rm(target, { recursive: true, force: true });
      } else if (entry.after.kind === "directory") {
        await fs.promises.mkdir(target, { recursive: true });
        await fs.promises.chmod(target, entry.after.mode);
      } else if (entry.after.kind === "symlink") {
        await fs.promises.rm(target, { recursive: true, force: true });
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.symlink(
          await fs.promises.readlink(sourcePath),
          target,
        );
      } else {
        const bytes = await fs.promises.readFile(sourcePath);
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.writeFile(target, bytes, {
          mode: entry.after.mode,
        });
        await fs.promises.chmod(target, entry.after.mode);
      }
      entries.push({
        pathBase64: Buffer.from(entry.path).toString("base64"),
        changeId: entry.changeId,
        beforeStateHash: entry.before.stateHash,
        sourceStateHash: entry.after.stateHash,
        resultStateHash: entry.after.stateHash,
        bytesCopied: entry.after.kind === "file"
          ? entry.after.bytes
          : entry.after.kind === "symlink"
            ? entry.after.targetBytes
            : 0,
        mode: entry.after.kind === "absent" ? null : entry.after.mode,
        sourceInode: entry.after.kind === "absent"
          ? null : String(inode++),
        resultInode: entry.after.kind === "absent"
          ? null : String(inode++),
        sourceContentHash: entry.after.kind === "file"
          ? entry.after.contentHash
          : entry.after.kind === "symlink"
            ? entry.after.targetHash
            : null,
        resultContentHash: entry.after.kind === "file"
          ? entry.after.contentHash
          : entry.after.kind === "symlink"
            ? entry.after.targetHash
            : null,
      });
    }
    const nativeReceipt = {
      format: "pi-workflow-native-publication" as const,
      formatVersion: 1 as const,
      transitionId: input.plan.transitionId,
      selectionId: input.plan.selectionId,
      publicationAttemptId: input.publicationAttemptId,
      manifestHash: input.plan.manifestHash,
      projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
      planSha256: input.plan.wireSha256,
      proposalObjectId: input.plan.proposalObjectId,
      candidateObjectId: input.candidate.objectId,
      proposalSubvolumeId: input.proposal.receipt.authority.subvolumeId,
      candidateSubvolumeId: input.candidate.authority.subvolumeId,
      publisherNamespacePid: "1",
      entries,
      aggregateBytesCopied: entries.reduce(
        (total, entry) => total + entry.bytesCopied,
        0,
      ),
      synchronized: true as const,
      complete: true as const,
      productionAdmission: false as const,
    };
    const boundaryBody = {
      format: "pi-workflow-publisher-boundary-evidence" as const,
      formatVersion: 1 as const,
      transitionId: input.plan.transitionId,
      selectionId: input.plan.selectionId,
      publicationAttemptId: input.publicationAttemptId,
      unit: projectionUnit(input.plan),
      publisherHostPid: "100",
      publisherExecutableHash: hash("p"),
      runnerExecutableHash: hash("r"),
      idmapExecutableHash: hash("m"),
      candidateAuthorityHash:
        proposalPhysicalAuthorityHash(input.candidate.authority),
      planHash: input.plan.planHash,
      planSha256: input.plan.wireSha256,
      nativeReceiptHash: stableHash(nativeReceipt),
      credentialsHash: hash("c"),
      mountEvidenceHash: hash("v"),
      projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
      publisherAbsent: true as const,
      unitCollected: true as const,
      viewsDetached: true as const,
      writesConfinedToManifest: true as const,
      checkedAt: input.completedAt,
      productionAdmission: false as const,
    };
    return {
      nativeReceipt,
      boundaryEvidence: {
        ...boundaryBody,
        evidenceHash: stableHash({
          format: "pi-workflow-publisher-boundary-evidence-hash",
          value: boundaryBody,
        }),
      },
    };
  }
}

class FilesystemFixtureInspector implements ProposalProjectionInspector {
  readonly executableHash = hash("i");
  readonly entries: Map<string, ProposalObservedInventory["entries"][number]>;

  constructor(
    inventory: ProposalObservedInventory,
    readonly sourceId: string,
    readonly proposalId: string,
  ) {
    this.entries = new Map(inventory.entries.map(entry => [entry.path, entry]));
  }

  async inspectPath(
    object: ProposalProjectionObjectView,
    semanticPath: string,
  ): Promise<ProposalPathState> {
    const expected = this.entries.get(semanticPath);
    if (expected) {
      if (object.objectId === this.sourceId) return expected.before;
      if (object.objectId === this.proposalId) return expected.after;
      const exists = await pathExists(path.join(object.path, semanticPath));
      if (!exists) return createProposalPathState({ kind: "absent" });
      const bytes = await fs.promises.readFile(
        path.join(object.path, semanticPath),
      );
      if (
        expected.after.kind === "file"
        && sha256(bytes) === expected.after.contentHash
      ) return expected.after;
      return expected.before;
    }
    return directoryState(0o755, "d");
  }

  async inspectIdentity(
    object: ProposalProjectionObjectView,
    semanticPath: string,
  ): Promise<BtrfsImmutablePathIdentity> {
    return {
      format: "pi-workflow-btrfs-path-identity",
      kind: "file",
      inode: stableHash({ object: object.objectId, semanticPath })
        .slice(7, 23),
      subvolumeId: object.receipt.authority.subvolumeId,
      mountId: "1",
      deviceMajor: "1",
      deviceMinor: "1",
    };
  }

  async inspectRoot(): Promise<BtrfsImmutablePathState> {
    return rootState();
  }

  async childSubvolumeCount(): Promise<number> {
    return 0;
  }
}

function publicationFor(
  manifest: ProposalPublicationManifest,
  plan: ReturnType<typeof createProposalProjectionPlan>["plan"],
  candidateAuthorityHash: string,
) {
  return createProposalPublicationReceipt({
    publicationAttemptId:
      "publication_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    manifest,
    publisherExecutableHash: hash("p"),
    candidateAuthorityHash,
    entries: plan.entries.map(entry => ({
      path: entry.path,
      changeId: entry.changeId,
      beforeStateHash: entry.before.stateHash,
      sourceStateHash: entry.after.stateHash,
      resultStateHash: entry.after.stateHash,
      bytesCopied: entry.after.kind === "file"
        ? entry.after.bytes
        : entry.after.kind === "symlink"
          ? entry.after.targetBytes
          : 0,
      mode: entry.after.kind === "absent" ? null : entry.after.mode,
    })),
    processEvidenceHash: boundaryFor(plan, candidateAuthorityHash)
      .evidenceHash,
    completedAt: at,
  });
}

function boundaryFor(
  plan: ReturnType<typeof createProposalProjectionPlan>["plan"],
  candidateAuthorityHash: string,
): ProposalPublisherBoundaryEvidence {
  const body = {
    format: "pi-workflow-publisher-boundary-evidence" as const,
    formatVersion: 1 as const,
    transitionId: plan.transitionId,
    selectionId: plan.selectionId,
    publicationAttemptId:
      "publication_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    unit: projectionUnit(plan),
    publisherHostPid: "1",
    publisherExecutableHash: hash("p"),
    runnerExecutableHash: hash("r"),
    idmapExecutableHash: hash("m"),
    candidateAuthorityHash,
    planHash: plan.planHash,
    planSha256: plan.wireSha256,
    nativeReceiptHash: hash("n"),
    credentialsHash: hash("c"),
    mountEvidenceHash: hash("v"),
    projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
    publisherAbsent: true as const,
    unitCollected: true as const,
    viewsDetached: true as const,
    writesConfinedToManifest: true as const,
    checkedAt: at,
    productionAdmission: false as const,
  };
  return {
    ...body,
    evidenceHash: stableHash({
      format: "pi-workflow-publisher-boundary-evidence-hash",
      value: body,
    }),
  };
}

function projectionUnit(
  plan: ReturnType<typeof createProposalProjectionPlan>["plan"],
): string {
  return `pi-workflow-publisher-${
    plan.transitionId.slice("transition_".length)
  }-${plan.selectionId.slice(
    "selection_".length,
    "selection_".length + 8,
  )}.service`;
}

function physicalReceipt(
  binding: ReturnType<typeof deriveProposalObjectBinding>,
  physical: ProposalPhysicalAuthority,
  readOnly: boolean,
  createdAt = at,
) {
  return createProposalPhysicalObjectReceipt({
    binding,
    authority: physical,
    readOnly,
    inspectionHash: stableHash({ binding: binding.bindingHash, physical }),
    createdAt,
  });
}

function objectView(
  objectId: string,
  physical: ProposalPhysicalAuthority,
  readOnly: boolean,
  root: string,
): ProposalProjectionObjectView {
  return {
    objectId,
    path: root,
    receipt: {
      authority: physical,
      receiptHash: hash("x"),
      authorityHash: proposalPhysicalAuthorityHash(physical),
      readOnly,
    },
  };
}

function fileState(
  text: string,
  mode: number,
  metadataSeed: string,
): ProposalPathState {
  const bytes = Buffer.from(text);
  return createProposalPathState({
    kind: "file",
    mode,
    bytes: bytes.length,
    contentHash: sha256(bytes),
    metadataHash: hash(metadataSeed),
    linkCount: 1,
    sparse: false,
  });
}

function directoryState(mode: number, metadataSeed: string): ProposalPathState {
  return createProposalPathState({
    kind: "directory",
    mode,
    metadataHash: hash(metadataSeed),
  });
}

function rootState(): BtrfsImmutablePathState {
  return {
    format: "pi-workflow-btrfs-path-state",
    kind: "directory",
    mode: 0o755,
    uid: "1000",
    gid: "1000",
    linkCount: "2",
    statxAttributes: "0",
    statxAttributeMask: "0",
    xattrVisibility: "caller",
    xattrs: [],
    inodeFlags: "0",
    fsxFlags: "0",
    projectId: "0",
    extentSizeHint: "0",
    cowExtentSizeHint: "0",
  };
}

function source() {
  const physical = authority("1", "10");
  return {
    role: "Q" as const,
    objectId: "obj_11111111111111111111111111111111",
    receiptHash: hash("q"),
    authorityHash: proposalPhysicalAuthorityHash(physical),
    acceptedLineageHash: hash("l"),
    readOnly: true as const,
  };
}

function childAuthority(
  parent: ProposalPhysicalAuthority,
  seed: string,
  subvolumeId: string,
): ProposalPhysicalAuthority {
  return {
    ...authority(seed, subvolumeId),
    filesystemUuid: parent.filesystemUuid,
    metadataUuid: parent.metadataUuid,
    parentUuid: parent.subvolumeUuid,
  };
}

function authority(seed: string, subvolumeId: string): ProposalPhysicalAuthority {
  const uuid = `${seed.repeat(8)}-${seed.repeat(4)}-${
    seed.repeat(4)}-${seed.repeat(4)}-${seed.repeat(12)}`;
  return {
    filesystemUuid: uuid,
    metadataUuid: uuid,
    subvolumeUuid: uuid,
    parentUuid: "00000000-0000-0000-0000-000000000000",
    receivedUuid: "00000000-0000-0000-0000-000000000000",
    subvolumeId,
    generation: "1",
  };
}

function inspectionFor(
  physical: ProposalPhysicalAuthority,
  readOnly: boolean,
): BtrfsSubvolumeInspection {
  return {
    format: "pi-workflow-btrfs-inspection",
    filesystemUuid: physical.filesystemUuid,
    metadataUuid: physical.metadataUuid,
    subvolumeUuid: physical.subvolumeUuid,
    parentUuid: physical.parentUuid,
    receivedUuid: physical.receivedUuid,
    readOnly,
    subvolumeId: physical.subvolumeId,
    generation: physical.generation,
    changeTransaction: "1",
    creationTransaction: "1",
    rootItemFlags: readOnly ? "1" : "0",
  };
}

function hash(value: string): string {
  return sha256(Buffer.from(value, "utf8"));
}

async function temporaryRoot(label: string): Promise<string> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), `proposal-projection-${label}-`),
  );
  roots.push(root);
  return root;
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
