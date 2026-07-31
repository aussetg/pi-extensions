import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  BtrfsCheckpointLab,
} from "../dist/src/experiments/btrfs-checkpoint-lab.js";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const repositoryRoot = execFileSync(
  "/usr/bin/git",
  ["rev-parse", "--show-toplevel"],
  {
    cwd: packageRoot,
    encoding: "utf8",
    env: {
      HOME: os.homedir(),
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      PATH: "/usr/bin:/bin",
    },
  },
).trim();
const agentDir = path.resolve(
  process.env.PI_CODING_AGENT_DIR
    || path.join(os.homedir(), ".pi", "agent"),
);
const options = {
  root: path.join(
    os.homedir(),
    ".local",
    "state",
    "pi-workflow-btrfs-lab",
  ),
  forbiddenRoots: [
    repositoryRoot,
    path.join(agentDir, "workflow-runs"),
  ],
};

try {
  const [command, ...argv] = process.argv.slice(2);
  if (command === "init" && argv.length === 0) {
    const lab = await BtrfsCheckpointLab.initialize(options);
    print(await lab.inspect());
  } else if (command === "inspect" && argv.length <= 1) {
    const lab = await BtrfsCheckpointLab.open(options);
    print(await lab.inspect(argv[0]));
  } else if (command === "begin" && argv.length <= 1) {
    const lab = await BtrfsCheckpointLab.open(options);
    print(await lab.begin(argv[0] ?? "manual experiment"));
  } else if (command === "resume" && argv.length === 1) {
    const lab = await BtrfsCheckpointLab.open(options);
    print(await lab.resume(argv[0]));
  } else if (command === "fixture" && argv.length === 1) {
    const lab = await BtrfsCheckpointLab.open(options);
    print(await lab.applyFixture(argv[0]));
  } else if (command === "seal" && argv.length === 1) {
    const lab = await BtrfsCheckpointLab.open(options);
    print(await lab.seal(argv[0]));
  } else if (command === "abandon" && argv.length === 1) {
    const lab = await BtrfsCheckpointLab.open(options);
    print(await lab.abandon(argv[0]));
  } else if (command === "cleanup-plan" && argv.length === 1) {
    const lab = await BtrfsCheckpointLab.open(options);
    print(await lab.cleanupPlan(argv[0]));
  } else if (command === "cleanup-empty" && argv.length === 1) {
    const lab = await BtrfsCheckpointLab.open(options);
    print(await lab.cleanupEmpty(argv[0]));
  } else if (command === "unlock-stale" && argv.length === 0) {
    const lab = await BtrfsCheckpointLab.open(options);
    await lab.clearStaleOperationLock();
    print({ status: "unlocked" });
  } else {
    throw new Error(
      "Usage: npm run lab:btrfs -- "
      + "init|inspect [EXPERIMENT]|begin [LABEL]|resume EXPERIMENT|"
      + "fixture EXPERIMENT|seal EXPERIMENT|"
      + "abandon EXPERIMENT|cleanup-plan EXPERIMENT|"
      + "cleanup-empty EXPERIMENT|unlock-stale",
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}
