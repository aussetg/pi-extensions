import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanCandidateTree } from "../src/candidates/tree.js";
import { WorkflowRunCatalog } from "../src/persistence/run-catalog.js";
import {
  applyWorkflowCandidateTree,
  removeWorkflowAgentTransientStaging,
  WorkflowProductionAgentExecutor,
} from "../src/runtime/production-effects.js";
import {
  generateCandidateReviewDiff,
  WorkflowCandidateReviewDiffError,
} from "../src/candidates/review-diff.js";
import { withWorkflowApplyLock } from "../src/workspaces/apply-lock.js";
import { scanProjectSource } from "../src/workspaces/project-snapshot.js";
import { stableHash } from "../src/utils/hashes.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow production hardening", () => {
  it("recovers a terminal receipt without reopening bounded agent authority", async () => {
    const root = await temporary("workflow-agent-terminal-recovery-");
    const executionId = "agent_terminal_recovery";
    let authorizeCalls = 0;
    let startCalls = 0;
    let revokeCalls = 0;
    const protocol = {
      runDir: root,
      database: { readAgentTelemetry: () => undefined },
      authorize: async () => {
        authorizeCalls++;
        throw new Error("settled execution must not be reauthorized");
      },
      finish: async () => ({
        toolCallId: "finish_terminal",
        schemaHash: "sha256:finish-schema",
        value: { answer: "retained" },
        artifacts: [],
        committedAt: new Date().toISOString(),
      }),
      published: async () => [],
      revoke: () => { revokeCalls++; },
    };
    const executor = new WorkflowProductionAgentExecutor(
      {
        describe: () => ({ kind: "test" }),
        start: async () => {
          startCalls++;
          throw new Error("settled execution must not launch");
        },
      } as any,
      protocol as any,
      { root, cwd: root, treeHash: "sha256:launch" },
    );

    await expect(executor.execute({
      run: {
        runId: "flow_terminal_recovery",
        safety: {},
      },
      operation: {
        operationId: "operation_terminal_recovery",
        path: "run/agent",
      },
      attempt: {
        attemptId: "attempt_terminal_recovery",
        executionId,
      },
      descriptor: {
        instructions: "finish",
        output: { type: "object" },
        network: "none",
      },
      binding: {
        authority: {
          profileHash: "profile-hash",
          routeHash: "route-hash",
          profile: { hash: "profile-hash" },
          route: { hash: "route-hash" },
          tools: [],
        },
      },
      prompt: "ignored",
      inputs: {
        root: path.join(root, "sessions", "operation_terminal_recovery", "inputs"),
        entries: [],
        hash: "sha256:inputs",
      },
      signal: new AbortController().signal,
    } as any)).resolves.toMatchObject({
      finish: {
        receiptId: `${executionId}-finish_terminal`,
        output: { answer: "retained" },
      },
      published: [],
    });
    expect({ authorizeCalls, startCalls, revokeCalls }).toEqual({
      authorizeCalls: 0,
      startCalls: 0,
      revokeCalls: 0,
    });
  });

  it("removes read-only agent staging while retaining transcript evidence", async () => {
    const root = await temporary("workflow-agent-staging-");
    const executionId = "agent_storage_cleanup";
    const inputRoot = path.join(root, "sessions", "operation_storage", "inputs");
    const sessionRoot = path.join(root, "sessions", executionId);
    const outputRoot = path.join(root, "outputs", executionId);
    await Promise.all([
      fs.promises.mkdir(path.join(inputRoot, "nested"), { recursive: true }),
      fs.promises.mkdir(path.join(sessionRoot, "home", "cache"), { recursive: true }),
      fs.promises.mkdir(path.join(sessionRoot, "protocol", "receipts"), { recursive: true }),
      fs.promises.mkdir(outputRoot, { recursive: true }),
    ]);
    await Promise.all([
      fs.promises.writeFile(path.join(inputRoot, "nested", "evidence.txt"), "input"),
      fs.promises.writeFile(path.join(sessionRoot, "home", "cache", "state"), "cache"),
      fs.promises.writeFile(path.join(sessionRoot, "worker-config.json"), "{}"),
      fs.promises.writeFile(path.join(sessionRoot, "worker-result.json"), "{}"),
      fs.promises.writeFile(path.join(sessionRoot, "session.jsonl"), "transcript\n"),
      fs.promises.writeFile(path.join(sessionRoot, "protocol", "receipts", "finish.json"), "{}"),
      fs.promises.writeFile(path.join(outputRoot, "published.bin"), "output"),
    ]);
    await fs.promises.chmod(path.join(inputRoot, "nested", "evidence.txt"), 0o400);
    await fs.promises.chmod(path.join(inputRoot, "nested"), 0o500);
    await fs.promises.chmod(inputRoot, 0o500);
    await fs.promises.chmod(path.join(sessionRoot, "home", "cache"), 0o500);
    await fs.promises.chmod(path.join(sessionRoot, "home"), 0o500);

    await removeWorkflowAgentTransientStaging({
      runDir: root,
      executionId,
      inputRoot,
    });

    for (const removed of [
      inputRoot,
      outputRoot,
      path.join(sessionRoot, "home"),
      path.join(sessionRoot, "worker-config.json"),
      path.join(sessionRoot, "worker-result.json"),
    ]) {
      expect(fs.existsSync(removed)).toBe(false);
    }
    expect(await fs.promises.readFile(path.join(sessionRoot, "session.jsonl"), "utf8"))
      .toBe("transcript\n");
    expect(await fs.promises.readFile(
      path.join(sessionRoot, "protocol", "receipts", "finish.json"),
      "utf8",
    )).toBe("{}");
  });

  it("generates a complete candidate review patch with deleted content", async () => {
    const root = await temporary("workflow-review-diff-");
    const baseline = path.join(root, "baseline-tree");
    const candidate = path.join(root, "candidate-tree");
    const scratch = path.join(root, "scratch");
    await Promise.all([
      fs.promises.mkdir(path.join(baseline, "src"), { recursive: true }),
      fs.promises.mkdir(path.join(candidate, "src"), { recursive: true }),
    ]);
    await Promise.all([
      fs.promises.writeFile(
        path.join(baseline, "src", "index.ts"),
        "export const retained = true;\nexport const removed = true;\n",
      ),
      fs.promises.writeFile(
        path.join(candidate, "src", "index.ts"),
        "export const retained = true;\nexport const added = true;\n",
      ),
      fs.promises.writeFile(
        path.join(baseline, "src", "deleted.ts"),
        "export const deletedImplementation = 42;\n",
      ),
      fs.promises.writeFile(
        path.join(candidate, "src", "created.ts"),
        "export const createdImplementation = 43;\n",
      ),
      fs.promises.writeFile(
        path.join(baseline, "src", "asset.bin"),
        Buffer.from([0, 1, 2, 3]),
      ),
      fs.promises.writeFile(
        path.join(candidate, "src", "asset.bin"),
        Buffer.from([0, 1, 2, 4]),
      ),
    ]);

    const diff = await generateCandidateReviewDiff({
      baselineRoot: baseline,
      candidateRoot: candidate,
      temporaryRoot: scratch,
      maximumBytes: 1024 * 1024,
      signal: new AbortController().signal,
    });

    expect(diff).toContain("diff --git a/baseline/src/index.ts b/candidate/src/index.ts");
    expect(diff).toContain("-export const removed = true;");
    expect(diff).toContain("+export const added = true;");
    expect(diff).toContain("-export const deletedImplementation = 42;");
    expect(diff).toContain("+export const createdImplementation = 43;");
    expect(diff).toContain("GIT binary patch");
    expect(await fs.promises.readdir(scratch)).toEqual([]);
  });

  it("fails closed instead of truncating an oversized candidate review diff", async () => {
    const root = await temporary("workflow-review-diff-limit-");
    const baseline = path.join(root, "baseline");
    const candidate = path.join(root, "candidate");
    await Promise.all([
      fs.promises.mkdir(baseline),
      fs.promises.mkdir(candidate),
    ]);
    await Promise.all([
      fs.promises.writeFile(path.join(baseline, "large.txt"), `${"before\n".repeat(128)}`),
      fs.promises.writeFile(path.join(candidate, "large.txt"), `${"after\n".repeat(128)}`),
    ]);

    await expect(generateCandidateReviewDiff({
      baselineRoot: baseline,
      candidateRoot: candidate,
      temporaryRoot: path.join(root, "scratch"),
      maximumBytes: 64,
      signal: new AbortController().signal,
    })).rejects.toBeInstanceOf(WorkflowCandidateReviewDiffError);
  });

  it("applies only exact candidate paths and remains idempotent after partial mutation", async () => {
    const root = await temporary("workflow-apply-tree-");
    const launch = path.join(root, "launch");
    const candidate = path.join(root, "candidate");
    const live = path.join(root, "live");
    await Promise.all([launch, candidate, live].map(directory => fs.promises.mkdir(directory)));
    await Promise.all([
      fs.promises.writeFile(path.join(launch, "changed.txt"), "before\n"),
      fs.promises.writeFile(path.join(launch, "kept.txt"), "same\n"),
      fs.promises.writeFile(path.join(candidate, "changed.txt"), "after\n"),
      fs.promises.writeFile(path.join(candidate, "kept.txt"), "same\n"),
      fs.promises.writeFile(path.join(candidate, "added.txt"), "added\n"),
      fs.promises.writeFile(path.join(live, "changed.txt"), "after\n"),
      fs.promises.writeFile(path.join(live, "kept.txt"), "same\n"),
    ]);
    const [before, after] = await Promise.all([scanCandidateTree(launch), scanCandidateTree(candidate)]);
    const orphanSuffix = stableHash({
      candidateTreeHash: after.treeHash,
      entryPath: "added.txt",
    }).slice(7, 23);
    await fs.promises.writeFile(
      path.join(live, `.added.txt.pi-workflow-${orphanSuffix}.tmp`),
      "interrupted copy",
    );
    await fs.promises.mkdir(path.join(live, ".git"));
    await fs.promises.writeFile(path.join(live, ".git", "HEAD"), "ref: refs/heads/main\n");
    const apply = async () => await applyWorkflowCandidateTree({
      sourceRoot: live,
      launchRoot: launch,
      candidateRoot: candidate,
      expectedLaunchTreeHash: before.treeHash,
      expectedCandidateTreeHash: after.treeHash,
      changedPaths: ["added.txt", "changed.txt"],
      signal: new AbortController().signal,
    });
    await apply();
    expect((await scanProjectSource(live)).treeHash).toBe(after.treeHash);
    expect(await fs.promises.readFile(path.join(live, ".git", "HEAD"), "utf8")).toContain("refs/heads/main");
    await expect(apply()).resolves.toBeUndefined();
  });

  it("rejects live drift outside scope and conflicting drift inside scope", async () => {
    const root = await temporary("workflow-apply-drift-");
    const launch = path.join(root, "launch");
    const candidate = path.join(root, "candidate");
    const live = path.join(root, "live");
    for (const directory of [launch, candidate, live]) await fs.promises.mkdir(directory);
    for (const directory of [launch, candidate, live]) {
      await fs.promises.writeFile(path.join(directory, "changed.txt"), directory === candidate ? "after\n" : "before\n");
      await fs.promises.writeFile(path.join(directory, "kept.txt"), "same\n");
    }
    const [before, after] = await Promise.all([scanCandidateTree(launch), scanCandidateTree(candidate)]);
    const options = {
      sourceRoot: live,
      launchRoot: launch,
      candidateRoot: candidate,
      expectedLaunchTreeHash: before.treeHash,
      expectedCandidateTreeHash: after.treeHash,
      changedPaths: ["changed.txt"],
      signal: new AbortController().signal,
    };
    await fs.promises.writeFile(path.join(live, "kept.txt"), "external\n");
    await expect(applyWorkflowCandidateTree(options)).rejects.toThrow("drifted outside apply scope");
    await fs.promises.rm(path.join(live, "kept.txt"));
    await expect(applyWorkflowCandidateTree(options)).rejects.toThrow("drifted outside apply scope");
    await fs.promises.writeFile(path.join(live, "kept.txt"), "same\n");
    await fs.promises.writeFile(path.join(live, "changed.txt"), "third value\n");
    await expect(applyWorkflowCandidateTree(options)).rejects.toThrow("conflicts with apply");
  });

  it("rejects a symlink inserted into a changed path's live ancestor", async () => {
    const root = await temporary("workflow-apply-ancestor-");
    const launch = path.join(root, "launch");
    const candidate = path.join(root, "candidate");
    const live = path.join(root, "live");
    const outside = path.join(root, "outside");
    for (const directory of [launch, candidate, live, outside]) await fs.promises.mkdir(directory);
    for (const directory of [launch, candidate, live]) await fs.promises.mkdir(path.join(directory, "src"));
    await Promise.all([
      fs.promises.writeFile(path.join(launch, "src", "index.ts"), "before\n"),
      fs.promises.writeFile(path.join(candidate, "src", "index.ts"), "after\n"),
      fs.promises.writeFile(path.join(live, "src", "index.ts"), "before\n"),
      fs.promises.writeFile(path.join(outside, "index.ts"), "outside\n"),
    ]);
    const [before, after] = await Promise.all([scanCandidateTree(launch), scanCandidateTree(candidate)]);
    await fs.promises.rm(path.join(live, "src"), { recursive: true });
    await fs.promises.symlink(outside, path.join(live, "src"));
    await expect(applyWorkflowCandidateTree({
      sourceRoot: live,
      launchRoot: launch,
      candidateRoot: candidate,
      expectedLaunchTreeHash: before.treeHash,
      expectedCandidateTreeHash: after.treeHash,
      changedPaths: ["src/index.ts"],
      signal: new AbortController().signal,
    })).rejects.toThrow("Workflow apply ancestor is unsafe");
    expect(await fs.promises.readFile(path.join(outside, "index.ts"), "utf8")).toBe("outside\n");
  });

  it("serializes concurrent live-project mutation with a crash-releasing kernel lock", async () => {
    const root = await temporary("workflow-apply-lock-");
    const project = path.join(root, "project");
    const locks = path.join(root, "locks");
    await fs.promises.mkdir(project);
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const signal = new AbortController().signal;
    const first = withWorkflowApplyLock(project, signal, async () => {
      events.push("first-enter");
      await firstGate;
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
    expect(events).toEqual(["first-enter", "first-leave", "second-enter"]);
  });

  it("cancels a waiting apply lock without poisoning the next acquirer", async () => {
    const root = await temporary("workflow-apply-lock-cancel-");
    const project = path.join(root, "project");
    const locks = path.join(root, "locks");
    await fs.promises.mkdir(project);
    let releaseFirst!: () => void;
    let entered = false;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const first = withWorkflowApplyLock(project, new AbortController().signal, async () => {
      entered = true;
      await gate;
    }, { lockRoot: locks, timeoutMs: 5_000 });
    await waitUntil(() => entered);
    const controller = new AbortController();
    const reason = new Error("cancel waiting apply");
    const waiting = withWorkflowApplyLock(project, controller.signal, async () => undefined, {
      lockRoot: locks,
      timeoutMs: 5_000,
    });
    controller.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    releaseFirst();
    await first;
    await expect(withWorkflowApplyLock(project, new AbortController().signal, async () => "next", {
      lockRoot: locks,
      timeoutMs: 5_000,
    })).resolves.toBe("next");
  });

  it("rejects symlinked apply and lock roots before invoking flock", async () => {
    const root = await temporary("workflow-apply-symlink-");
    const project = path.join(root, "project");
    const target = path.join(root, "target");
    const linkedProject = path.join(root, "linked-project");
    const linkedLocks = path.join(root, "linked-locks");
    await Promise.all([fs.promises.mkdir(project), fs.promises.mkdir(target)]);
    await Promise.all([
      fs.promises.symlink(project, linkedProject),
      fs.promises.symlink(target, linkedLocks),
    ]);
    const signal = new AbortController().signal;
    await expect(withWorkflowApplyLock(linkedProject, signal, async () => undefined, {
      lockRoot: path.join(root, "locks"),
    })).rejects.toThrow("project root is unsafe");
    await expect(withWorkflowApplyLock(project, signal, async () => undefined, {
      lockRoot: linkedLocks,
    })).rejects.toThrow("lock root is unsafe");
  });

  it("refuses a symlinked global run catalog root", async () => {
    const root = await temporary("workflow-catalog-symlink-");
    const target = path.join(root, "target");
    const linked = path.join(root, "runs");
    await fs.promises.mkdir(target);
    await fs.promises.symlink(target, linked);
    await expect(new WorkflowRunCatalog(linked).list()).rejects.toThrow("Unsafe workflow run root");
  });
});

async function temporary(prefix: string): Promise<string> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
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
