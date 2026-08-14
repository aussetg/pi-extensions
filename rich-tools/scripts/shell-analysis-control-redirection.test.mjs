import assert from "node:assert/strict";
import test from "node:test";
import { analyzeShellCommand } from "../src/shell-analysis/analyze.ts";

const options = {
  cwd: "/workspace",
  env: { HOME: "/home/test", CDPATH: "" },
};

test("and/or lists keep every possible branch and mark only right-hand work conditional", () => {
  const analysis = analyzeShellCommand(
    "cat a && { cat b | head -n 1; cat c; } || cat d",
    options,
  );

  assert.deepEqual(
    analysis.events.map((event) => [
      event.kind,
      event.path,
      event.observedRanges,
      event.execution,
    ]),
    [
      ["read", "a", null, "always"],
      ["read", "b", [[1, 1]], "conditional"],
      ["read", "c", null, "conditional"],
      ["read", "d", null, "conditional"],
    ],
  );
  assert.equal(analysis.completeness, "complete");
  assert.equal(analysis.effects, "read_only");

  const [outer] = analysis.controlFlow;
  assert.equal(outer.kind, "and_or");
  assert.equal(outer.operator, "||");
  assert.equal(outer.leftCommand, "cat a && { cat b | head -n 1; cat c; }");
  assert.equal(outer.leftStatus, "expression");

  const [inner] = outer.left;
  assert.equal(inner.kind, "and_or");
  assert.equal(inner.operator, "&&");
  assert.equal(inner.leftCommand, "cat a");
  assert.equal(inner.leftStatus, "action");
  assert.deepEqual(
    inner.right.map((node) => node.event?.path),
    ["b", "c"],
  );
  assert.deepEqual(
    outer.right.map((node) => node.event?.path),
    ["d"],
  );
});

test("known true and false commands do not prune statically possible branches", () => {
  const analysis = analyzeShellCommand(
    "false && cat skipped; true || cat fallback",
    options,
  );

  assert.deepEqual(
    analysis.events.map((event) => [event.path, event.execution]),
    [
      ["skipped", "conditional"],
      ["fallback", "conditional"],
    ],
  );
  assert.deepEqual(
    analysis.controlFlow.map((node) => [
      node.operator,
      node.leftCommand,
      node.leftStatus,
      node.left.length,
    ]),
    [
      ["&&", "false", "expression", 0],
      ["||", "true", "expression", 0],
    ],
  );
});

test("normalization does not merge actions from independent conditional branches", () => {
  const analysis = analyzeShellCommand(
    "false || cat same; false || cat same",
    options,
  );

  assert.equal(analysis.events.length, 2);
  assert.equal(analysis.controlFlow.length, 2);
  assert.deepEqual(
    analysis.controlFlow.map((node) => [
      node.kind,
      node.operator,
      node.right[0]?.event.path,
    ]),
    [
      ["and_or", "||", "same"],
      ["and_or", "||", "same"],
    ],
  );
});

test("stdin file redirections become distinct provenance sources", () => {
  assert.deepEqual(
    analyzeShellCommand("cat < input", options),
    {
      events: [{
        kind: "read",
        path: "input",
        observedRanges: null,
        coverage: "all",
        outputMapping: "preserved",
        role: "redirection_input",
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "read_only",
    },
  );

  assert.deepEqual(
    analyzeShellCommand("wc -l <input", options).events,
    [{
      kind: "read",
      path: "input",
      observedRanges: null,
      coverage: "all",
      outputMapping: "destroyed",
      role: "redirection_input",
      execution: "always",
      certainty: "exact",
    }],
  );

  assert.deepEqual(analyzeShellCommand("cat 3<input", options), {
    events: [],
    completeness: "complete",
    effects: "read_only",
  });
});

test("here strings and heredocs are literal stdin rather than file reads", () => {
  for (const command of [
    "cat <<< hello",
    "cat <<EOF\nhello\nEOF",
    "cat <<< hello | head -n 1",
  ]) {
    assert.deepEqual(analyzeShellCommand(command, options), {
      events: [],
      completeness: "complete",
      effects: "read_only",
    }, command);
  }
});

test("stdout file redirections terminate pipeline provenance and remain side effects", () => {
  assert.deepEqual(
    analyzeShellCommand("cat file > output | head -n 1", options),
    {
      events: [{
        kind: "read",
        path: "file",
        observedRanges: null,
        coverage: "all",
        outputMapping: "preserved",
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "side_effecting",
    },
  );

  assert.deepEqual(
    analyzeShellCommand("cat file 2>errors | head -n 1", options),
    {
      events: [{
        kind: "read",
        path: "file",
        observedRanges: [[1, 1]],
        coverage: "subset",
        outputMapping: "preserved",
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "side_effecting",
    },
  );
});

test("redirecting output to /dev/null is not treated as a persistent side effect", () => {
  assert.deepEqual(
    analyzeShellCommand("cat file 2>/dev/null | head -n 1", options),
    {
      events: [{
        kind: "read",
        path: "file",
        observedRanges: [[1, 1]],
        coverage: "subset",
        outputMapping: "preserved",
        execution: "always",
        certainty: "exact",
      }],
      completeness: "complete",
      effects: "read_only",
    },
  );
});

test("dynamic output paths stay partial and side effecting without losing known reads", () => {
  const analysis = analyzeShellCommand('cat file > "$OUTPUT"', options);

  assert.equal(analysis.completeness, "partial");
  assert.equal(analysis.effects, "side_effecting");
  assert.deepEqual(analysis.events.map((event) => event.path), ["file"]);

  const unsupported = analyzeShellCommand("company-cat file > output", options);
  assert.equal(unsupported.completeness, "unknown");
  assert.equal(unsupported.effects, "side_effecting");
  assert.equal(unsupported.events[0].kind, "unknown");
});

test("descriptor duplication is read-only but prevents an exact output claim", () => {
  const stderrToStdout = analyzeShellCommand(
    "cat file 2>&1 | head -n 1",
    options,
  );
  assert.equal(stderrToStdout.completeness, "partial");
  assert.equal(stderrToStdout.effects, "read_only");
  assert.deepEqual(stderrToStdout.events[0].observedRanges, [[1, 1]]);

  const stdoutToStderr = analyzeShellCommand(
    "cat file 1>&2 | head -n 1",
    options,
  );
  assert.equal(stdoutToStderr.completeness, "partial");
  assert.equal(stdoutToStderr.effects, "read_only");
  assert.deepEqual(stdoutToStderr.events[0].observedRanges, null);
  assert.equal(stdoutToStderr.events[0].coverage, "all");
});

test("redirection-only statements report effects without inventing reads", () => {
  assert.deepEqual(analyzeShellCommand("<input", options), {
    events: [],
    completeness: "complete",
    effects: "read_only",
  });
  assert.deepEqual(analyzeShellCommand(">output", options), {
    events: [],
    completeness: "complete",
    effects: "side_effecting",
  });
});
