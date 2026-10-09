// Preview tests whose patches update files in place: commits use bun:ffi
// renameat2, so they run under Pi's embedded Bun (`BUN_BE_BUN=1 pi test`).
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { executePatchOperation } from "../../src/patch-operation.ts";
import { buildPatchReceipt, MAX_INVOCATION_EVIDENCE_BYTES } from "../../src/patch-bridge/records.ts";
import { renderPatchRecord } from "../../src/patch-bridge/render.ts";

const theme = { fg: (_color, text) => text, bold: (text) => text };
const identity = {
  operationId: "parent:request", sessionGeneration: "generation",
  origin: { kind: "bash", toolCallId: "parent" }, cwd: "/tmp",
  patchHash: `sha256:${"a".repeat(64)}`,
};
const envelope = (body) => `*** Begin Patch\n${body}\n*** End Patch\n`;
const settled = (op) => ({
  version: 1, phase: "settled", receipt: buildPatchReceipt(op, identity, 1, { bytes: MAX_INVOCATION_EVIDENCE_BYTES }),
});

async function workspace(t) {
  const cwd = await fs.mkdtemp("/tmp/patch-preview-");
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  return cwd;
}

test("net preview handles moves, repeated updates, deletions, and empty creations", async (t) => {
  const cwd = await workspace(t);
  await fs.writeFile(path.join(cwd, "old"), "old\n");
  await fs.writeFile(path.join(cwd, "deleted"), "deleted\n");
  const result = await executePatchOperation({
    cwd, capturePreview: true, input: envelope(
      "*** Update File: old\n*** Move to: new\n@@\n-old\n+intermediate\n" +
      "*** Update File: new\n@@\n-intermediate\n+final\n*** Delete File: deleted\n*** Add File: empty",
    ),
  });
  assert.equal(result.mutation.outcome, "applied");
  const byPath = Object.fromEntries(result.preview.results.map((entry) => [path.basename(entry.path), entry]));
  assert.equal(byPath.old.change.type, "delete");
  assert.equal(byPath.new.change.content, "final\n");
  assert.equal(byPath.deleted.change.content, "deleted\n");
  assert.equal(byPath.empty.change.type, "add");
  assert.doesNotMatch(JSON.stringify(result.preview), /intermediate/);
  assert.deepEqual((await fs.readdir(cwd)).sort(), ["empty", "new"], "no temporary files remain");
});

test("saved before/after labels render as updates, never as filesystem moves", async (t) => {
  const cwd = await workspace(t);
  await fs.writeFile(path.join(cwd, "one"), "old\n");
  const op = await executePatchOperation({ cwd, capturePreview: true,
    input: envelope("*** Update File: one\n@@\n-old\n+new\n*** Add File: two\n+two"),
  });
  const lines = renderPatchRecord(settled(op), false, theme).render(140).join("\n");
  assert.match(lines, /update .*one/);
  assert.doesNotMatch(lines, /\bmove /);
  assert.match(lines, /create .*two/);
});
