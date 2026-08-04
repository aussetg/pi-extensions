import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProposalPhysicalObjectReceipt,
  createProposalTransitionReservation,
  PROPOSAL_HANDOFF_POLICY_HASH,
} from "../src/proposals/handoff-contract.js";
import { sha256, stableHash } from "../src/utils/hashes.js";
import {
  DurableWorkflowProposalWriter,
  WORKFLOW_PROPOSAL_WRITER_ACCOUNT,
  WORKFLOW_PROPOSAL_WRITER_POLICY_HASH,
  WorkflowWriterRequestJournal,
  createWorkflowWriterRequest,
  createWorkflowWriterResult,
  createWorkflowWriterHandoff,
  type WorkflowProposalWriterAuthority,
  type WorkflowWriterReadyEvidence,
  type WorkflowWriterRequest,
  type WorkflowWriterTransport,
} from "../src/systemd/proposal-writer.js";
import {
  createProposalWriterCaptureReceipt,
  createProposalWriterLaunchPlan,
  createProposalWriterLaunchReceipt,
  createProposalWriterMountReceipt,
  normalizeProposalWriterCaptureReceipt,
  normalizeProposalWriterLaunchPlan,
} from "../src/systemd/proposal-writer-lifecycle.js";
import {
  inspectUidProcessPopulation,
  proposalWriterUnitName,
  validateFrozenWriterCgroupCredentials,
  type FrozenWorkflowCgroup,
  type FrozenWriterCgroupCredentials,
  type WorkflowUidProcessPopulationEvidence,
} from "../src/systemd/launcher.js";
import {
  proposalProviderUnitPropertyAssignments,
  proposalWriterUnitPropertyAssignments,
} from "../src/systemd/unit-properties.js";
import { buildProposalProviderSystemdLaunch } from "../src/agents/sdk-executor.js";
import type { AgentExecutionRequest } from "../src/agents/executor.js";

