import assert from "node:assert/strict";
import test from "node:test";
import { analyzeShellCommand } from "../src/shell-analysis/analyze.ts";

const options = {
  cwd: "/workspace",
  env: { HOME: "/home/test" },
};

test("file-listing adapters retain scopes, filters, and result-record limits", () => {
  assert.deepEqual(
    analyzeShellCommand(
      "rg --files -g '*.ts' -g '!vendor/**' -t rust src | head -n 20",
      options,
    ),
    {
      events: [{
        kind: "list",
        tool: "rg",
        scope: [{
          path: "src",
          pathKind: "directory",
          observedRanges: null,
        }],
        filters: {
          includeGlobs: ["*.ts"],
          excludeGlobs: ["vendor/**"],
          fileTypes: ["rust"],
        },
        resultRecords: { kind: "first", count: 20 },
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "read_only",
      emptySearchStatus: "last",
    },
  );

  assert.deepEqual(
    analyzeShellCommand("git ls-files -- src tests", options).events,
    [{
      kind: "list",
      tool: "git ls-files",
      scope: [
        { path: "src", pathKind: "unknown", observedRanges: null },
        { path: "tests", pathKind: "unknown", observedRanges: null },
      ],
      execution: "always",
      certainty: "exact",
    }],
  );
});

test("directory-list adapters describe their supported filters", () => {
  assert.deepEqual(
    analyzeShellCommand("ls -la src", options).events[0],
    {
      kind: "list",
      tool: "ls",
      scope: [{ path: "src", pathKind: "unknown", observedRanges: null }],
      filters: { hidden: true },
      execution: "always",
      certainty: "exact",
    },
  );

  assert.deepEqual(
    analyzeShellCommand("tree -a -L2 -P '*.ts' src", options).events[0],
    {
      kind: "list",
      tool: "tree",
      scope: [{ path: "src", pathKind: "directory", observedRanges: null }],
      filters: {
        namePatterns: [{
          text: "*.ts",
          syntax: "glob",
          target: "name",
        }],
        maxDepth: 2,
        hidden: true,
      },
      execution: "always",
      certainty: "exact",
    },
  );

  assert.deepEqual(
    analyzeShellCommand("du -d2 --exclude vendor src", options).events[0],
    {
      kind: "list",
      tool: "du",
      scope: [{ path: "src", pathKind: "unknown", observedRanges: null }],
      filters: {
        excludeGlobs: ["vendor"],
        maxDepth: 2,
      },
      execution: "always",
      certainty: "exact",
    },
  );
});

test("find and fd preserve filename-search semantics without calling them content searches", () => {
  assert.deepEqual(
    analyzeShellCommand(
      "find src -mindepth 1 -maxdepth 2 -type f -name '*.ts'",
      options,
    ).events[0],
    {
      kind: "list",
      tool: "find",
      scope: [{ path: "src", pathKind: "directory", observedRanges: null }],
      filters: {
        namePatterns: [{
          text: "*.ts",
          syntax: "glob",
          target: "name",
          caseSensitive: true,
        }],
        entryTypes: ["file"],
        minDepth: 1,
        maxDepth: 2,
      },
      execution: "always",
      certainty: "exact",
    },
  );

  assert.deepEqual(
    analyzeShellCommand("fd -H -t f -e ts needle src", options).events[0],
    {
      kind: "list",
      tool: "fd",
      scope: [{ path: "src", pathKind: "directory", observedRanges: null }],
      filters: {
        namePatterns: [{
          text: "needle",
          syntax: "regex",
          target: "name",
        }],
        extensions: ["ts"],
        entryTypes: ["file"],
        hidden: true,
      },
      execution: "always",
      certainty: "exact",
    },
  );

  assert.deepEqual(
    analyzeShellCommand(
      String.raw`find node_modules -type f \( -name '*.node' -o -name '*.so' \) -printf '%p %s bytes\n' | sort`,
      options,
    ).events[0],
    {
      kind: "list",
      tool: "find",
      scope: [{
        path: "node_modules",
        pathKind: "directory",
        observedRanges: null,
      }],
      filters: {
        namePatterns: [
          {
            text: "*.node",
            syntax: "glob",
            target: "name",
            caseSensitive: true,
          },
          {
            text: "*.so",
            syntax: "glob",
            target: "name",
            caseSensitive: true,
          },
        ],
        namePatternMode: "any",
        entryTypes: ["file"],
      },
      execution: "always",
      certainty: "exact",
    },
  );

  assert.deepEqual(
    analyzeShellCommand(
      "find rich-tools -path rich-tools/node_modules -prune -o -type f -print | sort",
      options,
    ).events[0],
    {
      kind: "list",
      tool: "find",
      scope: [{
        path: "rich-tools",
        pathKind: "directory",
        observedRanges: null,
      }],
      filters: {
        prunedPathPatterns: ["rich-tools/node_modules"],
        entryTypes: ["file"],
      },
      execution: "always",
      certainty: "exact",
    },
  );

  assert.deepEqual(
    analyzeShellCommand(
      "find . -xdev -maxdepth 3 -type f -not -path './.git/*' | sort",
      options,
    ).events[0],
    {
      kind: "list",
      tool: "find",
      scope: [{ path: ".", pathKind: "directory", observedRanges: null }],
      filters: {
        excludePathPatterns: ["./.git/*"],
        entryTypes: ["file"],
        maxDepth: 3,
        oneFileSystem: true,
      },
      execution: "always",
      certainty: "exact",
    },
  );

  for (const command of [
    "find . -print -not -path './.git/*'",
    "find . -print0 -not -path './.git/*'",
    "find . -ls -not -path './.git/*'",
    String.raw`find . -printf '%p\n' -not -path './.git/*'`,
  ]) {
    assert.equal(
      analyzeShellCommand(command, options).completeness,
      "unknown",
      command,
    );
  }
});

test("git grep uses repository scope and preserves repeated patterns", () => {
  assert.deepEqual(
    analyzeShellCommand(
      "git grep --cached -e TODO -e FIXME -- src tests",
      options,
    ).events,
    [{
      kind: "search",
      tool: "git grep",
      patterns: [
        { text: "TODO", syntax: "regex", source: "argument" },
        { text: "FIXME", syntax: "regex", source: "argument" },
      ],
      scope: [
        { path: "src", pathKind: "unknown", observedRanges: null },
        { path: "tests", pathKind: "unknown", observedRanges: null },
      ],
      execution: "always",
      certainty: "exact",
    }],
  );
});

test("reader adapters preserve line provenance", () => {
  assert.deepEqual(
    analyzeShellCommand("bat --line-range 3:8 file", options).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: [[3, 8]],
      coverage: "subset",
      outputMapping: "preserved",
      execution: "always",
      certainty: "exact",
    }],
  );

  for (const command of [
    "less -FRX file",
    "more -s file",
    "nl -ba file",
  ]) {
    const analysis = analyzeShellCommand(command, options);
    assert.equal(analysis.completeness, "complete", command);
    assert.equal(analysis.effects, "read_only", command);
    assert.equal(analysis.events[0].kind, "read", command);
    assert.equal(analysis.events[0].path, "file", command);
  }

  assert.deepEqual(
    analyzeShellCommand(
      "awk 'NR >= 10 && NR <= 30 {print}' file",
      options,
    ).events[0].observedRanges,
    [[10, 30]],
  );

  assert.deepEqual(
    analyzeShellCommand("head -n 2 one two", options).events.map(
      (event) => [event.path, event.observedRanges, event.certainty],
    ),
    [
      ["one", [[1, 2]], "exact"],
      ["two", [[1, 2]], "exact"],
    ],
  );
  assert.deepEqual(
    analyzeShellCommand("cat one two | head -n 2", options).events.map(
      (event) => [event.path, event.observedRanges, event.certainty],
    ),
    [
      ["one", null, "partial"],
      ["two", null, "partial"],
    ],
  );
  assert.deepEqual(
    analyzeShellCommand("cut -s -d: -f1 file", options).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: null,
      coverage: "unknown",
      outputMapping: "preserved",
      execution: "always",
      certainty: "partial",
    }],
  );
});

