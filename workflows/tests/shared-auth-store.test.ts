import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { assertSharedAuthStore } from "../src/agents/shared-auth-store.js";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true }); });
async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "shared-auth-store-")); roots.push(root);
  const agent = path.join(root, "agent");
  await fs.promises.mkdir(agent, { mode: 0o700 });
  await fs.promises.writeFile(path.join(agent, "auth.json"), "{}", { mode: 0o600 });
  return { root, agent, file: path.join(agent, "auth.json") };
}
it("admits the existing canonical private file without creating a workflow lock", async () => {
  const f = await fixture();
  await expect(assertSharedAuthStore(f.agent)).resolves.toBeUndefined();
  expect(await fs.promises.readdir(f.agent)).toEqual(["auth.json"]);
});
it.each(["leaf", "ancestor", "hardlink", "mode", "missing"])("refuses %s without repairing credential bytes or permissions", async kind => {
  const f = await fixture();
  let agent = f.agent;
  if (kind === "leaf") {
    const target = path.join(f.root, "auth-target");
    await fs.promises.rename(f.file, target); await fs.promises.symlink(target, f.file);
  } else if (kind === "ancestor") {
    agent = path.join(f.root, "alias"); await fs.promises.symlink(f.agent, agent);
  } else if (kind === "hardlink") await fs.promises.link(f.file, path.join(f.root, "alias-auth"));
  else if (kind === "mode") await fs.promises.chmod(f.file, 0o644);
  else await fs.promises.unlink(f.file);
  await expect(assertSharedAuthStore(agent)).rejects.toThrow();
  if (kind !== "missing") expect(await fs.promises.readFile(f.file, "utf8")).toBe("{}");
  if (kind === "mode") expect((await fs.promises.stat(f.file)).mode & 0o777).toBe(0o644);
  if (kind === "missing") expect(fs.existsSync(f.file)).toBe(false);
});
