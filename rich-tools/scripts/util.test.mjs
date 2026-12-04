import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeLineEndings,
  relativePathFromCwd,
} from "../src/util.ts";
import { normalizeLineEndings as normalizeRenderedLineEndings } from "../src/rich-tools/util.ts";

test("line-ending normalization preserves text and converts CRLF and bare CR to LF", () => {
  for (const normalize of [normalizeLineEndings, normalizeRenderedLineEndings]) {
    for (const [input, expected] of [
      ["", ""],
      ["one\ntwo\n", "one\ntwo\n"],
      ["one\r\ntwo\r\n", "one\ntwo\n"],
      ["one\rtwo\r", "one\ntwo\n"],
      ["😀\r\ncafé\rtail\n", "😀\ncafé\ntail\n"],
      ["\r\r\n", "\n\n"],
    ]) {
      assert.equal(normalize(input), expected);
    }
  }
});

test("relative display paths normalize absolute POSIX paths and stay inside cwd", () => {
  for (const [file, cwd, expected] of [
    ["/project/src/main.ts", "/project", "src/main.ts"],
    ["/project", "/project/", undefined],
    ["/project-other/main.ts", "/project", undefined],
    ["/outside/main.ts", "/project", undefined],
    ["/project/a/../b", "/project", "b"],
    ["//project///a/./b/../c/", "//project/.", "a/c"],
    ["/../../project/a", "/project", "a"],
    ["/project/a\\b", "/project", "a\\b"],
    ["/main.ts", "/", "main.ts"],
    ["/main.ts", "/..", "main.ts"],
    ["project/main.ts", "/project", undefined],
    ["/project/main.ts", "project", undefined],
    ["/project/main.ts", undefined, undefined],
  ]) {
    assert.equal(relativePathFromCwd(file, cwd), expected, JSON.stringify({ file, cwd }));
  }
});
