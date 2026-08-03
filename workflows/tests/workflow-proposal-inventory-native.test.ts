import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");

describe("proposal inventory native boundary", () => {
  it("binds the selected runner, collector, broker, parser, and state reader", async () => {
    const nativeRoot = path.join(root, "dist", "native");
    const manifest = JSON.parse(await fs.promises.readFile(
      path.join(nativeRoot, "proposal-inventory.json"),
      "utf8",
    )) as Record<string, any>;
    expect(manifest).toMatchObject({
      format: "pi-workflow-proposal-inventory-native",
      formatVersion: 1,
      collectorMechanism: "direct-systemd-dedicated-uid",
      productionAdmission: false,
      storage: { uid: 1_000, gid: 1_000 },
      collectorIdentity: {
        uid: 2_000,
        gid: 2_000,
        supplementaryGroups: "primary-only",
        capabilities: "all-five-empty",
        noNewPrivileges: true,
      },
      runner: {
        file: "workflow-proposal-inventory-runner",
        manager: "system",
      },
      collector: {
        file: "workflow-proposal-collector",
      },
      broker: {
        file: "workflow-btrfs-send-broker",
        operation: "send-no-data-pipe",
        flags: 9,
        protocolVersion: 1,
      },
      parser: {
        mechanism: "reviewed-systemd-setpriv-bootstrap",
        manager: "system",
        uid: 1_000,
        gid: 1_000,
        supplementaryGroups: "empty",
        entry: "../src/agents/proposal-inventory-parser-entry.js",
        stateReader: "workflow-btrfs-helper",
        setpriv: "/usr/bin/setpriv",
      },
      bounds: {
        pipeCapacityBytes: 1024 * 1024,
        maximumStreamBytes: 256 * 1024 * 1024,
        deadlineMilliseconds: 120_000,
      },
    });
    const bindings = [
      [manifest.runner.file, manifest.runner.sha256],
      [manifest.collector.file, manifest.collector.sha256],
      [manifest.broker.file, manifest.broker.sha256],
      [manifest.parser.stateReader, manifest.parser.stateReaderSha256],
      [manifest.parser.entry, manifest.parser.entrySha256],
    ];
    for (const [file, expected] of bindings) {
      const bytes = await fs.promises.readFile(
        path.resolve(nativeRoot, file),
      );
      expect(`sha256:${
        crypto.createHash("sha256").update(bytes).digest("hex")
      }`).toBe(expected);
    }
    expect(`sha256:${
      crypto.createHash("sha256").update(
        await fs.promises.readFile(manifest.parser.setpriv),
      ).digest("hex")
    }`).toBe(manifest.parser.setprivSha256);
  });

  it("keeps collection descriptor-only and selects no runtime fallback", async () => {
    const [runner, collector, broker] = await Promise.all([
      fs.promises.readFile(
        path.join(root, "native", "workflow-proposal-inventory-runner.c"),
        "utf8",
      ),
      fs.promises.readFile(
        path.join(root, "native", "workflow-proposal-collector.c"),
        "utf8",
      ),
      fs.promises.readFile(
        path.join(root, "native", "workflow-btrfs-send-broker.c"),
        "utf8",
      ),
    ]);
    expect(runner).toContain("StartTransientUnit");
    expect(runner).toContain("SOCK_SEQPACKET");
    expect(runner).toContain("O_NONBLOCK");
    expect(runner).toContain('"PrivatePIDs"');
    expect(runner).toContain('"CapabilityBoundingSet"');
    expect(runner).toContain('"RestrictNamespaces"');
    expect(runner).toContain('"TasksMax", 4');
    expect(collector).toContain("all-five-empty");
    expect(collector).toContain("PR_GET_NO_NEW_PRIVS");
    expect(collector).toContain("PR_CAPBSET_READ");
    expect(collector).toContain("EVP_sha256");
    expect(broker).toContain("send-no-data-pipe");
    expect(broker).toContain("O_NONBLOCK");
    expect(broker).toContain("BTRFS_SEND_FLAG_NO_FILE_DATA");
    expect(broker).not.toContain("fdatasync(OUTPUT_FD)");
    expect(`${runner}\n${collector}\n${broker}`)
      .not.toMatch(/controlled-bootstrap|runtime-fallback/u);
    expect(collector).not.toMatch(
      /\b(?:fork|exec[lvpe]*|system|popen|mount|ioctl)\s*\(/u,
    );
    expect(broker).not.toMatch(
      /\b(?:fork|exec[lvpe]*|system|popen|mount|socket)\s*\(/u,
    );
  });
});
