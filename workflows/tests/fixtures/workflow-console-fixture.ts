import type {
  WorkflowCandidateProjection,
  WorkflowDefinitionReviewProjection,
  WorkflowOperationProjection,
  WorkflowRunProjection,
  WorkflowStructureProjection,
} from "../../src/projection/types.js";
import type {
  WorkflowConsoleAttention,
  WorkflowConsoleSnapshot,
} from "../../src/ui/workflow-console.js";

const OBSERVED_AT = "2026-07-28T12:02:00.000Z";
const PROJECT_ROOT = "/home/aussetg/.pi/agent/extensions";

export function workflowConsoleFixture(): WorkflowConsoleSnapshot {
  const researchRunId = "flow_30c3e035000000000000000000000001";
  const codingRunId = "flow_983fcefb000000000000000000000002";
  const packageRunId = "flow_a75101a6000000000000000000000003";
  const goalRunId = "flow_f10d0bad000000000000000000000004";

  const researchOperations = [
    operation({
      operationId: "operation_research_map",
      kind: "map",
      status: "running",
      title: "Research angles",
      createdAt: "2026-07-28T12:00:43.000Z",
      updatedAt: OBSERVED_AT,
    }),
    operation({
      operationId: "operation_research_runtime",
      parentOperationId: "operation_research_map",
      scopeId: "scope_runtime",
      scopePath: "run/000000/item:runtime",
      scopeKind: "map-item",
      laneKey: "runtime",
      depth: 1,
      cursor: 0,
      path: "run/000000/item:runtime/000000",
      kind: "agent",
      status: "completed",
      descriptor: descriptor("researchAngle", "builtin:researcher", "snapshot", "research"),
      title: "Inspect runtime",
      createdAt: "2026-07-28T12:00:44.000Z",
      updatedAt: "2026-07-28T12:01:35.000Z",
      endedAt: "2026-07-28T12:01:35.000Z",
    }),
    operation({
      operationId: "operation_research_security",
      parentOperationId: "operation_research_map",
      scopeId: "scope_security",
      scopePath: "run/000000/item:security",
      scopeKind: "map-item",
      laneKey: "security",
      depth: 1,
      cursor: 0,
      path: "run/000000/item:security/000000",
      kind: "agent",
      status: "completed",
      descriptor: descriptor("researchAngle", "builtin:researcher", "snapshot", "research"),
      title: "Inspect security",
      createdAt: "2026-07-28T12:00:44.000Z",
      updatedAt: "2026-07-28T12:01:23.000Z",
      endedAt: "2026-07-28T12:01:23.000Z",
    }),
    operation({
      operationId: "operation_research_challenge",
      parentOperationId: "operation_research_map",
      scopeId: "scope_challenge",
      scopePath: "run/000000/item:challenge",
      scopeKind: "map-item",
      laneKey: "challenge",
      depth: 1,
      cursor: 0,
      path: "run/000000/item:challenge/000000",
      kind: "agent",
      status: "running",
      descriptor: descriptor("researchAngle", "builtin:researcher", "snapshot", "research"),
      title: "Challenge assumptions",
      createdAt: "2026-07-28T12:01:29.000Z",
      updatedAt: OBSERVED_AT,
    }),
  ] satisfies WorkflowOperationProjection[];

  const researchStructure: WorkflowStructureProjection = {
    operationId: "operation_research_map",
    kind: "map",
    path: "run/000000",
    title: "Research angles",
    status: "running",
    outputOrder: ["runtime", "security", "challenge"],
    lanes: [
      lane("runtime", "scope_runtime", "success", "operation_research_runtime"),
      lane("security", "scope_security", "success", "operation_research_security"),
      lane("challenge", "scope_challenge", "active", "operation_research_challenge"),
    ],
  };

  const candidate = codingCandidate(codingRunId);
  const runs = [
    run({
      runId: researchRunId,
      shortRunId: "30c3e035",
      workflowId: "builtin:research",
      workflowName: "research",
      title: "Research workflow UX",
      description: "Research independent angles, synthesize, and challenge the result.",
      status: "running",
      capabilities: ["read-project", "mediated-network"],
      operationCounts: { running: 2, completed: 2 },
      operations: researchOperations,
      structures: [researchStructure],
      observability: {
        attempts: [{
          attemptId: "attempt_research_challenge",
          operationId: "operation_research_challenge",
          number: 1,
          effect: "agent",
          executionId: "execution_research_challenge",
          status: "running",
          usage: {},
          createdAt: "2026-07-28T12:01:29.000Z",
          updatedAt: OBSERVED_AT,
          agent: {
            phase: "tool",
            model: "openai/gpt-5.6-luna",
            lastEventType: "tool-start",
            progress: {
              message: "Checking runtime ownership",
              current: 2,
              total: 3,
              metrics: [],
              usage: {
                inputTokens: 24_000,
                outputTokens: 2_100,
                cacheReadTokens: 8_000,
                cacheWriteTokens: 0,
                providerRequests: 3,
                cost: 0.041,
                elapsedMs: 31_000,
                complete: true,
              },
              modelTurn: 3,
              currentTool: "read",
              toolCount: 14,
              retries: 0,
              workspaceChanged: false,
              workspaceChangeCount: 0,
              recentWorkspaceChanges: [],
              updatedAt: OBSERVED_AT,
            },
            recentActivity: [{
              ordinal: 14,
              type: "tool-start",
              summary: "read started",
              at: OBSERVED_AT,
            }],
            activityOmittedCount: 10,
            updatedAt: OBSERVED_AT,
          },
        }],
        attemptOmittedCount: 0,
        coordinator: {
          state: "active",
          unit: "pi-workflow-coordinator-30c3e035.service",
          pid: 1234,
          startedAt: "2026-07-28T12:00:43.000Z",
          heartbeatAt: OBSERVED_AT,
        },
      },
      createdAt: "2026-07-28T12:00:41.000Z",
      startedAt: "2026-07-28T12:00:43.000Z",
      updatedAt: OBSERVED_AT,
    }),
    run({
      runId: codingRunId,
      shortRunId: "983fcefb",
      workflowId: "builtin:coding",
      workflowName: "coding",
      title: "Add workflow fixture",
      description: "Produce, verify, approve, and apply one immutable candidate.",
      status: "waiting",
      capabilities: ["read-project", "candidate-write", "host-command", "human-input"],
      operationCounts: { completed: 4, waiting: 1 },
      operations: [
        operation({
          operationId: "operation_coding_candidate",
          kind: "candidate",
          status: "completed",
          title: "Build candidate",
          createdAt: "2026-07-28T11:55:02.000Z",
          updatedAt: "2026-07-28T11:58:10.000Z",
          endedAt: "2026-07-28T11:58:10.000Z",
        }),
        operation({
          operationId: "operation_coding_verify",
          cursor: 1,
          path: "run/000001",
          kind: "verify",
          status: "completed",
          title: "Verify candidate",
          createdAt: "2026-07-28T11:58:10.000Z",
          updatedAt: "2026-07-28T12:00:01.000Z",
          endedAt: "2026-07-28T12:00:01.000Z",
        }),
        operation({
          operationId: "operation_coding_apply",
          cursor: 2,
          path: "run/000002",
          kind: "apply",
          status: "waiting",
          title: "Approve and apply",
          createdAt: "2026-07-28T12:00:02.000Z",
          updatedAt: "2026-07-28T12:00:02.000Z",
        }),
      ],
      candidates: [candidate],
      humanInteractions: [{
        operationId: "operation_coding_apply",
        kind: "apply",
        status: "waiting",
        title: "Approve and apply",
        approvalId: "approval_coding",
      }],
      attention: [{
        code: "apply-approval",
        summary: "Approval needed · 1 file · checks passed",
        operationId: "operation_coding_apply",
      }],
      createdAt: "2026-07-28T11:55:00.000Z",
      startedAt: "2026-07-28T11:55:02.000Z",
      updatedAt: "2026-07-28T12:00:02.000Z",
    }),
    run({
      runId: packageRunId,
      shortRunId: "a75101a6",
      workflowId: "builtin:package-audit",
      workflowName: "package-audit",
      title: "Audit workflow packages",
      description: "Inventory, analyze, and propose tests for each package concurrently.",
      status: "completed",
      capabilities: ["read-project"],
      operationCounts: { completed: 13 },
      operations: [
        operation({
          operationId: "operation_package_finish",
          kind: "agent",
          status: "completed",
          title: "Synthesize portfolio",
          descriptor: descriptor("synthesizePortfolio", "builtin:synthesizer", "snapshot", "none"),
          createdAt: "2026-07-28T11:47:22.000Z",
          updatedAt: "2026-07-28T11:48:18.000Z",
          endedAt: "2026-07-28T11:48:18.000Z",
        }),
      ],
      createdAt: "2026-07-28T11:46:00.000Z",
      startedAt: "2026-07-28T11:46:01.000Z",
      updatedAt: "2026-07-28T11:48:18.000Z",
      endedAt: "2026-07-28T11:48:18.000Z",
    }),
    run({
      runId: goalRunId,
      shortRunId: "f10d0bad",
      workflowId: "builtin:goal",
      workflowName: "goal",
      title: "Repair release automation",
      description: "Pursue an open-ended objective through durable worker handoffs.",
      status: "failed",
      capabilities: ["read-project", "candidate-write", "host-command"],
      operationCounts: { completed: 2, failed: 1 },
      operations: [
        operation({
          operationId: "operation_goal_failure",
          kind: "agent",
          status: "failed",
          title: "Implement handoff",
          descriptor: descriptor("pursueGoal", "builtin:implementer", "candidate", "research"),
          failure: { name: "WorkerError", message: "Verification could not establish the requested invariant." },
          createdAt: "2026-07-28T11:40:01.000Z",
          updatedAt: "2026-07-28T11:43:12.000Z",
          endedAt: "2026-07-28T11:43:12.000Z",
        }),
      ],
      attention: [{
        code: "run-failed",
        summary: "Verification could not establish the requested invariant",
        operationId: "operation_goal_failure",
      }],
      createdAt: "2026-07-28T11:39:58.000Z",
      startedAt: "2026-07-28T11:40:00.000Z",
      updatedAt: "2026-07-28T11:43:12.000Z",
      endedAt: "2026-07-28T11:43:12.000Z",
    }),
  ] satisfies WorkflowRunProjection[];

  const attention = [
    {
      id: "attention_apply_coding",
      kind: "apply",
      title: "Review coding candidate",
      summary: "One file changed; verification and adversarial review passed.",
      createdAt: "2026-07-28T12:00:02.000Z",
      workflowId: "builtin:coding",
      runId: codingRunId,
      shortRunId: "983fcefb",
      operationTitle: "Approve and apply",
      facts: [
        { label: "delta", value: "1 file · +1 −0 · 107 B" },
        { label: "checks", value: "tests passed · typecheck passed · review passed" },
      ],
    },
    {
      id: "attention_goal_failure",
      kind: "failure",
      title: "Goal run failed",
      summary: "Verification could not establish the requested invariant.",
      createdAt: "2026-07-28T11:43:12.000Z",
      workflowId: "builtin:goal",
      runId: goalRunId,
      shortRunId: "f10d0bad",
      operationTitle: "Implement handoff",
    },
  ] satisfies WorkflowConsoleAttention[];

  return {
    projectLabel: "extensions",
    observedAt: OBSERVED_AT,
    runs,
    definitions: definitions(),
    attention,
  };
}

