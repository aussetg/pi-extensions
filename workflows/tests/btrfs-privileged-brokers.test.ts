import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseBtrfsDeleteSubvolumeBrokerResponse,
  parseBtrfsNoDataSendBrokerResponse,
} from "../src/experiments/btrfs-privileged-brokers.js";

const root = path.resolve(import.meta.dirname, "..");

describe("uninvoked privileged Btrfs broker artifacts", () => {
  it("builds reviewed non-setuid ELF files with an exact hash manifest", async () => {
    const nativeRoot = path.join(root, "dist", "native");
    const manifest = JSON.parse(await fs.promises.readFile(
      path.join(nativeRoot, "privileged-brokers.json"),
      "utf8",
    )) as {
      format: string;
      brokers: Array<{
        operation: string;
        file: string;
        sha256: string;
        inheritedDescriptors: string[];
        requiresEffectiveUid: number;
      }>;
    };
    expect(manifest).toEqual({
      format: "pi-workflow-btrfs-privileged-brokers-v1",
      brokers: [
        {
          operation: "send-no-data",
          file: "workflow-btrfs-send-broker",
          sha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
          inheritedDescriptors: ["source", "target", "output"],
          requiresEffectiveUid: 0,
        },
        {
          operation: "delete-subvolume",
          file: "workflow-btrfs-delete-broker",
          sha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
          inheritedDescriptors: ["parent"],
          requiresEffectiveUid: 0,
        },
      ],
    });

    for (const broker of manifest.brokers) {
      const target = path.join(nativeRoot, broker.file);
      const [status, bytes] = await Promise.all([
        fs.promises.lstat(target),
        fs.promises.readFile(target),
      ]);
      expect(status.isFile()).toBe(true);
      expect(status.isSymbolicLink()).toBe(false);
      expect(status.nlink).toBe(1);
      expect(status.mode & 0o7777).toBe(0o755);
      expect(status.mode & 0o6000).toBe(0);
      expect(bytes.subarray(0, 4)).toEqual(
        Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
      );
      expect(`sha256:${
        crypto.createHash("sha256").update(bytes).digest("hex")
      }`).toBe(broker.sha256);
    }
  });

  it("keeps each C surface fixed and free of ambient command facilities", async () => {
    const send = await fs.promises.readFile(
      path.join(root, "native", "workflow-btrfs-send-broker.c"),
      "utf8",
    );
    const deletion = await fs.promises.readFile(
      path.join(root, "native", "workflow-btrfs-delete-broker.c"),
      "utf8",
    );
    const common = await fs.promises.readFile(
      path.join(root, "native", "workflow-btrfs-broker-common.h"),
      "utf8",
    );
    expect(send).toContain("BTRFS_SEND_FLAG_NO_FILE_DATA");
    expect(send).toContain("clone_sources_count = 0");
    expect(send).toContain("clone_sources = 0");
    expect(send).toContain("BTRFS_IOC_SEND");
    expect(deletion).toContain("BTRFS_IOC_GET_SUBVOL_ROOTREF");
    expect(deletion).toContain("BTRFS_IOC_SNAP_DESTROY_V2");
    expect(deletion).toContain("BTRFS_IOC_SYNC");
    for (const source of [send, deletion, common]) {
      expect(source).not.toMatch(/\b(?:exec[lvpe]*|system|popen|socket|mount)\s*\(/u);
    }
  });

  it("strictly parses bounded fixed success receipts", () => {
    expect(parseBtrfsNoDataSendBrokerResponse({
      ok: true,
      operation: "send-no-data",
      flags: 9,
      protocolVersion: 1,
      bytes: "4096",
      sourceRootId: "256",
      targetRootId: "257",
    })).toMatchObject({ bytes: "4096", flags: 9 });
    expect(parseBtrfsDeleteSubvolumeBrokerResponse({
      ok: true,
      operation: "delete-subvolume",
      name: "obj_00000000000000000000000000000001",
      subvolumeId: "257",
      synced: true,
    })).toMatchObject({ synced: true });

    expect(() => parseBtrfsNoDataSendBrokerResponse({
      ok: true,
      operation: "send-no-data",
      flags: 1,
      protocolVersion: 1,
      bytes: "4096",
      sourceRootId: "256",
      targetRootId: "257",
    })).toThrow("response is invalid");
    expect(() => parseBtrfsDeleteSubvolumeBrokerResponse({
      ok: true,
      operation: "delete-subvolume",
      name: "../project",
      subvolumeId: "257",
      synced: true,
    })).toThrow("response is invalid");
  });
});
