import path from "node:path";
import type { WorkflowProjectBindingRecord } from "./run-database-types.js";
import { WorkflowRunDatabaseReader } from "./run-database.js";
import { readBoundedTextFile } from "./safe-paths.js";
import { canonicalIgnoredPaths } from "../workspaces/project-ignore.js";
import { parseProjectIgnorePolicy, type ProjectIgnorePolicy } from "../workspaces/project-ignore-policy.js";

/** `context/project.json` of a project-reading run. Its binding names the
 * ancestor subvolume (storage authority); this file names the human project
 * inside it, which settlement applies to and the UI groups runs by, and the
 * project's ignored paths, which private storage never compares or applies.
 */
export const WORKFLOW_RUN_PROJECT_FILE = "context/project.json";
const MAXIMUM_PROJECT_FILE_BYTES = 4 * 1024 * 1024;

export function workflowRunProjectSource(projectRoot: string, ignored: readonly string[] = [], ignorePolicy: ProjectIgnorePolicy | null = null): string {
  const source = `${JSON.stringify({ projectRoot, ignored, ignorePolicy })}\n`;
  if (Buffer.byteLength(source) > MAXIMUM_PROJECT_FILE_BYTES) throw new Error("Workflow project context exceeds its byte bound");
  return source;
}

/** Exact canonical bytes; the root lies inside the binding and holds its cwd. */
export function parseWorkflowRunProjectContext(
  source: string,
  binding: Pick<WorkflowProjectBindingRecord, "canonicalRoot" | "cwdRelative">,
): { projectRoot: string; ignored: string[]; ignorePolicy: ProjectIgnorePolicy | null } {
  let projectRoot: unknown, ignored: unknown, ignorePolicy: unknown;
  try { ({ projectRoot, ignored, ignorePolicy } = JSON.parse(source)); } catch { projectRoot = undefined; }
  const policy = parseProjectIgnorePolicy(ignorePolicy);
  if (typeof projectRoot !== "string" || !Array.isArray(ignored) || ignored.some(value => typeof value !== "string")
    || Buffer.byteLength(source) > MAXIMUM_PROJECT_FILE_BYTES
    || source !== workflowRunProjectSource(projectRoot, ignored, policy)
    || !path.isAbsolute(projectRoot) || path.resolve(projectRoot) !== projectRoot) {
    throw new Error(`Workflow run ${WORKFLOW_RUN_PROJECT_FILE} is not a canonical project and ignore-policy context`);
  }
  const cwd = path.resolve(binding.canonicalRoot, binding.cwdRelative);
  if (!inside(binding.canonicalRoot, projectRoot) || !inside(projectRoot, cwd)) {
    throw new Error(`Workflow run project ${projectRoot} must lie inside ${binding.canonicalRoot} and contain ${cwd}`);
  }
  if (JSON.stringify(canonicalIgnoredPaths(ignored)) !== JSON.stringify(ignored)) {
    throw new Error(`Workflow run ${WORKFLOW_RUN_PROJECT_FILE} ignored paths are not canonical`);
  }
  return { projectRoot, ignored, ignorePolicy: policy };
}

export function parseWorkflowRunProject(
  source: string,
  binding: Pick<WorkflowProjectBindingRecord, "canonicalRoot" | "cwdRelative">,
): string {
  return parseWorkflowRunProjectContext(source, binding).projectRoot;
}

/** Human project identity, not the ancestor subvolume used as storage authority.
 * Admitted runs retain this context independently of the schedule that made them.
 */
export async function readWorkflowRunProjectRoot(runDirectory: string): Promise<string> {
  const reader = WorkflowRunDatabaseReader.open(path.join(runDirectory, "run.sqlite"));
  try {
    const run = reader.readRun();
    const binding = reader.readProjectBinding();
    if (!binding || binding.runId !== run.runId || binding.bindingHash !== run.projectBindingHash
      || path.basename(runDirectory) !== run.runId) throw new Error("Workflow run project binding is missing or changed");
    if (binding.bootstrapFormat !== "pi-workflow-ancestor-source") return binding.canonicalRoot;
    return parseWorkflowRunProject(
      await readBoundedTextFile(path.join(runDirectory, WORKFLOW_RUN_PROJECT_FILE), MAXIMUM_PROJECT_FILE_BYTES), binding);
  } finally { reader.close(); }
}

function inside(root: string, target: string): boolean {
  return target === root || target.startsWith(root === "/" ? "/" : `${root}/`);
}
