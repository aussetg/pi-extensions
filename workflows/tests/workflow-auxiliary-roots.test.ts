import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  WORKFLOW_AUXILIARY_ROOTS_FILE,
  createWorkflowAuxiliaryRootsDeclaration,
  normalizeWorkflowAuxiliaryRootsDeclaration,
  readWorkflowAuxiliaryRoots,
} from "../src/workspaces/auxiliary-roots.js";
import { stableJson } from "../src/utils/stable-json.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow auxiliary roots", () => {
  it("uses one canonical empty declaration when the project has none", async () => {
    const root = await temporaryProject();
    await expect(readWorkflowAuxiliaryRoots(root)).resolves.toEqual(
      createWorkflowAuxiliaryRootsDeclaration([]),
    );
  });

  it("sorts and reads exact non-overlapping semantic roots", async () => {
    const root = await temporaryProject();
    const declaration = createWorkflowAuxiliaryRootsDeclaration([
      "vendor/generated",
      "cache",
    ]);
    await fs.promises.writeFile(
      path.join(root, WORKFLOW_AUXILIARY_ROOTS_FILE),
      `${stableJson(declaration)}\n`,
    );
    await expect(readWorkflowAuxiliaryRoots(root)).resolves.toEqual({
      ...declaration,
      roots: [{ path: "cache" }, { path: "vendor/generated" }],
    });
  });

  it("rejects overlap, protected authority, and noncanonical bytes", async () => {
    expect(() => createWorkflowAuxiliaryRootsDeclaration([
      "vendor",
      "vendor/generated",
    ])).toThrow("overlap");
    expect(() => createWorkflowAuxiliaryRootsDeclaration([
      ".git/objects",
    ])).toThrow("protected");
    expect(() => createWorkflowAuxiliaryRootsDeclaration([
      ".pi-workflow-private",
    ])).toThrow("protected");
    expect(() => normalizeWorkflowAuxiliaryRootsDeclaration({
      ...createWorkflowAuxiliaryRootsDeclaration(["cache"]),
      roots: [{ path: "other" }],
    })).toThrow();

    const root = await temporaryProject();
    const declaration = createWorkflowAuxiliaryRootsDeclaration(["cache"]);
    await fs.promises.writeFile(
      path.join(root, WORKFLOW_AUXILIARY_ROOTS_FILE),
      JSON.stringify(declaration),
    );
    await expect(readWorkflowAuxiliaryRoots(root)).rejects.toThrow(
      "not canonical",
    );
  });
});

async function temporaryProject(): Promise<string> {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-auxiliary-roots-"),
  );
  roots.push(root);
  return root;
}