function definitions(): WorkflowDefinitionReviewProjection[] {
  return [
    definition({
      workflowId: "builtin:research",
      name: "research",
      title: "Research",
      description: "Research independent angles, synthesize, and challenge the result.",
      capabilities: ["read-project", "mediated-network"],
      inputSchema: {
        type: "object",
        properties: {
          question: { type: "string" },
          angles: { type: "array" },
        },
        required: ["question"],
      },
      descriptors: [
        agentReviewDescriptor("researchAngle", "builtin:researcher", "snapshot", "research"),
        agentReviewDescriptor("synthesize", "builtin:synthesizer", "snapshot", "none"),
        agentReviewDescriptor("critique", "builtin:reviewer", "snapshot", "research"),
      ],
      concurrency: 4,
    }),
    definition({
      workflowId: "builtin:coding",
      name: "coding",
      title: "Coding",
      description: "Produce, verify, approve, and apply one immutable candidate.",
      capabilities: ["read-project", "candidate-write", "host-command", "human-input"],
      inputSchema: {
        type: "object",
        properties: { objective: { type: "string" } },
        required: ["objective"],
      },
      descriptors: [
        agentReviewDescriptor("inspectArchitecture", "builtin:researcher", "snapshot", "research"),
        agentReviewDescriptor("implementCandidate", "builtin:implementer", "candidate", "research"),
      ],
      concurrency: 4,
    }),
    definition({
      workflowId: "builtin:package-audit",
      name: "package-audit",
      title: "Package audit",
      description: "Inventory, analyze, and propose tests for each package concurrently.",
      capabilities: ["read-project"],
      inputSchema: {
        type: "object",
        properties: { packages: { type: "array" } },
        required: ["packages"],
      },
      descriptors: [
        agentReviewDescriptor("inventoryPackage", "builtin:researcher", "snapshot", "none"),
        agentReviewDescriptor("analyzeRisks", "builtin:reviewer", "snapshot", "none"),
      ],
      concurrency: 4,
    }),
    definition({
      workflowId: "builtin:goal",
      name: "goal",
      title: "Goal",
      description: "Pursue an open-ended objective through durable worker handoffs.",
      capabilities: ["read-project", "candidate-write", "host-command", "human-input"],
      inputSchema: {
        type: "object",
        properties: { objective: { type: "string" } },
        required: ["objective"],
      },
      descriptors: [
        agentReviewDescriptor("pursueGoal", "builtin:implementer", "candidate", "research"),
      ],
      concurrency: 1,
    }),
    definition({
      workflowId: "builtin:execute-plan",
      name: "execute-plan",
      title: "Execute plan",
      description: "Plan and execute stable sequential points in one durable candidate.",
      capabilities: ["read-project", "candidate-write", "host-command", "human-input"],
      inputSchema: {
        type: "object",
        properties: { objective: { type: "string" } },
        required: ["objective"],
      },
      descriptors: [
        agentReviewDescriptor("createPlan", "builtin:researcher", "snapshot", "research"),
        agentReviewDescriptor("executePoint", "builtin:implementer", "candidate", "research"),
      ],
      concurrency: 1,
    }),
    definition({
      workflowId: "builtin:optimize",
      name: "optimize",
      title: "Optimize",
      description: "Optimize trusted measurements under explicit targets and guardrails.",
      capabilities: ["read-project", "candidate-write", "host-command"],
      inputSchema: {
        type: "object",
        properties: {
          objective: { type: "string" },
          writePaths: { type: "array" },
          evaluator: { enum: ["project:workflow-live"] },
        },
        required: ["objective", "writePaths", "evaluator"],
      },
      descriptors: [
        agentReviewDescriptor("proposeExperiment", "builtin:implementer", "candidate", "research"),
      ],
      concurrency: 1,
    }),
  ];
}

