import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseWorkflow,
} from "../src/definition/workflow-frontend.js";
import {
  createWorkflowInvocationSnapshot,
} from "../src/persistence/workflow-invocation.js";
import {
  WorkflowRunDatabase,
  type WorkflowOperationRecord,
} from "../src/persistence/run-database.js";
import {
  defaultWorkflowRegistryPolicy,
} from "../src/registry/workflow-policy.js";
import {
  workflowDefinitionHash,
  type WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import {
  WORKFLOW_ROOT_SCOPE_SEED,
  workflowFreshCallKey,
  workflowOperationIdentity,
} from "../src/runtime/causal-identity.js";
import {
  WorkflowCausalReplay,
} from "../src/runtime/causal-replay.js";
import type {
  SafetyConfiguration,
} from "../src/runtime/durable-types.js";
import type {
  JsonValue,
} from "../src/types.js";
import {
  stableHash,
} from "../src/utils/hashes.js";
import {
  workflowTestProjectBinding,
} from "./workflow-btrfs-fixture.js";

const API = path.resolve("workflow-api.d.ts");
const BASE_TIME = Date.parse("2026-07-01T12:00:00.000Z");
const SOURCE = `
import { schema as s, workflow } from "pi/workflows";
export default workflow({
  description: "Replay effects.",
  input: s.object({ value: s.string() }),
  output: s.object({ value: s.string() }),
  async run(_flow, args) { return { value: args.value }; },
});
`;
const roots: string[] = [];
const closeables = new Set<{ close(): void }>();

afterEach(() => {
  for (const closeable of closeables) closeable.close();
  closeables.clear();
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("workflow causal replay", () => {
  it("imports an exact immutable call and preserves source authority", async () => {
    const pair = createPair();
    const source = claim(
      pair.source.database,
      pair.source.rootScope,
      "agent",
      "same-input",
    );
    const sourceCall = complete(pair.source.database, source, {
      semantic: "same-semantic",
      authority: "finish-work",
      policy: "immutable",
      result: { answer: "source" },
    });
    const target = claim(
      pair.target.database,
      pair.target.rootScope,
      "agent",
      "same-input",
    );
    const replay = track(await WorkflowCausalReplay.open({
      targetRunDir: pair.target.runDir,
      target: pair.target.database,
      sourceRunDir: pair.source.runDir,
    }));
    await expect(replay.tryReplayCall({
      operationId: target.operationId,
      semanticKey: hash("same-semantic"),
      completionAuthority: "finish-work",
      replayPolicy: "immutable",
      at: time(pair.target.database),
    })).resolves.toMatchObject({
      kind: "hit",
      result: { answer: "source" },
      source: {
        operationId: source.operationId,
        callKey: sourceCall.callKey,
      },
    });
    expect(pair.target.database.readScopeCall(target.operationId))
      .toMatchObject({
        callKey: sourceCall.callKey,
        replay: {
          sourceRunId: pair.source.database.readRun().runId,
          sourceOperationId: source.operationId,
        },
      });
    pair.target.database.validateIntegrity();
  });

  it("never imports explicitly nonreplayable proposal-style effects", async () => {
    const pair = createPair();
    const source = claim(
      pair.source.database,
      pair.source.rootScope,
      "agent",
      "proposal",
    );
    complete(pair.source.database, source, {
      semantic: "proposal",
      authority: "finish-work",
      policy: "never",
      result: { status: "applied" },
    });
    const target = claim(
      pair.target.database,
      pair.target.rootScope,
      "agent",
      "proposal",
    );
    const replay = track(await WorkflowCausalReplay.open({
      targetRunDir: pair.target.runDir,
      target: pair.target.database,
      sourceRunDir: pair.source.runDir,
    }));
    await expect(replay.tryReplayCall({
      operationId: target.operationId,
      semanticKey: hash("proposal"),
      completionAuthority: "finish-work",
      replayPolicy: "never",
      at: time(pair.target.database),
    })).resolves.toMatchObject({
      kind: "miss",
      code: "non-replayable",
    });
    expect(pair.target.database.readScopeCall(target.operationId))
      .toBeUndefined();
  });

  it("fails closed if source evidence changes after replay opens", async () => {
    const pair = createPair();
    const source = claim(
      pair.source.database,
      pair.source.rootScope,
      "command",
      "changing",
    );
    complete(pair.source.database, source, {
      semantic: "changing",
      authority: "host-effect",
      policy: "immutable",
      result: { stable: true },
    });
    const target = claim(
      pair.target.database,
      pair.target.rootScope,
      "command",
      "changing",
    );
    const replay = track(await WorkflowCausalReplay.open({
      targetRunDir: pair.target.runDir,
      target: pair.target.database,
      sourceRunDir: pair.source.runDir,
    }));
    pair.source.database.transitionRun(
      pair.source.database.readRun().revision,
      { status: "paused", at: time(pair.source.database) },
    );
    await expect(replay.tryReplayCall({
      operationId: target.operationId,
      semanticKey: hash("changing"),
      completionAuthority: "host-effect",
      replayPolicy: "immutable",
      at: time(pair.target.database),
    })).rejects.toThrow(/source changed after its evidence snapshot/u);
  });
});

function createPair() {
  const parent = path.resolve("node_modules/.workflow-tests");
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(parent, "replay-"));
  roots.push(root);
  return {
    source: createRun(path.join(root, "source"), "flow_test_source"),
    target: createRun(path.join(root, "target"), "flow_test_target"),
  };
}

function createRun(runDir: string, runId: string) {
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const parsed = parseWorkflow(SOURCE, {
    fileName: "/virtual/simple.flow.ts",
    apiPath: API,
  });
  const policy = defaultWorkflowRegistryPolicy(runDir, "user");
  const ref: WorkflowDefinitionRef = {
    id: "user:simple",
    namespace: "user",
    name: "simple",
    description: parsed.metadata.description,
    input: parsed.metadata.input,
    output: parsed.metadata.output,
    exposure: "human",
    policy,
    path: path.join(runDir, "simple.flow.ts"),
    source: SOURCE,
    sourceHash: parsed.sourceHash,
    definitionHash: workflowDefinitionHash("user:simple", parsed),
    parsed,
  };
  const snapshot = createWorkflowInvocationSnapshot(
    ref,
    { value: "hello" },
    { authority: "user" },
  );
  const database = track(WorkflowRunDatabase.create(
    path.join(runDir, "run.sqlite"),
    {
      runId,
      snapshot,
      projectBinding: workflowTestProjectBinding(
        runId,
        iso(0),
      ),
      routeSnapshotHash: hash("routes"),
      staticResourcesHash: hash("resources"),
      contextIdentityHash: hash("context"),
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "await",
        sessionId: "replay-test",
        projectRoot: runDir,
      },
      safety: safety(),
      createdAt: iso(0),
    },
  ));
  database.transitionRun(1, { status: "running", at: iso(1) });
  return {
    runDir,
    database,
    rootScope: database.readRun().rootScopeId,
  };
}

function claim(
  database: WorkflowRunDatabase,
  scopeId: string,
  kind: WorkflowOperationRecord["kind"],
  semanticInput: string,
): WorkflowOperationRecord {
  return database.claimOperation({
    expectedRevision: database.readRun().revision,
    scopeId,
    cursor: 0,
    kind,
    sourceSite: `site-${semanticInput}`,
    semanticInputHash: hash(semanticInput),
    at: time(database),
  }).operation;
}

function complete(
  database: WorkflowRunDatabase,
  operation: WorkflowOperationRecord,
  input: {
    semantic: string;
    authority: "finish-work" | "host-effect";
    policy: "immutable" | "never";
    result: JsonValue;
  },
) {
  const semanticKey = hash(input.semantic);
  const callKey = workflowFreshCallKey({
    runId: database.readRun().runId,
    previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
    operation: workflowOperationIdentity(operation),
    semanticKey,
    outcome: "success",
    completionAuthority: input.authority,
    replayPolicy: input.policy,
    result: input.result,
  });
  database.completeCall({
    expectedRevision: database.readRun().revision,
    operationId: operation.operationId,
    previousCallKey: WORKFLOW_ROOT_SCOPE_SEED,
    semanticKey,
    callKey,
    outcome: "success",
    completionAuthority: input.authority,
    replayPolicy: input.policy,
    result: input.result,
    at: time(database),
  });
  return database.readScopeCall(operation.operationId)!;
}

function hash(value: string): string {
  return stableHash({ value });
}

function iso(offset: number): string {
  return new Date(BASE_TIME + offset * 1_000).toISOString();
}

function time(database: WorkflowRunDatabase): string {
  return iso(database.readRun().revision + 1);
}

function safety(): SafetyConfiguration {
  return {
    concurrency: 4,
    maximumAgentLaunches: 64,
    memoryBytes: 1024 * 1024 * 1024,
    tasks: 128,
    cpuQuotaPercent: 400,
    cpuWeight: 100,
    outputBytes: 64 * 1024 * 1024,
    commandTimeoutMs: 60_000,
  };
}

function track<T extends { close(): void }>(value: T): T {
  closeables.add(value);
  return value;
}
