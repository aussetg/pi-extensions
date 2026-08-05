import fs from "node:fs";
import path from "node:path";
import {
  execFileSync,
  spawn,
  type ChildProcess,
} from "node:child_process";
import { sha256 } from "../utils/hashes.js";
import {
  StdioWorkflowWriterTransport,
  type WorkflowWriterHandoffIntent,
  type WorkflowWriterReadyEvidence,
} from "./proposal-writer.js";
import {
  createProposalWriterLaunchReceipt,
  createProposalWriterCaptureReceipt,
  createProposalWriterMountReceipt,
  normalizeProposalWriterLaunchReceipt,
  normalizeProposalWriterLaunchPlan,
  type WorkflowProposalWriterCaptureReceipt,
  type WorkflowProposalWriterLaunchReceipt,
  type WorkflowProposalWriterLaunchPlan,
  type WorkflowProposalWriterMountReceipt,
} from "./proposal-writer-lifecycle.js";
import {
  SystemdSystemWriterController,
  inspectFrozenWriterCgroupCredentials,
  inspectUidProcessPopulation,
} from "./launcher.js";
import {
  WorkflowProposalBtrfsObjectStore,
  type WorkflowProposalBtrfsSourceObject,
} from "../workspaces/btrfs-object-store.js";
import type {
  ProposalPhysicalObjectBinding,
} from "../proposals/handoff-types.js";

const MAX_NATIVE_OUTPUT = 64 * 1024;

export interface WorkflowProposalWriterNativeSubmission {
  format: "pi-workflow-writer-launcher";
  error: string;
  job: string;
  launcherPid: string;
  planHash: string;
  productionAdmission: false;
  submitted: boolean;
  unit: string;
}

export interface WorkflowProposalWriterNativeLaunch {
  process: ChildProcess;
  transport: StdioWorkflowWriterTransport;
  launcherExit: Promise<WorkflowProposalWriterNativeSubmission>;
  ready: Promise<WorkflowWriterReadyEvidence>;
}

export interface WorkflowProposalWriterNativeAttachment {
  transport: StdioWorkflowWriterTransport;
}

/**
 * Root-side wrapper only. It contains no sudo rule, set-ID installation, or
 * privilege acquisition. Deployment must invoke it inside the separately
 * reviewed one-shot root boundary.
 */
export class WorkflowProposalWriterNativeClient {
  constructor(readonly idmapHelperPath: string) {
    this.idmapHelperPath = path.resolve(idmapHelperPath);
  }