function run(
  input: Partial<WorkflowRunProjection> & Pick<
    WorkflowRunProjection,
    "runId" | "shortRunId" | "workflowId" | "workflowName" | "description" | "status" | "createdAt" | "updatedAt"
  >,
): WorkflowRunProjection {
  return {
    title: input.workflowName,
    revision: 1,
    launch: {
      authority: "user",
      exposure: "human",
      policyHash: "policy-hash",
      projectTrusted: true,
    },
    origin: {
      kind: "interactive",
      authority: "user",
      mode: "async",
      sessionId: "fixture-session",
      projectRoot: PROJECT_ROOT,
    },
    capabilities: [],
    safety: { concurrency: 4, maximumAgentLaunches: 64 },
    operationCounts: {},
    operations: [],
    operationOmittedCount: 0,
    structures: [],
    presentations: [],
    candidates: [],
    metricSets: [],
    measurements: [],
    experiments: [],
    resources: [],
    humanInteractions: [],
    artifacts: [],
    observability: { attempts: [], attemptOmittedCount: 0 },
    attention: [],
    latestEventSequence: 1,
    ...input,
  };
}

function operation(
  input: Partial<WorkflowOperationProjection> & Pick<
    WorkflowOperationProjection,
    "operationId" | "kind" | "status" | "createdAt" | "updatedAt"
  >,
): WorkflowOperationProjection {
  return {
    scopeId: "scope_root",
    scopePath: "run",
    scopeKind: "root",
    depth: 0,
    cursor: 0,
    ordinal: 0,
    path: "run/000000",
    sourceSite: "site-000000",
    outputArtifacts: [],
    ...input,
  };
}

