import path from "node:path";
import {
  workflowRunRoot,
  workflowScheduleRoot,
} from "../persistence/paths.js";
import { WorkflowRunCatalog } from "../persistence/run-catalog.js";
import { WorkflowCoordinatorService } from "../runtime/coordinator-service.js";
import {
  assertWorkflowScheduleId,
} from "./contracts.js";
import {
  WorkflowScheduleRunner,
  type WorkflowScheduleAuthorityValidator,
  type WorkflowScheduleTimerActivation,
  type WorkflowScheduleTimerDelivery,
  type WorkflowScheduleTimerRunResult,
} from "./runner.js";
import {
  WorkflowScheduleStore,
} from "./store.js";
import type { WorkflowScheduleId } from "./types.js";
import {
  createStandaloneWorkflowScheduleAuthority,
} from "./standalone-authority.js";
import {
  assertCanonicalWorkflowScheduleDirectory,
} from "./entry-paths.js";
import {
  assertCurrentWorkflowScheduleWorkerProcessIdentity,
} from "./worker-identity.js";

export interface WorkflowScheduleTimerRuntime {
  runTimer(
    scheduleId: WorkflowScheduleId,
    activation: WorkflowScheduleTimerDelivery,
    authority: WorkflowScheduleAuthorityValidator,
  ): Promise<WorkflowScheduleTimerRunResult>;
}

export interface WorkflowScheduleWorkerDependencies {
  environment?: NodeJS.ProcessEnv;
  runner?: WorkflowScheduleTimerRuntime;
  authority?: WorkflowScheduleAuthorityValidator;
  processIdentityCheck?: (
    scheduleId: WorkflowScheduleId,
  ) => Promise<Readonly<WorkflowScheduleTimerActivation>>;
}

interface WorkflowScheduleWorkerConfiguration {
  scheduleId: WorkflowScheduleId;
  scheduleRoot: string;
  agentDir: string;
}

/**
 * Standalone timer-owned entrypoint. It admits one durable occurrence and
 * exits; the ordinary coordinator owns the resulting workflow run.
 */
export async function workflowScheduleWorkerMain(
  args: readonly string[],
  dependencies: WorkflowScheduleWorkerDependencies = {},
): Promise<number> {
  const environment = dependencies.environment ?? process.env;
  const configuration = parseConfiguration(args, environment);
  const identity = await (
    dependencies.processIdentityCheck
      ?? assertCurrentWorkflowScheduleWorkerProcessIdentity
  )(configuration.scheduleId);
  await assertWorkerDirectories(configuration);
  if (!identity.nominalAt) throw new Error("Workflow timer delivery requires a realtime elapse");
  // Capture authority before any schedule/admission lock wait. A replacement
  // cannot lend its generation to this already-delivered activation.
  const stored = await new WorkflowScheduleStore({ root: configuration.scheduleRoot })
    .inspect(configuration.scheduleId);

  const runner = dependencies.runner ?? new WorkflowScheduleRunner({
    store: new WorkflowScheduleStore({
      root: configuration.scheduleRoot,
    }),
    catalog: new WorkflowRunCatalog(
      workflowRunRoot(configuration.agentDir),
    ),
    coordinator: new WorkflowCoordinatorService(),
  });
  const authority = dependencies.authority
    ?? createStandaloneWorkflowScheduleAuthority(configuration.agentDir);
  await runner.runTimer(
    configuration.scheduleId,
    { ...identity, nominalAt: identity.nominalAt, definitionHash: stored.definition.definitionHash },
    authority,
  );
  return 0;
}

function parseConfiguration(
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): WorkflowScheduleWorkerConfiguration {
  if (args.length !== 4
    || args[0] !== "--schedule-id"
    || args[2] !== "--schedule-root"
    || !args[1]
    || !args[3]) {
    throw new Error(
      "Usage: schedule-worker-entry.js --schedule-id SCHEDULE_ID --schedule-root ABSOLUTE_SCHEDULE_ROOT",
    );
  }
  assertWorkflowScheduleId(args[1]);
  const agentDirInput = environment.PI_CODING_AGENT_DIR;
  if (!agentDirInput || !path.isAbsolute(agentDirInput)) {
    throw new Error(
      "Workflow schedule worker requires an absolute PI_CODING_AGENT_DIR",
    );
  }
  if (!path.isAbsolute(args[3])) {
    throw new Error(
      "Workflow schedule worker requires an absolute schedule root",
    );
  }
  const agentDir = path.resolve(agentDirInput);
  const scheduleRoot = path.resolve(args[3]);
  if (scheduleRoot !== workflowScheduleRoot(agentDir)) {
    throw new Error(
      "Workflow schedule worker root differs from its agent directory",
    );
  }
  return Object.freeze({
    scheduleId: args[1],
    scheduleRoot,
    agentDir,
  });
}

async function assertWorkerDirectories(
  configuration: WorkflowScheduleWorkerConfiguration,
): Promise<void> {
  await Promise.all([
    assertCanonicalWorkflowScheduleDirectory(
      configuration.agentDir,
      "Workflow schedule worker agent directory",
    ),
    assertCanonicalWorkflowScheduleDirectory(
      configuration.scheduleRoot,
      "Workflow schedule worker schedule root",
    ),
  ]);
}
