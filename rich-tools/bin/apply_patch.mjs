#!/usr/bin/node
import { runClient } from "../src/patch-bridge/client.mjs";

await runClient({
  name: "apply_patch",
  field: "patch",
  usage: "Usage: apply_patch 'PATCH' or apply_patch < patch-file",
  help: "Usage: apply_patch 'PATCH'\n       apply_patch < patch-file\n" +
    "Requires an active Pi patch bridge invocation. No standalone writes or automatic retries.",
});