const roots: string[] = [];
const at = "2026-08-02T00:00:00.000Z";
const later = "2026-08-02T00:00:01.000Z";

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("proposal writer durable boundary", () => {
  it("binds the native writer sources and binaries in a build manifest", async () => {
    const repository = path.resolve(import.meta.dirname, "..");
    const nativeRoot = path.join(repository, "dist", "native");
    const manifest = JSON.parse(await fs.promises.readFile(
      path.join(nativeRoot, "proposal-writer.json"),
      "utf8",
    )) as {
      format: string;
      productionAdmission: boolean;
      idmap: {
        sourceSha256: string;
        file: string;
        sha256: string;
      };
      launcher: {
        sourceSha256: string;
        file: string;
        sha256: string;
      };
      supervisor: {
        file: string;
        sha256: string;
      };
    };
    expect(manifest).toMatchObject({
      format: "pi-workflow-proposal-writer-native",
      productionAdmission: false,
      writer: {
        uid: 2_000,
        gid: 2_000,
        supplementaryGroups: "primary-only",
      },
      storage: { uid: 1_000, gid: 1_000 },
      idmap: {
        file: "workflow-idmap-mount",
        writer: "1000:2000:1-read-write",
        provider: "1000:1000:1-read-only",
      },
      launcher: {
        file: "workflow-writer-launcher",
        manager: "system",
        control: "anonymous-stdin-stdout-pipes",
      },
      supervisor: {
        file: "../src/agents/writer-supervisor-entry.js",
        nodeFlags: ["--jitless", "--no-expose-wasm"],
      },
    });
    expect(manifest.idmap.sourceSha256).toBe(sha256(
      await fs.promises.readFile(
        path.join(repository, "native", "workflow-idmap-client.c"),
      ),
    ));
    expect(manifest.launcher.sourceSha256).toBe(sha256(
      await fs.promises.readFile(
        path.join(repository, "native", "workflow-writer-launcher.c"),
      ),
    ));
    for (const binary of [manifest.idmap, manifest.launcher]) {
      expect(binary.sha256).toBe(sha256(
        await fs.promises.readFile(path.join(nativeRoot, binary.file)),
      ));
    }
    expect(manifest.supervisor.sha256).toBe(sha256(
      await fs.promises.readFile(path.resolve(
        nativeRoot,
        manifest.supervisor.file,
      )),
    ));
  });

  it("commits each tool request before delivery and closes admission before capture", async () => {
    const fixture = await writerFixture("ordering");
    const delivered: string[] = [];
    const transport = new FakeTransport(fixture.ready, async request => {
      expect(await fixture.journal.readRequest(request.requestId)).toEqual(
        request,
      );
      expect(await fixture.journal.readHandoff()).toBeUndefined();
      delivered.push(request.requestId);
      return createWorkflowWriterResult({
        request,
        status: "completed",
        value: request.operation.kind === "command"
          ? {
              ok: true,
              exitCode: 0,
              stdout: "ordinary child\n",
              stderr: "",
              timedOut: false,
              outputLimited: false,
            }
          : {
              content: [{ type: "text", text: "persisted in W" }],
              details: { path: "src/value.ts" },
            },
        startedAt: at,
        completedAt: later,
      });
    });
    const writer = new DurableWorkflowProposalWriter(
      fixture.authority,
      fixture.journal,
      transport,
      () => new Date(at),
    );

    const first = await writer.executeTool({
      workspace: fixture.workspace,
      executionId: "execution:producer",
      attemptId: "attempt:one",
      toolCallId: "tool:write",
      toolName: "write",
      payload: { path: "src/value.ts", content: "export const value = 1;\n" },
    });
    expect(first).toMatchObject({
      details: { path: "src/value.ts" },
    });
    expect(await fixture.journal.listRequests()).toHaveLength(1);

    // Exact retry returns the durable result without a second delivery.
    await writer.executeTool({
      workspace: fixture.workspace,
      executionId: "execution:producer",
      attemptId: "attempt:one",
      toolCallId: "tool:write",
      toolName: "write",
      payload: { path: "src/value.ts", content: "export const value = 1;\n" },
    });
    expect(delivered).toHaveLength(1);

    const capture = await writer.handoff({
      capture: async input => {
        expect(await fixture.journal.readHandoff()).toEqual(input.handoff);
        expect(input.handoff.lastRequestSequence).toBe(1);
        return { captured: true, handoffHash: input.handoff.handoffHash };
      },
    });
    expect(capture).toMatchObject({ captured: true });
    await expect(writer.executeTool({
      workspace: fixture.workspace,
      executionId: "execution:producer",
      attemptId: "attempt:one",
      toolCallId: "tool:late",
      toolName: "delete_file",
      payload: { path: "src/value.ts" },
    })).rejects.toThrow(/closed|handoff/i);
  });

  it("replays a committed undelivered request and rejects changed retries", async () => {
    const fixture = await writerFixture("replay");
    const request = createWorkflowWriterRequest({
      transitionId: fixture.authority.transitionId,
      writableObjectId: fixture.authority.writableObjectId,
      sequence: 1,
      executionId: "execution:producer",
      attemptId: "attempt:one",
      toolCallId: "tool:edit",
      operation: {
        kind: "edit",
        path: "src/value.ts",
        oldText: "one",
        newText: "two",
      },
      requestedAt: at,
    });
    await fixture.journal.commitRequest(request);
    let deliveries = 0;
    const writer = new DurableWorkflowProposalWriter(
      fixture.authority,
      fixture.journal,
      new FakeTransport(fixture.ready, async delivered => {
        deliveries += 1;
        return createWorkflowWriterResult({
          request: delivered,
          status: "completed",
          value: { ok: true },
          startedAt: at,
          completedAt: later,
        });
      }),
      () => new Date(at),
    );
    await writer.executeTool({
      workspace: fixture.workspace,
      executionId: "execution:producer",
      attemptId: "attempt:one",
      toolCallId: "tool:edit",
      toolName: "edit",
      payload: {
        path: "src/value.ts",
        oldText: "one",
        newText: "two",
      },
    });
    expect(deliveries).toBe(1);
    await expect(writer.executeTool({
      workspace: fixture.workspace,
      executionId: "execution:producer",
      attemptId: "attempt:one",
      toolCallId: "tool:edit",
      toolName: "edit",
      payload: {
        path: "src/value.ts",
        oldText: "one",
        newText: "different",
      },
    })).rejects.toThrow(/changed tool input/i);
  });

  it("rejects noncanonical journals and unsafe provider authority", async () => {
    const fixture = await writerFixture("tamper");
    const request = createWorkflowWriterRequest({
      transitionId: fixture.authority.transitionId,
      writableObjectId: fixture.authority.writableObjectId,
      sequence: 1,
      executionId: "execution:producer",
      attemptId: "attempt:one",
      toolCallId: "tool:write",
      operation: { kind: "write", path: "value", content: "one\n" },
      requestedAt: at,
    });
    await fixture.journal.commitRequest(request);
    const requestPath = path.join(
      fixture.journal.requestsDir,
      `${request.requestId}.json`,
    );
    await fs.promises.chmod(requestPath, 0o644);
    await expect(fixture.journal.readRequest(request.requestId))
      .rejects.toThrow(/unsafe/i);

    expect(() => createWorkflowWriterRequest({
      transitionId: fixture.authority.transitionId,
      writableObjectId: fixture.authority.writableObjectId,
      sequence: 2,
      executionId: "execution:producer",
      attemptId: "attempt:one",
      toolCallId: "tool:escape",
      operation: { kind: "write", path: "../escape", content: "bad" },
      requestedAt: at,
    })).toThrow(/path/i);
  });
});

