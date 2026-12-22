import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { PatchBridgeServer } from "../../src/patch-bridge/server.ts";
import { executePatchOperation } from "../../src/patch-operation.ts";
import { withMutationQueues } from "../../src/apply.ts";
import { parseRequest, MAX_PATCH_BYTES, MAX_FRAME_BYTES } from "../../src/patch-bridge/protocol.ts";
import { cleanBridgeEnvironment, registerPatchBridge } from "../../src/patch-bridge/extension.ts";

const exec = promisify(execFile);
const envelope = (text) => `*** Begin Patch\n${text}\n*** End Patch\n`;
const add = (file, text = "hello") => envelope(`*** Add File: ${file}\n+${text}`);
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { resolve, promise };
};
async function setup(t, feedback = () => undefined) {
  const cwd = await fs.mkdtemp("/tmp/patch-bridge-test-");
  let allowed = true;
  // Transport/operation tests only. Real kernel admission is tested in Pi.
  const server = new PatchBridgeServer(async () => ({
    capture: () => ({ cwd: async () => cwd }), close() {},
  }));
  const inv = await server.open({ id: "parent", allowed: () => allowed, feedback });
  const env = server.environment(inv);
  t.after(async () => { await server.close(); await fs.rm(cwd, { recursive: true, force: true }); });
  return { server, inv, env, cwd, revoke: () => { allowed = false; } };
}
function request(env, patch, requestId = randomUUID(), extra = {}) {
  return exchange(env, `${JSON.stringify({
    version: 2, capability: env.PI_PATCH_BRIDGE_CAPABILITY, requestId, tool: "apply_patch", input: patch, ...extra,
  })}\n`);
}
function exchange(env, frame) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(env.PI_PATCH_BRIDGE_SOCKET);
    const chunks = [];
    socket.setTimeout(5000, () => socket.destroy(new Error("test request timed out")));
    socket.on("connect", () => socket.write(frame));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (error) { reject(error); }
    });
  });
}

