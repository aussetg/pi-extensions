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

test("context failures show the first incompatible line at its file location", () => {
  assert.throws(
    () => applyPatchUpdateBody(
      'before\nold header\nunrelated\n“sources”  \nchecksum=actual\nend sources\n',
      '@@\n-old header\n+new header\n@@\n "sources"\n-checksum=stale\n+checksum=new\n end sources\n',
    ),
    { message: "Invalid Context near line 5:\n  Expected (patch):\nchecksum=stale\n  Actual (file):\nchecksum=actual" },
  );
});

test("matching lines after a mismatch can locate the hunk", () => {
  assert.throws(
    () => applyPatchUpdateBody(
      "before\nactual\nkeep one\nkeep two\n",
      "@@\n-stale\n+new\n keep one\n keep two\n",
    ),
    { message: "Invalid Context near line 2:\n  Expected (patch):\nstale\n  Actual (file):\nactual" },
  );
});

test("context failures do not point into previously matched hunks", () => {
  assert.throws(
    () => applyPatchUpdateBody(
      "name\nwrong earlier value\nend\nheader\nname\nactual value\nend\n",
      "@@\n-header\n+new header\n@@\n name\n-stale value\n+new value\n end\n",
    ),
    { message: "Invalid Context near line 6:\n  Expected (patch):\nstale value\n  Actual (file):\nactual value" },
  );
});

test("ambiguous or unanchored context failures do not guess an actual line", () => {
  assert.throws(
    () => applyPatchUpdateBody(
      "name\nold one\nend\nname\nold two\nend\n",
      "@@\n name\n-stale\n+new\n end\n",
    ),
    { message: "Invalid Context: could not locate the hunk reliably.\n  Expected (patch):\nname\nstale\nend" },
  );
  assert.throws(
    () => applyPatchUpdateBody("unrelated\n", "@@\n-stale\n+new\n"),
    { message: "Invalid Context: could not locate the hunk reliably.\n  Expected (patch):\nstale" },
  );
});

test("EOF context failures distinguish a missing line from a blank line", () => {
  assert.throws(
    () => applyPatchUpdateBody(
      "preamble\nkeep one\nkeep two\n",
      "@@\n keep one\n keep two\n-stale\n+new\n*** End of File\n",
    ),
    { message: "Invalid EOF Context near line 4:\n  Expected (patch):\nstale\n  Actual (file):\n(end of file)" },
  );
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
