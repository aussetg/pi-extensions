import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  normalizeLineEndings,
  relativePathFromCwd,
  validatePatchPath,
} from "../src/util.ts";
import {
  normalizeLineEndings as normalizeRenderedLineEndings,
  resolveReadPath,
  toFsPath,
} from "../src/rich-tools/util.ts";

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

test("a leading @ and Unicode spaces belong to the path, as in Pi's file tools", () => {
  for (const file of ["@types/global.d.ts", "会議\u3000メモ.md"]) {
    assert.equal(validatePatchPath(file), file);
    assert.equal(toFsPath("/project", file), `/project/${file}`);
  }
});

test("read paths prefer the name as written, then the spellings Pi tries", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rich-tools-paths-"));
  try {
    const touch = (name) => writeFileSync(path.join(dir, name), "");
    const resolves = (asked, found) => assert.equal(resolveReadPath(dir, asked), path.join(dir, found));
    touch("a b.md");
    resolves("a\u00A0b.md", "a b.md");
    touch("a\u00A0b.md");
    resolves("a\u00A0b.md", "a\u00A0b.md");
    touch("Shot 9.41\u202FAM.png");
    resolves("Shot 9.41 AM.png", "Shot 9.41\u202FAM.png");
    resolves("missing\u3000file.md", "missing\u3000file.md");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
