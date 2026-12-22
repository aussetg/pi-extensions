import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const directory = path.dirname(fileURLToPath(import.meta.url));
for (const name of fs.readdirSync(directory).sort()) {
  if (!name.endsWith(".mjs")) continue;
  const checked = spawnSync("/usr/bin/node", ["--check", path.join(directory, name)], {
    stdio: "inherit",
  });
  if (checked.error) throw checked.error;
  if (checked.status !== 0) process.exit(checked.status ?? 1);
}
JSON.parse(fs.readFileSync(path.join(directory, "optimizer.json"), "utf8"));
