import fs from "node:fs";
import { once } from "node:events";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { admittedHostInferencePolicy, HOST_INFERENCE_LIMITS, readHostRequestFrame, assertBoundHostRequest,
  hostCacheSession, hostRequestFrames, parseHostInferenceRunLimits } from "./host-inference-contract.js";
import { SdkInferenceBudget } from "./host-inference-budget.js";
import { createHostInference } from "./host-inference.js";
import { sha256 } from "../utils/hashes.js";
import { admittedHostResearchPolicy, createHostResearch, HostResearchBudget } from "./host-research.js";
import { inferenceFailure, inferenceFailureReply, type InferenceFailureStage } from "./inference-diagnostic.js";
import { STORAGE_UID } from "../runtime/identities.js";

/** Native bootstrap leaves only stdio, original read-only resources (3), and
 * the delegated inference journal (4). No execution/project/SDK/lease fds.
 * argv: agent directory, run id, root-selected run limits (JSON). */
async function main() {
  if (process.geteuid?.() !== STORAGE_UID || process.getegid?.() !== STORAGE_UID) throw new Error("Host inference requires issued identity");
  const status = fs.readFileSync("/proc/self/status", "utf8");
  // Node getgroups() includes the effective GID even when the kernel's
  // supplementary group list is empty. Inspect the actual kernel list.
  if (!/^Groups:[ \t]*$/mu.test(status) || !/^NoNewPrivs:\s+1$/mu.test(status)
    || ["CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"].some(name =>
      !new RegExp(`^${name}:\\s+0+$`, "mu").test(status))) {
    throw new Error("Host inference retained privilege");
  }
  const [agentDir, runId, limits] = process.argv.slice(2);
  if (!agentDir?.startsWith("/") || !/^flow_[a-f0-9]{32}$/u.test(runId ?? "")) throw new Error("Invalid inference bootstrap");
  const stat = fs.fstatSync(3);
  if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024
    || (stat.mode & 0o7777) !== 0o600) throw new Error("Inference admission changed custody");
  const source = fs.readFileSync(3);
  fs.closeSync(3);
  if (source.length !== stat.size) throw new Error("Inference admission changed size");
  const policy = { ...admittedHostInferencePolicy(source, parseHostInferenceRunLimits(limits)), runId };
  const budget = new SdkInferenceBudget("/proc/self/fd/4/.", policy, true);
  const researchPolicy = admittedHostResearchPolicy(source);
  fs.mkdirSync("/proc/self/fd/4/research", { mode: 0o700 });
  fs.fsyncSync(4);
  const research = new HostResearchBudget("/proc/self/fd/4/research", researchPolicy, true);
  fs.closeSync(4);
  const controller = new AbortController();
  let ordinal = 0;
  const cancel = () => {
    controller.abort(new Error("Inference owner interrupted"));
    try { budget.cancel(); } finally {
      try { research.cancel(); } finally { process.stdin.destroy(); }
    }
  };
  process.once("SIGTERM", cancel); process.once("SIGINT", cancel);
  try {
    // The SDK's default OAuth imports are deliberately opaque to bundlers.
    // Its static-loader registry works in Node too; keep it host-only.
    registerBunOAuthFlows();
    const infer = createHostInference(agentDir, policy);
    process.stdout.write("ready\n");
    let pending = Buffer.alloc(0);
    for await (const chunk of process.stdin) {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      if (pending.length > HOST_INFERENCE_LIMITS.bytes + 129) throw new Error("Inference framing exceeds bound");
      const end = pending.indexOf(10);
      if (end < 0) continue;
      // The owner issues one request at a time. Reject pipelining and suffixes.
      if (end !== pending.length - 1 || ++ordinal > hostRequestFrames(policy)) throw new Error("Unexpected inference frame");
      const { bytes, authority } = readHostRequestFrame(pending.subarray(0, end));
      pending = Buffer.alloc(0);
      const requestHash = sha256(bytes);
      let reply: unknown;
      let failureStage: InferenceFailureStage = "admission";
      try {
        const input = assertBoundHostRequest(JSON.parse(bytes.toString()), authority, policy);
        failureStage = "budget";
        if (authority.kind === "research") {
          const result = await research.request(`${runId}_${ordinal}`, input, async (request, signal) => {
            const payload = request.payload as { query: string; maxResults?: number };
            return createHostResearch(agentDir).search({ query: payload.query, maxResults: payload.maxResults ?? 10 }, signal);
          }, controller.signal);
          reply = { requestHash, result };
        } else {
          const message = await budget.request(`${runId}_${ordinal}`, input,
            async (input, signal) => {
              try {
                return await infer({ ...input, thinking: input.thinking as import("./executor.js").AgentThinkingLevel,
                  session: hostCacheSession(runId!, authority.lane), signal });
              }
              catch (error) { throw inferenceFailure("preparation", "failed", error, { requestOrdinal: ordinal }); }
            },
            controller.signal);
          reply = { requestHash, message };
        }
      } catch (error) {
        reply = { requestHash, ...inferenceFailureReply(error, ordinal, failureStage) };
      }
      controller.signal.throwIfAborted();
      const output = Buffer.from(JSON.stringify(reply) + "\n");
      if (output.length > policy.bytes) throw new Error("Inference reply exceeds bound");
      if (!process.stdout.write(output)) await once(process.stdout, "drain", { signal: controller.signal });
    }
    if (pending.length) throw new Error("Truncated inference frame");
    controller.signal.throwIfAborted();
  } finally {
    process.removeListener("SIGTERM", cancel); process.removeListener("SIGINT", cancel);
    try { budget.close(); } finally { research.close(); }
  }
}

// No raw provider diagnostics may enter privileged logs or worker evidence.
main().catch(() => { process.stderr.write("Host inference failed; journal retained\n"); process.exitCode = 1; });
