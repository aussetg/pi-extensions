#!/usr/bin/env node

try {
  const {
    workflowPrivilegedBrokerMain,
    workflowPrivilegedLauncherMain,
  } = await import(
    "./privileged-launcher.js"
  );
  process.exitCode = process.argv.length === 3
    && process.argv[2] === "--broker"
    ? await workflowPrivilegedBrokerMain()
    : await workflowPrivilegedLauncherMain(process.argv.slice(2));
} catch (error) {
  process.stderr.write(
    `Privileged launcher startup failed: ${
      error instanceof Error ? error.message : String(error)
    }\n`,
  );
  process.stdout.write("error-v1 launch-failed\n");
  process.exitCode = 1;
}