function descriptor(
  binding: string,
  profile: string,
  workspace: "snapshot" | "candidate",
  network: "none" | "research",
): NonNullable<WorkflowOperationProjection["descriptor"]> {
  return {
    binding,
    kind: "agent-task",
    profile,
    workspace,
    network,
  };
}

function lane(
  key: string,
  scopeId: string,
  outcome: "active" | "success" | "failure" | "cancelled",
  operationId: string,
): WorkflowStructureProjection["lanes"][number] {
  return {
    key,
    scopeId,
    scopePath: `run/000000/item:${key}`,
    scopeKind: "map-item",
    outcome,
    operationIds: [operationId],
  };
}

function codingCandidate(runId: string): WorkflowCandidateProjection {
  const artifact = {
    digest: "artifact-digest",
    kind: "candidate",
    mediaType: "application/json" as const,
    bytes: 107,
    createdAt: "2026-07-28T11:58:10.000Z",
  };
  return {
    candidateId: `candidate_${runId.slice("flow_".length)}`,
    operationId: "operation_coding_candidate",
    state: "accepted",
    finalObjectId: `obj_${"1".repeat(32)}`,
    mutationHead: `sha256:${"2".repeat(64)}`,
    lineageHash: "lineage-hash",
    writeScopeHash: "write-scope-hash",
    changedPathCount: 1,
    changedPathPreview: ["workflow-live-fixture/results/coding.json"],
    output: { status: "ok" },
    authority: artifact,
    changes: artifact,
    verification: [{
      verificationId: "verification_coding",
      operationId: "operation_coding_verify",
      status: "passed",
      artifact: { ...artifact, kind: "verification" },
    }],
    disposition: {
      disposition: "accepted",
      operationId: "operation_coding_verify",
      verificationId: "verification_coding",
      disposedAt: "2026-07-28T12:00:01.000Z",
    },
    frozenAt: "2026-07-28T11:58:10.000Z",
  };
}

