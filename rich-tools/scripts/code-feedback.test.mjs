import assert from "node:assert/strict";
import test from "node:test";
import { renderCodeFeedbackFromDetails } from "../src/code-feedback.ts";

const theme = {
  fg: (_color, text) => text,
  bg: (_color, text) => `\x1b[48;2;50;48;47m${text}\x1b[49m`,
  bold: (text) => text,
};

function visibleWidth(text) {
  return [...text.replace(/\x1b\[[0-9;]*m/g, "")].length;
}

test("shared code-feedback rendering preserves structured panels", () => {
  const feedback = renderCodeFeedbackFromDetails({
    piCodeFeedback: {
      edits: [{
        displayPath: "fallback.ts",
        filePath: "/workspace/src/example.ts",
        formatter: {
          changed: true,
          formatterName: "prettier",
          command: "prettier --write",
        },
        diagnostics: {
          linked: [{
            diagnostic: {
              severity: "error",
              message: "Example diagnostic",
              source: "ts",
              code: 1234,
              uri: "file:///workspace/src/example.ts",
              range: { start: { line: 4, character: 2 } },
            },
            linkReason: "same-file",
          }],
          summary: { hiddenUnrelated: 2, hiddenByLimit: 1 },
        },
      }],
    },
  }, theme, { expanded: false, cwd: "/workspace" });

  assert.equal(typeof feedback, "object");
  assert.equal(feedback.attachesToPrevious, true);
  const lines = feedback.render(120);
  const text = lines.join("\n");
  const compactText = text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\s+/g, " ");
  assert.match(compactText, /code feedback.*1 error.*1 formatted.*2 unrelated hidden, 1 more hidden/);
  assert.match(text, /formatted src\/example\.ts with prettier \(prettier --write\)/);
  assert.match(text, /ERROR src\/example\.ts:4:2 ts\/1234 \[same-file\]/);
  assert.match(text, /Example diagnostic/);
  assert.doesNotMatch(text, /[╭╮╰╯│]/);

  for (const line of lines) {
    assert.equal(visibleWidth(line), 120, "feedback card rows should preserve the tool width");
  }
  for (const line of feedback.render(5)) {
    assert.ok(visibleWidth(line) <= 5, `line exceeded narrow width: ${line}`);
  }
});

test("shared code-feedback rendering preserves inline fallback text", () => {
  const feedback = renderCodeFeedbackFromDetails({
    piCodeFeedback: { inlineText: "formatter unavailable", edits: [] },
  }, theme, { expanded: false });

  assert.equal(typeof feedback, "object");
  assert.match(
    feedback.render(40).join("\n"),
    /code feedback[\s\S]*formatter unavailable/,
  );
});

test("leadingBlank pads the header of standalone panels only", () => {
  const details = {
    piCodeFeedback: {
      edits: [{
        displayPath: "probe.ts",
        filePath: "/workspace/src/probe.ts",
        diagnostics: {
          linked: [{
            diagnostic: {
              severity: "warning",
              message: "Unused variable",
              uri: "file:///workspace/src/probe.ts",
              range: { start: { line: 3, character: 5 } },
            },
            linkReason: "overlap",
          }],
        },
      }],
    },
  };
  const plain = (line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim();

  const inline = renderCodeFeedbackFromDetails(details, theme, { expanded: false, cwd: "/workspace" }).render(60);
  assert.match(inline[0], /code feedback · 1 warning/);
  assert.equal(plain(inline.at(-1)), "");

  const standalone = renderCodeFeedbackFromDetails(details, theme, {
    expanded: false, cwd: "/workspace", title: "delayed code feedback", leadingBlank: true,
  }).render(60);
  assert.equal(plain(standalone[0]), "");
  assert.match(standalone[1], /delayed code feedback · 1 warning/);
  assert.equal(plain(standalone.at(-1)), "");
  for (const line of standalone) assert.equal(visibleWidth(line), 60);
});

const styledTheme = {
  ...theme,
  fg: (color, text) => `\x1b[${{ error: 31, warning: 33, accent: 36, muted: 90, success: 32 }[color]}m${text}\x1b[39m`,
};

function workspaceEdit() {
  return {
    filePath: "/workspace/edited.py",
    diagnostics: { linked: [], summary: { hiddenUnrelated: 10, hiddenByLimit: 0 } },
    workspaceDelta: {
      label: "possible workspace impact",
      diagnostics: [{
        severity: "error",
        message: "Cannot resolve imported module `numpy`",
        source: "ty",
        code: "unresolved-import",
        uri: "file:///workspace/scripts/prepare.py",
        range: { start: { line: 7, character: 8 } },
      }],
      summary: { totalNewOrWorsened: 3, shownDiagnostics: 1, hiddenByLimit: 2 },
    },
  };
}

for (const mixed of [false, true]) {
  test(`workspace impact is styled ${mixed ? "alongside linked diagnostics and formatting" : "without linked diagnostics"}`, () => {
    const edit = workspaceEdit();
    if (mixed) {
      edit.formatter = { changed: true, formatterName: "ruff" };
      edit.diagnostics.linked.push({
        diagnostic: {
          severity: "warning",
          message: "Local warning",
          uri: "file:///workspace/edited.py",
          range: { start: { line: 2, character: 1 } },
        },
        linkReason: "overlap",
      });
    }
    const feedback = renderCodeFeedbackFromDetails({
      piCodeFeedback: {
        inlineText: "code-feedback:\n  plain fallback should not be used",
        edits: [edit],
      },
    }, styledTheme, { expanded: false, cwd: "/workspace" });

    const rows = feedback.render(120);
    const styled = rows.join("\n");
    const plain = styled.replace(/\x1b\[[0-9;]*m/g, "");
    assert.match(plain, /possible workspace impact \(not attributed\): 1 error/);
    assert.match(styled, /\x1b\[31mERROR\x1b\[39m/);
    assert.match(styled, /\x1b\[36mscripts\/prepare\.py:7:8\x1b\[39m/);
    assert.match(styled, /\x1b\[90mty\/unresolved-import\x1b\[39m/);
    assert.match(styled, /\x1b\[90mCannot resolve imported module `numpy`\x1b\[39m/);
    assert.match(plain, /7 unrelated hidden/);
    assert.match(plain, /possible impact hidden: 2 beyond inline limit/);
    assert.doesNotMatch(plain, /plain fallback/);
    assert.equal((plain.match(/Cannot resolve/g) ?? []).length, 1);
    if (mixed) {
      assert.match(plain, /Local warning/);
      assert.match(plain, /formatted edited\.py with ruff/);
      assert.ok(plain.indexOf("Local warning") < plain.indexOf("possible workspace impact"));
    }
    for (const row of rows) assert.equal(visibleWidth(row), 120);
    for (const row of feedback.render(12)) assert.ok(visibleWidth(row) <= 12);
  });
}
