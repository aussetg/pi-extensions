import {
  workflowPrivilegedBrokerMain,
  workflowPrivilegedLauncherMain,
} from "./privileged-launcher.js";

try {
  process.exitCode = process.argv.length === 3
    && process.argv[2] === "--broker"
    ? await workflowPrivilegedBrokerMain()
    : await workflowPrivilegedLauncherMain(process.argv.slice(2));
} catch {
  process.stdout.write("error-v1 launch-failed\n");
  process.exitCode = 1;
}
