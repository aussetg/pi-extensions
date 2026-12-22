import assert from "node:assert/strict";
import test from "node:test";
import { buildDocumentation } from "./prompt.ts";

test("points at the installed documentation and the local runtime notes", () => {
  const documentation = buildDocumentation({
    readme: "/opt/pi-coding-agent/README.md",
    docs: "/opt/pi-coding-agent/docs",
    examples: "/opt/pi-coding-agent/examples",
    runtime: "/home/user/runtime.md",
  });
  for (const path of [
    "/opt/pi-coding-agent/README.md",
    "/opt/pi-coding-agent/docs",
    "/opt/pi-coding-agent/examples",
    "/home/user/runtime.md",
  ]) assert.ok(documentation.includes(path), path);
  assert.ok(documentation.includes("Read the sections and examples needed for the current task."));
});
