import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeApplyPatchReplayMessages,
  prepareApplyPatchToolArguments,
  serializeApplyPatchOperations,
} from "../src/apply-patch-compat.ts";

const legacyOperations = [
  { type: "create_file", path: "hello.txt", diff: "+hello" },
  {
    type: "update_file",
    path: "old.txt",
    move_path: "new.txt",
    diff: "@@\n-old\n+new",
  },
  { type: "delete_file", path: "stale.txt" },
];

test("legacy operations serialize into a grammar-compatible patch envelope", () => {
  const patch = serializeApplyPatchOperations(legacyOperations);
  assert.equal(
    patch,
    "*** Begin Patch\n*** Add File: hello.txt\n+hello\n*** Update File: old.txt\n*** Move to: new.txt\n@@\n-old\n+new\n*** Delete File: stale.txt\n*** End Patch\n",
  );
  assert.deepEqual(prepareApplyPatchToolArguments({ operations: legacyOperations }), {
    patch,
  });
});

test("the old patchText argument is normalized to the grammar input property", () => {
  const patch = "*** Begin Patch\n*** Delete File: stale.txt\n*** End Patch\n";
  assert.deepEqual(prepareApplyPatchToolArguments({ patchText: patch }), { patch });
});

test("persisted operations are normalized before provider history conversion", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call_1|fc_old",
          name: "apply_patch",
          arguments: { operations: legacyOperations },
        },
      ],
    },
  ];
  const normalized = normalizeApplyPatchReplayMessages(messages);
  assert.ok(normalized);
  assert.equal(normalized[0].content[0].id, "call_1");
  assert.match(normalized[0].content[0].arguments.patch, /^\*\*\* Begin Patch/);
  assert.equal(messages[0].content[0].arguments.patch, undefined);
});

test("malformed historical arguments remain replayable as their original JSON", () => {
  const messages = [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "call_bad|fc_bad",
          name: "apply_patch",
          arguments: {},
        },
      ],
    },
  ];
  const normalized = normalizeApplyPatchReplayMessages(messages);
  assert.equal(normalized?.[0].content[0].id, "call_bad");
  assert.equal(normalized?.[0].content[0].arguments.patch, "{}");
});
