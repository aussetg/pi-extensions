#!/usr/bin/env node

import path from "node:path";

try {
  const { workflowCoordinatorMain } = await import("./run-coordinator.js");
  const args = process.argv.slice(2);
  const runDirectory = args.length === 2 && args[0] === "--run-dir"
    ? path.resolve(args[1])
    : undefined;
  const catalogRoot = runDirectory ? path.dirname(runDirectory) : undefined;
  const workflowRoot = catalogRoot ? path.dirname(catalogRoot) : undefined;
  let inbox;
  if (
    catalogRoot
    && workflowRoot
    && path.basename(catalogRoot) === "runs"
    && path.basename(workflowRoot) === "workflow"
  ) {
    const { WorkflowScheduleInboxService } = await import("../inbox/service.js");
    inbox = new WorkflowScheduleInboxService({
      root: path.join(workflowRoot, "inbox"),
    });
  }
  process.exitCode = await workflowCoordinatorMain(args, inbox ? { inbox } : { inbox: false });
} catch (error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${Array.from(message).slice(0, 4_096).join("")}\n`);
  process.exitCode = 1;
}
