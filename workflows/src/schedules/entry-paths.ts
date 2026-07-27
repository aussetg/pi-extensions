import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Physical schedule worker entry kept separate from primary-session loading. */
export function workflowScheduleWorkerEntryPath(): string {
  return fileURLToPath(
    new URL("./schedule-worker-entry.js", import.meta.url),
  );
}

/** Physical startup reconciler entry kept separate from primary-session loading. */
export function workflowScheduleReconcileEntryPath(): string {
  return fileURLToPath(
    new URL("./reconcile-entry.js", import.meta.url),
  );
}

export async function assertCanonicalWorkflowScheduleDirectory(
  directory: string,
  label: string,
): Promise<void> {
  const [stat, real] = await Promise.all([
    fs.promises.lstat(directory),
    fs.promises.realpath(directory),
  ]);
  if (!stat.isDirectory()
    || stat.isSymbolicLink()
    || real !== path.resolve(directory)) {
    throw new Error(`${label} is unsafe`);
  }
}
