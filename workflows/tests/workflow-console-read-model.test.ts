import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseWorkflow } from "../src/definition/workflow-frontend.js";
import {
  createWorkflowInvocationSnapshot,
  writeWorkflowInvocationSnapshot,
} from "../src/persistence/workflow-invocation.js";
import {
  WorkflowRunCatalog,
} from "../src/persistence/run-catalog.js";
import {
  WorkflowRunDatabase,
} from "../src/persistence/run-database.js";
import { workflowTestProjectBinding } from "./workflow-btrfs-fixture.js";
import type {
  WorkflowLaunchOrigin,
} from "../src/persistence/workflow-launch-origin.js";
import {
  workflowDefinitionHash,
  type InvalidWorkflowDefinitionRef,
  type WorkflowDefinitionRef,
} from "../src/registry/structured-workflows.js";
import {
  defaultWorkflowRegistryPolicy,
} from "../src/registry/workflow-policy.js";
import {
  WorkflowConsoleReadModel,
  WORKFLOW_CONSOLE_READ_LIMITS,
  type WorkflowConsoleDefinitionSource,
} from "../src/ui/workflow-console-read-model.js";
import {
  WorkflowConsoleComponent,
  type WorkflowConsoleAction,
  type WorkflowConsoleTheme,
} from "../src/ui/workflow-console.js";
import { stableHash } from "../src/utils/hashes.js";
import { visibleWidth } from "../src/utils/truncate.js";
import {
  WorkflowProposalDatabase,
} from "../src/persistence/run-database.js";
import {
  workflowProposalDatabasePath,
} from "../src/persistence/paths.js";
import {
  workflowManagedHostProjectId,
} from "../src/workspaces/btrfs-project-storage.js";
import {
  createProposalTransitionReservation,
} from "../src/proposals/handoff-contract.js";
import {
  readWorkflowProposalUi,
  workflowProposalAttention,
} from "../src/ui/workflow-proposal-read-model.js";

const roots: string[] = [];
const API = path.resolve("workflow-api.d.ts");
const OBSERVED_AT = "2026-08-02T12:00:00.000Z";
const SAFETY = {
  concurrency: 2,
  maximumAgentLaunches: 16,
  memoryBytes: 1024 * 1024 * 1024,
  tasks: 64,
  cpuQuotaPercent: 200,
  cpuWeight: 100,
  outputBytes: 8 * 1024 * 1024,
  commandTimeoutMs: 60_000,
} as const;
const CONSOLE_THEME: WorkflowConsoleTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: text => text,
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root =>
    fs.promises.rm(root, { recursive: true, force: true })));
});

