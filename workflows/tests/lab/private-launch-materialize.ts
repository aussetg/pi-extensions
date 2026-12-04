import fs from "node:fs";
import path from "node:path";
import { WorkflowRegistry } from "../../src/registry/structured-workflows.js";
import { WorkflowRunCatalog } from "../../src/persistence/run-catalog.js";
import { prepareWorkflowLaunchTemplate } from "../../src/runtime/workflow-launch-template.js";
import { materializeWorkflowRun, DEFAULT_WORKFLOW_SAFETY_CONFIGURATION } from "../../src/runtime/workflow-run-materializer.js";
import { sdkAgentWorkerDescriptor } from "../../src/agents/sdk-descriptor.js";
import { sandboxedCommandExecutorDescriptor } from "../../src/commands/executor-descriptor.js";
import { sdkLabCodexAccess, sdkLabModel } from "./sdk-model.js";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { snapshotAgentResourceModel } from "../../src/agents/resource-capsule-contract.js";

if (process.geteuid?.() !== 1000) throw new Error("Materialization requires ordinary identity");
const [home, runId, port, variant] = process.argv.slice(2);
if (!home || !runId || !/^\d+$/u.test(port ?? "")) throw new Error("Missing fixture roots");
if (variant !== undefined && !["goal", "execute-plan", "research", "package-audit", "oauth-codex", "optimization", "commands", "multi-role", "sequential", "resources", "writer", "writer-worklist", "structure", "structure-collect", "structure-fail-fast", "scoped", "scoped-collect", "scoped-caught-fail-fast"].includes(variant)) throw new Error("Unknown materialization fixture");
const codex = variant === "oauth-codex";
const scopedFixture = variant?.startsWith("scoped");
const writerFixture = variant === "goal" || variant === "execute-plan" || variant === "optimization" || variant === "writer" || variant === "writer-worklist" || scopedFixture;
const agentDir = path.join(home, "agent"), project = path.join(home, "project"), cwd = path.join(project, "src/nested");
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.HOME = home;
// The extension is opt-in on the host. Test sessions explicitly admit it;
// native worker SDKs still use detached resource loaders, without extensions.
await fs.promises.mkdir(agentDir, { recursive: true, mode: 0o700 });
await fs.promises.writeFile(path.join(agentDir, "settings.json"),
  JSON.stringify({ extensions: [path.join(process.env.PI_SEMANTIC_RUNTIME!, "index.ts")] }), { mode: 0o600 });
