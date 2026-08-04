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
  verifyWorkflowRelease,
} from "../src/runtime/release-manifest.js";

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
      '"--property=AmbientCapabilities=CAP_SETUID"',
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