describe("workflow console read model", () => {
  it("projects durable proposal lifecycle state from the separate authority", async () => {
    const root = await fs.promises.mkdtemp(path.join(
      os.tmpdir(),
      "workflow-proposal-ui-",
    ));
    roots.push(root);
    const project = path.join(root, "project");
    const agentDir = path.join(root, "agent");
    await fs.promises.mkdir(project, { recursive: true });
    const projectId = workflowManagedHostProjectId(project);
    const databasePath = workflowProposalDatabasePath(projectId, agentDir);
    await fs.promises.mkdir(path.dirname(databasePath), {
      recursive: true,
      mode: 0o700,
    });
    const database = WorkflowProposalDatabase.create(databasePath, {
      createdAt: OBSERVED_AT,
    });
    const source = {
      role: "Q" as const,
      objectId: `obj_${"1".repeat(32)}`,
      receiptHash: `sha256:${"1".repeat(64)}`,
      authorityHash: `sha256:${"2".repeat(64)}`,
      acceptedLineageHash: `sha256:${"3".repeat(64)}`,
      readOnly: true as const,
    };
    database.registerManagedProject({
      projectId,
      initialSource: source,
      registeredAt: OBSERVED_AT,
    });
    const transitionId = `transition_${"4".repeat(32)}`;
    database.reserveProposalTransition(createProposalTransitionReservation({
      transitionId,
      projectId,
      source,
      producerTaskId: `task:flow_${"5".repeat(32)}`,
      producerSessionId: "session:ui",
      reservedAt: OBSERVED_AT,
    }));
    database.close();

    const projection = readWorkflowProposalUi(project, agentDir);
    expect(projection).toHaveLength(1);
    expect(projection[0]).toMatchObject({
      projectId,
      transitionId,
      state: "proposal-capture",
      title: "Capturing producer proposal",
    });
    expect(workflowProposalAttention(
      projection[0]!,
      "builtin:coding",
    )).toMatchObject({
      kind: "blocked",
      workflowId: "builtin:coding",
    });
  });

  it("reads one bounded current-project snapshot and derives exact attention", async () => {
    const fixture = await fixtureRoot();
    const definition = workflowDefinition(fixture.root, "fixture");
    const registry = definitionSource([definition]);
    await createRun({
      catalogRoot: fixture.catalogRoot,
      projectRoot: fixture.project,
      definition,
      runId: `flow_${"1".repeat(32)}`,
      createdAt: "2026-08-02T11:55:00.000Z",
      state: "ask",
    });
    await createRun({
      catalogRoot: fixture.catalogRoot,
      projectRoot: fixture.project,
      definition,
      runId: `flow_${"2".repeat(32)}`,
      createdAt: "2026-08-02T11:50:00.000Z",
      state: "failed",
    });
    await createRun({
      catalogRoot: fixture.catalogRoot,
      projectRoot: fixture.otherProject,
      definition,
      runId: `flow_${"3".repeat(32)}`,
      createdAt: "2026-08-02T11:59:00.000Z",
      state: "queued",
    });

    const snapshot = await new WorkflowConsoleReadModel({
      registry,
      catalog: new WorkflowRunCatalog(fixture.catalogRoot),
      now: () => new Date(OBSERVED_AT),
    }).read({
      projectRoot: fixture.project,
      projectTrusted: false,
    });

    expect(snapshot.projectLabel).toBe("project");
    expect(snapshot.observedAt).toBe(OBSERVED_AT);
    expect(snapshot.runs.map(run => run.runId)).toEqual([
      `flow_${"1".repeat(32)}`,
      `flow_${"2".repeat(32)}`,
    ]);
    expect(snapshot.definitions.map(value => value.workflowId))
      .toEqual(["user:fixture"]);
    expect(snapshot.attention).toHaveLength(2);
    expect(snapshot.attention[0]).toMatchObject({
      id: "interaction_console_ask",
      interactionId: "interaction_console_ask",
      kind: "ask",
      title: "Choose the next step",
      summary: "Continue with the verified candidate?",
      runId: `flow_${"1".repeat(32)}`,
    });
    expect(snapshot.attention[1]).toMatchObject({
      id: `run-failure:flow_${"2".repeat(32)}`,
      kind: "failure",
      summary: "Fixture verification failed",
    });
    expect(snapshot.coverage).toMatchObject({
      catalog: { available: 3, scanned: 3, omitted: 0, unavailable: 0 },
      runs: { matched: 2, included: 2, omitted: 0, unreadable: 0 },
      definitions: { available: 1, included: 1, omitted: 0 },
      attention: { available: 2, included: 2, omitted: 0 },
    });
    expect(snapshot.coverage.snapshotBytes).toBeLessThanOrEqual(
      WORKFLOW_CONSOLE_READ_LIMITS.snapshotBytes,
    );
    expect(snapshot.issues).toEqual([]);

    const onAction = vi.fn<(action: WorkflowConsoleAction) => void>();
    const component = new WorkflowConsoleComponent({
      snapshot,
      theme: CONSOLE_THEME,
      viewportRows: 20,
      onAction,
    });
    for (const width of [120, 80, 48, 24]) {
      const lines = component.render(width);
      expect(lines).toHaveLength(20);
      expect(lines.every(line => visibleWidth(line) <= width)).toBe(true);
      expect(lines.join("\n")).toContain("WORKFLOWS");
    }
    component.handleInput("a");
    expect(onAction).toHaveBeenCalledWith({
      kind: "review",
      attentionId: "interaction_console_ask",
      runId: `flow_${"1".repeat(32)}`,
    });
  });

  it("reports omissions and unreadable evidence without losing a readable run", async () => {
    const fixture = await fixtureRoot();
    const first = workflowDefinition(fixture.root, "first");
    const second = workflowDefinition(fixture.root, "second");
    const invalid: InvalidWorkflowDefinitionRef = {
      kind: "definition",
      namespace: "user",
      path: path.join(fixture.root, "broken.flow.ts"),
      name: "broken",
      error: "Fixture definition is invalid",
    };
    await createRun({
      catalogRoot: fixture.catalogRoot,
      projectRoot: fixture.project,
      definition: first,
      runId: `flow_${"4".repeat(32)}`,
      createdAt: "2026-08-02T11:55:00.000Z",
      state: "queued",
      writeInvocation: false,
    });
    await createRun({
      catalogRoot: fixture.catalogRoot,
      projectRoot: fixture.project,
      definition: first,
      runId: `flow_${"5".repeat(32)}`,
      createdAt: "2026-08-02T11:50:00.000Z",
      state: "queued",
    });
    await createRun({
      catalogRoot: fixture.catalogRoot,
      projectRoot: fixture.project,
      definition: first,
      runId: `flow_${"6".repeat(32)}`,
      createdAt: "2026-08-02T11:45:00.000Z",
      state: "queued",
    });

    const snapshot = await new WorkflowConsoleReadModel({
      registry: definitionSource([first, second], [invalid]),
      catalog: new WorkflowRunCatalog(fixture.catalogRoot),
      now: () => new Date(OBSERVED_AT),
      limits: {
        runs: 1,
        definitions: 1,
        runReads: 1,
      },
    }).read({
      projectRoot: fixture.project,
      projectTrusted: false,
    });

    expect(snapshot.runs.map(run => run.runId))
      .toEqual([`flow_${"5".repeat(32)}`]);
    expect(snapshot.definitions).toHaveLength(1);
    expect(snapshot.coverage.runs).toMatchObject({
      matched: 3,
      included: 1,
      omitted: 2,
      unreadable: 1,
    });
    expect(snapshot.coverage.definitions).toMatchObject({
      available: 2,
      included: 1,
      omitted: 1,
      invalid: 1,
    });
    expect(snapshot.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: "run",
        reference: `flow_${"4".repeat(32)}`,
      }),
      {
        source: "definition",
        reference: "user:broken",
        summary: "Fixture definition is invalid",
      },
    ]));
  });

  it("scopes scheduled runs through their canonical project manifest", async () => {
    const fixture = await fixtureRoot();
    const definition = workflowDefinition(fixture.root, "scheduled");
    await createRun({
      catalogRoot: fixture.catalogRoot,
      projectRoot: fixture.project,
      definition,
      runId: `flow_${"7".repeat(32)}`,
      createdAt: "2026-08-02T11:55:00.000Z",
      state: "queued",
      scheduled: true,
    });
    await createRun({
      catalogRoot: fixture.catalogRoot,
      projectRoot: fixture.otherProject,
      definition,
      runId: `flow_${"8".repeat(32)}`,
      createdAt: "2026-08-02T11:56:00.000Z",
      state: "queued",
      scheduled: true,
    });

    const snapshot = await new WorkflowConsoleReadModel({
      registry: definitionSource([definition]),
      catalog: new WorkflowRunCatalog(fixture.catalogRoot),
      now: () => new Date(OBSERVED_AT),
    }).read({
      projectRoot: fixture.project,
      projectTrusted: false,
    });

    expect(snapshot.runs.map(run => run.runId))
      .toEqual([`flow_${"7".repeat(32)}`]);
    expect(snapshot.runs[0]?.origin.kind).toBe("schedule");
    expect(snapshot.coverage.runs.matched).toBe(1);
  });
});