describe("proposal writer physical evidence", () => {
  it("binds exact W, idmapped views, sole MainPID, frozen capture, and process absence", async () => {
    expect(WORKFLOW_PROPOSAL_WRITER_ACCOUNT).toEqual({
      name: "pi-workflow-writer",
      uid: 2_000,
      gid: 2_000,
      home: "/nonexistent",
      shell: "/usr/bin/nologin",
      locked: true,
      system: true,
    });
    const reservation = proposalReservation();
    const writableReceipt = physicalReceipt(
      reservation.writableObject,
      false,
      "1",
    );
    const plan = createProposalWriterLaunchPlan({
      reservation,
      writableReceipt,
      objectParent: "/run/pi-workflow/objects",
      viewParent: `/run/pi-workflow/views/${reservation.transitionId}`,
      launcher: {
        path: "/usr/lib/pi-workflow/workflow-writer-launcher",
        sha256: hash("1"),
      },
      node: { path: "/usr/bin/node", sha256: hash("2") },
      supervisor: {
        path: "/usr/lib/pi-workflow/writer-supervisor-entry.js",
        sha256: hash("3"),
      },
      createdAt: at,
    });
    expect(normalizeProposalWriterLaunchPlan(plan)).toEqual(plan);
    expect(plan.writerIdmap).toMatchObject({
      sourceUid: 1000,
      viewUid: 2000,
      readOnly: false,
    });
    expect(plan.providerIdmap).toMatchObject({
      sourceUid: 1000,
      viewUid: 1000,
      readOnly: true,
    });
    expect(plan.systemdProperties).toEqual(
      proposalWriterUnitPropertyAssignments(),
    );

    const writerMount = createProposalWriterMountReceipt({
      plan,
      role: "writer",
      sourceMountId: "10",
      viewMountId: "11",
      device: "96",
      inode: "256",
      viewUid: "2000",
      viewGid: "2000",
      readOnly: false,
      checkedAt: at,
    });
    const providerMount = createProposalWriterMountReceipt({
      plan,
      role: "provider",
      sourceMountId: "10",
      viewMountId: "12",
      device: "96",
      inode: "256",
      viewUid: "1000",
      viewGid: "1000",
      readOnly: true,
      checkedAt: at,
    });
    const ready = readyEvidence(
      reservation.transitionId,
      reservation.writableObject.objectId,
    );
    const frozen = frozenEvidence(reservation.transitionId);
    const credentials = credentialEvidence(frozen);
    const population = populationEvidence(
      frozen.controlGroup,
      [{ pid: "300", startTicks: "100", controlGroup: frozen.controlGroup }],
    );
    const launch = createProposalWriterLaunchReceipt({
      plan,
      writerMount,
      providerMount,
      ready,
      invocationId: frozen.invocationId,
      mainPid: "300",
      controlGroup: frozen.controlGroup,
      cgroupDevice: frozen.cgroupDevice,
      cgroupInode: frozen.cgroupInode,
      credentialEvidence: credentials,
      populationEvidence: population,
      launchedAt: at,
    });
    const handoff = createWorkflowWriterHandoff({
      authority: {
        transitionId: reservation.transitionId,
        writableObjectId: reservation.writableObject.objectId,
        writableBindingHash: reservation.writableObject.bindingHash,
        writableAuthorityHash: writableReceipt.authorityHash,
        providerViewRoot: plan.providerViewPath,
        providerViewCwd: plan.providerViewPath,
        workspaceId: "workspace_proposal",
        writerUnit: plan.unit,
        writerMainPid: 300,
        writerControlGroup: `/system.slice/${plan.unit}`,
        launchHash: launch.launchHash,
      },
      lastRequestSequence: 1,
      requestedAt: at,
    });
    const proposalReceipt = physicalReceipt(
      reservation.proposalObject,
      true,
      "2",
    );
    const absent = populationEvidence(null, []);
    const finalWriterMount = createProposalWriterMountReceipt({
      plan,
      role: "writer",
      sourceMountId: "10",
      viewMountId: "11",
      device: "96",
      inode: "256",
      viewUid: "2000",
      viewGid: "2000",
      readOnly: false,
      checkedAt: later,
    });
    const capture = createProposalWriterCaptureReceipt({
      plan,
      launch,
      handoff,
      frozenCgroup: frozen,
      frozenCredentials: credentials,
      finalWriterMount,
      proposalReceipt,
      snapshotIoctlErrno: 0,
      processAbsenceEvidence: absent,
      capturedAt: later,
    });
    expect(normalizeProposalWriterCaptureReceipt(capture, plan)).toEqual(
      capture,
    );
    expect(capture).toMatchObject({
      unitCollected: true,
      writerUidPopulationAbsent: true,
      writableMountDetached: true,
      providerMountDetached: true,
    });
  });

  it("builds one systemd-native read-only provider plan", async () => {
    const reservation = proposalReservation();
    const plan = createProposalWriterLaunchPlan({
      reservation,
      writableReceipt: physicalReceipt(
        reservation.writableObject,
        false,
        "1",
      ),
      objectParent: "/run/pi-workflow/objects",
      viewParent: `/run/pi-workflow/views/${reservation.transitionId}`,
      launcher: {
        path: "/usr/lib/pi-workflow/workflow-writer-launcher",
        sha256: hash("1"),
      },
      node: { path: "/usr/bin/node", sha256: hash("2") },
      supervisor: {
        path: "/usr/lib/pi-workflow/writer-supervisor-entry.js",
        sha256: hash("3"),
      },
      createdAt: at,
    });
    const launch = buildProposalProviderSystemdLaunch(
      agentRequest(plan.providerViewPath),
      plan,
      { configPath: "/run/pi-workflow/provider/config.json" },
    );
    expect(launch.workspaceMount).toEqual({
      source: plan.providerViewPath,
      destination: "/workspace",
      readOnly: true,
      mountReceiptRequired: true,
    });
    expect(launch.unitProperties).toEqual(
      proposalProviderUnitPropertyAssignments({ uid: 1000, gid: 1000 }),
    );
  });

  it("double-scans exact UID population and reports outsiders or absence", async () => {
    const root = await temporary("writer-proc-");
    await writeProcess(root, "300", 2000, "/system.slice/writer.service");
    const expected = await inspectUidProcessPopulation({
      uid: 2000,
      expectedControlGroup: "/system.slice/writer.service",
      procRoot: root,
      checkedAt: at,
    });
    expect(expected).toMatchObject({
      complete: true,
      outsidePids: [],
      processes: [{ pid: "300" }],
    });
    const outsider = await inspectUidProcessPopulation({
      uid: 2000,
      expectedControlGroup: "/system.slice/other.service",
      procRoot: root,
      checkedAt: at,
    });
    expect(outsider).toMatchObject({
      complete: false,
      outsidePids: ["300"],
    });
    await fs.promises.rm(path.join(root, "300"), {
      recursive: true,
      force: true,
    });
    const absent = await inspectUidProcessPopulation({
      uid: 2000,
      procRoot: root,
      checkedAt: at,
    });
    expect(absent).toMatchObject({
      complete: true,
      processes: [],
      outsidePids: [],
    });
  });
});

