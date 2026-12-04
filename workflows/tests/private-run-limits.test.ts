import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_WORKFLOW_SAFETY_CONFIGURATION } from "../src/runtime/workflow-run-materializer.js";
import { privateCpuSeconds, privateProcessLimits, runPrivateNativeProcess } from "../src/runtime/private-native-process.js";
import { hostInferenceRunLimits, hostRequestFrames, parseHostInferenceRunLimits } from "../src/agents/host-inference-contract.js";
import { assertSafety } from "../src/persistence/run-database-codec.js";
import type { SafetyConfiguration } from "../src/runtime/durable-types.js";

const GiB = 1024 ** 3;
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.promises.rm(root, { recursive: true, force: true })));
});

describe("private run limits", () => {
  it("pins host defaults sized for real agent runs", () => {
    expect(DEFAULT_WORKFLOW_SAFETY_CONFIGURATION).toEqual({
      concurrency: 4, maximumAgentLaunches: 128, memoryBytes: 4 * GiB, tasks: 512,
      cpuQuotaPercent: 400, cpuWeight: 100, outputBytes: 64 * 1024 * 1024, commandTimeoutMs: 600_000,
      runWallClockMs: 6 * 3_600_000, agentWallClockMs: 3_600_000,
      inferenceRequestsPerAgent: 200, inferenceCostStopCents: 2000, inferenceTimeoutMs: 600_000,
    });
    expect(() => assertSafety(DEFAULT_WORKFLOW_SAFETY_CONFIGURATION)).not.toThrow();
    const limits = hostInferenceRunLimits(DEFAULT_WORKFLOW_SAFETY_CONFIGURATION);
    expect(limits).toEqual({ requests: 200 * 64, timeoutMs: 600_000, estimatedCostStopUsd: 20 });
    expect(hostRequestFrames(limits)).toBe(200 * 64 + 20);
  });

  it("refuses inconsistent time and inference bounds", () => {
    const base = DEFAULT_WORKFLOW_SAFETY_CONFIGURATION;
    for (const bad of [
      { agentWallClockMs: base.runWallClockMs + 1 },
      { inferenceTimeoutMs: base.agentWallClockMs + 1 },
      { inferenceRequestsPerAgent: 8193 },
      { runWallClockMs: 8 * 24 * 3_600_000, agentWallClockMs: 1, inferenceTimeoutMs: 1 },
      { inferenceCostStopCents: 0 },
    ]) expect(() => assertSafety({ ...base, ...bad })).toThrow();
  });

  it("gives every authored process the run budget and only helpers small ceilings", () => {
    const safety = DEFAULT_WORKFLOW_SAFETY_CONFIGURATION;
    expect(privateProcessLimits(safety, safety.agentWallClockMs)).toEqual({
      wallClockMs: 3_600_000, memoryBytes: 4 * GiB, tasks: 512, cpuQuotaPercent: 400, cpuWeight: 100,
    });
    expect(privateProcessLimits(safety, 30_000, "helper")).toMatchObject({ memoryBytes: 256 * 1024 * 1024, tasks: 32 });
    // The CPU rlimit equals the most CPU time the cgroup quota allows before the deadline.
    expect(privateCpuSeconds(privateProcessLimits(safety, safety.agentWallClockMs))).toBe(4 * 3600);
    expect(privateCpuSeconds({ ...privateProcessLimits(safety, 1500), cpuQuotaPercent: 50 })).toBe(2);
  });

  it("carries run safety into the admitted inference limits", () => {
    const safety: SafetyConfiguration = { ...DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      maximumAgentLaunches: 3, inferenceRequestsPerAgent: 7, inferenceCostStopCents: 125, inferenceTimeoutMs: 45_000 };
    const limits = hostInferenceRunLimits(safety);
    expect(limits).toEqual({ requests: 21, timeoutMs: 45_000, estimatedCostStopUsd: 1.25 });
    expect(parseHostInferenceRunLimits(JSON.stringify(limits))).toEqual(limits);
    for (const bad of [undefined, "[]", JSON.stringify({ ...limits, extra: 1 }),
      JSON.stringify({ ...limits, requests: 0 }), JSON.stringify({ ...limits, estimatedCostStopUsd: 0 })]) {
      expect(() => parseHostInferenceRunLimits(bad)).toThrow();
    }
  });

  it("writes run limits into the issued group before birth and passes the CPU rlimit to the owner", async () => {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-private-limits-"));
    roots.push(root);
    const dirs = ["root", "groups", "lease", "identity", "runtime", "execution", "project",
      "state", "evidence", "inputs", "capsule"] as const;
    const handles = Object.fromEntries(await Promise.all(dirs.map(async name => {
      await fs.promises.mkdir(path.join(root, name));
      return [name, await fs.promises.open(path.join(root, name), "r")] as const;
    }))) as Record<(typeof dirs)[number], fs.promises.FileHandle>;
    // Stand-in native owner: records argv in its issued directory (fd 7),
    // reports its group drained (fd 6) and exits without a result.
    const program = path.join(root, "owner");
    await fs.promises.writeFile(program, `#!/usr/bin/node
const fs = require("node:fs");
fs.writeFileSync("/proc/self/fd/7/argv.json", JSON.stringify(process.argv.slice(2)));
fs.writeFileSync("/proc/self/fd/6/cgroup.events", "populated 0\\n");
`, { mode: 0o755 });
    vi.spyOn(process, "geteuid").mockReturnValue(0);
    const safety: SafetyConfiguration = { ...DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      memoryBytes: 3 * GiB, tasks: 300, cpuQuotaPercent: 200, cpuWeight: 50, agentWallClockMs: 90_000 };
    const name = "flow_limits-sdk-1";
    try {
      await expect(runPrivateNativeProcess({
        runId: "flow_limits", admissionHash: `sha256:${"a".repeat(64)}`, program, entry: "unused.js", name,
        ...handles, mounts: [], cwdRelative: ".", configuration: { role: "sdk" },
        grant: { access: "read", role: "sdk" }, limits: privateProcessLimits(safety, safety.agentWallClockMs),
        async beforeGrant() {}, async message() {}, async afterDrain() { return null; },
      })).rejects.toThrow();
    } finally { await Promise.all(Object.values(handles).map(handle => handle.close())); }
    const issued = path.join(root, "root", name);
    const read = (file: string) => fs.readFileSync(path.join(issued, file), "utf8");
    const cgroup = { "memory.max": String(3 * GiB), "pids.max": "300", "cpu.max": "200000 100000", "cpu.weight": "50" };
    expect(JSON.parse(read("resources.json"))).toMatchObject({ wallClockMs: 90_000, rlimitCpuSeconds: 180, cgroup });
    expect(JSON.parse(read("intent.json")).limits).toEqual({ wallClockMs: 90_000, rlimitCpuSeconds: 180, cgroup });
    expect(JSON.parse(read("argv.json"))).toEqual(["/workspace", "180"]);
    for (const [file, value] of Object.entries(cgroup)) {
      expect(fs.readFileSync(path.join(root, "groups", name, file), "utf8")).toBe(value);
    }
  });
});