async function fixtureRoot() {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "workflow-console-read-model-"),
  );
  roots.push(root);
  const catalogRoot = path.join(root, "runs");
  const project = path.join(root, "project");
  const otherProject = path.join(root, "other-project");
  await Promise.all([
    fs.promises.mkdir(catalogRoot),
    fs.promises.mkdir(project),
    fs.promises.mkdir(otherProject),
  ]);
  return { root, catalogRoot, project, otherProject };
}

function definitionSource(
  definitions: WorkflowDefinitionRef[],
  invalid: InvalidWorkflowDefinitionRef[] = [],
): WorkflowConsoleDefinitionSource {
  return {
    list: () => [...definitions],
    listInvalid: () => [...invalid],
  };
}

function workflowDefinition(
  root: string,
  name: string,
): WorkflowDefinitionRef {
  const source = `
import { schema as s, workflow } from "pi/workflows";
export default workflow({
  title: ${JSON.stringify(name.replace(/^./u, value => value.toUpperCase()))},
  description: "Console read-model fixture.",
  input: s.object({ value: s.string() }),
  output: s.object({ value: s.string() }),
  async run(_flow, input) { return input; },
});
`;
  const installedPath = path.join(root, `${name}.flow.ts`);
  const parsed = parseWorkflow(source, {
    fileName: installedPath,
    apiPath: API,
  });
  const policy = defaultWorkflowRegistryPolicy(root, "user");
  const id = `user:${name}` as const;
  return {
    id,
    namespace: "user",
    name,
    title: parsed.metadata.title,
    description: parsed.metadata.description,
    input: parsed.metadata.input,
    output: parsed.metadata.output,
    exposure: "human",
    policy,
    path: installedPath,
    source,
    sourceHash: parsed.sourceHash,
    definitionHash: workflowDefinitionHash(id, parsed),
    parsed,
  };
}

