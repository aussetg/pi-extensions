import { describe, expect, it } from "vitest";
import {
  commandPrivateSourcePaths,
} from "../src/commands/executor.js";

describe("command private source paths", () => {
  it("keeps disjoint run and workspace trees private", () => {
    expect(commandPrivateSourcePaths(
      "/home/user/.pi/agent/workflow/runs/flow_fixture",
      "/run/user/1000/pi-workflow-checkpoint-fixture/inventory",
    )).toEqual([
      "/home/user/.pi/agent/workflow/runs/flow_fixture",
      "/run/user/1000/pi-workflow-checkpoint-fixture/inventory",
    ]);
  });

  it("uses only the containing source when the trees are nested", () => {
    expect(commandPrivateSourcePaths(
      "/home/user/project",
      "/home/user/project/workspace",
    )).toEqual(["/home/user/project"]);
  });

  it("rejects hiding the filesystem root", () => {
    expect(() => commandPrivateSourcePaths("/", "/home/user/project"))
      .toThrow("filesystem root");
  });
});
