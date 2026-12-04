import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkflowArtifactStore } from "../src/artifacts/store.js";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import {
  workflowDefinitionHash,
} from "../src/definition/workflow-identity.js";
import {
  typecheckWorkflowSource,
} from "../src/definition/workflow-typecheck.js";
import {
  createWorkflowInvocationSnapshot,
} from "../src/persistence/workflow-invocation.js";
import {
  WorkflowRunDatabase,
  workflowHostProjectId,
} from "../src/persistence/run-database.js";
import {
  readWorkflowRunProjection,
} from "../src/projection/run-projection.js";
import type {
  WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import {
  defaultWorkflowRegistryPolicy,
} from "../src/registry/workflow-policy.js";
import {
  WorkflowControlAuthorityRegistry,
} from "../src/runtime/control-authority.js";
import {
  workflowStaticEffectResources,
} from "../src/runtime/effect-adapters.js";
import {
  WorkflowExecutableRuntime,
  type WorkflowExecutableRuntimeOptions,
} from "../src/runtime/executable-runtime.js";
import { WorkflowSemanticEngine } from "../src/runtime/semantic-engine.js";
import { WorkflowAgentFinalizationSuspension } from "../src/runtime/agent-finalization-wait.js";
import {
  WorkflowLaunchAuthority,
} from "../src/runtime/launch-authority.js";
import {
  DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
} from "../src/runtime/workflow-run-materializer.js";

const AT = "2026-09-03T12:00:00.000Z";
const LATER = "2026-09-03T12:00:01.000Z";
const HASH = `sha256:${"a".repeat(64)}`;
const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const SOURCE = `
  import { schema as s, workflow } from "pi/workflows";

  const Output = s.object({
    total: s.integer(),
  });

  export default workflow({
    description: "Exercise titled generic structures.",
    input: s.object({}),
    output: Output,
    concurrency: 2,
    async run(flow, _input) {
      const first = await flow.map([1], async value => value, {
        key: value => \`item-\${value}\`,
        title: "Packages",
      });
      const second = await flow.map([1], async value => value, {
        key: value => \`item-\${value}\`,
        title: "Packages again",
      });
      const checks = await flow.parallel({
        ready: async () => true,
      }, {
        title: "Checks",
      });
      return {
        total: first.length + second.length + (checks.ready ? 1 : 0),
      };
    },
  });
`;

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map(directory =>
    fs.promises.rm(directory, { recursive: true, force: true })));
});

