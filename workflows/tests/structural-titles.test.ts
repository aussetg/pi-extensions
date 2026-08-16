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
} from "../src/runtime/executable-runtime.js";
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
