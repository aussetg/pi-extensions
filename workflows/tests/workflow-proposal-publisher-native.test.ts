import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  proposalPublisherUnitName,
} from "../src/systemd/proposal-publisher-native.js";
import {
  PROPOSAL_PROJECTION_POLICY_HASH,
} from "../src/proposals/projection-policy.js";

const root = path.resolve(import.meta.dirname, "..");

describe("proposal publisher native boundary", () => {
  it("binds the sole selected idmap, runner, and publisher mechanism", async () => {
    const nativeRoot = path.join(root, "dist", "native");
    const manifest = JSON.parse(await fs.promises.readFile(
      path.join(nativeRoot, "proposal-projection.json"),
      "utf8",
    )) as Record<string, any>;
    expect(manifest).toMatchObject({
      format: "pi-workflow-proposal-projection-native",
      formatVersion: 1,
      projectionPolicyHash: PROPOSAL_PROJECTION_POLICY_HASH,
      productionAdmission: false,
      identity: {
        uid: 2_000,
        gid: 2_000,
        supplementaryGroups: "primary-only",
        capabilities: "all-five-empty",
        noNewPrivileges: true,
      },
      views: {
        helper: "workflow-idmap-mount",
        proposal: "storage-1000-to-publisher-2000-read-only",
        candidate: "storage-1000-to-publisher-2000-read-write",
      },
      runner: {
        file: "workflow-proposal-publisher-runner",
        manager: "system",
        proposalMount: "/proposal",
        candidateMount: "/candidate",
      },
      publisher: {
        file: "workflow-proposal-publisher",
        protocol: "canonical-fd-plan-v1",
        linkage: "static-pie",
        rootFilesystem: "empty-private-root",
        regularFileCopy: "read-write-fresh-inode",
        reflinks: false,
      },
    });
    for (const [file, expected] of [
      [manifest.views.helper, manifest.views.helperSha256],
      [manifest.runner.file, manifest.runner.sha256],
      [manifest.publisher.file, manifest.publisher.sha256],
    ]) {
      const bytes = await fs.promises.readFile(
        path.join(nativeRoot, file),
      );
      expect(`sha256:${
        crypto.createHash("sha256").update(bytes).digest("hex")
      }`).toBe(expected);
    }
  });

  it("uses fd plans, openat2 confinement, fresh copies, and no runtime fallback", async () => {
    const [publisher, runner, idmap] = await Promise.all([
      fs.promises.readFile(
        path.join(root, "native", "workflow-proposal-publisher.c"),
        "utf8",
      ),
      fs.promises.readFile(
        path.join(root, "native", "workflow-proposal-publisher-runner.c"),
        "utf8",
      ),
      fs.promises.readFile(
        path.join(root, "native", "workflow-idmap-mount.c"),
        "utf8",
      ),
    ]);
    for (const restriction of [
      "RESOLVE_BENEATH",
      "RESOLVE_NO_MAGICLINKS",
      "RESOLVE_NO_SYMLINKS",
    ]) expect(publisher).toContain(restriction);
    expect(publisher).not.toContain("RESOLVE_NO_XDEV");
    expect(publisher).toContain("O_CREAT | O_EXCL");
    expect(publisher).toContain("SYS_renameat2");
    expect(publisher).toContain("empty_xattrs");
    expect(publisher).toContain("empty_file_properties");
    expect(publisher).toContain("sha256_self_test");
    expect(publisher).not.toContain("openssl/");
    expect(publisher).not.toMatch(/\b(?:reflink|FICLONE|copy_file_range)\b/u);
    expect(publisher).not.toMatch(
      /\b(?:fork|exec[lvpe]*|system|popen|mount)\s*\(/u,
    );
    expect(runner).toContain("StartTransientUnit");
    expect(runner).toContain("BindReadOnlyPaths");
    expect(runner).toContain("BindPaths");
    expect(runner).toContain('"RootDirectory"');
    expect(runner).toContain('publisher, "/publisher"');
    expect(runner).toContain('empty_directory, "/usr"');
    expect(runner).toContain('"CapabilityBoundingSet"');
    expect(runner).toContain('"PrivatePIDs"');
    expect(runner).not.toContain("RestrictSUIDSGID\", 1");
    expect(idmap).toContain('"proposal"');
    expect(idmap).toContain('"candidate"');
    expect(idmap).toContain('"graft-prefix"');
    expect(idmap).toContain('"inspect-graft"');
    expect(`${publisher}\n${runner}\n${idmap}`)
      .not.toMatch(/runtime[-_ ]fallback|second[-_ ]send/iu);
  });

  it("derives one revision-bound system service name", () => {
    expect(proposalPublisherUnitName(
      "transition_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "selection_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    )).toBe(
      "pi-workflow-publisher-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbb.service",
    );
  });
});
