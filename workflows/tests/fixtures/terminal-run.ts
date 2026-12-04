import path from "node:path";
import { parseWorkflow } from "../../src/definition/workflow-frontend.js";
import { workflowDefinitionHash } from "../../src/definition/workflow-identity.js";
import { WorkflowRunDatabase, workflowHostProjectId } from "../../src/persistence/run-database.js";
import { createWorkflowInvocationSnapshot, type WorkflowInvocationSnapshot } from "../../src/persistence/workflow-invocation.js";
import { defaultWorkflowRegistryPolicy } from "../../src/registry/workflow-policy.js";
import { workflowStaticEffectResources } from "../../src/runtime/effect-adapters.js";
import { DEFAULT_WORKFLOW_SAFETY_CONFIGURATION } from "../../src/runtime/workflow-run-materializer.js";
import type { BtrfsPhysicalAuthority } from "../../src/workspaces/btrfs-native.js";
import type { WorkflowLaunchOrigin } from "../../src/persistence/workflow-launch-origin.js";
import { stableHash } from "../../src/utils/hashes.js";

const AT = "2026-09-08T00:00:00.000Z";
const HASH = stableHash("synthetic archive fixture");

/**
 * A real run database with the production schema and transition/accounting
 * methods. Launch metadata is synthetic; no workflow or coordinator runs.
 * Tests must supply physical observations separately and label their scope.
 */
export function terminalRunFixture(input: {
  runDir: string;
  projectRoot: string;
  runId: string;
  sourceObjectId: string;
  liveAuthority: BtrfsPhysicalAuthority;
  status: "queued" | "failed" | "stopped";
  bootstrapFormat?: "pi-workflow-btrfs-project";
  readAgent?: boolean;
  cwdRelative?: string;
  branchAnchor?: string;
  sessionId?: string;
  /** Defaults to an interactive user launch. */
  origin?: WorkflowLaunchOrigin;
  onSnapshot?: (snapshot: WorkflowInvocationSnapshot) => void;
}): WorkflowRunDatabase {
  const source = input.readAgent ? `
    import { agent, schema as s, workflow } from "pi/workflows";
    const inspect = agent({ profile: "builtin:implementer", access: "read", output: s.object({}) });
    export default workflow({
      description: "Root workspace admission fixture.",
      input: s.object({}), output: s.object({}),
      async run(flow, _input) {
        const result = await flow.agent(inspect, { prompt: "Inspect the admitted workspace." });
        return result.output;
      },
    });
  ` : `
    import { schema as s, workflow } from "pi/workflows";
    export default workflow({
      description: "Terminal accounting fixture.",
      input: s.object({}), output: s.object({}),
      async run(_flow, _input) { return {}; },
    });
  `;
  const name = "terminal-accounting-fixture";
  const sourcePath = path.join(input.projectRoot, `${name}.flow.ts`);
  const parsed = parseWorkflow(source, { fileName: sourcePath });
  const id = `user:${name}` as const;
  const definitionHash = workflowDefinitionHash(id, parsed);
  const snapshot = createWorkflowInvocationSnapshot({
    id, name, namespace: "user", exposure: "human",
    description: parsed.metadata.description,
    input: parsed.metadata.input, output: parsed.metadata.output,
    policy: defaultWorkflowRegistryPolicy(input.projectRoot, "user"),
    path: sourcePath, source, sourceHash: parsed.sourceHash, definitionHash, parsed,
  }, {}, { authority: input.origin?.authority ?? "user", projectTrusted: true });
  input.onSnapshot?.(snapshot);
  const database = WorkflowRunDatabase.create(path.join(input.runDir, "run.sqlite"), {
    runId: input.runId, snapshot,
    projectBinding: {
      runId: input.runId,
      projectId: workflowHostProjectId({ canonicalRoot: input.projectRoot, liveAuthority: input.liveAuthority }),
      canonicalRoot: input.projectRoot, cwdRelative: input.cwdRelative ?? ".", liveAuthority: input.liveAuthority,
      storageFilesystemUuid: input.liveAuthority.filesystemUuid,
      storageMetadataUuid: input.liveAuthority.metadataUuid,
      bootstrapFormat: input.bootstrapFormat ?? "pi-workflow-ancestor-source",
      launchActionId: `subvol_action_${"5".repeat(32)}`,
      launchObjectId: input.sourceObjectId, admittedAt: AT,
    },
    routeSnapshotHash: HASH,
    // Agent resources are synthetic here, like route/context authority.
    // No agent is launched by this physical-storage fixture.
    staticResourcesHash: input.readAgent ? HASH
      : workflowStaticEffectResources({ workflow: parsed, definitionHash }).hash,
    contextIdentityHash: HASH,
    origin: input.origin ?? {
      kind: "interactive", authority: "user", mode: "await",
      sessionId: input.sessionId ?? "terminal-accounting-fixture", projectRoot: input.projectRoot,
      branchAnchor: input.branchAnchor ?? "launch",
    },
    safety: DEFAULT_WORKFLOW_SAFETY_CONFIGURATION, createdAt: AT,
  });
  try {
    if (input.status !== "queued") database.transitionRun(database.readRun().revision, {
      status: input.status, reason: { message: "application ended before normal cleanup" }, at: AT,
    });
    database.validateIntegrity();
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
