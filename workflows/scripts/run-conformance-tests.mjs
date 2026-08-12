import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve("tests/conformance/reference");
const files = await caseFiles(root);

if (files.length === 0) {
  console.log("No conformance tests found; nothing to run.");
  process.exit(0);
}

const child = spawn(process.execPath, ["--test", ...files], {
  stdio: "inherit",
});
child.once("error", error => {
  console.error(error);
  process.exit(1);
});
child.once("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});

async function caseFiles(directory) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }

  const files = [];
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await caseFiles(entryPath));
    else if (entry.isFile() && entry.name.endsWith(".case.mjs")) files.push(entryPath);
  }
  return files.sort();
}
