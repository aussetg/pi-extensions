import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  publishTerminalEvidenceFile,
  publishTerminalEvidenceRecord,
  recoverTerminalEvidenceStaging,
  verifyTerminalEvidenceFile,
} from "../src/runtime/terminal-evidence-files.js";
import { sha256 } from "../src/utils/hashes.js";
import { modelRootFileCustody } from "./fixtures/root-file-custody.js";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "terminal-evidence-"));
  roots.push(root);
  modelRootFileCustody(root);
  const target = path.join(root, "selected.body");
  const content = Buffer.from([0, 255, 128, 10, 13, 42]);
  return { root, target, content, bytes: content.length, hash: sha256(content) };
}

describe("complete, durable recovery evidence publication", () => {
  it("uses one canonical bounded record publisher with exact replay", async () => {
    const { root } = await fixture();
    const target = path.join(root, "record.json");
    await publishTerminalEvidenceRecord(root, "record.json", { b: 2, a: 1 });
    expect(await fs.promises.readFile(target, "utf8")).toBe('{"a":1,"b":2}\n');
    await publishTerminalEvidenceRecord(root, "record.json", { a: 1, b: 2 });
    await expect(publishTerminalEvidenceRecord(root, "record.json", { a: 2, b: 2 }))
      .rejects.toThrow("changed content");
    await expect(publishTerminalEvidenceRecord(root, "large.json", { text: "x".repeat(65_536) }))
      .rejects.toThrow("byte bound");
    expect(await fs.promises.readdir(root)).toEqual(["record.json"]);
  });

  it("publishes complete bytes and accepts an exact retry", async () => {
    const input = await fixture();
    await publishTerminalEvidenceFile(input);
    await publishTerminalEvidenceFile(input);
    await verifyTerminalEvidenceFile(input.target, input.bytes, input.hash);
    expect(await fs.promises.readdir(input.root)).toEqual(["selected.body"]);
  });

  it.each(["created", "chunk-written", "written", "owned", "mode-set", "synced", "linked", "directory-synced"] as const)(
    "preserves an absent or complete final file when interrupted after %s",
    async boundary => {
      const input = await fixture();
      await expect(publishTerminalEvidenceFile({
        ...input, onStage: stage => { if (stage === boundary) throw new Error("fixture interruption"); },
      })).rejects.toThrow("fixture interruption");
      if (boundary === "linked" || boundary === "directory-synced") {
        expect(await fs.promises.readFile(input.target)).toEqual(input.content);
      } else {
        expect(fs.existsSync(input.target)).toBe(false);
      }
      await publishTerminalEvidenceFile(input);
      await verifyTerminalEvidenceFile(input.target, input.bytes, input.hash);
    },
  );

  it("does not publish a partial stream", async () => {
    const input = await fixture();
    async function* partial() {
      yield input.content.subarray(0, 2);
      throw new Error("fixture read interrupted");
    }
    await expect(publishTerminalEvidenceFile({ ...input, content: partial() }))
      .rejects.toThrow("fixture read interrupted");
    expect(await fs.promises.readdir(input.root)).toEqual([]);
    await publishTerminalEvidenceFile(input);
  });

  it.each(["short-write", "zero-write", "ENOSPC", "EIO"] as const)(
    "handles %s after a real partial write without publishing partial evidence",
    async fault => {
      const input = await fixture();
      // Preserve the root-custody adapter's implementation, not its mutable
      // mock function (calling that after replacement would recurse).
      const open = vi.mocked(fs.promises.open).getMockImplementation()!;
      vi.mocked(fs.promises.open).mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[1] === "wx") {
          const write = handle.write.bind(handle);
          let calls = 0;
          vi.spyOn(handle, "write").mockImplementation((async (buffer: Buffer, offset: number, length: number) => {
            if (calls++ > 0 && fault !== "short-write") {
              if (fault === "zero-write") return { bytesWritten: 0, buffer };
              throw Object.assign(new Error(`injected ${fault}`), { code: fault });
            }
            return write(buffer, offset, Math.min(2, length));
          }) as typeof handle.write);
        }
        return handle;
      });
      if (fault === "short-write") {
        await publishTerminalEvidenceFile(input);
        await verifyTerminalEvidenceFile(input.target, input.bytes, input.hash);
      } else {
        await expect(publishTerminalEvidenceFile(input)).rejects.toThrow(
          fault === "zero-write" ? "no progress" : `injected ${fault}`,
        );
        expect(await fs.promises.readdir(input.root)).toEqual([]);
      }
      vi.mocked(fs.promises.open).mockImplementation(open);
      await publishTerminalEvidenceFile(input);
      expect(await fs.promises.readFile(input.target)).toEqual(input.content);
    },
  );

  it.each(["short-source", "long-source", "wrong-digest"] as const)(
    "rejects %s before publishing the final name",
    async fault => {
      const input = await fixture();
      await expect(publishTerminalEvidenceFile({
        ...input,
        content: fault === "short-source" ? input.content.subarray(1)
          : fault === "long-source" ? Buffer.concat([input.content, Buffer.from([0])])
            : Buffer.alloc(input.bytes),
      })).rejects.toThrow(/bound|changed content/);
      expect(await fs.promises.readdir(input.root)).toEqual([]);
      await publishTerminalEvidenceFile(input);
    },
  );

  it("rejects changed bytes rather than replacing published evidence", async () => {
    const input = await fixture();
    await publishTerminalEvidenceFile(input);
    const changed = Buffer.alloc(input.bytes);
    await expect(publishTerminalEvidenceFile({ ...input, content: changed, hash: sha256(changed) }))
      .rejects.toThrow("changed content");
    expect(await fs.promises.readFile(input.target)).toEqual(input.content);
  });

  it("refuses a published symlink without following or repairing it", async () => {
    const input = await fixture(), other = path.join(input.root, "other");
    await fs.promises.writeFile(other, input.content, { mode: 0o600 });
    await fs.promises.symlink(other, input.target);
    await expect(publishTerminalEvidenceFile(input)).rejects.toThrow();
    expect((await fs.promises.lstat(input.target)).isSymbolicLink()).toBe(true);
    expect(await fs.promises.readFile(other)).toEqual(input.content);
  });

  it("refuses changed staging custody without deleting it", async () => {
    const input = await fixture();
    const prefix = crypto.createHash("sha256").update(path.basename(input.target)).digest("hex").slice(0, 16);
    const temporary = path.join(input.root, `.pending-${prefix}-${crypto.randomUUID()}`);
    await fs.promises.writeFile(temporary, "opaque retained staging", { mode: 0o644 });
    await expect(publishTerminalEvidenceFile(input)).rejects.toThrow("staging changed custody");
    expect(await fs.promises.readFile(temporary, "utf8")).toBe("opaque retained staging");
    expect(fs.existsSync(input.target)).toBe(false);
  });

  it.each([false, true])("recovers interrupted staging with final name present=%s", async linked => {
    const input = await fixture();
    const prefix = crypto.createHash("sha256").update(path.basename(input.target)).digest("hex").slice(0, 16);
    const temporary = path.join(input.root, `.pending-${prefix}-${crypto.randomUUID()}`);
    await fs.promises.writeFile(temporary, input.content, { mode: 0o600 });
    if (linked) await fs.promises.link(temporary, input.target);
    const unrelated = path.join(input.root, `.pending-${"b".repeat(16)}-${crypto.randomUUID()}`);
    await fs.promises.writeFile(unrelated, "other publication", { mode: 0o600 });
    await recoverTerminalEvidenceStaging(input.target);
    expect(fs.existsSync(temporary)).toBe(false);
    expect(fs.existsSync(unrelated)).toBe(true);
    await publishTerminalEvidenceFile(input);
    expect((await fs.promises.stat(input.target)).nlink).toBe(1);
    await verifyTerminalEvidenceFile(input.target, input.bytes, input.hash);
  });
});
