import { agentWorkerMain } from "./sdk-worker.js";

try {
  process.exitCode = await agentWorkerMain(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error
    ? error.stack ?? error.message
    : String(error);
  process.stderr.write(`${Array.from(message).slice(0, 4_096).join("")}\n`);
  process.exitCode = 1;
}