class FakeTransport implements WorkflowWriterTransport {
  constructor(
    readonly evidence: WorkflowWriterReadyEvidence,
    readonly deliver: (
      request: WorkflowWriterRequest,
    ) => Promise<ReturnType<typeof createWorkflowWriterResult>>,
  ) {}

  async ready(): Promise<WorkflowWriterReadyEvidence> {
    return structuredClone(this.evidence);
  }

  async dispatch(request: WorkflowWriterRequest) {
    return await this.deliver(request);
  }

  async closeInput(): Promise<void> {}
}

async function writerFixture(label: string) {
  const root = await temporary(`proposal-writer-${label}-`);
  const provider = path.join(root, "provider");
  const cwd = path.join(provider, "src");
  const journal = new WorkflowWriterRequestJournal(path.join(root, "journal"));
  await fs.promises.mkdir(cwd, { recursive: true, mode: 0o700 });
  await journal.initialize();
  const transitionId = "transition_11111111111111111111111111111111";
  const writableObjectId = "obj_22222222222222222222222222222222";
  const authority: WorkflowProposalWriterAuthority = {
    transitionId,
    writableObjectId,
    writableBindingHash: hash("1"),
    writableAuthorityHash: hash("2"),
    providerViewRoot: provider,
    providerViewCwd: cwd,
    workspaceId: "workspace_proposal_test",
    writerUnit: proposalWriterUnitName(transitionId),
    writerMainPid: 300,
    writerControlGroup:
      `/system.slice/${proposalWriterUnitName(transitionId)}`,
    launchHash: hash("3"),
  };
  return {
    root,
    journal,
    authority,
    ready: readyEvidence(transitionId, writableObjectId),
    workspace: {
      mode: "proposal" as const,
      root: provider,
      cwd,
      workspaceId: authority.workspaceId,
      objectId: writableObjectId,
      authorityHash: authority.writableAuthorityHash,
      mutationHead: authority.writableBindingHash,
    },
  };
}