process.env.TMPDIR = path.join(home, "tmp");
await fs.promises.mkdir(process.env.TMPDIR, { recursive: true, mode: 0o700 });
await fs.promises.mkdir(path.join(agentDir, "workflow"), { recursive: true, mode: 0o700 });
await fs.promises.mkdir(cwd, { recursive: true, mode: 0o700 });
if (variant === "writer" && process.argv[6] === "proposal-topology") {
  await fs.promises.mkdir(path.join(cwd, "mode-directory"), { mode: 0o700 });
  await fs.promises.writeFile(path.join(cwd, "mode-directory/keep"), "unselected", { mode: 0o600 });
  await fs.promises.mkdir(path.join(cwd, "old-directory"), { mode: 0o700 });
  await fs.promises.writeFile(path.join(cwd, "old-directory/leaf"), "moved", { mode: 0o600 });
  await fs.promises.writeFile(path.join(cwd, "becomes-directory"), "old", { mode: 0o600 });
}
await fs.promises.mkdir(path.join(project, ".pi"), { recursive: true, mode: 0o700 });
if (variant === "optimization") {
  await fs.promises.mkdir(path.join(project, ".pi/measurements"), { mode: 0o700 });
  await fs.promises.writeFile(path.join(project, ".pi/measurements/probe.json"), JSON.stringify({
    name: "probe", description: "Measure the exact candidate in isolation",
    argv: ["/usr/bin/node", "src/nested/benchmark.mjs"], timeoutMs: 5000,
    evaluator: { entry: "src/nested/benchmark.mjs", files: ["src/nested/benchmark.mjs", "src/nested/benchmark-helper.mjs"] },
    cpuAffinity: { physicalCores: 1 },
    outputs: { cost: { extract: { kind: "json-path", path: "$.cost" } } },
  }), { mode: 0o600 });
  await fs.promises.writeFile(path.join(cwd, "cost.json"), '{"cost":10}', { mode: 0o600 });
  await fs.promises.writeFile(path.join(cwd, "benchmark.mjs"), `
import fs from 'node:fs';
import { metric } from './benchmark-helper.mjs';
const cpus = /^Cpus_allowed_list:\\s*(\\S+)/m.exec(fs.readFileSync('/proc/self/status','utf8'))[1];
if (!/^\\d+$/.test(cpus)) throw new Error('affinity was not applied');
if (fs.existsSync(process.env.TMPDIR+'/sample')) throw new Error('sample reused scratch');
fs.writeFileSync(process.env.TMPDIR+'/sample','local');
try { fs.writeFileSync('forbidden','write'); throw new Error('mutable candidate'); }
catch(e) { if(e.code!=='EROFS') throw e; }
setTimeout(() => console.log(metric()), 250);`, { mode: 0o600 });
  await fs.promises.writeFile(path.join(cwd, "benchmark-helper.mjs"),
    "import fs from 'node:fs'; export const metric=()=>fs.readFileSync('cost.json','utf8');", { mode: 0o600 });
}
if (variant === "commands") {
  await fs.promises.mkdir(path.join(agentDir, "commands"), { mode: 0o700 });
  await fs.promises.writeFile(path.join(agentDir, "commands/probe.json"), JSON.stringify({
    name: "probe", description: "Exercise the isolated command namespace",
    argv: ["/usr/bin/node", "-e", `const f=require('fs'); const s=f.readFileSync('/proc/self/status','utf8');
      if (!s.includes('CapEff:\\t0000000000000000') || f.existsSync('/execution/${runId}/run.sqlite')) throw Error('isolation');
      f.writeFileSync('temporary.txt','discard me');
      process.stdout.write(JSON.stringify({cwd:process.cwd(),temporary:f.readFileSync('temporary.txt','utf8')}));`],
    effects: ["temporary"], timeoutMs: 5000, outputLimitBytes: 4096,
  }), { mode: 0o600 });
  for (const [name, script, timeoutMs, outputLimitBytes] of [
    ["fail", "console.log('failed');process.exitCode=7", 5000, 4096],
    ["slow", "setInterval(()=>{},1000)", 100, 4096],
    ["loud", "process.stdout.write('x'.repeat(65536))", 5000, 1024],
  ] as const) {
    await fs.promises.writeFile(path.join(agentDir, `commands/${name}.json`), JSON.stringify({
      name, description: "Command outcome probe", argv: ["/usr/bin/node", "-e", script],
      effects: ["read-only"], timeoutMs, outputLimitBytes,
    }), { mode: 0o600 });
  }
}
if (writerFixture) {
  // Discover before admission. Each command must receive a fresh writable
  // derivative, while its mutations never enter immutable F.
  await fs.promises.writeFile(path.join(project, "package.json"), JSON.stringify({
    scripts: { test: "node verification-check.mjs tests", typecheck: "node verification-check.mjs diagnostics" },
  }), { mode: 0o600 });
  await fs.promises.writeFile(path.join(project, "verification-check.mjs"), `
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
const status = fs.readFileSync('/proc/self/status','utf8');
for (const cap of ['CapInh','CapPrm','CapEff','CapBnd','CapAmb']) {
  if (!new RegExp('^'+cap+':\\\\s+0+$','m').test(status)) throw Error('capability leak');
}
if (process.getuid()!==2000 || process.env.OPENAI_API_KEY
  || fs.existsSync('/execution/${runId}/run.sqlite')
  || fs.existsSync('/inputs/incoming/proposal/workspace')) throw Error('verification exposure');
if (fs.existsSync('verification-junk')) throw Error('reused derivative');
if (fs.statSync('/state').dev!==fs.statSync('/evidence').dev
  || fs.statSync('/state').dev!==fs.statSync('/execution').dev
  || fs.statSync('/state').dev===fs.statSync('/workspace').dev) throw Error('scratch containment');
fs.writeFileSync('verification-junk',process.argv[2]);
const child=spawn('/usr/bin/node',['-e',"const f=require('fs');setInterval(()=>f.writeFileSync('verification-heartbeat',String(Date.now())),10)"],
  {detached:true,stdio:'ignore'});
child.unref();
await new Promise(resolve=>setTimeout(resolve,150));
if (!fs.existsSync('verification-heartbeat')) throw Error('detached child did not run');
if (process.argv[2]==='diagnostics') {
  ${process.argv[6] === "verification-failure" ? "process.exitCode=7;" :
    "const checked=spawnSync('/usr/bin/node',['--check','src/nested/index.js'],{stdio:'inherit'});if(checked.error||checked.signal)console.error(checked.error,checked.signal);process.exitCode=checked.status??1;"}
}
console.log('verification-check',process.argv[2]);
`, { mode: 0o600 });
}
await fs.promises.writeFile(path.join(agentDir, "workflow/private-audit.flow.ts"), `
import { agent, command, schema as s, workflow } from "pi/workflows";
${variant === "commands" ? `const files = command({ profile: "builtin:tracked-files", effect: "read-only", output: "text" });
const probe = command({ profile: "user:probe", effect: "temporary", output: "json" });` : ""}
${variant === "commands" ? `const fail = command({ profile: "user:fail", effect: "read-only", output: "summary", allowFailure: true });
const slow = command({ profile: "user:slow", effect: "read-only", output: "summary", allowFailure: true });
const loud = command({ profile: "user:loud", effect: "read-only", output: "summary", allowFailure: true });` : ""}
const inspect = agent({ profile: "builtin:auditor", access: "read",
  output: s.object({ summary: s.string() }) });
${variant && !codex ? `const synthesize = agent({ profile: "builtin:synthesizer", access: "read",
  output: s.object({ summary: s.string() }) });` : ""}
${variant === "resources" ? `const research = agent({ profile: "builtin:researcher", access: "read", network: "research",
  output: s.object({ summary: s.string() }) });` : ""}
${writerFixture ? `const implement = agent({ profile: "builtin:implementer", access: "write",
  output: s.object({ summary: s.string() }) });` : ""}
export default workflow({
 description: "Read the nested project through private run-ID launch.",
 input: s.object({}), output: s.object({ summary: s.string() }),
 async run(flow, _input) {
  ${scopedFixture ? `const seed = await flow.agent(implement, { prompt: "SCOPE seed" });
  ${variant === "scoped-caught-fail-fast" ? "let caught = false; try {" : ""}
  const lanes = await flow.parallel({
    left: async () => await flow.map(["nested"], async key => {
      const answer = await flow.agent(implement, { prompt: "SCOPE left " + key + " " + seed.output.summary });
      ${variant !== "scoped" ? 'throw new Error("Failure after useful branch work");' : "return answer;"}
    },
      { key: key => key, concurrency: 2 }),
    right: async () => await flow.agent(implement, { prompt: "SCOPE right " + seed.output.summary }),
  }, { concurrency: 2, errors: "${variant === "scoped-collect" ? "collect" : "fail-fast"}" });
  ${variant === "scoped-caught-fail-fast" ? '} catch { caught = true; } if (!caught) throw new Error("Failure was not propagated");'
    : variant === "scoped-collect" ? 'if (lanes.left.ok || !lanes.right.ok) throw new Error("Collect outcomes changed");'
    : 'if (!lanes.left[0]) throw new Error("Missing nested branch");'}
  const receiver = await flow.agent(implement, { prompt: "SCOPE receiver " + seed.output.summary });
  return { summary: "Written: " + receiver.output.summary };` : ""}
  ${variant === "writer-worklist" ? `let summary = "";
  for (let pass = 0; pass < 2; pass++) {
    const points = pass === 0 ? ["first", "review", "deferred"] : ["last"];
    await flow.unroll(points.map(key => ({ key, label: key })), async () => {
      for (const key of points) {
        if (key === "deferred") break;
        const result = await flow.item(key, async () => {
          if (key === "review") return await flow.agent(inspect, { prompt: "Review the private edits: " + summary });
          return await flow.agent(implement, { prompt: "Edit the private project: " + summary });
        });
        summary = result.output.summary;
      }
    }, { title: "Pass " + pass });
  }
  return { summary: "Written: " + summary };` : ""}
  ${variant === "writer" ? `const first = await flow.agent(implement, { prompt: "Read index.js, then write and edit the private project." });
  const review = await flow.agent(inspect, { prompt: "Check the previous writer's changes read-only: " + first.output.summary });
  const last = await flow.agent(implement, { prompt: "Preserve the first changes and make the second edit: " + review.output.summary });
  return { summary: "Written: " + last.output.summary };` : ""}
  const answer = await flow.agent(inspect, { prompt: "Read index.js and finish with its exported identifier and integer." });
  ${variant === "commands" ? `const lanes = await flow.map(["a", "b"], async key => {
    const filesBefore = await flow.command(files, { args: { path: "." } });
    const scratch = await flow.command(probe);
    const filesAfter = await flow.command(files, { args: { path: "." } });
    if (!filesBefore.output.includes("index.js") || filesAfter.output.includes("temporary.txt")
      || JSON.stringify(scratch.output) !== JSON.stringify({cwd: "/workspace/src/nested", temporary: "discard me"})) throw new Error("Command state changed");
    return key;
  }, { key: key => key, concurrency: 2 });
  if (lanes.length !== 2) throw new Error("Missing commands");
  const failed = await flow.command(fail), timed = await flow.command(slow), limited = await flow.command(loud);
  if (failed.ok || failed.exitCode !== 7 || timed.ok || limited.ok) throw new Error("Command limits were not enforced");
  return { summary: "Audited: " + answer.output.summary };` : ""}
  ${variant === "structure-collect" ? `const lanes = await flow.parallel({
    failed: async () => { throw new Error("Test lane failure"); },
    healthy: async () => await flow.agent(inspect, { prompt: "Read ancestor evidence: " + answer.output.summary }),
  }, { errors: "collect", concurrency: 2 });
  if (!lanes.healthy.ok || lanes.failed.ok) throw new Error("Collect policy changed");
  const final = await flow.agent(synthesize, { prompt: "Read joined successful evidence: " + lanes.healthy.value.output.summary });
  return { summary: "Audited: " + final.output.summary };` : ""}
  ${variant === "structure-fail-fast" ? `const lanes = await flow.parallel({
    failed: async () => { throw new Error("Test lane failure"); },
    unstarted: async () => await flow.agent(inspect, { prompt: "Read ancestor evidence unless this lane is cancelled." }),
  }, { errors: "fail-fast", concurrency: 2 });
  return lanes.unstarted.output;` : ""}
  ${variant === "structure" ? `const lanes = await flow.parallel({
    zulu: async () => await flow.map(["second"], async key =>
      await flow.agent(inspect, { prompt: key + ": read only ancestor evidence: " + answer.output.summary }),
      { key: key => key, concurrency: 2 }),
    alpha: async () => await flow.map(["first"], async key =>
      await flow.agent(inspect, { prompt: key + ": read only ancestor evidence: " + answer.output.summary }),
      { key: key => key, concurrency: 2 }),
  }, { concurrency: 2 });
  const empty = await flow.map([], async key => key, { key: key => "empty" });
  const zulu = lanes.zulu[0], alpha = lanes.alpha[0];
  if (empty.length !== 0 || !zulu || !alpha) throw new Error("Structured output changed");
  const final = await flow.agent(synthesize, { prompt: "Read every joined result: " + zulu.output.summary + alpha.output.summary });
  return { summary: "Audited: " + final.output.summary };` : ""}
  ${variant === "resources" ? `const finding = await flow.agent(research, { prompt: "Search primary evidence for: " + answer.output.summary });
  const final = await flow.agent(synthesize, { prompt: "Synthesize the mounted prior evidence for: " + finding.output.summary });
  return { summary: "Audited: " + final.output.summary };` : ""}
  ${variant === "multi-role" ? `await flow.agent(synthesize, { prompt: "Read the mounted prior evidence for: " + answer.output.summary });` : ""}
  ${variant === "sequential" ? `let last = answer;
  for (let pass = 0; pass < 2; pass++) {
    last = await flow.agent(synthesize, { prompt: "Read the mounted prior evidence for: " + last.output.summary });
  }
  return { summary: "Audited: " + last.output.summary };`
    : `return { summary: "Audited: " + answer.output.summary };`}
 }
});`, { mode: 0o600 });
const registry = new WorkflowRegistry();
await registry.refresh(project, { includeProject: false, builtinDir: ["optimization", "package-audit", "goal", "execute-plan", "research"].includes(variant!)
  ? path.join(process.env.PI_SEMANTIC_RUNTIME!, "src/builtins") : path.join(home, "no-builtins") });
