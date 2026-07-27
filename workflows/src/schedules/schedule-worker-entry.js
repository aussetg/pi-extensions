#!/usr/bin/env node

// Node 22 strips TypeScript but does not remap TypeScript's emitted `.js`
// specifiers back to source `.ts` files. Keep the durable physical entry able
// to execute both the source tree and the built distribution.
import fs from "node:fs";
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
  const implementation = fs.existsSync(
    new URL("./schedule-worker.js", import.meta.url),
  )
    ? "./schedule-worker.js"
    : "./schedule-worker.ts";
  const { workflowScheduleWorkerMain } = await import(implementation);
  process.exitCode = await workflowScheduleWorkerMain(
    process.argv.slice(2),
  );
} catch (error) {
  const message = error instanceof Error
    ? error.stack ?? error.message
    : String(error);
  process.stderr.write(
    `${Array.from(message).slice(0, 4_096).join("")}\n`,
  );
  process.exitCode = 1;
}
