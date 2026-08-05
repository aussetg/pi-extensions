import path from "node:path";
import { fileURLToPath } from "node:url";

/** Physical worker entry kept separate from the worker implementation for primary-session loading. */
export function agentWorkerEntryPath(): string {
  const releaseRoot = process.env.PI_WORKFLOW_RELEASE_ROOT;
  const releaseHash = process.env.PI_WORKFLOW_RELEASE_HASH;
  if (
    releaseRoot
    && releaseHash
    && /^sha256:[a-f0-9]{64}$/u.test(releaseHash)
    && path.isAbsolute(releaseRoot)
    && path.resolve(releaseRoot) === releaseRoot
    && path.basename(releaseRoot) === releaseHash.slice(7)
  ) {
    return path.join(releaseRoot, "src", "agents", "agent-worker-entry.js");
  }
  return fileURLToPath(new URL("./agent-worker-entry.js", import.meta.url));
}
