import fs from "node:fs";
import path from "node:path";
import { admittedInferenceRoutes, HOST_RESEARCH_REQUESTS } from "./host-inference-contract.js";
import { sdkSemanticToolDescriptors } from "./sdk-semantic-tool-descriptors.js";
import { validateMediatedPayload } from "./mediation.js";
import { KagiWebMediator } from "./kagi-mediator.js";
import type { AgentWebMediator } from "./web-mediator.js";
import type { JsonValue } from "../types.js";
import { stableHash } from "../utils/hashes.js";
import { stableJson } from "../utils/stable-json.js";
import { READ } from "../runtime/held.js";

export const HOST_RESEARCH_LIMITS = Object.freeze({ requests: HOST_RESEARCH_REQUESTS, failures: 2, timeoutMs: 15_000, bytes: 1024 * 1024 });
export interface HostResearchInput {
  kind: "web_search";
  bindingHash: string;
  payload: JsonValue;
}

/** Only original, privately held admission may supply this source. An exact
 * admitted tool descriptor includes the profile/network intersection. */
export function admittedHostResearchPolicy(source: Buffer) {
  const inference = admittedInferenceRoutes(source);
  const resources = JSON.parse(source.toString());
  const descriptor = sdkSemanticToolDescriptors().find(tool => tool.name === "web_search")!;
  const bindings: string[] = [];
  for (const binding of Object.values(resources.agents) as any[]) {
    const tools = binding.authority.tools;
    if (!Array.isArray(tools)) throw new Error("Research admission lacks tool authority");
    const web = tools.filter(tool => tool?.name === "web_search");
    if (web.length > 1 || web.some(tool => stableJson(tool) !== stableJson(descriptor))) {
      throw new Error("Research admission changed tool authority");
    }
    if (web.length) bindings.push(binding.hash);
  }
  return { format: "pi-workflow-host-research", resourcesHash: inference.resourcesHash,
    bindings: [...new Set(bindings)].sort(), ...HOST_RESEARCH_LIMITS };
}
export interface HostResearchPolicy {
  format: string;
  resourcesHash: string;
  bindings: string[];
  requests: number;
  failures: number;
  timeoutMs: number;
  bytes: number;
}

export function assertHostResearchInput(value: unknown, policy: HostResearchPolicy): HostResearchInput {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).sort().join(",") !== "bindingHash,kind,payload") throw new Error("Unadmitted research request");
  const input = value as HostResearchInput;
  if (input.kind !== "web_search" || !policy.bindings.includes(input.bindingHash)
    || Buffer.byteLength(JSON.stringify(input)) > policy.bytes) throw new Error("Unadmitted research request");
  validateMediatedPayload("web_search", input.payload);
  return structuredClone(input);
}

/** The same kagi.json used by the interactive web_search tool. Mode 0600,
 * one link, owned by the user who runs Pi; never mounted in a worker. */
export function hostResearchConfigFile(agentDir: string): string {
  return path.join(agentDir, "kagi.json");
}

/** Host-only configuration, read after privilege drop and durable reservation.
 * Neither a worker nor a search payload supplies a destination or credential.
 * Missing configuration refuses; it never falls back to worker environment. */
export function createHostResearch(agentDir: string): AgentWebMediator {
  if (process.geteuid?.() === 0) throw new Error("Host research must run unprivileged");
  return new KagiWebMediator({ ...readHostResearchConfig(agentDir), timeoutMs: HOST_RESEARCH_LIMITS.timeoutMs });
}

/** Launch preparation: refuse research agents before admission, naming the
 * file, instead of failing `web_search` inside the sandbox. */
export function assertHostResearchConfigured(agentDir: string): void {
  const file = hostResearchConfigFile(agentDir);
  try {
    new KagiWebMediator({ ...readHostResearchConfig(agentDir), timeoutMs: HOST_RESEARCH_LIMITS.timeoutMs });
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : (error as Error).message;
    throw new Error(`Research unavailable: ${reason}: ${file} (mode 0600, {"apiKey": "<Kagi API key>"})`);
  }
}

function readHostResearchConfig(agentDir: string): { apiKey: string; baseUrl?: string } {
  const file = fs.openSync(hostResearchConfigFile(agentDir), READ);
  let config: any;
  try {
    const stat = fs.fstatSync(file);
    if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.nlink !== 1
      || (stat.mode & 0o7777) !== 0o600 || stat.size > 16384) throw new Error("Unsafe host research configuration");
    try { config = JSON.parse(fs.readFileSync(file, "utf8")); }
    catch { throw new Error("Invalid host research configuration"); }
  } finally { fs.closeSync(file); }
  if (!config || typeof config !== "object" || Array.isArray(config)
    || Object.keys(config).some(key => key !== "apiKey" && key !== "baseUrl")
    || typeof config.apiKey !== "string") throw new Error("Invalid host research configuration");
  return { apiKey: config.apiKey, ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }) };
}

/** Separate durable search allowance, inside the shared 50-frame host channel.
 * Reservations precede credentials/HTTP. Reopening never retries partial work.
 * Search responses are evidence, never workspace or settlement authority. */
