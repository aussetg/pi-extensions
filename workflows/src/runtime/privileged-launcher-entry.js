#!/usr/bin/env node

try {
  const { workflowPrivilegedLauncherMain } = await import(
    "./privileged-launcher.js"
  );
  process.exitCode = await workflowPrivilegedLauncherMain(
    process.argv.slice(2),
  );
} catch {
  process.stdout.write("error-v1 launch-failed\n");
  process.exitCode = 1;
}