describe("workflow structural titles", () => {
  it("schedules lanes serially at concurrency 1 without changing authored order or nested joins", async () => {
    const fixture = await runtimeFixture(SOURCE, "serial-lanes");
    const visits: string[] = [];
    let active = 0;
    const engine = new WorkflowSemanticEngine(fixture.database, []);
    try {
      expect(await engine.run(async flow => {
        const result = await flow.parallel({
          zulu: async () => await flow.map(["b", "a"], async value => {
            expect(active++).toBe(0);
            visits.push(String(value));
            await new Promise(resolve => setTimeout(resolve, 5));
            active--;
            return value;
          }, { sourceSite: "map-1", key: value => String(value), concurrency: 1 }),
          alpha: async () => { expect(active).toBe(0); visits.push("alpha"); return true; },
        }, { sourceSite: "parallel-1", concurrency: 1 });
        return { result };
      })).toMatchObject({ status: "completed", result: { result: { zulu: ["b", "a"], alpha: true } } });
      expect(visits).toEqual(["b", "a", "alpha"]);
      fixture.database.validateIntegrity();
    } finally { fixture.close(); }
  });

  it("keeps worklist items active across private finalization suspension", async () => {
    const source = `
      import { agent, schema as s, workflow } from "pi/workflows";
      const inspect = agent({ profile: "builtin:auditor", access: "read", output: s.object({ total: s.integer() }) });
      export default workflow({
        description: "Worklist suspension.", input: s.object({}), output: s.object({ total: s.integer() }),
        async run(flow, _args) {
          return await flow.unroll([{ key: "first", label: "First" }, { key: "next", label: "Next" }], async () =>
            (await flow.item("first", async () => await flow.agent(inspect, { prompt: "Inspect." }))).output);
        }
      });
    `;
    const fixture = await runtimeFixture(source, "private-worklist", {
      agent: { async execute(request) { throw new WorkflowAgentFinalizationSuspension(request.operation.operationId); } },
    });
    try {
      // Deliberately no fabricated SDK completion. The engine must reject that
      // missing record, but wrappers must not misrecord suspension as failure.
      await expect(fixture.runtime.run()).rejects.toThrow("Agent suspension lacks durable completion");
      expect(fixture.database.listWorklists()).toMatchObject([{ status: "active", activeOrdinal: 0 }]);
      const worklist = fixture.database.listWorklists()[0]!;
      expect(fixture.database.listWorklistItems(worklist.worklistId).map(item => item.status))
        .toEqual(["active", "pending"]);
    } finally { fixture.close(); }
  });

  it.each(["collect", "fail-fast"] as const)("preserves serial lane %s failure policy", async errors => {
    const fixture = await runtimeFixture(SOURCE, `serial-${errors}`);
    const engine = new WorkflowSemanticEngine(fixture.database, []);
    let secondRan = false;
    try {
      const outcome = await engine.run(async flow => {
        const result = await flow.parallel({
          first: async () => { throw new Error("Branch failed"); },
          second: async () => { secondRan = true; return 2; },
        }, { sourceSite: "parallel-1", concurrency: 1, errors });
        if (errors === "collect") expect(result).toMatchObject({
          first: { ok: false }, second: { ok: true, value: 2 },
        });
        return { done: true };
      });
      expect(outcome.status).toBe(errors === "collect" ? "completed" : "failed");
      expect(secondRan).toBe(errors === "collect");
      const operation = fixture.database.listOperations()[0]!;
      expect(fixture.database.readStructuralJoin(operation.operationId)?.lanes.map(lane => lane.outcome))
        .toEqual(["failure", errors === "collect" ? "success" : "cancelled"]);
      fixture.database.validateIntegrity();
    } finally { fixture.close(); }
  });

  it("commits an empty map without scheduling its callback", async () => {
    const fixture = await runtimeFixture(SOURCE, "empty-map");
    const engine = new WorkflowSemanticEngine(fixture.database, []);
    try {
      expect(await engine.run(async flow => ({
        values: await flow.map([], async () => { throw new Error("Unreachable"); },
          { sourceSite: "map-1", key: () => "empty" }),
      }))).toMatchObject({ status: "completed", result: { values: [] } });
      fixture.database.validateIntegrity();
    } finally { fixture.close(); }
  });

  it("exposes titles on the public map and parallel API", () => {
    expect(() => typecheckWorkflowSource(SOURCE, {
      fileName: path.resolve("structural-title.flow.ts"),
    })).not.toThrow();

    const invalid = SOURCE.replace(
      'title: "Packages",',
      "title: 42,",
    );
    expect(() => typecheckWorkflowSource(invalid, {
      fileName: path.resolve("invalid-structural-title.flow.ts"),
    })).toThrow(/not assignable to type 'string'/u);
  });

  it("persists titles without changing structural identity or replay matching", async () => {
    const fixture = await runtimeFixture(SOURCE, "structural-title");
    try {
      const outcome = await fixture.runtime.run();
      expect(outcome).toMatchObject({
        status: "completed",
        result: { total: 3 },
      });

      const structures = fixture.database.listOperations({ limit: 16 })
        .filter(operation =>
          operation.kind === "map"
          || operation.kind === "parallel");
      expect(structures.map(operation => ({
        kind: operation.kind,
        title: operation.title,
      }))).toEqual([
        { kind: "map", title: "Packages" },
        { kind: "map", title: "Packages again" },
        { kind: "parallel", title: "Checks" },
      ]);

      const [first, second] = structures;
      expect(first?.semanticInputHash).toBe(second?.semanticInputHash);
      expect(first?.semanticKey).toBe(second?.semanticKey);

      const projection = readWorkflowRunProjection(
        fixture.database,
        fixture.snapshot,
        { shortRunId: fixture.runId.slice(5, 13) },
      );
      expect(projection.structures.map(structure => structure.title))
        .toEqual(["Packages", "Packages again", "Checks"]);

      const replayed = fixture.database.claimOperation({
        expectedRevision: fixture.database.readRun().revision,
        scopeId: first!.scopeId,
        cursor: first!.cursor,
        kind: first!.kind,
        sourceSite: first!.sourceSite,
        title: "Changed replay label",
        semanticInputHash: first!.semanticInputHash,
        at: LATER,
      });
      expect(replayed.claimed).toBe(false);
      expect(replayed.operation.title).toBe("Packages");
      expect(replayed.operation.semanticInputHash)
        .toBe(first!.semanticInputHash);
    } finally {
      fixture.close();
    }
  });

  it("rejects a malformed erased title at the executable boundary", async () => {
    const malformed = SOURCE.replace(
      'title: "Packages",',
      "title: 42 as unknown as string,",
    );
    expect(() => typecheckWorkflowSource(malformed, {
      fileName: path.resolve("malformed-structural-title.flow.ts"),
    })).not.toThrow();

    const fixture = await runtimeFixture(
      malformed,
      "malformed-structural-title",
    );
    try {
      expect(await fixture.runtime.run()).toMatchObject({
        status: "failed",
        failure: {
          summary: expect.stringContaining(
            "Workflow structured title must be text",
          ),
        },
      });
      expect(fixture.database.listOperations({ limit: 16 })).toEqual([]);
    } finally {
      fixture.close();
    }
  });
});