export class HostResearchBudget {
  private readonly fd: number;
  private readonly root: string;
  private readonly policy: HostResearchPolicy;
  private pending = false;
  private active?: AbortController;

  constructor(directory: string, policy: HostResearchPolicy, create = false) {
    this.policy = structuredClone(policy);
    this.fd = fs.openSync(directory, READ | fs.constants.O_DIRECTORY);
    this.root = `/proc/self/fd/${this.fd}`;
    try {
      const stat = fs.fstatSync(this.fd);
      if (stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== 0o700) throw new Error("Unsafe research journal");
      if (create) {
        if (fs.readdirSync(this.root).length) throw new Error("Research journal already exists");
        this.put("policy.json", this.policy);
      }
      if (stableJson(this.read("policy.json")) !== stableJson(this.policy)) throw new Error("Research policy changed");
    } catch (error) { fs.closeSync(this.fd); throw error; }
  }
  close() {
    if (this.pending) throw new Error("Research still pending");
    fs.closeSync(this.fd);
  }
  cancel() {
    try { this.put("cancelled.json", { cancelled: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { this.active?.abort(new Error("Research cancelled")); }
  }
  async request(id: string, value: unknown, search: (input: HostResearchInput, signal: AbortSignal) => Promise<JsonValue>,
    signal?: AbortSignal): Promise<JsonValue> {
    if (this.pending) throw new Error("Overlapping research request");
    this.checkCancelled(signal);
    if (!/^[a-zA-Z0-9_-]{1,96}$/u.test(id)) throw new Error("Invalid research request ID");
    const input = assertHostResearchInput(value, this.policy), hash = stableHash(input);
    const names = fs.readdirSync(this.root).filter(name => /^\d{3}$/u.test(name)).sort();
    if (names.length > this.policy.requests || names.some((n, i) => Number(n) !== i + 1)) throw new Error("Research journal changed");
    let failures = 0;
    let replay: JsonValue | undefined;
    for (const name of names) {
      const start = this.read(`${name}/request.json`);
      // Missing/partial results refuse, including after a process kill.
      const result = this.read(`${name}/result.json`);
      if (!start || typeof start.id !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(start.hash)
        || !["ok", "failed", "cancelled"].includes(result?.status)) throw new Error("Incomplete research reservation");
      failures = result.status === "ok" ? 0 : failures + 1;
      if (start.id === id) {
        if (start.hash !== hash || result.status !== "ok" || !Object.hasOwn(result, "value")) throw new Error("Research replay refused");
        replay = result.value;
      }
    }
    if (replay !== undefined) return structuredClone(replay);
    if (names.length >= this.policy.requests || failures >= this.policy.failures) throw new Error("Research budget exhausted");
    const name = String(names.length + 1).padStart(3, "0");
    fs.mkdirSync(`${this.root}/${name}`, { mode: 0o700 }); fs.fsyncSync(this.fd);
    this.put(`${name}/request.json`, { id, hash, input });
    this.pending = true;
    const controller = this.active = new AbortController();
    let cancellationError: unknown;
    const abort = () => { try { this.cancel(); } catch (error) { cancellationError = error; } };
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, this.policy.timeoutMs);
    const poll = setInterval(() => {
      if (fs.existsSync(`${this.root}/cancelled.json`)) controller.abort(new Error("Research cancelled"));
    }, 20);
    try {
      let answer: JsonValue | undefined;
      try {
        this.checkCancelled(signal);
        answer = await search(input, controller.signal);
        controller.signal.throwIfAborted(); this.checkCancelled(signal);
        if (Buffer.byteLength(JSON.stringify(answer)) > this.policy.bytes - 4096) throw new Error("Research response exceeds bound");
      } catch {
        this.put(`${name}/result.json`, { status: controller.signal.aborted ? "cancelled" : "failed" });
        throw new Error("Host research refused or failed");
      }
      if (cancellationError) throw new Error("Research cancellation publication failed");
      this.put(`${name}/result.json`, { status: "ok", value: answer });
      return structuredClone(answer!);
    } finally {
      clearTimeout(timer); clearInterval(poll); signal?.removeEventListener("abort", abort);
      this.pending = false; this.active = undefined;
    }
  }
  private checkCancelled(signal?: AbortSignal) {
    if (signal?.aborted) this.cancel();
    if (fs.existsSync(`${this.root}/cancelled.json`)) {
      this.active?.abort(new Error("Research cancelled"));
      throw new Error("Research cancelled");
    }
  }
  private read(name: string): any {
    const file = fs.openSync(`${this.root}/${name}`, READ);
    try {
      const stat = fs.fstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.()
        || (stat.mode & 0o7777) !== 0o600 || stat.size > this.policy.bytes + 4096) throw new Error("Unsafe research record");
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } finally { fs.closeSync(file); }
  }
  private put(name: string, value: unknown) {
    const file = fs.openSync(`${this.root}/${name}`, "wx", 0o600);
    try { fs.writeFileSync(file, stableJson(value) + "\n"); fs.fsyncSync(file); }
    finally { fs.closeSync(file); }
    const directory = fs.openSync(`${path.dirname(`${this.root}/${name}`)}/.`, READ | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
}
