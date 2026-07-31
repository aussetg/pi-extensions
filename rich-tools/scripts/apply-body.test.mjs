import assert from "node:assert/strict";
import test from "node:test";
import { applyPatchUpdateBody } from "../src/apply-body.ts";

test("update body reports trailing-whitespace fuzzy context matches", () => {
  const result = applyPatchUpdateBody(
    "a  \nb\n",
    "@@\n a\n-b\n+B\n",
  );

  assert.equal(result.output, "a  \nB\n");
  assert.equal(result.fuzz, 1);
  assert.deepEqual(result.fuzzKinds, ["trim-end"]);
});

test("update body reports Unicode-normalized fuzzy matches", () => {
  const result = applyPatchUpdateBody(
    'const x = "—";\n',
    '@@\n-const x = "-";\n+const x = "dash";\n',
  );

  assert.equal(result.output, 'const x = "dash";\n');
  assert.equal(result.fuzz, 2000);
  assert.deepEqual(result.fuzzKinds, ["unicode"]);
});

test("update body reports EOF fallback fuzzy matches", () => {
  const result = applyPatchUpdateBody(
    "a\nb\nc\n",
    "@@\n a\n-b\n+B\n*** End of File\n",
  );

  assert.equal(result.output, "a\nB\nc\n");
  assert.equal(result.fuzz, 10000);
  assert.deepEqual(result.fuzzKinds, ["eof"]);
});

test("EOF context selects the final duplicate in a newline-terminated file", () => {
  const result = applyPatchUpdateBody(
    "first\nsame\nold\nmiddle\nsame\nold\n",
    "@@\n same\n-old\n+new\n*** End of File\n",
  );

  assert.equal(result.output, "first\nsame\nold\nmiddle\nsame\nnew\n");
  assert.equal(result.fuzz, 0);
  assert.deepEqual(result.fuzzKinds, []);
});

test("EOF context deletes a trailing blank line instead of an earlier duplicate", () => {
  const input =
    "function first() {\n" +
    "}\n" +
    "\n" +
    "function last() {\n" +
    "}\n" +
    "\n";
  const result = applyPatchUpdateBody(
    input,
    "@@\n }\n-\n*** End of File\n",
  );

  assert.equal(
    result.output,
    "function first() {\n}\n\nfunction last() {\n}\n",
  );
  assert.equal(result.fuzz, 0);
  assert.deepEqual(result.fuzzKinds, []);
});

test("EOF context replaces an exact suffix without a trailing newline", () => {
  const result = applyPatchUpdateBody(
    "first\nsame\nold\nmiddle\nsame\nold",
    "@@\n same\n-old\n+new\n*** End of File\n",
  );

  assert.equal(result.output, "first\nsame\nold\nmiddle\nsame\nnew");
  assert.equal(result.fuzz, 0);
  assert.deepEqual(result.fuzzKinds, []);
});

test("EOF context accounts for the newline sentinel after CRLF normalization", () => {
  const result = applyPatchUpdateBody(
    "first\r\nsame\r\nold\r\nmiddle\r\nsame\r\nold\r\n",
    "@@\n same\n-old\n+new\n*** End of File\n",
  );

  assert.equal(result.output, "first\nsame\nold\nmiddle\nsame\nnew\n");
  assert.equal(result.fuzz, 0);
  assert.deepEqual(result.fuzzKinds, []);
});
