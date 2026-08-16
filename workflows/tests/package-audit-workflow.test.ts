import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { BUILTIN_AGENT_PROFILES } from "../src/agents/profiles.js";

const source = fs.readFileSync(
  new URL("../src/builtins/package-audit.flow.ts", import.meta.url),
  "utf8",
);

describe("builtin package audit profile", () => {
  it("routes bulk package analysis through the dedicated auditor", () => {
    expect(
      source.match(/profile: "builtin:auditor"/gu),
    ).toHaveLength(3);
    expect(source).not.toContain('profile: "builtin:reviewer"');

    expect(
      BUILTIN_AGENT_PROFILES.find(profile => profile.name === "auditor"),
    ).toMatchObject({
      description: "Bounded package analysis",
      tools: ["read", "grep", "find", "ls", "bash"],
    });
  });
});
