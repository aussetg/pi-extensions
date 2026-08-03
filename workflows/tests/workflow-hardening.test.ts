import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertMediatedWorkspacePath,
} from "../src/agents/host-mediator.js";
import {
  WorkflowRunCatalog,
} from "../src/persistence/run-catalog.js";
import {
  withWorkflowApplyLock,
} from "../src/workspaces/apply-lock.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow production hardening", () => {
  it("confines mediated reads and protects Git and symlink authority", async () => {
    const root = await temporary("workflow-mediated-path-");
    const workspace = path.join(root, "workspace");
    const outside = path.join(root, "outside.txt");
    await fs.promises.mkdir(workspace);
    await Promise.all([
      fs.promises.writeFile(path.join(workspace, "inside.txt"), "inside\n"),
      fs.promises.writeFile(path.join(workspace, ".git"), "gitdir: /secret\n"),
      fs.promises.writeFile(outside, "outside\n"),
      fs.promises.symlink(outside, path.join(workspace, "escape")),
    ]);

    await expect(assertMediatedWorkspacePath(
      workspace,
      workspace,
      "inside.txt",
    )).resolves.toBeUndefined();
    await expect(assertMediatedWorkspacePath(
      workspace,
      workspace,
      "/workspace/inside.txt",
    )).resolves.toBeUndefined();
    await expect(assertMediatedWorkspacePath(
      workspace,
      workspace,
      outside,
    )).rejects.toThrow("escapes");
    await expect(assertMediatedWorkspacePath(
      workspace,
      workspace,
      "nested/.git/config",
    )).rejects.toThrow("Git authority");
    await expect(assertMediatedWorkspacePath(
      workspace,
      workspace,
      "escape",
    )).rejects.toThrow("symbolic links");
  });

  it("serializes concurrent live-project mutation", async () => {
    const root = await temporary("workflow-apply-lock-");
    const project = path.join(root, "project");
    const locks = path.join(root, "locks");
    await fs.promises.mkdir(project);
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    const signal = new AbortController().signal;
    const first = withWorkflowApplyLock(project, signal, async () => {
      events.push("first-enter");
      await gate;
      events.push("first-leave");
    }, { lockRoot: locks, timeoutMs: 5_000 });
    await waitUntil(() => events.includes("first-enter"));
    const second = withWorkflowApplyLock(project, signal, async () => {
      events.push("second-enter");
    }, { lockRoot: locks, timeoutMs: 5_000 });
    await delay(50);
    expect(events).toEqual(["first-enter"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual([
      "first-enter",
      "first-leave",
      "second-enter",
    ]);
  });

  it("cancels a waiting apply lock without poisoning the next acquirer", async () => {
    const root = await temporary("workflow-apply-lock-cancel-");
    const project = path.join(root, "project");
    const locks = path.join(root, "locks");
    await fs.promises.mkdir(project);
    let releaseFirst!: () => void;
    let entered = false;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    const first = withWorkflowApplyLock(
      project,
      new AbortController().signal,
      async () => {
        entered = true;
        await gate;
      },
      { lockRoot: locks, timeoutMs: 5_000 },
    );
    await waitUntil(() => entered);
    const controller = new AbortController();
    const reason = new Error("cancel waiting apply");
    const waiting = withWorkflowApplyLock(
      project,
      controller.signal,
      async () => undefined,
      { lockRoot: locks, timeoutMs: 5_000 },
    );
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    releaseFirst();
    await first;
    await expect(withWorkflowApplyLock(
      project,
      new AbortController().signal,
      async () => "next",
      { lockRoot: locks, timeoutMs: 5_000 },
    )).resolves.toBe("next");
  });

  it("rejects symlinked apply, lock, and run-catalog roots", async () => {
    const root = await temporary("workflow-root-symlinks-");
    const project = path.join(root, "project");
    const target = path.join(root, "target");
    const linkedProject = path.join(root, "linked-project");
    const linkedLocks = path.join(root, "linked-locks");
    const linkedRuns = path.join(root, "runs");
    await Promise.all([
      fs.promises.mkdir(project),
      fs.promises.mkdir(target),
    ]);
    await Promise.all([
      fs.promises.symlink(project, linkedProject),
      fs.promises.symlink(target, linkedLocks),
      fs.promises.symlink(target, linkedRuns),
    ]);
    const signal = new AbortController().signal;
    await expect(withWorkflowApplyLock(
      linkedProject,
      signal,
      async () => undefined,
      { lockRoot: path.join(root, "locks") },
    )).rejects.toThrow("project root is unsafe");
    await expect(withWorkflowApplyLock(
      project,
      signal,
      async () => undefined,
      { lockRoot: linkedLocks },
    )).rejects.toThrow("lock root is unsafe");
    await expect(new WorkflowRunCatalog(linkedRuns).list())
      .rejects.toThrow("Unsafe workflow run root");
  });
});

async function temporary(prefix: string): Promise<string> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  throw new Error("Timed out waiting for workflow hardening fixture");
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
