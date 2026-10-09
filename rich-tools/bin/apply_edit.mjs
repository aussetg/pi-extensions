#!/usr/bin/node
import { runClient } from "../src/patch-bridge/client.mjs";

await runClient({
  name: "apply_edit",
  field: "edits",
  usage: "Usage: apply_edit 'JSON' or apply_edit < edits.json",
  help: `Usage: apply_edit 'JSON'
       apply_edit < edits.json

Exact-replacement edits through Pi's managed edit operation, with the same
rules and failure messages as the edit tool:

  [{"path": "src/a.rs", "edits": [
     {"oldText": "HashMap::new()", "newText": "HashMap::default()", "replaceAll": true, "expectedCount": 3},
     {"oldText": "fn old_name(", "newText": "fn new_name("}]}]

Paths are relative to the current directory. oldText matches exactly, against
the original file. Without replaceAll it must occur once; with replaceAll every
occurrence is replaced, and expectedCount (if given) must equal the count.
All files are validated before any write: one failure means no file changes.

Exit status: 0 applied, 1 rejected or not fully applied, 2 usage or bridge failure.
Requires an active Pi patch bridge invocation with the edit tool. No retries.`,
});