function proposalReservation() {
  return createProposalTransitionReservation({
    transitionId: "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    projectId: "project_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    source: {
      role: "Q",
      objectId: "obj_cccccccccccccccccccccccccccccccc",
      receiptHash: hash("1"),
      authorityHash: hash("2"),
      acceptedLineageHash: hash("3"),
      readOnly: true,
    },
    producerTaskId: "task:writer-test",
    producerSessionId: "session:writer-test",
    reservedAt: at,
  });
}

function physicalReceipt(
  binding: ReturnType<typeof proposalReservation>["writableObject"],
  readOnly: boolean,
  generation: string,
) {
  return createProposalPhysicalObjectReceipt({
    binding,
    authority: {
      filesystemUuid: "11111111-1111-1111-1111-111111111111",
      metadataUuid: "22222222-2222-2222-2222-222222222222",
      subvolumeUuid: readOnly
        ? "44444444-4444-4444-4444-444444444444"
        : "33333333-3333-3333-3333-333333333333",
      parentUuid: readOnly
        ? "33333333-3333-3333-3333-333333333333"
        : "cccccccc-cccc-cccc-cccc-cccccccccccc",
      receivedUuid: "00000000-0000-0000-0000-000000000000",
      subvolumeId: readOnly ? "258" : "257",
      generation,
    },
    readOnly,
    inspectionHash: hash(readOnly ? "5" : "4"),
    createdAt: at,
  });
}

function readyEvidence(
  transitionId: string,
  writableObjectId: string,
): WorkflowWriterReadyEvidence {
  const body = {
    format: "pi-workflow-writer-ready" as const,
    formatVersion: 1 as const,
    transitionId,
    writableObjectId,
    policyHash: WORKFLOW_PROPOSAL_WRITER_POLICY_HASH,
    pid: "300",
    uid: "2000",
    gid: "2000",
    groups: ["2000"],
    capabilityMasks: {
      inheritable: "0000000000000000",
      permitted: "0000000000000000",
      effective: "0000000000000000",
      bounding: "0000000000000000",
      ambient: "0000000000000000",
    },
    noNewPrivileges: true as const,
    cgroup: `/system.slice/${proposalWriterUnitName(transitionId)}`,
    workspace: {
      device: "96",
      inode: "256",
      uid: "2000",
      gid: "2000",
      mode: 0o700,
      readOnly: false as const,
    },
  };
  return { ...body, readyHash: stableHash(body) };
}

function frozenEvidence(transitionId: string): FrozenWorkflowCgroup {
  const body = {
    format: "pi-workflow-frozen-cgroup" as const,
    unit: proposalWriterUnitName(transitionId),
    invocationId: "1".repeat(32),
    controlGroup: `/system.slice/${proposalWriterUnitName(transitionId)}`,
    cgroupDevice: "29",
    cgroupInode: "400",
    mainPid: "300",
    pids: ["300"],
    populated: true as const,
    frozen: true as const,
    childCgroupCount: 0 as const,
  };
  return { ...body, evidenceHash: stableHash(body) };
}

