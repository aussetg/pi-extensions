// Diff metadata builders shared by the rendering tests and benchmark.

export function makeMetadata({
  name = "fixture.ts",
  lang = "typescript",
  deletionLines,
  additionLines,
  hunkContent,
  cacheKey,
}) {
  const hunk = {
    collapsedBefore: 0,
    additionStart: 1,
    additionCount: additionLines.length,
    additionLines: hunkContent
      .filter((content) => content.type === "change")
      .reduce((sum, content) => sum + content.additions, 0),
    additionLineIndex: 0,
    deletionStart: 1,
    deletionCount: deletionLines.length,
    deletionLines: hunkContent
      .filter((content) => content.type === "change")
      .reduce((sum, content) => sum + content.deletions, 0),
    deletionLineIndex: 0,
    hunkContent,
    hunkSpecs: `@@ -1,${deletionLines.length} +1,${additionLines.length} @@`,
    splitLineStart: 0,
    splitLineCount: Math.max(deletionLines.length, additionLines.length),
    unifiedLineStart: 0,
    unifiedLineCount: deletionLines.length + additionLines.length,
    noEOFCRDeletions: false,
    noEOFCRAdditions: false,
  };

  return {
    name,
    lang,
    type: "change",
    hunks: [hunk],
    splitLineCount: hunk.splitLineCount,
    unifiedLineCount: hunk.unifiedLineCount,
    isPartial: true,
    deletionLines,
    additionLines,
    cacheKey,
  };
}

export function changedFileMetadata({ name, lang, before, after, cacheKey }) {
  const prefix = commonPrefixLength(before, after);
  const suffix = commonSuffixLength(before, after, prefix);
  const oldChanged = before.length - prefix - suffix;
  const newChanged = after.length - prefix - suffix;
  const hunkContent = [];
  if (prefix > 0) {
    hunkContent.push({
      type: "context",
      lines: prefix,
      deletionLineIndex: 0,
      additionLineIndex: 0,
    });
  }
  if (oldChanged > 0 || newChanged > 0) {
    hunkContent.push({
      type: "change",
      deletions: oldChanged,
      deletionLineIndex: prefix,
      additions: newChanged,
      additionLineIndex: prefix,
    });
  }
  if (suffix > 0) {
    hunkContent.push({
      type: "context",
      lines: suffix,
      deletionLineIndex: before.length - suffix,
      additionLineIndex: after.length - suffix,
    });
  }
  return makeMetadata({
    name,
    lang,
    deletionLines: before,
    additionLines: after,
    hunkContent,
    cacheKey,
  });
}

function commonPrefixLength(a, b) {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i++;
  return i;
}

function commonSuffixLength(a, b, prefix) {
  const limit = Math.min(a.length, b.length) - prefix;
  let i = 0;
  while (i < limit && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}
