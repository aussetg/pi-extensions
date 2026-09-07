import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WorkflowRegistry } from "../src/registry/structured-workflows.js";

describe("built-in workflow registry", () => {
  it("retains coding source without discovering or exposing it", async () => {
    const temporaryRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "workflow-builtin-registry-"),
    );
    try {
      const registry = new WorkflowRegistry();
      await registry.refresh(path.resolve("."), {
        builtinDir: path.resolve("src/builtins"),
        userDir: path.join(temporaryRoot, "missing-user-workflows"),
        includeProject: false,
        apiPath: path.resolve("workflow-api.d.ts"),
      });

      expect(registry.listInvalid()).toEqual([]);
      expect(registry.list().map(definition => definition.id)).toEqual([
        "builtin:execute-plan",
        "builtin:goal",
        "builtin:optimize",
        "builtin:package-audit",
        "builtin:research",
      ]);
      expect(() => registry.resolve("builtin:coding")).toThrow(
        "Unknown workflow definition: builtin:coding",
      );
      await expect(
        fs.promises.access("src/builtins/disabled/coding.flow.ts"),
      ).resolves.toBeUndefined();
    } finally {
      await fs.promises.rm(temporaryRoot, { recursive: true, force: true });
    }
  });
});
