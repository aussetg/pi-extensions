import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { command, publishBuild, removeOwnedBuildTree, snapshotBuildInputs, withReleaseLock } from "./release-io.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await withReleaseLock(path.join(root, ".build.flock"), async () => {
  const snapshot = await fs.promises.mkdtemp(path.join(root, ".build-inputs-"));
  try {
    await snapshotBuildInputs(root, snapshot);
    await command("/usr/bin/node", [path.join(snapshot, "scripts/build-runtime.mjs")], {
      cwd: snapshot,
      env: { PATH: "/usr/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", HOME: snapshot, PI_OFFLINE: "1" },
    });
    const complete = path.join(snapshot, "dist");
    const manifest = JSON.parse(await fs.promises.readFile(path.join(complete, "release.json"), "utf8"));
    await publishBuild(root, complete, manifest.releaseHash);
    process.stdout.write(`Workflow release ${manifest.releaseHash}\n`);
  } finally { await removeOwnedBuildTree(snapshot); }
});