  async createView(input: {
    plan: WorkflowProposalWriterLaunchPlan;
    role: "writer" | "provider";
    checkedAt: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalWriterMountReceipt> {
    return await this.viewOperation("create", input);
  }

  async inspectView(input: {
    plan: WorkflowProposalWriterLaunchPlan;
    role: "writer" | "provider";
    checkedAt: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalWriterMountReceipt> {
    return await this.viewOperation("inspect", input);
  }

  async detachView(input: {
    plan: WorkflowProposalWriterLaunchPlan;
    receipt: WorkflowProposalWriterMountReceipt;
    signal?: AbortSignal;
  }): Promise<void> {
    assertRootBoundary();
    const plan = normalizeProposalWriterLaunchPlan(input.plan);
    const receipt = input.receipt;
    if (
      receipt.transitionId !== plan.transitionId
      || receipt.writableObjectId !== plan.writableObjectId
      || receipt.viewPath !== (
        receipt.role === "writer"
          ? plan.writerViewPath
          : plan.providerViewPath
      )
    ) {
      throw new Error("Writer mount detach changed view authority");
    }
    const response = await runNative(
      this.idmapHelperPath,
      ["detach", receipt.role, plan.viewParent, receipt.viewMountId],
      input.signal,
    );
    if (
      response.ok !== true
      || response.operation !== "detach"
      || response.role !== receipt.role
      || response.mountId !== receipt.viewMountId
      || response.productionAdmission !== false
    ) {
      throw new Error("Writer idmap helper returned invalid detach evidence");
    }
  }

  async launch(input: {
    plan: WorkflowProposalWriterLaunchPlan;
    writerMount: WorkflowProposalWriterMountReceipt;
    receiptPath: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalWriterNativeLaunch> {
    assertRootBoundary();
    const plan = normalizeProposalWriterLaunchPlan(input.plan);
    if (
      input.writerMount.role !== "writer"
      || input.writerMount.transitionId !== plan.transitionId
      || input.writerMount.writableObjectId !== plan.writableObjectId
      || input.writerMount.viewPath !== plan.writerViewPath
      || input.writerMount.readOnly
    ) {
      throw new Error("Writer launch received another mount authority");
    }
    await Promise.all([
      assertReviewedBinary(plan.launcherPath, plan.launcherSha256),
      assertReviewedBinary(plan.nodePath, plan.nodeSha256),
      assertReviewedBinary(plan.supervisorPath, plan.supervisorSha256),
    ]);
    const receiptPath = safeAbsolute(input.receiptPath, "launcher receipt");
    await fs.promises.mkdir(path.dirname(receiptPath), {
      recursive: true,
      mode: 0o700,
    });
    const receipt = await fs.promises.open(
      receiptPath,
      fs.constants.O_WRONLY
        | fs.constants.O_CREAT
        | fs.constants.O_EXCL
        | fs.constants.O_NOFOLLOW,
      0o600,
    );
    const controls = createWriterControlPipes(
      path.dirname(receiptPath),
      plan.transitionId,
      plan.launcherPath,
    );
    let child: ChildProcess;
    try {
      child = spawn(plan.launcherPath, [
        plan.unit,
        plan.writerViewPath,
        plan.nodePath,
        plan.supervisorPath,
        plan.transitionId,
        plan.writableObjectId,
        plan.writerPolicyHash,
        plan.planHash,
        input.writerMount.viewMountId,
        input.writerMount.device,
        input.writerMount.inode,
      ], {
        cwd: "/",
        stdio: [
          controls.childInputFd,
          controls.childOutputFd,
          "pipe",
          receipt.fd,
        ],
        env: {
          PATH: "/usr/bin",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
        },
        ...(input.signal ? { signal: input.signal } : {}),
      });
      controls.afterSpawn();
    } catch (error) {
      controls.close();
      throw error;
    } finally {
      await receipt.close();
    }
    if (!child.stderr) {
      controls.close();
      child.kill("SIGKILL");
      throw new Error("Writer launcher did not expose its private pipes");
    }
    let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    child.stderr.on("data", chunk => {
      stderr = appendBounded(stderr, Buffer.from(chunk), MAX_NATIVE_OUTPUT);
    });
    const transport = new StdioWorkflowWriterTransport(
      controls.response,
      controls.request,
    );
    const launcherExit = new Promise<WorkflowProposalWriterNativeSubmission>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("exit", async code => {
          try {
            if (code !== 0) {
              throw new Error(
                stderr.toString("utf8").trim()
                || `Writer launcher exited ${code ?? "without status"}`,
              );
            }
            resolve(await readSubmission(receiptPath, plan));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    const ready = (async () => {
      const submission = await launcherExit;
      if (!submission.submitted) {
        await transport.closeInput();
        throw new Error(
          submission.error || "Systemd rejected the writer launch",
        );
      }
      const evidence = await transport.ready(input.signal);
      if (
        evidence.transitionId !== plan.transitionId
        || evidence.writableObjectId !== plan.writableObjectId
      ) {
        throw new Error("Writer readiness differs from its launch plan");
      }
      return evidence;
    })();
    return { process: child, transport, launcherExit, ready };
  }

  attach(input: {
    plan: WorkflowProposalWriterLaunchPlan;
    controlDirectory: string;
    signal?: AbortSignal;
  }): WorkflowProposalWriterNativeAttachment {
    assertRootBoundary();
    input.signal?.throwIfAborted();
    const plan = normalizeProposalWriterLaunchPlan(input.plan);
    const controls = writerControlPaths(
      safeAbsolute(input.controlDirectory, "writer control directory"),
      plan.transitionId,
    );
    assertControlPipe(controls.request);
    assertControlPipe(controls.response);
    const requestFd = fs.openSync(
      controls.request,
      fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
    );
    let responseFd = -1;
    try {
      responseFd = fs.openSync(
        controls.response,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
      return {
        transport: new StdioWorkflowWriterTransport(
          fs.createReadStream(controls.response, {
            fd: responseFd,
            autoClose: true,
          }),
          fs.createWriteStream(controls.request, {
            fd: requestFd,
            autoClose: true,
          }),
        ),
      };
    } catch (error) {
      fs.closeSync(requestFd);
      if (responseFd >= 0) fs.closeSync(responseFd);
      throw error;
    }
  }

  private async viewOperation(
    operation: "create" | "inspect",
    input: {
      plan: WorkflowProposalWriterLaunchPlan;
      role: "writer" | "provider";
      checkedAt: string;
      signal?: AbortSignal;
    },
  ): Promise<WorkflowProposalWriterMountReceipt> {
    assertRootBoundary();
    const plan = normalizeProposalWriterLaunchPlan(input.plan);
    await fs.promises.access(this.idmapHelperPath, fs.constants.X_OK);
    const authority = plan.writableAuthority;
    const nativeOperation = `${operation}-prefix`;
    const response = await runNative(this.idmapHelperPath, [
      nativeOperation,
      input.role,
      plan.objectParent,
      plan.writableObjectId,
      plan.viewParent,
      plan.projectRelative,
      authority.filesystemUuid,
      authority.metadataUuid,
      authority.subvolumeUuid,
      authority.parentUuid,
      authority.receivedUuid,
      authority.subvolumeId,
    ], input.signal);
    const expected = [
      "device",
      "deviceMajor",
      "deviceMinor",
      "inode",
      "ok",
      "operation",
      "productionAdmission",
      "readOnly",
      "role",
      "sourceGid",
      "sourceMountId",
      "sourceUid",
      "viewGid",
      "viewMountId",
      "viewUid",
    ];
    if (
      Object.keys(response).sort().join(",") !== expected.sort().join(",")
      || response.ok !== true
      || response.operation !== nativeOperation
      || response.role !== input.role
      || response.productionAdmission !== false
      || typeof response.readOnly !== "boolean"
    ) {
      throw new Error("Writer idmap helper returned invalid mount evidence");
    }
    return createProposalWriterMountReceipt({
      plan,
      role: input.role,
      sourceMountId: decimal(response.sourceMountId, "source mount id"),
      viewMountId: decimal(response.viewMountId, "view mount id"),
      device: decimal(response.device, "view device"),
      inode: decimal(response.inode, "view inode"),
      viewUid: decimal(response.viewUid, "view UID"),
      viewGid: decimal(response.viewGid, "view GID"),
      readOnly: response.readOnly,
      checkedAt: input.checkedAt,
    });
  }
}

function createWriterControlPipes(
  directory: string,
  transitionId: string,
  creator: string,
): {
  childInputFd: number;
  childOutputFd: number;
  request: fs.WriteStream;
  response: fs.ReadStream;
  afterSpawn(): void;
  close(): void;
} {
  const controls = writerControlPaths(directory, transitionId);
  const requestPath = controls.request;
  const responsePath = controls.response;
  let childInputFd = -1;
  let childOutputFd = -1;
  let requestFd = -1;
  let responseFd = -1;
  let dummyFd = -1;
  const remove = () => {
    for (const target of [requestPath, responsePath]) {
      try {
        fs.unlinkSync(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
  };
  try {
    for (const target of [requestPath, responsePath]) {
      const output = execFileSync(
        creator,
        ["create-control-fifo", target],
        {
        cwd: "/",
        env: {
          PATH: "/usr/bin",
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
        },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
        },
      );
      const response = JSON.parse(
        output.toString("utf8"),
      ) as Record<string, unknown>;
      if (
        response.ok !== true
        || response.operation !== "create-control-fifo"
        || response.productionAdmission !== false
      ) {
        throw new Error("Writer control FIFO creator changed authority");
      }
      const status = fs.lstatSync(target);
      if (
        !status.isFIFO()
        || status.isSymbolicLink()
        || status.uid !== 1_000
        || status.gid !== 1_000
        || status.nlink !== 1
        || (status.mode & 0o7777) !== 0o600
      ) {
        throw new Error("Writer control FIFO is unsafe");
      }
    }
    dummyFd = fs.openSync(
      requestPath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
    requestFd = fs.openSync(
      requestPath,
      fs.constants.O_WRONLY,
    );
    childInputFd = fs.openSync(
      requestPath,
      // The service keeps this O_RDWR description for its whole lifetime.
      // Its write side prevents a coordinator death from becoming stdin EOF.
      fs.constants.O_RDWR,
    );
    fs.closeSync(dummyFd);
    dummyFd = fs.openSync(
      responsePath,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
    childOutputFd = fs.openSync(
      responsePath,
      fs.constants.O_WRONLY,
    );
    responseFd = fs.openSync(
      responsePath,
      fs.constants.O_RDONLY,
    );
    fs.closeSync(dummyFd);
    dummyFd = -1;
    const request = fs.createWriteStream(requestPath, {
      fd: requestFd,
      autoClose: true,
    });
    const response = fs.createReadStream(responsePath, {
      fd: responseFd,
      autoClose: true,
    });
    let spawned = false;
    return {
      childInputFd,
      childOutputFd,
      request,
      response,
      afterSpawn() {
        if (spawned) return;
        spawned = true;
        fs.closeSync(childInputFd);
        fs.closeSync(childOutputFd);
        childInputFd = -1;
        childOutputFd = -1;
      },
      close() {
        for (const fd of [
          childInputFd,
          childOutputFd,
          requestFd,
          responseFd,
          dummyFd,
        ]) {
          if (fd < 0) continue;
          try {
            fs.closeSync(fd);
          } catch {
            // Preserve the primary launch error.
          }
        }
        childInputFd = -1;
        childOutputFd = -1;
        requestFd = -1;
        responseFd = -1;
        dummyFd = -1;
        request.destroy();
        response.destroy();
        remove();
      },
    };
  } catch (error) {
    for (const fd of [
      childInputFd,
      childOutputFd,
      requestFd,
      responseFd,
      dummyFd,
    ]) {
      if (fd < 0) continue;
      try {
        fs.closeSync(fd);
      } catch {
        // Preserve the primary construction error.
      }
    }
    remove();
    throw error;
  }
}

function writerControlPaths(
  directory: string,
  transitionId: string,
): { request: string; response: string } {
  const suffix = transitionId.slice("transition_".length);
  return {
    request: path.join(directory, `control-${suffix}.request`),
    response: path.join(directory, `control-${suffix}.response`),
  };
}

function assertControlPipe(target: string): void {
  const status = fs.lstatSync(target);
  if (
    !status.isFIFO()
    || status.isSymbolicLink()
    || status.uid !== 1_000
    || status.gid !== 1_000
    || status.nlink !== 1
    || (status.mode & 0o7777) !== 0o600
    || fs.realpathSync(target) !== path.resolve(target)
  ) {
    throw new Error("Writer control FIFO changed authority");
  }
}

export async function removeProposalWriterControlPipes(
  directory: string,
  transitionId: string,
): Promise<void> {
  assertRootBoundary();
  const controls = writerControlPaths(directory, transitionId);
  for (const target of [controls.request, controls.response]) {
    assertControlPipe(target);
    await fs.promises.unlink(target);
  }
  const parent = await fs.promises.open(directory, "r");
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

export interface WorkflowProposalWriterStarted {
  nativeLaunch: WorkflowProposalWriterNativeAttachment;
  launchReceipt: WorkflowProposalWriterLaunchReceipt;
  writerMount: WorkflowProposalWriterMountReceipt;
  providerMount: WorkflowProposalWriterMountReceipt;
}

export interface WorkflowProposalWriterViewSet {
  plan: WorkflowProposalWriterLaunchPlan;
  writerMount: WorkflowProposalWriterMountReceipt;
  providerMount: WorkflowProposalWriterMountReceipt;
  inspect: boolean;
  signal?: AbortSignal;
}

/**
 * Creates both exact views, submits the system service, freezes its initial
 * sole supervisor, validates credentials/population, and only then thaws it
 * for request delivery.
 */
export class WorkflowProposalWriterLaunchController {
  constructor(
    readonly native: WorkflowProposalWriterNativeClient,
    readonly systemd: SystemdSystemWriterController,
  ) {}

  async launch(input: {
    plan: WorkflowProposalWriterLaunchPlan;
    launcherReceiptPath: string;
    checkedAt: string;
    prepareViews?: (
      views: WorkflowProposalWriterViewSet,
    ) => Promise<void>;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalWriterStarted> {
    assertRootBoundary();
    const plan = normalizeProposalWriterLaunchPlan(input.plan);
    let writerMount: WorkflowProposalWriterMountReceipt | undefined;
    let providerMount: WorkflowProposalWriterMountReceipt | undefined;
    let nativeLaunch: WorkflowProposalWriterNativeLaunch | undefined;
    try {
      const views = await Promise.allSettled([
        this.native.createView({
          plan,
          role: "writer",
          checkedAt: input.checkedAt,
          ...(input.signal ? { signal: input.signal } : {}),
        }),
        this.native.createView({
          plan,
          role: "provider",
          checkedAt: input.checkedAt,
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      ]);
      writerMount = views[0].status === "fulfilled"
        ? views[0].value
        : undefined;
      providerMount = views[1].status === "fulfilled"
        ? views[1].value
        : undefined;
      const failedView = views.find(view => view.status === "rejected");
      if (failedView?.status === "rejected") throw failedView.reason;
      if (!writerMount || !providerMount) {
        throw new Error("Writer view creation returned incomplete evidence");
      }
      await input.prepareViews?.({
        plan,
        writerMount,
        providerMount,
        inspect: false,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      nativeLaunch = await this.native.launch({
        plan,
        writerMount,
        receiptPath: input.launcherReceiptPath,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      const [submission, ready] = await Promise.all([
        nativeLaunch.launcherExit,
        nativeLaunch.ready,
      ]);
      if (!submission.submitted) {
        throw new Error(submission.error || "Writer launch was rejected");
      }
      const state = await this.systemd.inspect(plan.unit);
      if (
        !state.mainPid
        || !state.invocationId
        || !state.controlGroup
        || state.controlGroup !== ready.cgroup
        || ready.workspace.device !== writerMount.device
        || ready.workspace.inode !== writerMount.inode
      ) {
        throw new Error(
          `Writer MainPID or mounted view changed after launch: ${
            JSON.stringify({
              state: {
                mainPid: state.mainPid ?? null,
                invocationId: state.invocationId ?? null,
                controlGroup: state.controlGroup ?? null,
                activeState: state.activeState,
                subState: state.subState,
              },
              ready: {
                cgroup: ready.cgroup,
                workspace: ready.workspace,
              },
              mount: {
                device: writerMount.device,
                inode: writerMount.inode,
              },
            })
          }`,
        );
      }
      const frozen = await this.systemd.freeze(
        plan.unit,
        state.invocationId,
      );
      if (
        frozen.pids.length !== 1
        || frozen.pids[0] !== String(state.mainPid)
      ) {
        throw new Error("Writer did not launch with one sole supervisor");
      }
      const [
        credentials,
        population,
        revalidatedWriter,
        revalidatedProvider,
      ] = await Promise.all([
        inspectFrozenWriterCgroupCredentials(
          frozen,
          { uid: 2_000, gid: 2_000 },
          "/proc",
          this.systemd.cgroupRoot,
        ),
        inspectUidProcessPopulation({
          uid: 2_000,
          expectedControlGroup: frozen.controlGroup,
          checkedAt: input.checkedAt,
        }),
        this.native.inspectView({
          plan,
          role: "writer",
          checkedAt: input.checkedAt,
        }),
        this.native.inspectView({
          plan,
          role: "provider",
          checkedAt: input.checkedAt,
        }),
      ]);
      if (
        !population.complete
        || population.processes.length !== 1
        || population.processes[0]?.pid !== frozen.mainPid
      ) {
        throw new Error("Writer UID has unexpected pre-release population");
      }
      if (
        revalidatedWriter.device !== writerMount.device
        || revalidatedWriter.inode !== writerMount.inode
        || revalidatedWriter.viewMountId !== writerMount.viewMountId
        || revalidatedProvider.device !== providerMount.device
        || revalidatedProvider.inode !== providerMount.inode
        || revalidatedProvider.viewMountId !== providerMount.viewMountId
      ) {
        throw new Error("Writer views changed after systemd launch");
      }
      const launchReceipt = createProposalWriterLaunchReceipt({
        plan,
        writerMount: revalidatedWriter,
        providerMount: revalidatedProvider,
        ready,
        invocationId: state.invocationId,
        mainPid: String(state.mainPid),
        controlGroup: state.controlGroup,
        cgroupDevice: frozen.cgroupDevice,
        cgroupInode: frozen.cgroupInode,
        credentialEvidence: credentials,
        populationEvidence: population,
        launchedAt: input.checkedAt,
      });
      await this.systemd.thaw(plan.unit, state.invocationId);
      return {
        nativeLaunch,
        launchReceipt,
        writerMount: revalidatedWriter,
        providerMount: revalidatedProvider,
      };
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      if (nativeLaunch) {
        try {
          await nativeLaunch.launcherExit;
        } catch {
          // The launch error is already represented by the primary failure.
        }
      }
      try {
        await this.systemd.stopAndCollect(plan.unit);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
      for (const receipt of [providerMount, writerMount]) {
        if (!receipt) continue;
        try {
          await this.native.detachView({ plan, receipt });
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) {
        throw new AggregateError(
          [error, ...rollbackErrors],
          "Writer launch failed and rollback was incomplete",
        );
      }
      throw error;
    }
  }

  async recover(input: {
    plan: WorkflowProposalWriterLaunchPlan;
    launchReceipt: unknown;
    controlDirectory: string;
    checkedAt: string;
    prepareViews?: (
      views: WorkflowProposalWriterViewSet,
    ) => Promise<void>;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalWriterStarted> {
    assertRootBoundary();
    input.signal?.throwIfAborted();
    const plan = normalizeProposalWriterLaunchPlan(input.plan);
    const launch = normalizeProposalWriterLaunchReceipt(
      input.launchReceipt,
      plan,
    );
    const state = await this.systemd.inspect(plan.unit);
    if (state.activeState !== "active") {
      const population = await inspectUidProcessPopulation({
        uid: 2_000,
        checkedAt: input.checkedAt,
      });
      if (
        !population.complete
        || population.processes.length !== 0
        || population.outsidePids.length !== 0
      ) {
        throw new Error(
          "Inactive writer unit retains unexpected UID authority",
        );
      }
      const cleanupErrors: unknown[] = [];
      for (const receipt of [
        launch.providerMount,
        launch.writerMount,
      ]) {
        try {
          await this.native.detachView({ plan, receipt });
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      try {
        await removeProposalWriterControlPipes(
          input.controlDirectory,
          plan.transitionId,
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
      if (cleanupErrors.length) {
        throw new AggregateError(
          cleanupErrors,
          "Inactive writer recovery cleanup was incomplete",
        );
      }
      throw new Error(
        "Inactive writer authority was retired; its mutation epoch requires explicit recovery",
      );
    }
    if (
      !state.mainPid
      || String(state.mainPid) !== launch.mainPid
      || state.invocationId !== launch.invocationId
      || state.controlGroup !== launch.controlGroup
    ) {
      throw new Error("Writer restart found another systemd authority");
    }
    const frozen = await this.systemd.freeze(plan.unit, launch.invocationId);
    let attached: WorkflowProposalWriterNativeAttachment | undefined;
    try {
      if (
        frozen.cgroupDevice !== launch.cgroupDevice
        || frozen.cgroupInode !== launch.cgroupInode
        || frozen.pids.length !== 1
        || String(frozen.pids[0]) !== launch.mainPid
      ) {
        throw new Error("Writer restart found another frozen cgroup");
      }
      const [credentials, population, writerMount, providerMount] =
        await Promise.all([
          inspectFrozenWriterCgroupCredentials(
            frozen,
            { uid: 2_000, gid: 2_000 },
            "/proc",
            this.systemd.cgroupRoot,
          ),
          inspectUidProcessPopulation({
            uid: 2_000,
            expectedControlGroup: frozen.controlGroup,
            checkedAt: input.checkedAt,
          }),
          this.native.inspectView({
            plan,
            role: "writer",
            checkedAt: input.checkedAt,
          }),
          this.native.inspectView({
            plan,
            role: "provider",
            checkedAt: input.checkedAt,
          }),
        ]);
      if (
        credentials.evidenceHash !== launch.credentialEvidenceHash
        || !population.complete
        || population.processes.length !== 1
        || String(population.processes[0]?.pid) !== launch.mainPid
        || writerMount.viewMountId !== launch.writerMount.viewMountId
        || writerMount.device !== launch.writerMount.device
        || writerMount.inode !== launch.writerMount.inode
        || providerMount.viewMountId !== launch.providerMount.viewMountId
        || providerMount.device !== launch.providerMount.device
        || providerMount.inode !== launch.providerMount.inode
      ) {
        throw new Error("Writer restart evidence changed launch authority");
      }
      await input.prepareViews?.({
        plan,
        writerMount,
        providerMount,
        inspect: true,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      attached = this.native.attach({
        plan,
        controlDirectory: input.controlDirectory,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      await this.systemd.thaw(plan.unit, launch.invocationId);
      process.kill(state.mainPid, "SIGUSR1");
      const ready = await attached.transport.ready(input.signal);
      if (ready.readyHash !== launch.readyHash) {
        throw new Error("Writer restart readiness changed");
      }
      return {
        nativeLaunch: attached,
        launchReceipt: launch,
        writerMount,
        providerMount,
      };
    } catch (error) {
      await this.systemd.thaw(plan.unit, launch.invocationId)
        .catch(() => undefined);
      await attached?.transport.closeInput().catch(() => undefined);
      throw error;
    }
  }
}

/** Ordered freeze → P → termination boundary used after durable handoff. */
export class WorkflowProposalWriterCaptureController {
  constructor(
    readonly native: WorkflowProposalWriterNativeClient,
    readonly systemd: SystemdSystemWriterController,
    readonly objects: WorkflowProposalBtrfsObjectStore,
  ) {}

  async capture(input: {
    plan: WorkflowProposalWriterLaunchPlan;
    launch: WorkflowProposalWriterLaunchReceipt;
    handoff: WorkflowWriterHandoffIntent;
    writable: WorkflowProposalBtrfsSourceObject;
    proposalBinding: ProposalPhysicalObjectBinding;
    proposalCreatedAt: string;
    capturedAt: string;
    signal?: AbortSignal;
  }): Promise<WorkflowProposalWriterCaptureReceipt> {
    assertRootBoundary();
    const plan = normalizeProposalWriterLaunchPlan(input.plan);
    const launch = normalizeProposalWriterLaunchReceipt(
      input.launch,
      plan,
    );
    input.signal?.throwIfAborted();
    const frozen = await this.systemd.freeze(
      launch.unit,
      launch.invocationId,
    );
    // No cancellation point is accepted between the successful freeze and
    // immutable P. A caller cancellation leaves this exact frozen state for
    // startup reconciliation instead of weakening capture.
    const credentials = await inspectFrozenWriterCgroupCredentials(
      frozen,
      { uid: 2_000, gid: 2_000 },
      "/proc",
      this.systemd.cgroupRoot,
    );
    const population = await inspectUidProcessPopulation({
      uid: 2_000,
      expectedControlGroup: frozen.controlGroup,
      checkedAt: input.capturedAt,
    });
    if (
      !population.complete
      || population.processes.map(process => process.pid).join(",")
        !== frozen.pids.join(",")
    ) {
      throw new Error("Writer UID population changed at final freeze");
    }
    const finalWriterMount = await this.native.inspectView({
      plan,
      role: "writer",
      checkedAt: input.capturedAt,
    });
    const proposal = await this.objects.createSnapshot({
      binding: input.proposalBinding,
      source: input.writable,
      createdAt: input.proposalCreatedAt,
    });
    await this.systemd.stopAndCollect(
      launch.unit,
      launch.invocationId,
    );
    const absent = await inspectUidProcessPopulation({
      uid: 2_000,
      checkedAt: input.capturedAt,
    });
    if (
      !absent.complete
      || absent.processes.length !== 0
      || absent.outsidePids.length !== 0
    ) {
      throw new Error("Writer UID authority remains after collection");
    }
    await this.native.detachView({
      plan,
      receipt: launch.providerMount,
    });
    await this.native.detachView({
      plan,
      receipt: finalWriterMount,
    });
    return createProposalWriterCaptureReceipt({
      plan,
      launch,
      handoff: input.handoff,
      frozenCgroup: frozen,
      frozenCredentials: credentials,
      finalWriterMount,
      proposalReceipt: proposal.receipt,
      snapshotIoctlErrno: proposal.snapshotIoctlErrno,
      processAbsenceEvidence: absent,
      capturedAt: input.capturedAt,
    });
  }
}

async function runNative(
  executable: string,
  argv: string[],
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const child = spawn(executable, argv, {
    cwd: "/",
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
    ...(signal ? { signal } : {}),
  });
  let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  child.stdout.on("data", chunk => {
    stdout = appendBounded(stdout, Buffer.from(chunk), MAX_NATIVE_OUTPUT);
  });
  child.stderr.on("data", chunk => {
    stderr = appendBounded(stderr, Buffer.from(chunk), MAX_NATIVE_OUTPUT);
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const lines = stdout.toString("utf8").trimEnd().split("\n");
  if (lines.length !== 1 || !lines[0]) {
    throw new Error(
      stderr.toString("utf8").trim()
      || `Writer native helper exited ${code ?? "without status"}`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(lines[0]);
  } catch {
    throw new Error("Writer native helper emitted invalid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Writer native helper emitted invalid JSON");
  }
  if (code !== 0) {
    const failure = value as Record<string, unknown>;
    const operation = typeof failure.operation === "string"
      ? failure.operation
      : "operation";
    const stage = typeof failure.stage === "string"
      ? ` at ${failure.stage}`
      : "";
    const nativeErrno = typeof failure.errno === "number"
      ? ` (errno ${failure.errno})`
      : "";
    throw new Error(
      `Writer native ${operation} rejected${stage}${nativeErrno}`,
    );
  }
  return value as Record<string, unknown>;
}

async function readSubmission(
  receiptPath: string,
  plan: WorkflowProposalWriterLaunchPlan,
): Promise<WorkflowProposalWriterNativeSubmission> {
  const status = await fs.promises.lstat(receiptPath);
  if (
    !status.isFile()
    || status.isSymbolicLink()
    || status.nlink !== 1
    || (status.mode & 0o077) !== 0
    || status.size < 2
    || status.size > MAX_NATIVE_OUTPUT
  ) {
    throw new Error("Writer launcher receipt is unsafe");
  }
  const text = await fs.promises.readFile(receiptPath, "utf8");
  if (!text.endsWith("\n") || text.slice(0, -1).includes("\n")) {
    throw new Error("Writer launcher receipt encoding is invalid");
  }
  const value = JSON.parse(text.slice(0, -1)) as Record<string, unknown>;
  const keys = [
    "error", "format", "job", "launcherPid", "planHash",
    "productionAdmission", "submitted", "unit",
  ];
  if (
    Object.keys(value).sort().join(",") !== keys.sort().join(",")
    || value.format !== "pi-workflow-writer-launcher"
    || typeof value.error !== "string"
    || typeof value.job !== "string"
    || !/^[1-9][0-9]*$/u.test(String(value.launcherPid))
    || value.planHash !== plan.planHash
    || value.productionAdmission !== false
    || typeof value.submitted !== "boolean"
    || value.unit !== plan.unit
  ) {
    throw new Error("Writer launcher receipt changed plan identity");
  }
  return value as unknown as WorkflowProposalWriterNativeSubmission;
}

async function assertReviewedBinary(
  target: string,
  expectedHash: string,
): Promise<void> {
  const handle = await fs.promises.open(
    target,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const status = await handle.stat();
    if (
      !status.isFile()
      || status.isSymbolicLink()
      || status.nlink !== 1
      || status.uid !== 0
      || status.gid !== 0
      || (status.mode & 0o022) !== 0
      || sha256(await handle.readFile()) !== expectedHash
    ) {
      throw new Error(`Reviewed writer executable changed: ${target}`);
    }
  } finally {
    await handle.close();
  }
}

function assertRootBoundary(): void {
  if (
    (process.geteuid?.() ?? -1) !== 1_000
    || (process.getegid?.() ?? -1) !== 1_000
  ) {
    throw new Error(
      "Writer native client requires the admitted semantic coordinator",
    );
  }
}

function safeAbsolute(value: string, label: string): string {
  const resolved = path.resolve(value);
  if (
    value !== resolved
    || value.includes("\0")
    || value.includes("\\")
    || value.includes("//")
    || value.split("/").some(component =>
      component === "." || component === "..")
  ) {
    throw new TypeError(`Invalid ${label}`);
  }
  return value;
}

function decimal(value: unknown, label: string): string {
  if (
    typeof value !== "string"
    || !/^(?:0|[1-9][0-9]*)$/u.test(value)
    || BigInt(value) > 0xffff_ffff_ffff_ffffn
  ) {
    throw new Error(`Writer helper ${label} is invalid`);
  }
  return value;
}

function appendBounded(
  current: Buffer<ArrayBufferLike>,
  chunk: Buffer<ArrayBufferLike>,
  maximum: number,
): Buffer<ArrayBufferLike> {
  if (current.length >= maximum) return current;
  return Buffer.concat([
    current,
    chunk.subarray(0, maximum - current.length),
  ]);
}
