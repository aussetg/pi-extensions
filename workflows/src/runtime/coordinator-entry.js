#!/usr/bin/env node

// Node 22 strips TypeScript but does not remap TypeScript's emitted `.js`
// specifiers back to source `.ts` files. Keep that local resolution shim here
// so the durable service can execute the same source modules as the extension.
import fs from "node:fs";
import path from "node:path";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {
      const javascriptPath = fileURLToPath(new URL(specifier, context.parentURL));
      const typeScriptPath = `${javascriptPath.slice(0, -3)}.ts`;
      if (!fs.existsSync(javascriptPath) && fs.existsSync(typeScriptPath)) {
        return nextResolve(pathToFileURL(typeScriptPath).href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

try {
  const implementation = fs.existsSync(new URL("./run-coordinator.js", import.meta.url))
    ? "./run-coordinator.js"
    : "./run-coordinator.ts";
  const { workflowCoordinatorMain } = await import(implementation);
  const args = process.argv.slice(2);
  const runDirectory = args.length === 2 && args[0] === "--run-dir"
    ? path.resolve(args[1])
    : undefined;
  const catalogRoot = runDirectory ? path.dirname(runDirectory) : undefined;
  const workflowRoot = catalogRoot ? path.dirname(catalogRoot) : undefined;
  const sealedProposalRuntime =
    globalThis.PI_WORKFLOW_SEALED_PROPOSAL_RUNTIME === true;
  let inbox;
  if (
    !sealedProposalRuntime
    && catalogRoot
    && workflowRoot
    && path.basename(catalogRoot) === "runs"
    && path.basename(workflowRoot) === "workflow"
  ) {
    const inboxImplementation = fs.existsSync(
      new URL("../inbox/service.js", import.meta.url),
    )
      ? "../inbox/service.js"
      : "../inbox/service.ts";
    const { WorkflowScheduleInboxService } = await import(
      inboxImplementation
    );
    inbox = new WorkflowScheduleInboxService({
      root: path.join(workflowRoot, "inbox"),
    });
  }
  process.exitCode = await workflowCoordinatorMain(args, {
    ...(inbox ? { inbox } : { inbox: false }),
  });
} catch (error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${Array.from(message).slice(0, 4_096).join("")}\n`);
  process.exitCode = 1;
}

