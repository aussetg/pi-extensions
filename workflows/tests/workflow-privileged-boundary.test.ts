import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  UnixWorkflowPrivilegedLaunchTransport,
} from "../src/runtime/privileged-launch-client.js";
import {
  encodeWorkflowPrivilegedLaunchRequest,
  encodeWorkflowPrivilegedLaunchResponse,
  parseWorkflowPrivilegedLaunchRequest,
  parseWorkflowPrivilegedLaunchResponse,
} from "../src/runtime/privileged-launch-contract.js";
import {
  createWorkflowInstalledReleaseAttestation,
  verifyInstalledWorkflowRelease,
  verifyWorkflowRelease,
} from "../src/runtime/release-manifest.js";
import { stableJson } from "../src/utils/stable-json.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("privileged workflow boundary", () => {
  it("verifies one complete deterministic release inventory", async () => {
    const release = await verifyWorkflowRelease(path.resolve("dist"));
    expect(release.manifest).toMatchObject({
      format: "pi-workflow-release",
      formatVersion: 1,
      productionAdmission: false,
      sourceHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      runtimeVersion: expect.stringMatching(/^[a-f0-9]{32}$/u),
      releaseHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
    });
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "native/workflow-privileged-launcher",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "systemd/pi-workflow-privileged-launch.socket",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "systemd/pi-workflow-privileged-launch.service",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "native/workflow-physical-broker",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "native/workflow-idmap-mount-worker",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "native/workflow-btrfs-send-broker-worker",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "native/workflow-btrfs-helper-client",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "native/workflow-btrfs-helper-worker",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "native/workflow-systemctl-client",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "systemd/pi-workflow-physical-broker.socket",
    );
    expect(release.manifest.files.map(entry => entry.path)).toContain(
      "systemd/pi-workflow-physical-broker.service",
    );
    expect(release.proposalAuthority.workflows.map(entry => entry.workflowId))
      .toEqual([
        "builtin:coding",
        "builtin:execute-plan",
        "builtin:goal",
        "builtin:optimize",
      ]);
    expect(release.manifest.files.map(entry => entry.path)).not.toContain(
      "systemd/pi-workflow-privileged-launch@.service",
    );
    const socketUnit = await fs.promises.readFile(
      path.join(
        release.root,
        "systemd",
        "pi-workflow-privileged-launch.socket",
      ),
      "utf8",
    );
    expect(socketUnit).toContain("Accept=no");
    expect(socketUnit).toContain(
      "Service=pi-workflow-privileged-launch.service",
    );
    const brokerUnit = await fs.promises.readFile(
      path.join(
        release.root,
        "systemd",
        "pi-workflow-privileged-launch.service",
      ),
      "utf8",
    );
    expect(brokerUnit).toContain("Type=notify");
    expect(brokerUnit).toContain("Restart=on-failure");
    expect(brokerUnit).toContain("ProtectHome=no");
    expect(brokerUnit).toContain(
      "ReadWritePaths=/home /var/lib/pi-workflows/bindings",
    );
    expect(brokerUnit).not.toContain("RestrictSUIDSGID=yes");
    expect(brokerUnit).not.toContain("CAP_SYS_ADMIN");
    const physicalSocketUnit = await fs.promises.readFile(
      path.join(
        release.root,
        "systemd",
        "pi-workflow-physical-broker.socket",
      ),
      "utf8",
    );
    expect(physicalSocketUnit).toContain(
      "ListenSequentialPacket=/run/pi-workflows/physical.sock",
    );
    expect(physicalSocketUnit).toContain("SocketGroup=1000");
    expect(physicalSocketUnit).toContain("SocketMode=0660");
    const physicalBrokerUnit = await fs.promises.readFile(
      path.join(
        release.root,
        "systemd",
        "pi-workflow-physical-broker.service",
      ),
      "utf8",
    );
    expect(physicalBrokerUnit).toContain(
      "CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER CAP_SETGID CAP_SETFCAP CAP_SETPCAP CAP_SETUID CAP_SYS_ADMIN",
    );
    expect(physicalBrokerUnit).not.toContain("PrivateMounts=yes");
    expect(physicalBrokerUnit).not.toContain("ProtectSystem=");
    expect(physicalBrokerUnit).not.toContain("ProtectHome=");
    expect(physicalBrokerUnit).not.toContain("RestrictSUIDSGID=yes");
    const physicalApi = JSON.parse(await fs.promises.readFile(
      path.join(
        release.root,
        "native",
        "privileged-physical-api.json",
      ),
      "utf8",
    )) as {
      broker: { capabilities: string[] };
      operations: Array<{
        operation: string;
        callerCapabilities: string[];
      }>;
    };
    expect(physicalApi.broker.capabilities).toEqual([
      "CAP_CHOWN",
      "CAP_DAC_OVERRIDE",
      "CAP_DAC_READ_SEARCH",
      "CAP_FOWNER",
      "CAP_SETGID",
      "CAP_SETFCAP",
      "CAP_SETPCAP",
      "CAP_SETUID",
      "CAP_SYS_ADMIN",
    ]);
    expect(physicalApi.operations).toContainEqual(
      expect.objectContaining({
        operation: "retire-subvolume",
        callerCapabilities: [],
      }),
    );
    expect(physicalApi.operations).toContainEqual(
      expect.objectContaining({
        operation: "manage-idmapped-view",
        callerCapabilities: [],
      }),
    );
    expect(physicalApi.operations).toContainEqual(
      expect.objectContaining({
        operation: "collect-btrfs-send",
        callerCapabilities: [],
      }),
    );
    expect(physicalApi.operations).toContainEqual(
      expect.objectContaining({
        operation: "execute-reviewed-physical-worker",
        callerCapabilities: [],
      }),
    );
    const privilegedLauncher = await fs.promises.readFile(
      path.join(
        release.root,
        "src",
        "runtime",
        "privileged-launcher.js",
      ),
      "utf8",
    );
    expect(privilegedLauncher).toContain(
      '"--property=NoNewPrivileges=yes"',
    );
    expect(privilegedLauncher).toContain(
      "`--property=User=${policy.storageUid}`",
    );
    expect(privilegedLauncher).toContain(
      '"--property=AmbientCapabilities="',
    );
    expect(privilegedLauncher).not.toContain(
      '"--property=User=root"',
    );
    expect(privilegedLauncher).not.toContain(
      '"--property=AmbientCapabilities=CAP_',
    );
    expect(privilegedLauncher).toContain(
      "physical.ensureProjectStores(prepared.proposalContext, prepared.projectBinding)",
    );
    expect(privilegedLauncher).not.toContain(
      '"--property=RestrictSUIDSGID=yes"',
    );
    for (const property of [
      "PrivateIPC",
      "PrivateTmp",
      "ProtectControlGroups",
      "ProtectKernelLogs",
      "ProtectKernelModules",
      "ProtectKernelTunables",
    ]) {
      expect(privilegedLauncher).not.toContain(
        `"--property=${property}=yes"`,
      );
    }

    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-release-"),
    );
    roots.push(root);
    const copied = path.join(root, release.manifest.releaseHash.slice(7));
    await fs.promises.cp(release.root, copied, { recursive: true });
    await expect(verifyWorkflowRelease(
      copied,
      release.manifest.releaseHash,
    )).resolves.toMatchObject({
      manifest: { releaseHash: release.manifest.releaseHash },
    });
    await fs.promises.appendFile(
      path.join(copied, "src", "runtime", "coordinator-entry.js"),
      "\n",
    );
    await expect(verifyWorkflowRelease(
      copied,
      release.manifest.releaseHash,
    )).rejects.toThrow("changed");
  });

  it("reduces launch verification to one root-custody attestation", async () => {
    const release = await verifyWorkflowRelease(path.resolve("dist"));
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-release-attestation-"),
    );
    roots.push(root);
    const copied = path.join(root, release.manifest.releaseHash.slice(7));
    const attestationPath = path.join(root, "release-attestation.json");
    await fs.promises.cp(release.root, copied, { recursive: true });
    const installed = await verifyWorkflowRelease(
      copied,
      release.manifest.releaseHash,
    );
    const attestation = await createWorkflowInstalledReleaseAttestation(
      installed,
      "2026-08-04T00:00:00.000Z",
    );
    await fs.promises.writeFile(
      attestationPath,
      `${stableJson(attestation)}\n`,
    );
    await expect(verifyInstalledWorkflowRelease(
      copied,
      release.manifest.releaseHash,
      attestationPath,
    )).resolves.toMatchObject({
      manifest: { releaseHash: release.manifest.releaseHash },
    });

    await fs.promises.appendFile(
      path.join(copied, "src", "runtime", "coordinator-entry.js"),
      "\n",
    );
    await expect(verifyInstalledWorkflowRelease(
      copied,
      release.manifest.releaseHash,
      attestationPath,
    )).resolves.toMatchObject({
      manifest: { releaseHash: release.manifest.releaseHash },
    });
    await expect(verifyWorkflowRelease(
      copied,
      release.manifest.releaseHash,
    )).rejects.toThrow("changed");
  });

  it("exchanges one exact bounded frame without relying on a client half-close", async () => {
    const root = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-launch-socket-"),
    );
    roots.push(root);
    const socketPath = path.join(root, "launch.sock");
    const runId = `flow_${"a".repeat(32)}`;
    let receivedResolve!: (value: Buffer) => void;
    const received = new Promise<Buffer>(resolve => {
      receivedResolve = resolve;
    });
    const server = net.createServer({ allowHalfOpen: true }, socket => {
      let request = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        request = Buffer.concat([request, chunk]);
        expect(request.length).toBeLessThanOrEqual(48);
        if (request.length !== 48) return;
        expect(socket.readableEnded).toBe(false);
        receivedResolve(request);
        socket.end(encodeWorkflowPrivilegedLaunchResponse({
          status: "started",
        }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, resolve);
    });
    try {
      const transport = new UnixWorkflowPrivilegedLaunchTransport({
        socketPath,
        timeoutMs: 2_000,
      });
      await expect(transport.exchange(
        encodeWorkflowPrivilegedLaunchRequest(runId),
      ).then(parseWorkflowPrivilegedLaunchResponse)).resolves.toEqual({
        status: "started",
      });
      expect(parseWorkflowPrivilegedLaunchRequest(await received))
        .toEqual({ runId });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
