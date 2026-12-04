import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const runId = `flow_${"a".repeat(32)}`;
let root: string;
let canonical: string;
let release: string;

// Exercise the actual entry source and its sealed bundle in separate Node
// processes. Dependencies are inert stubs: no database, systemd service or
// workflow is started by this startup regression.
beforeAll(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "coordinator-entry-"));
  const runtime = path.join(root, "src/runtime");
  await fs.promises.mkdir(runtime, { recursive: true });
  await fs.promises.mkdir(path.join(root, "src/inbox"));
  await fs.promises.writeFile(path.join(root, "package.json"), '{"type":"module"}');
  canonical = path.join(runtime, "coordinator-entry.js");
  release = path.join(root, "release.js");
  await fs.promises.copyFile(
    path.join(packageRoot, "src/runtime/coordinator-entry.js"), canonical,
  );
  await fs.promises.writeFile(path.join(root, "src/trace.js"), `
    export function trace(...event) { console.log(JSON.stringify(event)); }
    export function fail(stage) {
      if (process.env.TEST_FAILURE === stage) {
        throw new Error(stage === "oversized" ? "🦊".repeat(6000) : stage);
      }
    }
  `);
  await fs.promises.writeFile(path.join(runtime, "run-coordinator.js"), `
    import { trace, fail } from "../trace.js";
    trace("main-import"); fail("main-import");
    export async function workflowCoordinatorMain(args, options) {
      trace("main", args, {
        inbox: options.inbox === false ? false : options.inbox.root,
        unit: process.env.PI_WORKFLOW_COORDINATOR_UNIT ?? null,
      });
      fail("main"); fail("oversized");
      return Number(process.env.TEST_EXIT_CODE || 0);
    }
  `);
  await fs.promises.writeFile(path.join(root, "src/inbox/service.js"), `
    import { trace } from "../trace.js";
    trace("inbox-import");
    export class WorkflowScheduleInboxService {
      constructor({ root }) { this.root = root; trace("inbox", root); }
    }
  `);
  await build({
    entryPoints: [canonical], outfile: release,
    bundle: true, format: "esm", platform: "node", target: "node22.19",
    minify: true, treeShaking: true, legalComments: "none", charset: "utf8",
    define: { "globalThis.PI_WORKFLOW_SEALED_RUNTIME": "true" },
  });
});

afterAll(async () => {
  if (root) await fs.promises.rm(root, { recursive: true, force: true });
});

function execute(entry: string, args: string[], failure = "", exitCode = 0) {
  const child = spawnSync("node", [entry, ...args], {
    encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024,
    env: {
      PATH: "/usr/bin", LANG: "C.UTF-8",
      TEST_FAILURE: failure, TEST_EXIT_CODE: String(exitCode),
    },
  });
  expect(child.error).toBeUndefined();
  expect(child.signal).toBeNull();
  return {
    status: child.status,
    stderr: child.stderr,
    events: child.stdout.trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as unknown[]),
  };
}

it("builds the coordinator release from the canonical entry, not a second startup implementation", async () => {
  const script = await fs.promises.readFile(path.join(packageRoot, "scripts/build-runtime.mjs"), "utf8");
  expect(script).toMatch(
    /"src\/runtime\/coordinator-entry": path\.join\(\s*releaseRoot,\s*"src",\s*"runtime",\s*"coordinator-entry\.js",?\s*\)/u,
  );
  expect(script).not.toContain("coordinator-release-entry");
  expect(fs.existsSync(path.join(packageRoot, "src/runtime/coordinator-release-entry.js"))).toBe(false);
  expect(fs.existsSync(path.join(packageRoot, "src/runtime/coordinator-bootstrap.js"))).toBe(false);
});

describe.each(["canonical", "release"] as const)("%s coordinator startup", variant => {
  const entry = () => variant === "canonical" ? canonical : release;

  it("gives an ordinary run its inbox in the source and the sealed bundle alike", () => {
    const run = path.join(root, "workflow/runs", runId);
    const inbox = path.join(root, "workflow/inbox");
    const result = execute(entry(), ["--run-dir", run], "", 7);
    expect(result.status).toBe(7);
    expect(result.stderr).toBe("");
    expect(result.events).toEqual([
      ["main-import"], ["inbox-import"], ["inbox", inbox],
      ["main", ["--run-dir", run], { inbox, unit: null }],
    ]);
  });

  it("does not invent an inbox outside the workflow/runs layout", () => {
    const run = path.join(root, "other", runId);
    const result = execute(entry(), ["--run-dir", run]);
    expect(result.status).toBe(0);
    expect(result.events).toEqual([
      ["main-import"],
      ["main", ["--run-dir", run], { inbox: false, unit: null }],
    ]);
  });

  it("has no bootstrap channel: other arguments reach the coordinator's own usage check", () => {
    const result = execute(entry(), ["--root-issued"]);
    expect(result.status).toBe(0);
    expect(result.events).toEqual([
      ["main-import"],
      ["main", ["--root-issued"], { inbox: false, unit: null }],
    ]);
  });

  it.each(["main-import", "main"])("exits 1 after a %s failure", failure => {
    const result = execute(entry(), ["--run-dir", path.join(root, "other", runId)], failure);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Error: ${failure}`);
  });

  it("bounds startup errors by Unicode code points", () => {
    const result = execute(entry(), ["--run-dir", path.join(root, "other", runId)], "oversized");
    expect(result.status).toBe(1);
    expect(Array.from(result.stderr)).toHaveLength(4097);
    expect(result.stderr).not.toContain("\uFFFD");
    expect(result.stderr.endsWith("\n")).toBe(true);
  });
});
