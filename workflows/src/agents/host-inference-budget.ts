import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { assertHostInferenceInput, type HostInferenceInput, type HostInferencePolicy } from "./host-inference-contract.js";
import { inferenceFailure, InferenceFailure } from "./inference-diagnostic.js";
import { READ } from "../runtime/held.js";

export interface LiveInferenceInput {
  model: HostInferenceInput["model"];
  thinking: string;
  context: Context;
}
export const canonical = (value: unknown): string => JSON.stringify(value, (_key, v) =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
export const digest = (value: unknown) => crypto.createHash("sha256").update(canonical(value)).digest("hex");

/** One completed journal entry. Both files are written once (`wx`). */
interface JournalEntry {
  name: string;
  id: string;
  inputHash: string;
  /** `ok` with a response: an identical request replays it. */
  replayable: boolean;
}

/** Host-owned batch, shared by all worker incarnations. No credentials are
 * stored here. Sequential reservations are exclusive and durable before infer.
 * Incomplete reservations refuse restart; a completed request can replay only
 * with identical input. Neither restart nor cancellation resets the budget.
 *
 * This journal accounts for inference, never workspace authorization.
 */
export class SdkInferenceBudget {
  private readonly fd: number;
  private readonly root: string;
  private pending = false;
  private active?: AbortController;
  // Completed entries are immutable, so they are read once and summed here.
  // Each request reads only the entries appended since the last one.
  private readonly entries: JournalEntry[] = [];
  private readonly totals = { failures: 0, tokens: 0, estimatedCostUsd: 0, unknownUsage: 0 };

  constructor(directory: string, private readonly policy: HostInferencePolicy, create = false) {
    policy = structuredClone(policy);
    this.policy = policy;
    this.fd = fs.openSync(directory, READ | fs.constants.O_DIRECTORY);
    this.root = `/proc/self/fd/${this.fd}`;
    try {
      const st = fs.fstatSync(this.fd);
      if (st.uid !== process.geteuid?.() || (st.mode & 0o7777) !== 0o700) throw new Error("Unsafe inference budget directory");
      if (create) {
        if (fs.readdirSync(this.root).length) throw new Error("Inference budget already exists");
        this.put("policy.json", policy);
      }
      if (canonical(this.read("policy.json")) !== canonical(policy)) throw new Error("Inference budget policy changed");
    } catch (error) { fs.closeSync(this.fd); throw error; }
  }

  close() {
    if (this.pending) throw new Error("Inference still pending");
    fs.closeSync(this.fd);
  }

  cancel() {
    // Admission is serialized through exclusive request directories, not an
    // advisory PID lock. An already admitted HTTP request may be in flight.
    try {
      if (!fs.existsSync(path.join(this.root, "cancelled.json"))) {
        try { this.put("cancelled.json", { cancelled: true }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
    } finally { this.active?.abort(new Error("Inference batch cancelled")); }
  }

  summary() {
    const names = fs.readdirSync(this.root).filter(n => /^\d{6}$/u.test(n)).sort();
    if (names.length > this.policy.requests || names.length < this.entries.length
      || names.some((n, i) => Number(n) !== i + 1)) throw new Error("Inference budget journal changed");
    let incomplete = false;
    for (const name of names.slice(this.entries.length)) {
      const start = this.read(`${name}/request.json`) as { id: string; inputHash: string };
      if (!start || typeof start.id !== "string" || !/^[a-f0-9]{64}$/u.test(start.inputHash)) throw new Error("Inference request journal changed");
      const result = this.optional(`${name}/result.json`) as {
        status: string; response?: AssistantMessage; usageKnown: boolean;
      } | undefined;
      // A reservation without a result stays uncached and is re-read next time.
      if (!result) { incomplete = true; break; }
      if (!["ok", "failed", "cancelled"].includes(result.status)) throw new Error("Inference result journal changed");
      if (result.response) {
        this.totals.tokens += result.response.usage.totalTokens;
        this.totals.estimatedCostUsd += result.response.usage.cost.total;
      }
      if (!result.usageKnown) this.totals.unknownUsage++;
      this.totals.failures = result.status === "ok" ? 0 : this.totals.failures + 1;
      this.entries.push({ name, id: start.id, inputHash: start.inputHash,
        replayable: result.status === "ok" && result.response !== undefined });
    }
    return { requests: names.length, ...this.totals,
      unknownUsage: this.totals.unknownUsage + names.length - this.entries.length,
      incomplete, cancelled: fs.existsSync(path.join(this.root, "cancelled.json")) };
  }

  async request(id: string, input: unknown,
    infer: (input: LiveInferenceInput, signal: AbortSignal) => Promise<AssistantMessage>,
    signal?: AbortSignal,
  ): Promise<AssistantMessage> {
    const policy = this.policy;
    if (this.pending) throw inferenceFailure("budget", "overlap");
    this.checkCancelled(signal);
    const serialized = canonical(input);
    if (!/^[a-zA-Z0-9_-]{1,96}$/u.test(id) || Buffer.byteLength(serialized) > policy.bytes
      ) throw inferenceFailure("admission", "refused");
    let copied: HostInferenceInput;
    try { copied = assertHostInferenceInput(input, policy); }
    catch (error) { throw inferenceFailure("admission", "refused", error); }
    let state: ReturnType<SdkInferenceBudget["summary"]>;
    try { state = this.summary(); }
    catch (error) { throw inferenceFailure("journal", "journal-failed", error); }
    const inputHash = digest(copied);
    if (state.incomplete) throw inferenceFailure("budget", "incomplete-reservation");
    const replay = this.entries.find(entry => entry.id === id);
    if (replay) {
      if (replay.inputHash !== inputHash) throw inferenceFailure("budget", "replay-refused");
      if (!replay.replayable) throw inferenceFailure("budget", "replay-refused");
      const result = this.read(`${replay.name}/result.json`) as { response: AssistantMessage };
      return result.response;
    }
    if (state.failures >= policy.consecutiveFailures) throw inferenceFailure("budget", "consecutive-failures");
    if (state.requests >= policy.requests) throw inferenceFailure("budget", "request-limit");
    if (state.estimatedCostUsd >= policy.estimatedCostStopUsd) throw inferenceFailure("budget", "cost-limit");
    const name = String(state.requests + 1).padStart(6, "0");
    // An empty/partial directory is also consumed. A competing supervisor
    // cannot reserve the same ordinal or pass an outstanding reservation.
    try {
      fs.mkdirSync(path.join(this.root, name), { mode: 0o700 });
      fs.fsyncSync(this.fd);
      this.put(`${name}/request.json`, { id, inputHash, input: copied });
    } catch (error) { throw inferenceFailure("journal", "journal-failed", error); }
    this.pending = true;
    const controller = this.active = new AbortController();
    let cancellationError: unknown;
    const abort = () => {
      try { this.cancel(); } catch (error) { cancellationError = error; }
      finally { controller.abort(signal?.reason); }
    };
    signal?.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; abort(); }, policy.timeoutMs);
    const poll = setInterval(() => {
      if (fs.existsSync(path.join(this.root, "cancelled.json"))) controller.abort(new Error("Inference batch cancelled"));
    }, 20);
    let response: AssistantMessage | undefined;
    try {
      let operationError: unknown;
      try {
        this.checkCancelled(signal);
        response = cleanResponse(await infer(copied, controller.signal), copied.model, policy.bytes);
        controller.signal.throwIfAborted();
        this.checkCancelled(signal);
        if (response.stopReason === "error" || response.stopReason === "aborted") throw new Error("Provider terminal failure");
      } catch (error) { operationError = error; }
      const cancelled = controller.signal.aborted || fs.existsSync(path.join(this.root, "cancelled.json"));
      const failed = cancelled || operationError !== undefined || cancellationError !== undefined;
      // Retain late usage but never deliver cancelled results. Missing usage
      // remains unknown, not zero billed tokens/cost.
      const requestOrdinal = operationError instanceof InferenceFailure ? operationError.diagnostic.requestOrdinal : undefined;
      const ordinal = requestOrdinal === undefined ? {} : { requestOrdinal };
      const failure = !failed ? undefined : cancelled
        ? inferenceFailure("budget", timedOut ? "timeout" : "cancelled", undefined, ordinal)
        : inferenceFailure("provider-response", "failed", operationError, ordinal);
      try {
        this.put(`${name}/result.json`, {
          status: cancelled ? "cancelled" : failed ? "failed" : "ok", ...(response ? { response } : {}),
          usageKnown: response !== undefined && response.stopReason !== "error" && response.stopReason !== "aborted",
          ...(failure ? { diagnostic: failure.diagnostic } : {}),
        });
      } catch (publication) {
        throw inferenceFailure("journal", "journal-failed", publication, ordinal);
      }
      if (cancellationError) throw inferenceFailure("journal", "journal-failed", cancellationError, ordinal);
      if (failure) throw failure;
      return structuredClone(response!);
    } finally {
      clearTimeout(timer); clearInterval(poll);
      signal?.removeEventListener("abort", abort);
      this.pending = false; this.active = undefined;
    }
  }

  private checkCancelled(signal?: AbortSignal) {
    if (signal?.aborted) this.cancel();
    if (fs.existsSync(path.join(this.root, "cancelled.json"))) throw inferenceFailure("budget", "cancelled");
  }
  private optional(name: string): unknown {
    try { return this.read(name); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  }
  private read(name: string): unknown {
    const file = fs.openSync(path.join(this.root, name), READ);
    try {
      const stat = fs.fstatSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.geteuid?.()
        || (stat.mode & 0o7777) !== 0o600 || stat.size > this.policy.bytes + 4096) throw new Error("Unsafe inference journal file");
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } finally { fs.closeSync(file); }
  }
  private put(name: string, value: unknown) {
    const file = fs.openSync(path.join(this.root, name), "wx", 0o600);
    try { fs.writeFileSync(file, canonical(value) + "\n"); fs.fsyncSync(file); }
    finally { fs.closeSync(file); }
    // Literal "/." follows the held descriptor, not a caller-supplied symlink.
    const parent = fs.openSync(`${path.dirname(path.join(this.root, name))}/.`, READ | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  }
}

function cleanResponse(value: AssistantMessage, model: HostInferenceInput["model"], maximumBytes: number): AssistantMessage {
  if (!value || value.role !== "assistant" || value.provider !== model.provider
    || value.model !== model.id || value.api !== model.api
    || !["stop", "toolUse", "length", "error", "aborted"].includes(value.stopReason)
    || !Array.isArray(value.content) || !Number.isFinite(value.timestamp)
    || Buffer.byteLength(JSON.stringify(value)) > maximumBytes) throw inferenceFailure("provider-response", "invalid-response");
  const u = value.usage;
  if (!u?.cost || [u.input, u.output, u.cacheRead, u.cacheWrite, u.totalTokens,
    u.cost.input, u.cost.output, u.cost.cacheRead, u.cost.cacheWrite, u.cost.total]
    .some(n => typeof n !== "number" || !Number.isFinite(n) || n < 0)) throw inferenceFailure("provider-response", "invalid-usage");
  // Provider errors may contain headers or credentials. No transport exception
  // or errorMessage crosses to the worker or is recorded in this journal.
  return JSON.parse(JSON.stringify({
    role: value.role, provider: value.provider, model: value.model, api: value.api,
    content: value.stopReason === "error" || value.stopReason === "aborted" ? [] : value.content,
    usage: value.usage, stopReason: value.stopReason, timestamp: value.timestamp,
  })) as AssistantMessage;
}