test("safe formatters retain access intent and mark destroyed line mappings", () => {
  assert.deepEqual(
    analyzeShellCommand(
      "cat file | cut -f1 | sort -u | uniq | wc -l",
      options,
    ).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: null,
      coverage: "all",
      outputMapping: "destroyed",
      execution: "always",
      certainty: "exact",
    }],
  );

  const search = analyzeShellCommand(
    "rg foo src | cut -d: -f1 | sort -u | uniq | tee",
    options,
  );
  assert.equal(search.completeness, "complete");
  assert.equal(search.effects, "read_only");
  assert.equal(search.events[0].kind, "search");
  assert.equal(search.events[0].patterns[0].text, "foo");
});

test("safe sed and awk forms stay narrow", () => {
  assert.equal(
    analyzeShellCommand("rg foo src | sed 's/foo/bar/g'", options)
      .events[0].kind,
    "search",
  );
  assert.deepEqual(
    analyzeShellCommand("sed -n '/foo/,+20p' file", options).events,
    [{
      kind: "read",
      path: "file",
      observedRanges: null,
      coverage: "unknown",
      outputMapping: "preserved",
      execution: "always",
      certainty: "partial",
    }],
  );
  assert.equal(
    analyzeShellCommand(
      "awk 'BEGIN { system(\"touch /tmp/x\") } { print }' file",
      options,
    ).events[0].kind,
    "unknown",
  );
});

test("side-effecting list and formatter forms fail closed", () => {
  for (const command of [
    "sort -o output file",
    "sort --compress-program=touch file",
    "uniq - output",
    "tee hits.txt",
    "find . -delete",
    "find . -exec rm {} +",
    "find . -name one -name two",
    "fd foo -x rm {}",
    "fd foo --exec rm {}",
    "sed -i 's/a/b/' file",
    String.raw`sed 's/a/b\\nc/' file`,
    "awk -v ORS= '{print}' file",
    "bat --pager='touch /tmp/x' file",
  ]) {
    const analysis = analyzeShellCommand(command, options);
    assert.equal(analysis.completeness, "unknown", command);
    assert.equal(analysis.effects, "unknown", command);
    assert.equal(analysis.events.length, 1, command);
    assert.equal(analysis.events[0].kind, "unknown", command);
  }

  const lessWithPreprocessor = analyzeShellCommand("less file", {
    ...options,
    env: {
      ...options.env,
      LESSOPEN: "|lesspipe %s",
    },
  });
  assert.equal(lessWithPreprocessor.completeness, "unknown");
  assert.equal(lessWithPreprocessor.effects, "unknown");
  assert.equal(lessWithPreprocessor.events[0].kind, "unknown");
});
