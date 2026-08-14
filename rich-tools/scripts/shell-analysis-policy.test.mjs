import assert from "node:assert/strict";
import test from "node:test";
import { analyzeShellCommand } from "../src/shell-analysis/analyze.ts";
import {
  canCoalesceShellAnalysis,
  canSummarizeShellAnalysis,
  canSuppressShellOutput,
  canUseColorPty,
} from "../src/shell-analysis/policy.ts";

const options = {
  cwd: "/workspace",
  env: {
    HOME: "/home/tester",
    TARGET: "input",
  },
};

function decisions(command) {
  const analysis = analyzeShellCommand(command, options);
  return {
    summarize: canSummarizeShellAnalysis(analysis),
    suppressOutput: canSuppressShellOutput(analysis),
    colorPty: canUseColorPty(analysis),
    coalesce: canCoalesceShellAnalysis(analysis),
  };
}

test("complete exact read-only analyses enable every Bash exploration policy", () => {
  assert.deepEqual(decisions("cat \"$TARGET\""), {
    summarize: true,
    suppressOutput: true,
    colorPty: true,
    coalesce: true,
  });
  assert.deepEqual(decisions("cat primary || cat fallback"), {
    summarize: true,
    suppressOutput: true,
    colorPty: true,
    coalesce: true,
  });
  assert.deepEqual(
    decisions(String.raw`cat first; printf '\n—— second ——\n'; cat second`),
    {
      summarize: true,
      suppressOutput: true,
      colorPty: true,
      coalesce: true,
    },
  );
});

test("empty, partial, unknown, and side-effecting analyses disable every policy", () => {
  const commands = [
    "true",
    "cat <&0",
    'eval "$COMMAND"',
    'grep "$PATTERN" "$FILE"',
    "cat input > output",
    "sed -i 's/a/b/' file",
  ];

  for (const command of commands) {
    assert.deepEqual(decisions(command), {
      summarize: false,
      suppressOutput: false,
      colorPty: false,
      coalesce: false,
    }, command);
  }
});
