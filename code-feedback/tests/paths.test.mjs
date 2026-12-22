import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveInputPath } from "../src/paths.ts";

test("tool paths are used as written, like Pi's file tools", () => {
  assert.equal(resolveInputPath({ path: "@types/global.d.ts" }, "/project"), "/project/@types/global.d.ts");
  assert.equal(resolveInputPath({ path: "会議\u3000メモ.md" }, "/project"), "/project/会議\u3000メモ.md");
  assert.equal(resolveInputPath({ path: "" }, "/project"), undefined);
});
