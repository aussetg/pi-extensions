#!/usr/bin/env node

try {
  const { workflowScheduleReconcilerMain } = await import("./reconciler.js");
  process.exitCode = await workflowScheduleReconcilerMain(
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
