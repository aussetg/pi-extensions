import fs from "node:fs";
import path from "node:path";
import { runSdkAgentWorker } from "./sdk-worker.js";
import type { AgentWorkerExecutionRequest } from "./executor.js";
import type { AgentWorkerProtocol } from "./sdk-protocol.js";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { PrivateMailbox, privateEntryHandshake, privateMailboxClient } from "../runtime/private-mailbox.js";
import { WORKER_UID } from "../runtime/identities.js";
import { DIR, withHandles } from "../runtime/held.js";
import { stableHash } from "../utils/hashes.js";
import { assertAgentCheckpoint } from "../evidence/agent-checkpoint.js";

/** An SDK-only process. No semantic engine or execution database is exposed.
 * The original descriptor/binding in /semantic.json belongs to the root owner;
 * the opaque SDK request in /inputs must match it before any tool can run. */
export async function main() {
  const config = await privateEntryHandshake("Scoped SDK");
  const request: AgentWorkerExecutionRequest = JSON.parse(fs.readFileSync("/inputs/request.json", "utf8"));
  const { descriptor, binding } = config.admission;
  if (request.runId !== config.runId || request.operationId !== config.operationId
    || request.attemptId !== config.attemptId || request.executionId !== config.executionId
    || request.session.resume || request.instruction.kind !== "initial-task"
    || request.semanticCallKey !== binding.hash || request.network !== descriptor.network
    || stableHash(request.outputSchema) !== stableHash(descriptor.output)
    || stableHash(request.profile) !== stableHash(binding.authority.profile)
    || stableHash(request.route) !== stableHash(binding.authority.route)
    || stableHash(request.tools) !== stableHash(binding.authority.tools)
    || stableHash(request.safety) !== stableHash(config.safety)
    || request.resources.capsuleHash !== binding.authority.capsule.capsuleHash
    || request.workspace.root !== "/workspace" || request.workspace.cwd !== process.cwd()
    || request.workspace.mode !== (descriptor.access === "write" ? "read-write" : "read-only")
    || request.workspace.workspace.objectId !== config.objectName
    || request.workspace.authorityHash !== config.admissionHash) {
    throw new Error("Scoped SDK request differs from original owner admission");
  }
  const mounts = (request.evidence as typeof request.evidence & {
    workspaceMounts?: { source: string; destination: string }[];
  }).workspaceMounts;
  if (!Array.isArray(mounts) || stableHash(mounts.map(mount => ({
    objectName: path.basename(mount.source), destination: mount.destination,
  }))) !== stableHash(config.mounts)) throw new Error("Scoped SDK evidence differs from the owner's mounts");
  const { hash: indexHash, ...index } = JSON.parse(fs.readFileSync("/inputs/index.json", "utf8"));
  if (stableHash(index) !== indexHash || indexHash !== request.evidence.inputIndexHash
    || stableHash(index.effects ?? []) !== stableHash(request.evidence.effects ?? [])
    || index.runId !== config.runId || index.operationId !== config.operationId
    || !Array.isArray(index.inputs) || !Array.isArray(index.joinWorkspaces)
    || index.inputs.length + index.joinWorkspaces.length !== config.evidenceAssociations.length) {
    throw new Error("Scoped SDK incoming evidence index changed identity");
  }
  for (const association of config.evidenceAssociations) {
    const entries = association.kind === "agent" ? index.inputs : index.joinWorkspaces;
    const entry = entries.find((entry: { workspacePath?: string }) => entry.workspacePath === association.destination);
    if (!entry || entry.operationId !== association.operationId
      || entry.checkpointId !== association.checkpointId || entry.checkpointHash !== association.checkpointHash) {
      throw new Error("Scoped SDK filesystem label changed its held producer");
    }
    if (association.kind === "agent") {
      const file = `${path.dirname(association.destination)}/checkpoint.json`;
      const checkpoint = assertAgentCheckpoint(JSON.parse(fs.readFileSync(file, "utf8")).checkpoint);
      if (checkpoint.checkpointHash !== association.checkpointHash
        || checkpoint.attemptId !== association.attemptId || checkpoint.executionId !== association.executionId) {
        throw new Error("Scoped SDK predecessor changed its held capture");
      }
    } else if (entry.scopeId !== association.scopeId || entry.terminalKey !== association.terminalKey
      || entry.outcome !== association.outcome) {
      throw new Error("Scoped SDK terminal filesystem changed its held outcome");
    }
  }
  await withHandles("Scoped SDK mailboxes did not close", async handles => {
    const open = async (name: string) => {
      const handle = await fs.promises.open(name, DIR);
      handles.push(handle);
      return new PrivateMailbox(handle, WORKER_UID);
    };
    const call = privateMailboxClient(await open("/state/protocol"));
    const protocol: AgentWorkerProtocol = {
      request: (toolName, toolCallId, payload) => call({
        type: "tool-request", requestId: "private", toolName, toolCallId, payload,
      }) as ReturnType<AgentWorkerProtocol["request"]>,
      async emit(event) { await call({ type: "agent-event", requestId: "private", event }); },
      async close() {},
      async [Symbol.asyncDispose]() {},
    };
    // The owner relays each request to the host inference process, which
    // answers with `message`. The owner also bounds the count; this is the
    // SDK's own early refusal.
    const infer = privateMailboxClient(await open("/state/inference"), {
      field: "message",
      notify: ordinal => fs.writeSync(1, JSON.stringify({ stage: "inference", ordinal }) + "\n"),
    });
    let requests = 0;
    const result = await runSdkAgentWorker({ runDir: "/state", request }, {
      protocol,
      async inference({ model, context, thinking, signal }) {
        signal.throwIfAborted();
        if (++requests > config.safety.inferenceRequestsPerAgent) {
          throw new Error(`Scoped SDK inference bound of ${config.safety.inferenceRequestsPerAgent} requests exceeded`);
        }
        return await infer({ model, context, thinking }, signal) as AssistantMessage;
      },
    });
    fs.writeSync(1, JSON.stringify({ stage: "outcome", result }) + "\n");
  });
}