test("bridge protocol rejects ambiguous, invalid UTF-8, oversized, and version-mismatched input", () => {
  const valid = { version: 2, capability: "a".repeat(64), requestId: randomUUID(), tool: "apply_patch", input: add("a") };
  assert.deepEqual(parseRequest(valid), valid);
  for (const bad of [
    { ...valid, cwd: "/tmp" }, { ...valid, input: "\ud800" }, { ...valid, tool: "edit" },
    { ...valid, input: "a\0b" }, { ...valid, input: "x".repeat(MAX_PATCH_BYTES + 1) },
    { ...valid, requestId: "bad" }, { ...valid, capability: "bad" },
  ]) assert.throws(() => parseRequest(bad), /Invalid patch bridge request/);
  assert.throws(() => parseRequest({ ...valid, version: 1 }), /protocol 1 does not match Pi's 2; \/reload Pi/);
});

test("actual CLI supports argument/stdin, shares formatting, and returns nonzero for partial patches", async (t) => {
  let formatted = 0;
  const { cwd, env, inv } = await setup(t, () => ({
    async begin(context) {
      return {
        async afterMutation(mutation) {
          if (mutation.outcome === "applied") {
            await delay(25);
            for (const task of context.tasks) await fs.writeFile(task.path, "formatted\n");
            formatted++;
          }
          return { formatting: { status: "completed" }, diagnostics: { status: "skipped" } };
        },
        async diagnose() { return { formatting: { status: "completed" }, diagnostics: { status: "skipped" } }; },
      };
    },
  }));
  const cli = path.join(env.PI_PATCH_BRIDGE_BIN, "apply_patch");
  const options = { cwd, env: { PATH: "/usr/bin:/bin", ...env }, timeout: 5000 };
  const one = exec(cli, [add("one")], options);
  one.child.stdin.end();
  assert.equal((await one).stdout, "✓ create one\n");
  assert.equal(await fs.readFile(path.join(cwd, "one"), "utf8"), "formatted\n");
  const two = exec(cli, [], options);
  two.child.stdin.end(add("two"));
  assert.equal((await two).stdout, "✓ create two\n");
  assert.equal(formatted, 2);
  const partial = exec(cli, [envelope("*** Add File: partial\n+ok\n*** Update File: missing\n@@\n-a\n+b")], options);
  partial.child.stdin.end();
  await assert.rejects(partial, (error) => error.code === 1 && /partial/.test(error.stdout));
  assert.deepEqual(inv.receipts.map((receipt) => receipt.mutation.outcome), ["applied", "applied", "partial"]);
  assert.equal(inv.receipts[0].formatting.status, "completed");
});

test("capabilities isolate parents and reject invalid/expired/disabled requests", async (t) => {
  const { cwd, server, inv, env, revoke } = await setup(t);
  assert.equal((await request(env, add("bad"), randomUUID(), { capability: "f".repeat(64) })).ok, false);
  const other = await server.open({ id: "other", allowed: () => true, feedback: () => undefined });
  await Promise.all([
    request(env, add("first")),
    request(server.environment(other), add("second")),
  ]);
  assert.equal(inv.receipts[0].origin.toolCallId, "parent");
  assert.equal(other.receipts[0].origin.toolCallId, "other");
  await server.finish(other);
  assert.equal((await request(server.environment(other), add("late"))).ok, false);
  revoke();
  assert.equal((await request(env, add("disabled"))).ok, false);
  assert.deepEqual((await fs.readdir(cwd)).sort(), ["first", "second"]);
});

test("request IDs deduplicate committed edits and reject mismatched input", async (t) => {
  const { inv, env } = await setup(t);
  const id = randomUUID();
  const [one, two] = await Promise.all([request(env, add("one"), id), request(env, add("one"), id)]);
  assert.deepEqual(two, one);
  assert.equal(one.exitCode, 0);
  assert.deepEqual(await request(env, add("one"), id), one);
  assert.equal((await request(env, add("two"), id)).ok, false);
  assert.equal(inv.receipts.length, 1);
});

test("lost client reply does not discard accepted work or apply it twice", async (t) => {
  const started = deferred(), release = deferred();
  const { inv, env } = await setup(t, () => ({
    async begin() {
      started.resolve();
      await release.promise;
      return {
        async afterMutation() { return { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }; },
        async diagnose() { return { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }; },
      };
    },
  }));
  const requestId = randomUUID();
  const socket = net.createConnection(env.PI_PATCH_BRIDGE_SOCKET);
  socket.on("error", () => {});
  socket.on("connect", () => socket.write(`${JSON.stringify({
    version: 2, capability: inv.capability, requestId, tool: "apply_patch", input: add("one"),
  })}\n`));
  await started.promise;
  socket.destroy();
  release.resolve();
  const result = await request(env, add("one"), requestId);
  assert.equal(result.exitCode, 0);
  assert.equal(inv.receipts.length, 1);
});

test("parent finalization cancels and drains entered formatter work", async (t) => {
  const started = deferred(), release = deferred();
  let settled = false;
  const { server, inv, env, cwd } = await setup(t, () => ({
    async begin(context) {
      return {
        async afterMutation() {
          started.resolve();
          await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
          await release.promise;
          await fs.writeFile(path.join(cwd, "one"), "settled\n");
          settled = true;
          return { formatting: { status: "failed" }, diagnostics: { status: "skipped" } };
        },
        async diagnose() { return { formatting: { status: "failed" }, diagnostics: { status: "skipped" } }; },
      };
    },
  }));
  const pending = request(env, add("one"));
  await started.promise;
  let finished = false;
  const drain = server.finish(inv, "deadline").then(() => { finished = true; });
  await delay(20);
  assert.equal(finished, false);
  release.resolve();
  await drain;
  assert.equal(settled, true);
  assert.equal((await pending).exitCode, 0, "Mutation success remains distinct from formatter cancellation");
  assert.equal(inv.receipts[0].interruptedBy, "deadline");
  assert.equal(inv.receipts[0].formatting.status, "failed");
  assert.equal(await fs.readFile(path.join(cwd, "one"), "utf8"), "settled\n");
});

test("queued work rechecks authority before snapshots or mutation", async (t) => {
  const { inv, env, cwd, revoke } = await setup(t);
  const locked = deferred(), release = deferred();
  const lock = withMutationQueues([path.join(cwd, "one")], async () => {
    locked.resolve(); await release.promise;
  });
  await locked.promise;
  const pending = request(env, add("one"));
  while (!inv.requests.size) await delay(5);
  revoke();
  release.resolve();
  await lock;
  const response = await pending;
  assert.equal(response.exitCode, 1);
  assert.equal(inv.receipts[0].mutation.outcome, "rejected");
  assert.deepEqual(await fs.readdir(cwd), []);
});

test("bridge rejects operations/target sizes over its limits without mutating", async (t) => {
  const { env, cwd, inv } = await setup(t);
  const sections = Array.from({ length: 129 }, (_, i) => `*** Add File: a${i}\n+x`);
  assert.equal((await request(env, envelope(sections.join("\n")))).exitCode, 1);
  await fs.writeFile(path.join(cwd, "large"), "x".repeat(2 * 1024 * 1024 + 1));
  assert.equal((await request(env, envelope("*** Delete File: large"))).exitCode, 1);
  assert.deepEqual(inv.receipts.map((r) => r.mutation.outcome), ["rejected", "rejected"]);
  assert.deepEqual(await fs.readdir(cwd), ["large"]);
  await assert.rejects(exchange(env, "x".repeat(MAX_FRAME_BYTES + 1)));
});

test("CLI fails closed without a bridge, rejects extra args and malformed UTF-8", async (t) => {
  const { env, cwd } = await setup(t);
  const cli = path.join(env.PI_PATCH_BRIDGE_BIN, "apply_patch");
  for (const [args, input, environment] of [
    [[add("none")], "", {}], [["one", "two"], "", env], [[], Buffer.from([0xff]), env],
  ]) {
    const execution = exec(cli, args, { cwd, env: { PATH: "/usr/bin:/bin", ...environment }, timeout: 5000 });
    execution.child.stdin.end(input);
    await assert.rejects(execution, (error) => error.code === 2);
  }
  assert.deepEqual(await fs.readdir(cwd), []);
});

test("bridge budgets do not change the unlimited native mutation adapter", async (t) => {
  const { cwd } = await setup(t);
  const result = await executePatchOperation({ cwd, input: add("native") });
  assert.equal(result.mutation.outcome, "applied");
});

test("nested invocation credentials and their PATH entry are stripped without modifying the source environment", () => {
  const env = {
    PATH: "/parent-bridge/bin:/usr/bin:/bin", PI_PATCH_BRIDGE_BIN: "/parent-bridge/bin",
    PI_PATCH_BRIDGE_CAPABILITY: "secret", PI_PATCH_BRIDGE_SOCKET: "/parent-bridge/bridge.sock",
    OTHER: "preserved",
  };
  assert.deepEqual(cleanBridgeEnvironment(env), { PATH: "/usr/bin:/bin", OTHER: "preserved" });
  assert.equal(env.PI_PATCH_BRIDGE_CAPABILITY, "secret");
});

test("bridge defaults on, honors explicit opt-out, and still requires the native tool and trust", () => {
  const hooks = new Map();
  const flags = new Map();
  let active = ["bash", "apply_patch"], trusted = true;
  registerPatchBridge({
    on(name, handler) { hooks.set(name, handler); },
    registerFlag(name, definition) { flags.set(name, definition.default); },
    getFlag(name) { return flags.get(name); },
    getActiveTools() { return active; },
  });
  const prompt = (options = { sections: {} }) => {
    hooks.get("before_agent_start")({ systemPromptOptions: options }, { isProjectTrusted: () => trusted });
    return options.sections.patch_bridge;
  };
  const forced = { sections: {}, forceSystemPrompt: "base" };
  prompt(forced);
  assert.equal(forced.forceSystemPrompt, `base\n\n<patch_bridge>\n${forced.sections.patch_bridge}\n</patch_bridge>`);
  assert.match(prompt(), /programmatically generated patches/);
  assert.match(prompt(), /formatting settles/);
  assert.match(prompt(), /separate outcomes/);
  assert.match(prompt(), /parent exit, and reload/);
  assert.match(prompt(), /do not dispatch arbitrary extensions/);
  assert.match(prompt(), /lost reply may follow a committed edit/);
  assert.match(prompt(), /Prefer the native apply_patch tool for directly authored changes/);
  assert.doesNotMatch(prompt(), /apply_edit/);
  trusted = false;
  assert.equal(prompt(), undefined);
  trusted = true; flags.set("no-patch-bridge", true);
  assert.equal(prompt(), undefined);
  flags.set("no-patch-bridge", false);
  assert.match(prompt(), /programmatically generated patches/);
  flags.set("patch-bridge", false);
  assert.equal(prompt(), undefined);
  flags.set("patch-bridge", true); active = ["bash"];
  assert.equal(prompt(), undefined);
  active = ["bash", "edit"];
  assert.match(prompt(), /apply_edit executable for script-computed exact replacements/);
  assert.doesNotMatch(prompt(), /apply_patch/);
  assert.match(prompt(), /Prefer the native edit tool/);
  active = ["bash", "edit", "apply_patch"];
  assert.match(prompt(), /apply_patch and apply_edit return after formatting settles/);
});

test("bounded pending admission rejects extra clients while accepted work still drains", async (t) => {
  const release = deferred();
  const { inv, env } = await setup(t, () => ({
    async begin() {
      await release.promise;
      return {
        async afterMutation() { return { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }; },
        async diagnose() { return { formatting: { status: "skipped" }, diagnostics: { status: "skipped" } }; },
      };
    },
  }));
  const requests = Array.from({ length: 4 }, (_, i) => request(env, add(`a${i}`)));
  while (inv.pending.size < 4) await delay(5);
  const denied = await request(env, add("overflow"));
  assert.equal(denied.ok, false);
  assert.match(denied.error, /queue is full/);
  release.resolve();
  assert((await Promise.all(requests)).every((reply) => reply.exitCode === 0));
});

test("per-invocation request budget also bounds failed operation history", async (t) => {
  const { env, inv } = await setup(t);
  for (let i = 0; i < 32; i++) assert.equal((await request(env, "invalid patch")).exitCode, 1);
  const denied = await request(env, add("over-budget"));
  assert.equal(denied.ok, false);
  assert.match(denied.error, /budget exhausted/);
  assert.equal(inv.receipts.length, 32);
});

test("shutdown revokes admission, drains work, and removes its private executable and socket", async (t) => {
  const started = deferred();
  const { server, inv, env } = await setup(t, () => ({
    async begin(context) {
      return {
        async afterMutation() {
          started.resolve();
          await new Promise((resolve) => context.signal.addEventListener("abort", resolve, { once: true }));
          return { formatting: { status: "failed" }, diagnostics: { status: "skipped" } };
        },
        async diagnose() { return { formatting: { status: "failed" }, diagnostics: { status: "skipped" } }; },
      };
    },
  }));
  const pending = request(env, add("one"));
  await started.promise;
  await server.close();
  assert.equal((await pending).exitCode, 0);
  assert.equal(inv.receipts[0].interruptedBy, "shutdown");
  await assert.rejects(fs.access(env.PI_PATCH_BRIDGE_SOCKET));
  await assert.rejects(fs.access(env.PI_PATCH_BRIDGE_BIN));
  await assert.rejects(server.open({ id: "late", allowed: () => true, feedback: () => undefined }), /shutting down/);
});

test("missing peer support fails closed and cleans failed startup assets", async () => {
  let directory;
  const server = new PatchBridgeServer(async (dir) => {
    directory = dir;
    throw new Error("peer support unavailable");
  });
  await assert.rejects(server.open({ id: "no-peer", allowed: () => true, feedback: () => undefined }), /peer support unavailable/);
  await server.close();
  await assert.rejects(fs.access(directory));
});

test("revocation while peer admission is pending cannot launch a late mutation", async (t) => {
  const cwd = await fs.mkdtemp("/tmp/patch-bridge-admission-");
  const entered = deferred(), release = deferred();
  const server = new PatchBridgeServer(async () => ({
    capture: () => ({
      async cwd() { entered.resolve(); await release.promise; return cwd; },
    }),
    close() {},
  }));
  t.after(async () => { await server.close(); await fs.rm(cwd, { recursive: true, force: true }); });
  const inv = await server.open({ id: "pending-peer", allowed: () => true, feedback: () => undefined });
  const pending = request(server.environment(inv), add("late"));
  await entered.promise;
  const finish = server.finish(inv);
  release.resolve();
  assert.equal((await pending).ok, false);
  await finish;
  assert.equal(inv.receipts.length, 0);
  assert.deepEqual(await fs.readdir(cwd), []);
});

test("started record failure prevents writes; terminal record failure preserves committed outcome", async (t) => {
  const { server, inv, env, cwd } = await setup(t);
  inv.record = () => { throw new Error("record store unavailable"); };
  const denied = await request(env, add("denied"));
  assert.equal(denied.ok, false);
  assert.match(denied.error, /record store unavailable/);
  assert.deepEqual(await fs.readdir(cwd), []);
  assert.equal(inv.receipts.length, 0);
  const phases = [];
  inv.record = (record) => {
    phases.push(record.phase);
    if (record.phase === "started") {
      assert.equal(record.identity.origin.toolCallId, inv.id);
      assert(!("patch" in record.identity), "Do not persist raw submitted patches");
    } else throw new Error("terminal append failed");
  };
  const reply = await request(env, add("committed"));
  assert.equal(reply.exitCode, 0);
  assert.deepEqual(phases, ["started", "settled"]);
  assert.equal(inv.receipts[0].mutation.outcome, "applied");
  assert.match(inv.receipts[0].warnings.join("\n"), /could not be saved/);
  assert.match(reply.text, /could not be saved/);
  assert.equal(await fs.readFile(path.join(cwd, "committed"), "utf8"), "hello\n");
  await server.finish(inv);
});

test("deduplicated requests produce one started/settled record pair", async (t) => {
  const { env, inv, cwd } = await setup(t);
  const records = [];
  inv.record = (record) => records.push(structuredClone(record));
  const id = randomUUID();
  await Promise.all([request(env, add("one"), id), request(env, add("one"), id)]);
  assert.deepEqual(records.map((record) => record.phase), ["started", "settled"]);
  assert.equal(records[1].receipt.preview.results[0].path, path.join(cwd, "one"));
  assert.equal(records[1].receipt.preview.results[0].change.content, "hello\n");
});
