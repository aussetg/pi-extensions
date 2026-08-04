import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  WorkflowProposalDatabase,
} from "../src/persistence/run-database.js";
import {
  PROPOSAL_HANDOFF_POLICY_HASH,
  createProposalTransitionReservation,
  deriveProposalObjectBinding,
} from "../src/proposals/handoff-contract.js";
import {
  BtrfsNativeHelper,
  BtrfsNativeHelperError,
} from "../src/workspaces/btrfs-native.js";
import {
  WORKFLOW_BTRFS_BOOTSTRAP_POLICY_HASH,
  WorkflowManagedBtrfsProjectStorage,
  deriveWorkflowBootstrapObjectId,
  type WorkflowBtrfsBootstrapFaultPoint,
} from "../src/workspaces/btrfs-project-storage.js";
import {
  removeWorkflowTestTree,
} from "./workflow-btrfs-fixture.js";
import {
  WorkflowProposalBtrfsPhysicalObserver,
} from "../src/workspaces/btrfs-object-store.js";
import {
  openWorkflowProposalProject,
} from "../src/proposals/project-service.js";

const execute = promisify(execFile);
const helper = new BtrfsNativeHelper();
const roots: string[] = [];
const databases: WorkflowProposalDatabase[] = [];
const at = "2026-08-01T20:00:00.000Z";

afterEach(async () => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0).reverse()) {
    await removeWorkflowTestTree(root);
  }
});