if (registry.listInvalid().length) throw new Error(JSON.stringify(registry.listInvalid()));
// Local HTTP provider exercises production authentication/serialization.
// No real credentials, provider endpoint or paid inference is used.
const model = { ...sdkLabModel, provider: codex ? "openai-codex" : "openai",
  api: codex ? "openai-codex-responses" : "openai-completions",
  baseUrl: `http://127.0.0.1:${port}${codex ? "" : "/v1"}` };
const models = variant === "resources" || ["goal", "execute-plan", "research"].includes(variant!) ? [model,
  { ...model, id: `${model.id}-research`, name: "Research route", reasoning: true },
  { ...model, id: `${model.id}-synthesis`, name: "Synthesis route" },
] : [model];
await fs.promises.writeFile(path.join(agentDir, "models.json"), JSON.stringify({ providers: {
  [model.provider]: { baseUrl: model.baseUrl, api: model.api, models },
} }), { mode: 0o600 });
if (variant === "resources" || ["goal", "execute-plan", "research"].includes(variant!)) {
  await fs.promises.writeFile(path.join(agentDir, "workflow/routes.json"), JSON.stringify({ routes: {
    "builtin:researcher": { model: `openai/${model.id}-research`, thinking: "high" },
    "builtin:synthesizer": { model: `openai/${model.id}-synthesis`, thinking: "off" },
  } }), { mode: 0o600 });
}
// Launch preparation requires it for any agent granted web_search (optimize too).
await fs.promises.writeFile(path.join(agentDir, "kagi.json"), JSON.stringify({
  apiKey: "private-search-fixture", baseUrl: `http://127.0.0.1:${port}/api/v1`,
}), { mode: 0o600 });
await fs.promises.writeFile(path.join(agentDir, "auth.json"),
  JSON.stringify(codex ? { "openai-codex": { type: "oauth", access: sdkLabCodexAccess,
    refresh: "synthetic-unused-refresh", expires: Date.now() + 3600_000 } }
    : { openai: { type: "api_key", key: "private-launch-fixture" } }), { mode: 0o600 });
