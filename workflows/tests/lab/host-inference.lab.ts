import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { HostInferenceChannel } from "../../src/runtime/host-inference-channel.js";
import { sdkLabCodexAccess } from "./sdk-model.js";

// Lab-sized run limits; production values come from run safety.
const LAB_INFERENCE_LIMITS = { requests: 50, timeoutMs: 120_000, estimatedCostStopUsd: 0.05 };

// Guest-only native stage validation. No quota changes, disk formatting,
// workspace settlement, host credentials, or public provider calls.
test.each(["complete", "oauth-codex", "multi-role", "bound-authority", "http-error", "cancel", "provider-kill"])("native host inference: %s", async mode => {
  if (process.geteuid?.() !== 0) throw new Error("Guest root required");
  const runtime = process.env.PI_SEMANTIC_RUNTIME!;
  const release = process.env.PI_PRIVATE_RELEASE ?? path.join(runtime, "dist");
  const root = path.join(process.env.PI_SEMANTIC_LAB_ROOT!, `host-${mode}`);
  const groups = process.env.PI_SEMANTIC_CGROUP!;
  await fs.promises.mkdir(groups, { recursive: true });
  await fs.promises.writeFile(path.join(groups, "cgroup.subtree_control"), "+memory +pids");
  const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
  await fs.promises.mkdir(root, { mode: 0o755 });
  const home = path.join(root, "home");
  await fs.promises.mkdir(home, { mode: 0o700 });
  await fs.promises.chown(home, 1000, 1000);
  await fs.promises.chmod(home, 0o700);
  const args = ["--reuid=1000", "--regid=1000", "--clear-groups", "--no-new-privs",
    "--bounding-set=-all", "--inh-caps=-all", "--ambient-caps=-all", "/usr/bin/node"];
  const provider = spawn("/usr/bin/setpriv", [...args,
    path.join(runtime, "test-native/tests/lab/private-launch-provider.js"),
    mode === "oauth-codex" ? "codex" : mode === "http-error" ? "http-error" : "simple", path.join(home, "http.jsonl")],
  { stdio: ["pipe", "pipe", "pipe"], env: { PATH: "/usr/bin", PI_OFFLINE: "1" } });
  const providerExit = new Promise(resolve => provider.once("close", resolve));
  const held: fs.promises.FileHandle[] = [];
  const groupPath = path.join(groups, runId);
  let host: HostInferenceChannel | undefined;
  try {
    const port = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Local HTTP fixture did not start")), 5000);
      provider.once("error", error => { clearTimeout(timer); reject(error); });
      provider.stdout.once("data", value => {
        clearTimeout(timer); resolve(String(value).trim());
      });
    });
    const materialized = spawnSync("/usr/bin/setpriv", [...args,
      path.join(runtime, "test-native/tests/lab/private-launch-materialize.js"), home, runId, port,
      ...(mode === "multi-role" ? ["multi-role"] : mode === "bound-authority" ? ["resources"]
        : mode === "oauth-codex" ? ["oauth-codex"] : [])],
    { encoding: "utf8", timeout: 30000, env: { PATH: "/usr/bin", PI_OFFLINE: "1", PI_SEMANTIC_RUNTIME: runtime } });
    expect(materialized.status, materialized.stderr).toBe(0);
    const authBefore = fs.readFileSync(path.join(home, "agent/auth.json"));
    const source = path.join(home, "agent/workflow/runs", runId, "context/static-resources.json");
    // Model original input custody here; no physical admission claim.
    const resources = path.join(root, "resources.json");
    await fs.promises.copyFile(source, resources);
    await fs.promises.chown(resources, 0, 0);
    await fs.promises.chmod(resources, 0o600);
    const original = await fs.promises.open(resources, "r"); held.push(original);
    const journalPath = path.join(root, "journal");
    await fs.promises.mkdir(journalPath, { mode: 0o700 });
    await fs.promises.chown(journalPath, 1000, 1000);
    await fs.promises.chmod(journalPath, 0o700);
    const journal = await fs.promises.open(journalPath, "r"); held.push(journal);
    await fs.promises.mkdir(groupPath);
    const group = await fs.promises.open(groupPath, "r"); held.push(group);
    const controller = new AbortController();
    host = new HostInferenceChannel(path.join(release, "native/workflow-host-inference"), [
      path.join(release, "src/agents/host-inference-entry.js"), home, path.join(home, "agent"), runId,
      JSON.stringify(LAB_INFERENCE_LIMITS),
    ], { descriptors: [original.fd, journal.fd, group.fd], env: { PATH: "/usr/bin" }, limits: LAB_INFERENCE_LIMITS },
    controller.signal);
    const agents = Object.values(JSON.parse(await fs.promises.readFile(resources, "utf8")).agents) as any[];
    expect(agents).toHaveLength(mode === "multi-role" ? 2 : mode === "bound-authority" ? 3 : 1);
    const authority = agents[0].authority;
    const input = Buffer.from(JSON.stringify({ model: authority.capsule.model, thinking: authority.route.thinking,
      context: { messages: [{ role: "user", content: "Native transport test", timestamp: 1 }],
        tools: [{ name: "read", description: "Worker tool, not executed here",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } }] } }));
    const grant = { kind: "inference" as const, bindingHash: agents[0].hash, lane: 1 };
    if (mode === "bound-authority") {
      const other = agents.find(agent => agent.authority.capsule.model.id !== authority.capsule.model.id);
      expect(other).toBeTruthy();
      for (const value of [
        { ...JSON.parse(input.toString()), model: other.authority.capsule.model, thinking: other.authority.route.thinking },
        { kind: "web_search", bindingHash: grant.bindingHash, payload: { query: "wrong transport kind" } },
      ]) {
        expect(JSON.parse((await host.request(Buffer.from(JSON.stringify(value)), grant)).toString()).error).toBeTruthy();
      }
      expect(JSON.parse((await host.request(input, { ...grant, bindingHash: `sha256:${"f".repeat(64)}` })).toString()).error).toBeTruthy();
      expect(fs.existsSync(path.join(home, "http.jsonl"))).toBe(false);
      expect(fs.readdirSync(journalPath).filter(name => /^\d{6}$/u.test(name))).toEqual([]);
    }
    const response = host.request(input, grant);
    let requestError: unknown;
    const observed = response.then(value => ({ value, error: undefined }),
      error => { requestError = error; return { value: undefined, error }; });
    const deadline = Date.now() + 10000;
    let pids: number[] = [], statuses: string[] = [];
    for (;;) {
      if (requestError) throw requestError;
      pids = (await fs.promises.readFile(path.join(groupPath, "cgroup.procs"), "utf8")).trim().split(/\s+/u).filter(Boolean).map(Number);
      statuses = await Promise.all(pids.map(pid => fs.promises.readFile(`/proc/${pid}/status`, "utf8")));
      if (fs.existsSync(path.join(journalPath, "000001/request.json")) && statuses.length && statuses.every(status =>
        /^Uid:\s+1000\s+1000\s+1000\s+1000$/mu.test(status)
        && /^CapEff:\s+0+$/mu.test(status))) break;
      if (Date.now() > deadline) throw new Error("Native inference identity did not drop");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    for (const status of statuses) {
      expect(status).toMatch(/^Groups:[ \t]*$/mu);
      expect(status).toMatch(/^NoNewPrivs:\s+1$/mu);
      for (const field of ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"]) {
        expect(status).toMatch(new RegExp(`^${field}:\\s+0+$`, "mu"));
      }
    }
    await fs.promises.writeFile(path.join(root, "identity.json"), JSON.stringify({ pids, statuses }));
    if (mode === "cancel") controller.abort();
    if (mode === "provider-kill") for (const pid of pids) process.kill(pid, "SIGKILL");
    if (mode === "http-error") {
      const result = JSON.parse((await response).toString());
      expect(result.error).toContain("HTTP 429");
      expect(result.diagnostic).toMatchObject({ format: "pi-workflow-inference-failure",
        stage: "provider-response", code: "http-error", httpStatus: 429, requestOrdinal: 1 });
      const durable = JSON.parse(fs.readFileSync(path.join(journalPath, "000001/result.json"), "utf8"));
      expect(durable.diagnostic).toEqual(result.diagnostic);
      for (const secret of ["PRIVATE_NATIVE_HEADER", "PRIVATE_NATIVE_PROVIDER_BODY", "private-launch-fixture"]) {
        expect(JSON.stringify([result, durable])).not.toContain(secret);
      }
      await host.close();
    } else if (mode === "complete" || mode === "multi-role" || mode === "bound-authority" || mode === "oauth-codex") {
      const result = JSON.parse((await response).toString());
      expect(result.error).toBeUndefined();
      expect(result.message.content).toContainEqual(expect.objectContaining({ type: "toolCall", name: "read" }));
      expect(JSON.stringify(result)).not.toContain("private-launch-fixture");
      expect(JSON.stringify(result)).not.toContain(sdkLabCodexAccess);
      expect(fs.readFileSync(path.join(home, "agent/auth.json"))).toEqual(authBefore);
      if (mode === "multi-role") {
        // Transport concurrency, not a claim of multi-agent semantic execution.
        const replies = await Promise.all([host.request(input, grant), host.request(input, grant)]);
        expect(replies.map(bytes => JSON.parse(bytes.toString()).error)).toEqual([undefined, undefined]);
        expect(await fs.promises.readdir(journalPath)).toEqual(expect.arrayContaining(["000001", "000002", "000003"]));
      }
      await host.close();
    } else {
      expect((await observed).error).toBeInstanceOf(Error);
      await expect(host.close()).rejects.toThrow();
    }
    expect(await fs.promises.readFile(path.join(groupPath, "cgroup.events"), "utf8")).toMatch(/^populated 0$/mu);
    await fs.promises.writeFile(path.join(root, "result.json"), JSON.stringify({ mode, productionAdmission: false }));
  } finally {
    try { await host?.close(); } catch { /* expected failed channel; drain still required */ }
    if (fs.existsSync(groupPath)) {
      await fs.promises.writeFile(path.join(groupPath, "cgroup.kill"), "1");
      for (;;) {
        if (/^populated 0$/mu.test(await fs.promises.readFile(path.join(groupPath, "cgroup.events"), "utf8"))) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      await fs.promises.rmdir(groupPath);
    }
    for (const handle of held.reverse()) await handle.close();
    provider.stdin.end(); provider.kill("SIGTERM"); await providerExit;
  }
}, 60000);
