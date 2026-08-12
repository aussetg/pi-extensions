import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { agentWorkerMain } from "./sdk-worker.js";

// The sealed release has no installed node_modules. Register every provider
// OAuth flow statically so auth never falls back to a relative package import.
registerBunOAuthFlows();

try {
  const exitCode = await agentWorkerMain(process.argv.slice(2));
  process.exitCode = exitCode;
  setImmediate(() => process.exit(exitCode));
} catch (error) {
  const message = error instanceof Error
    ? error.stack ?? error.message
    : String(error);
  process.stderr.write(`${Array.from(message).slice(0, 4_096).join("")}\n`);
  process.exitCode = 1;
  setImmediate(() => process.exit(1));
}