function definition(
  input: {
    workflowId: string;
    name: string;
    title: string;
    description: string;
    capabilities: WorkflowDefinitionReviewProjection["authority"]["capabilities"];
    inputSchema: WorkflowDefinitionReviewProjection["inputSchema"];
    descriptors: WorkflowDefinitionReviewProjection["authority"]["descriptors"];
    concurrency: number;
  },
): WorkflowDefinitionReviewProjection {
  return {
    workflowId: input.workflowId,
    name: input.name,
    title: input.title,
    description: input.description,
    exposure: "human",
    policyHash: "policy-hash",
    definitionHash: "definition-hash",
    sourceHash: "source-hash",
    inputSchema: input.inputSchema,
    outputSchema: { type: "object" },
    concurrency: input.concurrency,
    authority: {
      capabilities: input.capabilities,
      descriptors: input.descriptors,
      verificationProfiles: [],
      measurementProfiles: [],
      dynamicResources: [],
      candidateWrites: [],
      humanInteractionSites: [],
      applySites: [],
      suspiciousUnboundedLoops: [],
    },
  };
}

function agentReviewDescriptor(
  binding: string,
  profile: string,
  workspace: "snapshot" | "candidate",
  network: "none" | "research",
): WorkflowDefinitionReviewProjection["authority"]["descriptors"][number] {
  return {
    binding,
    kind: "agent-task",
    profile,
    workspace,
    network,
    sourceSite: `descriptor-${binding}`,
  };
}