const runtime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"),
  modelsPath: path.join(agentDir, "models.json"), allowModelNetwork: false });
const snapshot = snapshotAgentResourceModel(runtime.getModel(model.provider, model.id));
const modelId = `${snapshot.provider}/${snapshot.id}`;
const snapshots = models.map(model => snapshotAgentResourceModel(runtime.getModel(model.provider, model.id)));
const template = await prepareWorkflowLaunchTemplate({
  definition: registry.resolve(["goal", "execute-plan", "research"].includes(variant!) ? `builtin:${variant}`
    : variant === "optimization" ? "builtin:optimize" : variant === "package-audit" ? "builtin:package-audit" : "user:private-audit"),
  input: variant === "optimization" ? {
    objective: "Test exact best-state rollback", evaluator: "project:probe", maxIterations: 2,
    writePaths: ["src/nested/cost.json", "src/nested/best.txt", "src/nested/rejected.txt"],
    metrics: { primary: { output: "cost", direction: "minimize" } },
    sampling: { warmups: 1, samples: 2 },
  } : variant === "package-audit" ? { packages: [{ id: "alpha", path: "src/nested" }, { id: "beta", path: "src/nested" }] }
    : ["goal", "execute-plan"].includes(variant!) ? { objective: "Read index.js and make one bounded edit." }
    : variant === "research" ? { question: "What does index.js show?", angles: [
      { id: "primary", title: "Primary evidence" }, { id: "local", title: "Local evidence" },
    ] } : {},
  authority: "user", projectTrusted: true,
  cwd, agentDir, thinking: "off", availableModels: snapshots.map(model => `${model.provider}/${model.id}`),
  availableModelSnapshots: Object.fromEntries(snapshots.map(model => [`${model.provider}/${model.id}`, model])), defaultModel: modelId,
  agentExecutor: sdkAgentWorkerDescriptor(), commandExecutor: sandboxedCommandExecutorDescriptor(),
  measurementEnvironment: { id: "linux-host" },
});
await materializeWorkflowRun({
  catalog: new WorkflowRunCatalog(path.join(agentDir, "workflow/runs")), template, cwd, runId,
  origin: { kind: "interactive", authority: "user", mode: "await", sessionId: runId },
  // Scripted localhost inference: lab-sized limits, declared here rather than
  // in production constants.
  safety: { ...DEFAULT_WORKFLOW_SAFETY_CONFIGURATION, runWallClockMs: 600_000, agentWallClockMs: 600_000,
    inferenceRequestsPerAgent: 50, inferenceCostStopCents: 5, inferenceTimeoutMs: 120_000 },
});
