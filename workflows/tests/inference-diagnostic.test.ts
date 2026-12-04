import { expect, it } from "vitest";
import { InferenceFailure, inferenceFailure, inferenceFailureReply, readInferenceDiagnostic } from "../src/agents/inference-diagnostic.js";
import { privateMailboxClient } from "../src/runtime/private-mailbox.js";
import { inferenceFailureForWorker } from "../src/agents/sdk-worker.js";
import { sha256 } from "../src/utils/hashes.js";

const secret = "Bearer PRIVATE_TOKEN https://private.invalid/?key=PRIVATE_TOKEN";
it("retains only closed codes from arbitrary exception chains", () => {
  const error = new Error(secret, { cause: Object.assign(new Error(secret), { code: "ECONNRESET" }) });
  const failure = inferenceFailure("provider-request", "network-error", error);
  expect(failure.diagnostic).toEqual({ format: "pi-workflow-inference-failure", stage: "provider-request",
    code: "network-error", systemCode: "ECONNRESET" });
  expect(failure.cause).toBeUndefined();
  expect(JSON.stringify([failure, failure.message, inferenceFailureReply(failure, 11, "budget")])).not.toContain("PRIVATE_TOKEN");
  expect(inferenceFailureReply(failure, 11, "budget").diagnostic).toMatchObject({ requestOrdinal: 11, stage: "provider-request" });
  const unknown = inferenceFailure("preparation", "failed", Object.assign(new Error(secret), { code: secret }));
  expect(unknown.diagnostic.systemCode).toBeUndefined();
  expect(unknown.message).not.toContain("PRIVATE_TOKEN");
});

it.each([
  { extra: "PRIVATE_TOKEN" }, { stage: "PRIVATE_TOKEN" }, { code: "PRIVATE_TOKEN" },
  { httpStatus: "429" }, { httpStatus: 600 }, { httpStatus: 99 }, { systemCode: "PRIVATE_TOKEN" },
  { providerCode: "PRIVATE_TOKEN" }, { requestOrdinal: 0 }, { requestOrdinal: 1_000_020 },
])("refuses forged diagnostic fields: %j", change => {
  expect(readInferenceDiagnostic({ format: "pi-workflow-inference-failure", stage: "provider-response",
    code: "http-error", ...change })).toBeUndefined();
});

it("retains a validated host failure through the mailbox and public worker summary", async () => {
  const failure = new InferenceFailure({ stage: "provider-response", code: "http-error", httpStatus: 429 });
  const reply = inferenceFailureReply(failure, 11, "budget");
  let bytes: Buffer = Buffer.alloc(0);
  const call = privateMailboxClient({
    async put(_ordinal: number, _kind: string, input: Buffer) { bytes = input; },
    async wait() { return Buffer.from(JSON.stringify({ requestHash: sha256(bytes), ...reply })); },
  } as never);
  const caught = await call({ fixture: true }).catch(error => error);
  expect(caught).toBeInstanceOf(InferenceFailure);
  const publicFailure = inferenceFailureForWorker(caught);
  expect(publicFailure.diagnostic).toMatchObject({ stage: "provider-response", httpStatus: 429, requestOrdinal: 11 });
  expect(publicFailure.message).toContain("HTTP 429");
  expect(publicFailure.message).toContain("request 11");
});

it("does not promote malformed metadata or arbitrary transport text into a public failure", async () => {
  let bytes: Buffer = Buffer.alloc(0);
  const call = privateMailboxClient({
    async put(_ordinal: number, _kind: string, input: Buffer) { bytes = input; },
    async wait() { return Buffer.from(JSON.stringify({ requestHash: sha256(bytes), error: secret,
      diagnostic: { format: "pi-workflow-inference-failure", stage: "provider-response", code: "http-error", headers: secret } })); },
  } as never);
  const caught = await call({ fixture: true }).catch(error => error);
  expect(caught).not.toBeInstanceOf(InferenceFailure);
  const publicFailure = inferenceFailureForWorker(caught);
  expect(publicFailure.diagnostic).toMatchObject({ stage: "transport", code: "failed" });
  expect(JSON.stringify([publicFailure, publicFailure.message])).not.toContain("PRIVATE_TOKEN");
});
