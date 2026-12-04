import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { BtrfsNativeHelper } from "../src/workspaces/btrfs-native.js";

const authority = {
  format: "pi-workflow-btrfs-physical-authority" as const, readOnly: true,
  filesystemUuid: "11111111-1111-1111-1111-111111111111",
  metadataUuid: "11111111-1111-1111-1111-111111111111",
  subvolumeUuid: "22222222-2222-2222-2222-222222222222",
  parentUuid: "00000000-0000-0000-0000-000000000000",
  receivedUuid: "00000000-0000-0000-0000-000000000000",
};

it.each(["single", "stream", "uncooperative"] as const)("waits for actual helper exit after aborting %s output", async output => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "native-stop-"));
  const program = path.join(root, "helper");
  const at = (name: string) => path.join(root, name);
  await fs.promises.writeFile(program, `#!/usr/bin/node
const fs = require("node:fs");
process.on("SIGTERM", () => {
  fs.writeFileSync(${JSON.stringify(at("term"))}, "received");
  if (${output !== "uncooperative"}) setTimeout(() => { fs.writeFileSync(${JSON.stringify(at("exited"))}, "done"); process.exit(0); }, 200);
});
fs.writeFileSync(${JSON.stringify(at("ready"))}, String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const helper = new BtrfsNativeHelper({ helperPath: program });
  const controller = new AbortController(), reason = new Error("stop requested");
  let settled = false;
  const task = (output === "stream"
    ? helper.inspectImmutableTree({ rootPath: root, expectedRoot: authority, exclude: [], signal: controller.signal })
    : helper.inspect(root, controller.signal))
    .then(value => { settled = true; return value; }, error => { settled = true; return error; });
  try {
    await vi.waitFor(() => expect(fs.existsSync(at("ready"))).toBe(true));
    controller.abort(reason);
    await vi.waitFor(() => expect(fs.existsSync(at("term"))).toBe(true));
    expect(settled).toBe(false);
    expect(await task).toBe(reason);
    expect(fs.existsSync(at("exited"))).toBe(output !== "uncooperative");
    const pid = Number(await fs.promises.readFile(at("ready"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    controller.abort(reason);
    await task;
    await fs.promises.rm(root, { recursive: true, force: true });
  }
});