describe("managed proposal bootstrap", () => {
  it("shares one project authority across coordinator reopen", async () => {
    const root = await temporaryRoot("project-service");
    const source = path.join(root, "source");
    const cwd = path.join(source, "src");
    const agentDir = path.join(root, "agent");
    await fs.promises.mkdir(cwd, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(path.join(cwd, "value"), "initial\n");
    const signal = new AbortController().signal;
    const first = await openWorkflowProposalProject({
      projectRoot: source,
      projectCwd: cwd,
      agentDir,
      helper,
      now: () => new Date(at),
      signal,
    });
    const firstIdentity = {
      projectId: first.projectId,
      objectId: first.managed!.object.objectId,
      lineage: first.database.readAcceptedLineage(first.projectId),
    };
    first.database.close();
    const reopened = await openWorkflowProposalProject({
      projectRoot: source,
      projectCwd: cwd,
      agentDir,
      helper,
      now: () => new Date(at),
      signal,
    });
    databases.push(reopened.database);
    expect({
      projectId: reopened.projectId,
      objectId: reopened.managed!.object.objectId,
      lineage: reopened.database.readAcceptedLineage(reopened.projectId),
    }).toEqual(firstIdentity);
  });

  it("constructs immutable Q from an ordinary host directory with fresh admitted state", async () => {
    const fixture = await createFixture("admitted");
    const { source } = fixture;
    const sourceFile = path.join(source, "src", "program");
    await fs.promises.mkdir(path.dirname(sourceFile), { mode: 0o750 });
    await fs.promises.writeFile(sourceFile, "echo managed\n", { mode: 0o755 });
    await fs.promises.chmod(sourceFile, 0o6755);
    await execute("setfattr", [
      "-n",
      "user.bootstrap",
      "-v",
      "not-copied",
      sourceFile,
    ]);
    await execute("setfacl", ["-m", "u:65534:r--", sourceFile]);
    await execute("setfacl", [
      "-m",
      "d:u::rwx,d:g::r-x,d:o::---",
      path.dirname(sourceFile),
    ]);
    const hardLink = path.join(source, "src", "program-hardlink");
    await fs.promises.link(sourceFile, hardLink);
    await fs.promises.writeFile(
      path.join(source, "src", "large.bin"),
      Buffer.alloc(1024 * 1024, 0x5a),
      { mode: 0o640 },
    );
    await fs.promises.symlink(
      "program",
      path.join(source, "src", "program-link"),
    );
    await fs.promises.mkdir(path.join(source, ".git"), { mode: 0o700 });
    await fs.promises.writeFile(
      path.join(source, ".git", "config"),
      "[credential]\n\thelper = secret\n",
    );
    await fs.promises.writeFile(
      path.join(source, ".gitignore"),
      "cache/\n",
    );

    await expect(helper.inspect(source)).rejects.toMatchObject({
      operation: "inspect",
      errno: 22,
    } satisfies Partial<BtrfsNativeHelperError>);
    const bootstrapId = "bootstrap_11111111111111111111111111111111";
    const managed = await fixture.storage.bootstrap({
      projectRoot: source,
      projectCwd: path.join(source, "src"),
      bootstrapId,
      createdAt: at,
    });
    expect(managed).toMatchObject({
      project: {
        projectId: managed.receipt.projectId,
        initialSource: managed.source,
        policyHash: PROPOSAL_HANDOFF_POLICY_HASH,
      },
      receipt: {
        bootstrapId,
        objectId: deriveWorkflowBootstrapObjectId(bootstrapId),
        role: "Q",
        readOnly: true,
        bootstrapPolicyHash: WORKFLOW_BTRFS_BOOTSTRAP_POLICY_HASH,
        sourceBinding: {
          canonicalRoot: source,
          cwdRelative: "src",
          gitAuthority: { kind: "directory" },
        },
        construction: {
          files: "4",
          symlinks: "1",
          manifestHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        },
      },
      object: {
        role: "Q",
        readOnly: true,
      },
    });
    expect(managed.root.startsWith(fixture.storageRoot)).toBe(true);
    expect(managed.cwd).toBe(path.join(managed.root, "src"));
    await expect(fs.promises.readFile(
      path.join(managed.cwd, "program"),
      "utf8",
    )).resolves.toBe("echo managed\n");
    await expect(fs.promises.lstat(
      path.join(managed.root, ".git"),
    )).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.promises.readFile(
      path.join(managed.root, ".gitignore"),
      "utf8",
    )).resolves.toBe("cache/\n");

    const [sourceStatus, copiedStatus, copiedHardLink] = await Promise.all([
      fs.promises.lstat(sourceFile, { bigint: true }),
      fs.promises.lstat(
        path.join(managed.cwd, "program"),
        { bigint: true },
      ),
      fs.promises.lstat(
        path.join(managed.cwd, "program-hardlink"),
        { bigint: true },
      ),
    ]);
    expect(copiedStatus.ino).not.toBe(sourceStatus.ino);
    expect(copiedHardLink.ino).not.toBe(copiedStatus.ino);
    expect(copiedStatus.nlink).toBe(1n);
    expect(copiedHardLink.nlink).toBe(1n);
    expect(Number(copiedStatus.mode & 0o7777n)).toBe(0o755);
    const xattrs = await execute("getfattr", [
      "--absolute-names",
      "-d",
      "-m",
      "-",
      path.join(managed.cwd, "program"),
    ]);
    expect(xattrs.stdout).not.toContain("user.bootstrap");
    expect(xattrs.stdout).not.toContain("system.posix_acl");
    const extents = await execute("filefrag", [
      "-v",
      path.join(managed.cwd, "large.bin"),
    ]);
    expect(extents.stdout).not.toMatch(/\bshared\b/u);
    expect((await helper.inspect(managed.root)).readOnly).toBe(true);
    expect(await helper.children(managed.root)).toEqual({
      hasChildren: false,
      visibleCount: 0,
    });
    expect(await fixture.storage.reconcileBootstrap()).toMatchObject([{
      bootstrapId,
      classification: "referenced",
      objectExists: true,
      receiptExists: true,
      readOnly: true,
    }]);

    fixture.database.close();
    databases.splice(databases.indexOf(fixture.database), 1);
    const reopened = WorkflowProposalDatabase.open(fixture.databasePath);
    databases.push(reopened);
    const reopenedStorage = new WorkflowManagedBtrfsProjectStorage(
      fixture.storageRoot,
      reopened,
    );
    await expect(reopenedStorage.bootstrap({
      projectRoot: source,
      projectCwd: path.join(source, "src"),
      createdAt: at,
    })).resolves.toEqual(managed);
    await fs.promises.rename(
      path.join(source, ".git"),
      path.join(source, ".git-original"),
    );
    await fs.promises.mkdir(path.join(source, ".git"), { mode: 0o700 });
    await expect(reopenedStorage.bootstrap({
      projectRoot: source,
      projectCwd: path.join(source, "src"),
      createdAt: at,
    })).rejects.toThrow("changed bootstrap identity");
  }, 30_000);

  it("omits an external Git pointer and supports a disposable credential-free GIT_DIR", async () => {
    const fixture = await createFixture("git-pointer");
    const externalGit = path.join(fixture.root, "external.git");
    await execute("git", ["init", "--bare", externalGit], {
      env: cleanGitEnvironment(),
    });
    await fs.promises.writeFile(
      path.join(fixture.source, ".git"),
      "gitdir: ../external.git\n",
    );
    await fs.promises.writeFile(
      path.join(fixture.source, "tracked.txt"),
      "working tree\n",
    );
    const managed = await fixture.storage.bootstrap({
      projectRoot: fixture.source,
      projectCwd: fixture.source,
      bootstrapId: "bootstrap_22222222222222222222222222222222",
      createdAt: at,
    });
    expect(managed.receipt.sourceBinding.gitAuthority).toMatchObject({
      kind: "pointer",
      gitDir: externalGit,
      hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    await expect(fs.promises.lstat(
      path.join(managed.root, ".git"),
    )).rejects.toMatchObject({ code: "ENOENT" });

    const disposableGit = path.join(fixture.root, "disposable.git");
    await execute("git", ["init", "--bare", disposableGit], {
      env: cleanGitEnvironment(),
    });
    const status = await execute("git", [
      "-c",
      "credential.helper=",
      "-c",
      "core.hooksPath=/dev/null",
      `--git-dir=${disposableGit}`,
      `--work-tree=${managed.root}`,
      "status",
      "--porcelain",
    ], { env: cleanGitEnvironment() });
    expect(status.stdout).toContain("tracked.txt");
    expect(path.relative(managed.root, disposableGit).startsWith(".."))
      .toBe(true);
  }, 30_000);

  it("enforces exact Q/W/P/C/F snapshot role edges", async () => {
    const fixture = await createFixture("roles");
    await fs.promises.writeFile(
      path.join(fixture.source, "value"),
      "Q\n",
    );
    const managed = await fixture.storage.bootstrap({
      projectRoot: fixture.source,
      projectCwd: fixture.source,
      bootstrapId: "bootstrap_33333333333333333333333333333333",
      createdAt: at,
    });
    const reservation = createProposalTransitionReservation({
      transitionId: "transition_33333333333333333333333333333333",
      projectId: managed.project.projectId,
      source: managed.source,
      producerTaskId: "task:bootstrap-role-test",
      producerSessionId: "session:bootstrap-role-test",
      reservedAt: at,
    });
    fixture.database.reserveProposalTransition(reservation);
    const objects = fixture.storage.objects;
    const writable = await objects.createSnapshot({
      binding: reservation.writableObject,
      source: managed.object,
      createdAt: at,
    });
    await fs.promises.writeFile(path.join(writable.path, "value"), "W\n");
    await objects.validateObject({
      binding: writable.binding,
      receipt: writable.receipt,
    });
    const proposal = await objects.createSnapshot({
      binding: reservation.proposalObject,
      source: writable,
      createdAt: at,
    });
    const candidateBinding = deriveProposalObjectBinding({
      transitionId: reservation.transitionId,
      role: "C",
      selectionRevision: 1,
      selectionId: "selection_33333333333333333333333333333333",
      sourceObjectId: managed.source.objectId,
    });
    const finalBinding = deriveProposalObjectBinding({
      transitionId: reservation.transitionId,
      role: "F",
      selectionRevision: 1,
      selectionId: "selection_33333333333333333333333333333333",
      sourceObjectId: candidateBinding.objectId,
    });
    const candidate = await objects.createSnapshot({
      binding: candidateBinding,
      source: managed.object,
      createdAt: at,
    });
    await fs.promises.writeFile(path.join(candidate.path, "selected"), "C\n");
    const final = await objects.createSnapshot({
      binding: finalBinding,
      source: candidate,
      createdAt: at,
    });
    const observed = await new WorkflowProposalBtrfsPhysicalObserver(
      fixture.storageRoot,
      helper,
      () => new Date(at),
    ).observe({
      snapshot: fixture.database.snapshotProposalDatabase(),
    });
    expect(observed.transitions).toHaveLength(1);
    expect(observed.transitions[0]!.objects.map(entry => entry.objectId).sort())
      .toEqual([
        reservation.writableObject.objectId,
        reservation.proposalObject.objectId,
      ].sort());
    expect(observed.orphanedObjects.map(entry => entry.objectId).sort())
      .toEqual([candidate.objectId, final.objectId].sort());
    expect(observed.acceptedObjects).toEqual([{
      projectId: managed.project.projectId,
      objectId: managed.source.objectId,
      exists: true,
      readOnly: true,
      receiptHash: managed.source.receiptHash,
      authorityHash: managed.source.authorityHash,
    }]);
    expect(observed.accounting).toHaveLength(5);
    expect(observed.accounting?.every(entry =>
      entry.sizeComplete && BigInt(entry.logicalBytes) > 0n)).toBe(true);
    expect(observed.storage?.exhausted).toBe(false);
    const reconciled = fixture.database.reconcileProposalStartup(
      observed,
      at,
    );
    expect(reconciled.acceptedRecoveries).toMatchObject([{
      projectId: managed.project.projectId,
      objectId: managed.source.objectId,
      classification: "accepted",
    }]);
    expect(reconciled.recoveries.map(entry => entry.classification))
      .toContain("unresolved-physical-work");

    expect([
      managed.object.role,
      writable.role,
      proposal.role,
      candidate.role,
      final.role,
    ]).toEqual(["Q", "W", "P", "C", "F"]);
    expect([
      managed.object.readOnly,
      writable.readOnly,
      proposal.readOnly,
      candidate.readOnly,
      final.readOnly,
    ]).toEqual([true, false, true, false, true]);
    await expect(fs.promises.readFile(
      path.join(proposal.path, "value"),
      "utf8",
    )).resolves.toBe("W\n");
    await expect(objects.validateObject({
      binding: proposal.binding,
      receipt: proposal.receipt,
    })).resolves.toMatchObject({ readOnly: true });
    await expect(objects.validateObject({
      binding: final.binding,
      receipt: final.receipt,
    })).resolves.toMatchObject({ readOnly: true });
    await expect(objects.createSnapshot({
      binding: reservation.proposalObject,
      source: managed.object,
      createdAt: at,
    })).rejects.toThrow("exact role edge");
  }, 30_000);

  it("records only explicit epoch-scoped auxiliary roots", async () => {
    const fixture = await createFixture("auxiliary");
    await fs.promises.writeFile(
      path.join(fixture.source, ".gitignore"),
      "implicit-cache/\n",
    );
    const managed = await fixture.storage.bootstrap({
      projectRoot: fixture.source,
      projectCwd: fixture.source,
      bootstrapId: "bootstrap_44444444444444444444444444444444",
      createdAt: at,
    });
    const reservation = createProposalTransitionReservation({
      transitionId: "transition_44444444444444444444444444444444",
      projectId: managed.project.projectId,
      source: managed.source,
      producerTaskId: "task:auxiliary-test",
      producerSessionId: "session:auxiliary-test",
      reservedAt: at,
    });
    fixture.database.reserveProposalTransition(reservation);
    const cache = path.join(fixture.root, "external-cache");
    const runtime = path.join(fixture.root, "external-runtime");
    await Promise.all([
      fs.promises.mkdir(cache, { mode: 0o700 }),
      fs.promises.mkdir(runtime, { mode: 0o700 }),
    ]);
    const declaration = await fixture.storage.declareAuxiliaryRoots({
      reservation,
      mappings: [
        { semanticPath: "var/runtime", hostPath: runtime },
        { semanticPath: ".cache/tool", hostPath: cache },
      ],
      declaredAt: at,
    });
    expect(declaration).toMatchObject({
      projectId: managed.project.projectId,
      transitionId: reservation.transitionId,
      writableObjectId: reservation.writableObject.objectId,
      mappings: [
        { semanticPath: ".cache/tool", access: "read-write" },
        { semanticPath: "var/runtime", access: "read-write" },
      ],
    });
    expect(declaration.mappings.map(mapping => mapping.semanticPath))
      .not.toContain("implicit-cache");
    await expect(fixture.storage.declareAuxiliaryRoots({
      reservation,
      mappings: [
        { semanticPath: "var/runtime", hostPath: runtime },
        { semanticPath: ".cache/tool", hostPath: cache },
      ],
      declaredAt: at,
    })).resolves.toEqual(declaration);
    await expect(fixture.storage.readAuxiliaryRoots(
      reservation.transitionId,
    )).resolves.toEqual(declaration);
    await expect(fixture.storage.validateAuxiliaryRoots(
      declaration,
    )).resolves.toEqual(declaration);
    await expect(fixture.storage.declareAuxiliaryRoots({
      reservation,
      mappings: [{
        semanticPath: ".git/objects",
        hostPath: cache,
      }],
      declaredAt: at,
    })).rejects.toThrow("Git or workflow authority");
    await expect(fixture.storage.declareAuxiliaryRoots({
      reservation,
      mappings: [{
        semanticPath: "inside",
        hostPath: path.join(fixture.source, "inside-cache"),
      }],
      declaredAt: at,
    })).rejects.toThrow();
    await fs.promises.rename(cache, `${cache}-original`);
    await fs.promises.mkdir(cache, { mode: 0o700 });
    await expect(fixture.storage.validateAuxiliaryRoots(
      declaration,
    )).rejects.toThrow("changed physical identity");
  }, 30_000);

  it("classifies every interrupted bootstrap boundary without inferring acceptance", async () => {
    const points: Array<{
      point: WorkflowBtrfsBootstrapFaultPoint;
      classification: "absent" | "orphaned" | "referenced";
      objectExists: boolean;
      receiptExists: boolean;
    }> = [
      {
        point: "after-intent",
        classification: "absent",
        objectExists: false,
        receiptExists: false,
      },
      {
        point: "after-q",
        classification: "orphaned",
        objectExists: true,
        receiptExists: false,
      },
      {
        point: "after-receipt",
        classification: "orphaned",
        objectExists: true,
        receiptExists: true,
      },
      {
        point: "after-registration",
        classification: "referenced",
        objectExists: true,
        receiptExists: true,
      },
    ];
    for (const [index, expected] of points.entries()) {
      const fixture = await createFixture(`crash-${expected.point}`);
      await fs.promises.writeFile(
        path.join(fixture.source, "value"),
        expected.point,
      );
      let armed = true;
      const storage = new WorkflowManagedBtrfsProjectStorage(
        fixture.storageRoot,
        fixture.database,
        helper,
        point => {
          if (armed && point === expected.point) {
            armed = false;
            throw new Error(`injected ${point}`);
          }
        },
      );
      const bootstrapId = `bootstrap_${String(index + 5).repeat(32)}`;
      await expect(storage.bootstrap({
        projectRoot: fixture.source,
        projectCwd: fixture.source,
        bootstrapId,
        createdAt: at,
      })).rejects.toThrow(`injected ${expected.point}`);
      await expect(storage.reconcileBootstrap()).resolves.toMatchObject([{
        bootstrapId,
        classification: expected.classification,
        objectExists: expected.objectExists,
        receiptExists: expected.receiptExists,
      }]);

      if (expected.point === "after-receipt") {
        const recovered = new WorkflowManagedBtrfsProjectStorage(
          fixture.storageRoot,
          fixture.database,
        );
        await expect(recovered.bootstrap({
          projectRoot: fixture.source,
          projectCwd: fixture.source,
          bootstrapId,
          createdAt: at,
        })).resolves.toMatchObject({
          object: { role: "Q", readOnly: true },
        });
        await expect(recovered.reconcileBootstrap()).resolves.toMatchObject([{
          classification: "referenced",
        }]);
      }
    }
  }, 60_000);

  it("rejects unsupported topology, objects, symlinks, and destination ACL contamination", async () => {
    await expectBootstrapFailure("fifo", async source => {
      await execute("mkfifo", [path.join(source, "pipe")]);
    }, 95);
    await expectBootstrapFailure("escaping-link", async source => {
      await fs.promises.symlink("../outside", path.join(source, "escape"));
    }, 18);
    await expectBootstrapFailure("nested-git", async source => {
      await fs.promises.mkdir(path.join(source, "nested", ".git"), {
        recursive: true,
      });
    }, 13);
    await expectBootstrapFailure("nested-subvolume", async source => {
      await execute("btrfs", [
        "subvolume",
        "create",
        path.join(source, "nested"),
      ]);
    }, 18);
    await expectBootstrapFailure("socket", async source => {
      const socketPath = path.join(source, "service.sock");
      const server = net.createServer();
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      servers.push(server);
    }, 95);

    const root = await temporaryRoot("default-acl");
    const source = path.join(root, "source");
    const trees = path.join(root, "trees");
    await Promise.all([
      fs.promises.mkdir(source, { mode: 0o700 }),
      fs.promises.mkdir(trees, { mode: 0o700 }),
    ]);
    await execute("setfacl", [
      "-m",
      "d:u::rwx,d:g::---,d:o::---",
      trees,
    ]);
    await expect(helper.bootstrap({
      sourcePath: source,
      parentPath: trees,
      name: "obj_99999999999999999999999999999999",
    })).rejects.toMatchObject({
      operation: "bootstrap",
      errno: 95,
    } satisfies Partial<BtrfsNativeHelperError>);
    await expect(fs.promises.lstat(
      path.join(trees, "obj_99999999999999999999999999999999"),
    )).rejects.toMatchObject({ code: "ENOENT" });

    const raceRoot = await temporaryRoot("source-race");
    const raceSource = path.join(raceRoot, "source");
    const raceTrees = path.join(raceRoot, "trees");
    await Promise.all([
      fs.promises.mkdir(raceSource, { mode: 0o700 }),
      fs.promises.mkdir(raceTrees, { mode: 0o700 }),
    ]);
    await fs.promises.writeFile(
      path.join(raceSource, "large"),
      Buffer.alloc(32 * 1024 * 1024, 0x41),
    );
    let settled = false;
    const raced = helper.bootstrap({
      sourcePath: raceSource,
      parentPath: raceTrees,
      name: "obj_88888888888888888888888888888888",
    }).then(
      value => ({ value, error: undefined }),
      error => ({ value: undefined, error }),
    ).finally(() => {
      settled = true;
    });
    let mutations = 0;
    while (!settled && mutations < 1_000) {
      const racedPath = path.join(raceSource, `.race-${mutations}`);
      await fs.promises.writeFile(racedPath, String(mutations));
      await fs.promises.unlink(racedPath);
      mutations++;
    }
    const racedResult = await raced;
    expect(mutations).toBeGreaterThan(0);
    expect(racedResult.value).toBeUndefined();
    expect(racedResult.error).toMatchObject({
      operation: "bootstrap",
    } satisfies Partial<BtrfsNativeHelperError>);
  }, 60_000);
});

const servers: net.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

async function createFixture(label: string): Promise<{
  root: string;
  source: string;
  storageRoot: string;
  databasePath: string;
  database: WorkflowProposalDatabase;
  storage: WorkflowManagedBtrfsProjectStorage;
}> {
  const root = await temporaryRoot(label);
  const source = path.join(root, "source");
  const storageRoot = path.join(root, "managed");
  const databasePath = path.join(root, "proposal.sqlite");
  await fs.promises.mkdir(source, { mode: 0o700 });
  const database = WorkflowProposalDatabase.create(databasePath, {
    createdAt: at,
  });
  databases.push(database);
  return {
    root,
    source,
    storageRoot,
    databasePath,
    database,
    storage: new WorkflowManagedBtrfsProjectStorage(
      storageRoot,
      database,
    ),
  };
}

async function temporaryRoot(label: string): Promise<string> {
  const parent = path.join(os.homedir(), ".wf-proposal-bootstrap-tests");
  await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
  const root = await fs.promises.mkdtemp(path.join(parent, `${label}-`));
  roots.push(root);
  return root;
}

async function expectBootstrapFailure(
  label: string,
  populate: (source: string) => Promise<void>,
  errno: number,
): Promise<void> {
  const root = await temporaryRoot(label);
  const source = path.join(root, "source");
  const trees = path.join(root, "trees");
  await Promise.all([
    fs.promises.mkdir(source, { mode: 0o700 }),
    fs.promises.mkdir(trees, { mode: 0o700 }),
  ]);
  await populate(source);
  const name = `obj_${stableNibble(label).repeat(32)}`;
  await expect(helper.bootstrap({
    sourcePath: source,
    parentPath: trees,
    name,
  })).rejects.toMatchObject({
    operation: "bootstrap",
    errno,
  } satisfies Partial<BtrfsNativeHelperError>);
}

function stableNibble(label: string): string {
  return (label.length % 16).toString(16);
}

function cleanGitEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    HOME: os.tmpdir(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}