function credentialEvidence(
  frozen: FrozenWorkflowCgroup,
): FrozenWriterCgroupCredentials {
  const body = {
    format: "pi-workflow-frozen-writer-credentials" as const,
    frozenCgroupEvidenceHash: frozen.evidenceHash,
    uid: "2000",
    gid: "2000",
    processes: [{
      pid: "300",
      uid: "2000",
      gid: "2000",
      groups: ["2000"] as [string],
      noNewPrivileges: true as const,
      capabilities: "all-five-empty" as const,
    }],
  };
  return validateFrozenWriterCgroupCredentials({
    ...body,
    evidenceHash: stableHash(body),
  });
}

function populationEvidence(
  expectedControlGroup: string | null,
  processes: Array<{ pid: string; startTicks: string; controlGroup: string }>,
): WorkflowUidProcessPopulationEvidence {
  const outsidePids = processes
    .filter(process =>
      expectedControlGroup === null
      || process.controlGroup !== expectedControlGroup)
    .map(process => process.pid);
  const body = {
    format: "pi-workflow-uid-process-population" as const,
    uid: "2000",
    expectedControlGroup,
    processes,
    outsidePids,
    complete: outsidePids.length === 0,
    checkedAt: at,
  };
  return { ...body, evidenceHash: stableHash(body) };
}

function agentRequest(root: string): AgentExecutionRequest {
  return {
    runId: `flow_${"1".repeat(32)}`,
    operationId: "operation:provider",
    operationPath: "run/agent:provider",
    attemptId: "attempt:provider",
    executionId: `agent_${"2".repeat(32)}`,
    profile: {
      id: "builtin:provider",
      name: "provider",
      description: "Provider fixture",
      instructions: "Inspect and edit through mediated tools.",
      allowedTools: ["read", "write"],
      hash: hash("8"),
      sourcePath: "<builtin:provider>",
    },
    route: {
      id: "route:provider",
      profileId: "builtin:provider",
      provider: "test",
      model: "test/model",
      thinking: "off",
      hash: hash("9"),
    },
    tools: [],
    network: "research",
    workspace: {
      mode: "proposal",
      root,
      cwd: root,
      authorityHash: hash("a"),
      workspace: {
        kind: "proposal",
        workspaceId: "workspace_provider",
        objectId: `obj_${"a".repeat(32)}`,
        authorityHash: hash("a"),
        mutationHead: hash("b"),
        lineageHash: hash("c"),
        writeScopeHash: hash("d"),
      },
    },
    inputs: { root: "/run/pi-workflow/inputs", entries: [], hash: hash("e") },
    context: { entries: [], hash: hash("f") },
    protocol: {
      socketPath: `/tmp/flow_${"1".repeat(32)}/agent-protocol.sock`,
      executionToken: "1".repeat(64),
    },
    semanticCallKey: hash("0"),
    safety: {
      concurrency: 2,
      maximumAgentLaunches: 8,
      memoryBytes: 512 * 1024 * 1024,
      tasks: 64,
      cpuQuotaPercent: 200,
      cpuWeight: 100,
      outputBytes: 1024 * 1024,
      commandTimeoutMs: 60_000,
    },
    instruction: { kind: "initial-task", task: "Do work" },
    session: {
      agentSessionId: "session_provider",
      piSessionPath:
        `sessions/agent_${"2".repeat(32)}/session.jsonl`,
      resume: false,
    },
  };
}

async function writeProcess(
  root: string,
  pid: string,
  uid: number,
  cgroup: string,
): Promise<void> {
  const directory = path.join(root, pid);
  await fs.promises.mkdir(directory);
  await Promise.all([
    fs.promises.writeFile(
      path.join(directory, "status"),
      [
        "Name:\tfixture",
        `Uid:\t${uid}\t${uid}\t${uid}\t${uid}`,
        `Gid:\t${uid}\t${uid}\t${uid}\t${uid}`,
        `Groups:\t${uid}`,
        "",
      ].join("\n"),
    ),
    fs.promises.writeFile(path.join(directory, "cgroup"), `0::${cgroup}\n`),
    fs.promises.writeFile(
      path.join(directory, "stat"),
      `${pid} (fixture) S ${Array(18).fill("0").join(" ")} 100 0\n`,
    ),
  ]);
}

async function temporary(prefix: string): Promise<string> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function hash(seed: string): string {
  return `sha256:${seed.repeat(64).slice(0, 64)}`;
}

expect(PROPOSAL_HANDOFF_POLICY_HASH).toMatch(/^sha256:/u);