interface RuntimeFixture {
  runId: string;
  snapshot: ReturnType<typeof createWorkflowInvocationSnapshot>;
  database: WorkflowRunDatabase;
  runtime: WorkflowExecutableRuntime;
  close(): void;
}

async function runtimeFixture(
  source: string,
  name: string,
  options: Pick<WorkflowExecutableRuntimeOptions, "agent"> = {},
): Promise<RuntimeFixture> {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-structural-title-"),
  ));
  temporaryDirectories.push(root);
  const projectRoot = path.join(root, "project");
  const runDirectory = path.join(root, "run");
  await fs.promises.mkdir(projectRoot);
  await fs.promises.mkdir(runDirectory);

  const sourcePath = path.join(root, `${name}.flow.ts`);
  const parsed = parseWorkflow(source, { fileName: sourcePath });
  const workflowId = `user:${name}` as const;
  const definitionHash = workflowDefinitionHash(workflowId, parsed);
  const definition: WorkflowDefinitionRef = {
    id: workflowId,
    namespace: "user",
    name,
    description: parsed.metadata.description,
    input: parsed.metadata.input,
    output: parsed.metadata.output,
    ...(parsed.metadata.concurrency !== undefined
      ? { concurrency: parsed.metadata.concurrency }
      : {}),
    exposure: "human",
    policy: defaultWorkflowRegistryPolicy(root, "user"),
    path: sourcePath,
    source,
    sourceHash: parsed.sourceHash,
    definitionHash,
    parsed,
  };
  const snapshot = createWorkflowInvocationSnapshot(
    definition,
    {},
    { authority: "user", projectTrusted: true },
  );
  const resources = workflowStaticEffectResources({
    workflow: parsed,
    definitionHash,
    agents: Object.fromEntries(parsed.descriptors.filter(d => d.kind === "agent-task").map(d => [
      d.identity.sourceSite, { selector: d.profile, authority: { capsuleHash: HASH, profileHash: HASH, routeHash: HASH } },
    ])),
  });
  const runId = `flow_${crypto.randomBytes(16).toString("hex")}`;
  const liveAuthority = {
    format: "pi-workflow-btrfs-physical-authority" as const,
    filesystemUuid: "11111111-1111-1111-1111-111111111111",
    metadataUuid: "22222222-2222-2222-2222-222222222222",
    subvolumeUuid: "33333333-3333-3333-3333-333333333333",
    parentUuid: ZERO_UUID,
    receivedUuid: ZERO_UUID,
    readOnly: false,
  };
  const launchObjectId = `obj_${"4".repeat(32)}`;
  const database = WorkflowRunDatabase.create(
    path.join(runDirectory, "run.sqlite"),
    {
      runId,
      snapshot,
      projectBinding: {
        runId,
        projectId: workflowHostProjectId({
          canonicalRoot: projectRoot,
          liveAuthority,
        }),
        canonicalRoot: projectRoot,
        cwdRelative: "workflows",
        liveAuthority,
        storageFilesystemUuid: liveAuthority.filesystemUuid,
        storageMetadataUuid: liveAuthority.metadataUuid,
        bootstrapFormat: "pi-workflow-ancestor-source",
        launchActionId: `subvol_action_${"5".repeat(32)}`,
        launchObjectId,
        admittedAt: AT,
      },
      routeSnapshotHash: HASH,
      staticResourcesHash: resources.hash,
      contextIdentityHash: HASH,
      origin: {
        kind: "interactive",
        authority: "user",
        mode: "await",
        sessionId: "structural-title-test",
        projectRoot,
      },
      safety: DEFAULT_WORKFLOW_SAFETY_CONFIGURATION,
      createdAt: AT,
    },
  );
  const authority = new WorkflowControlAuthorityRegistry(
    `structural-title:${runId}`,
  );
  const artifacts = new WorkflowArtifactStore(runDirectory, database, {
    now: () => new Date(AT),
  });
  const launchAuthority = new WorkflowLaunchAuthority(
    database,
    authority,
    {
      objectId: launchObjectId,
      authorityHash: HASH,
    },
  );
  return {
    runId,
    snapshot,
    database,
    runtime: new WorkflowExecutableRuntime({
      ...options,
      workflow: parsed,
      invocation: snapshot,
      database,
      authority,
      artifacts,
      launchAuthority,
      resources,
      now: () => new Date(AT),
      segmentTimeoutMs: 5_000,
    }),
    close() {
      database.close();
    },
  };
}
