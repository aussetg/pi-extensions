import assert from "node:assert/strict";
import test from "node:test";
import { analyzeShellCommand } from "../src/shell-analysis/analyze.ts";

const analysisOptions = {
  cwd: "/workspace",
  env: { HOME: "/home/test" },
};

const goldenCases = [
  {
    name: "pipelines carry source ranges into searches",
    command: "sed -n '20,100p' /a/file | rg -F needle",
    expected: {
      completeness: "complete",
      effects: "read_only",
      events: [
        {
          kind: "search",
          tool: "rg",
          patterns: [{ text: "needle", syntax: "fixed", source: "argument" }],
          scope: [
            {
              path: "/a/file",
              pathKind: "file",
              observedRanges: [[20, 100]],
            },
          ],
          execution: "always",
          certainty: "exact",
        },
      ],
    },
  },
  {
    name: "head after a search limits result records rather than source lines",
    command: "rg TODO file | head -n 10",
    expected: {
      completeness: "complete",
      effects: "read_only",
      events: [
        {
          kind: "search",
          tool: "rg",
          patterns: [{ text: "TODO", syntax: "regex", source: "argument" }],
          scope: [
            {
              path: "file",
              pathKind: "file",
              observedRanges: null,
            },
          ],
          resultRecords: { kind: "first", count: 10 },
          execution: "always",
          certainty: "exact",
        },
      ],
    },
  },
  {
    name: "or-list fallback reads are conditional",
    command: "cat a || cat fallback",
    expected: {
      completeness: "complete",
      effects: "read_only",
      events: [
        {
          kind: "read",
          path: "a",
          observedRanges: null,
          coverage: "all",
          outputMapping: "preserved",
          execution: "always",
          certainty: "exact",
        },
        {
          kind: "read",
          path: "fallback",
          observedRanges: null,
          coverage: "all",
          outputMapping: "preserved",
          execution: "conditional",
          certainty: "exact",
        },
      ],
    },
  },
  {
    name: "ripgrep retains every explicit search scope",
    command: "rg foo a b",
    expected: {
      completeness: "complete",
      effects: "read_only",
      events: [
        {
          kind: "search",
          tool: "rg",
          patterns: [{ text: "foo", syntax: "regex", source: "argument" }],
          scope: [
            { path: "a", pathKind: "file", observedRanges: null },
            { path: "b", pathKind: "file", observedRanges: null },
          ],
          execution: "always",
          certainty: "exact",
        },
      ],
    },
  },
  {
    name: "grep retains repeated patterns and every explicit scope",
    command: "grep -e foo -e bar a b",
    expected: {
      completeness: "complete",
      effects: "read_only",
      events: [
        {
          kind: "search",
          tool: "grep",
          patterns: [
            { text: "foo", syntax: "regex", source: "argument" },
            { text: "bar", syntax: "regex", source: "argument" },
          ],
          scope: [
            { path: "a", pathKind: "file", observedRanges: null },
            { path: "b", pathKind: "file", observedRanges: null },
          ],
          execution: "always",
          certainty: "exact",
        },
      ],
    },
  },
  {
    name: "grep pattern files are reads with a distinct role",
    command: "grep -f patterns.txt target.txt",
    expected: {
      completeness: "complete",
      effects: "read_only",
      events: [
        {
          kind: "read",
          path: "patterns.txt",
          observedRanges: null,
          coverage: "all",
          outputMapping: "preserved",
          role: "search_patterns",
          execution: "always",
          certainty: "exact",
        },
        {
          kind: "search",
          tool: "grep",
          patterns: [
            { path: "patterns.txt", syntax: "regex", source: "file" },
          ],
          scope: [
            {
              path: "target.txt",
              pathKind: "file",
              observedRanges: null,
            },
          ],
          execution: "always",
          certainty: "exact",
        },
      ],
    },
  },
  {
    name: "literal assignments resolve before file reads",
    command: "f=/tmp/a; sed -n '1,10p' \"$f\"",
    expected: {
      completeness: "complete",
      effects: "read_only",
      events: [
        {
          kind: "read",
          path: "/tmp/a",
          observedRanges: [[1, 10]],
          coverage: "subset",
          outputMapping: "preserved",
          execution: "always",
          certainty: "exact",
        },
      ],
    },
  },
  {
    name: "reordering transforms destroy source-line mapping",
    command: "sort file",
    expected: {
      completeness: "complete",
      effects: "read_only",
      events: [
        {
          kind: "read",
          path: "file",
          observedRanges: null,
          coverage: "all",
          outputMapping: "destroyed",
          execution: "always",
          certainty: "exact",
        },
      ],
    },
  },
];

test("shell-analysis goldens cover provenance, control flow, argv, expansion, and mapping", () => {
  assert.deepEqual(
    new Set(goldenCases.map((item) => item.name)).size,
    goldenCases.length,
  );
  assert.deepEqual(
    new Set(goldenCases.flatMap((item) => item.expected.events.map((event) => event.kind))),
    new Set(["read", "search"]),
  );
  assert.ok(goldenCases.some((item) => item.expected.events.some(
    (event) => event.execution === "conditional",
  )));
  assert.ok(goldenCases.some((item) => item.expected.events.some(
    (event) => event.outputMapping === "destroyed",
  )));
});

for (const item of goldenCases) {
  test(item.name, () => {
    assert.deepEqual(
      projectAnalysis(analyzeShellCommand(item.command, analysisOptions)),
      item.expected,
    );
  });
}

function projectAnalysis(analysis) {
  return {
    completeness: analysis.completeness,
    effects: analysis.effects,
    events: analysis.events.map((event) => {
      if (event.kind === "read") {
        return definedProperties({
          kind: event.kind,
          path: event.path,
          observedRanges: event.observedRanges,
          coverage: event.coverage,
          outputMapping: event.outputMapping,
          role: event.role,
          execution: event.execution,
          certainty: event.certainty,
        });
      }

      if (event.kind === "search") {
        return definedProperties({
          kind: event.kind,
          tool: event.tool,
          patterns: event.patterns,
          scope: event.scope,
          resultRecords: event.resultRecords,
          execution: event.execution,
          certainty: event.certainty,
        });
      }

      return event;
    }),
  };
}

function definedProperties(value) {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  );
}