async function createRun(options: {
  catalogRoot: string;
  projectRoot: string;
  definition: WorkflowDefinitionRef;
  runId: string;
  createdAt: string;
  state: "queued" | "ask" | "failed";
  writeInvocation?: boolean;
  scheduled?: boolean;
}): Promise<void> {
  const authority = options.scheduled ? "schedule" : "user";
  const snapshot = createWorkflowInvocationSnapshot(
    options.definition,
    { value: "fixture" },
    { authority },
  );
  const runDirectory = path.join(options.catalogRoot, options.runId);
  if (options.writeInvocation === false) {
    await fs.promises.mkdir(runDirectory);
  } else {
    await writeWorkflowInvocationSnapshot(runDirectory, snapshot);
  }
  if (options.scheduled) {
  }
  const origin: WorkflowLaunchOrigin = options.scheduled
    ? {
        kind: "schedule",
        authority: "schedule",
        scheduleId: `schedule_${options.runId.slice(5)}`,
        scheduleDefinitionHash: stableHash(
          `schedule:${options.runId}`,
        ),
        occurrenceId: `occurrence_${options.runId.slice(5)}`,
        triggeredAt: options.createdAt,
      }
    : {
        kind: "interactive",
        authority: "user",
        mode: "async",
        sessionId: "console-read-model-test",
        projectRoot: await fs.promises.realpath(options.projectRoot),
      };
  const database = WorkflowRunDatabase.create(
    path.join(runDirectory, "run.sqlite"),
    {
      runId: options.runId,
      snapshot,
      projectBinding: workflowTestProjectBinding(
        options.runId,
        options.createdAt,
        await fs.promises.realpath(options.projectRoot),
      ),
      routeSnapshotHash: stableHash(`routes:${options.runId}`),
      staticResourcesHash: stableHash(`resources:${options.runId}`),
      contextIdentityHash: stableHash(`context:${options.runId}`),
      origin,
      safety: SAFETY,
      createdAt: options.createdAt,
    },
  );
  try {
    if (options.state === "queued") return;
    database.transitionRun(database.readRun().revision, {
      status: "running",
      at: plusSeconds(options.createdAt, 1),
    });
    if (options.state === "failed") {
      database.transitionRun(database.readRun().revision, {
        status: "failed",
        reason: {
          category: "verification",
          code: "fixture-failed",
          summary: "Fixture verification failed",
          retryable: false,
        },
        at: plusSeconds(options.createdAt, 2),
      });
      return;
    }
    const operation = database.claimOperation({
      expectedRevision: database.readRun().revision,
      scopeId: database.readRun().rootScopeId,
      cursor: 0,
      kind: "ask",
      sourceSite: "site-console-ask",
      title: "Choose the next step",
      semanticInputHash: stableHash("console-ask"),
      at: plusSeconds(options.createdAt, 2),
    }).operation;
    const request = {
      kind: "ask",
      operationId: operation.operationId,
      title: "Choose the next step",
      prompt: "Continue with the verified candidate?",
      responseSchema: {
        type: "object",
        properties: { continue: { type: "boolean" } },
        required: ["continue"],
      },
    };
    database.requestHumanInteraction({
      expectedRevision: database.readRun().revision,
      interactionId: "interaction_console_ask",
      operationId: operation.operationId,
      kind: "ask",
      challengeHash: stableHash(request),
      request,
      at: plusSeconds(options.createdAt, 3),
    });
  } finally {
    database.close();
  }
}

function plusSeconds(value: string, seconds: number): string {
  return new Date(Date.parse(value) + seconds * 1_000).toISOString();
}
