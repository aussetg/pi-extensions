import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, expect, it } from "vitest";

const binary = process.env.PI_AUTH_PI_BINARY;
if (!binary?.startsWith("/")) throw new Error("Shared-auth interoperability requires the identified standalone Pi binary");
const roots: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null) {
    child.kill("SIGKILL");
    await new Promise<void>(resolve => child.once("close", () => resolve()));
  }
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true });
});
const worker = path.resolve("tests/fixtures/shared-auth-worker.mjs");
async function wait(file: string) {
  const deadline = Date.now() + 12000;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Auth barrier timed out: ${path.basename(file)}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
it.each([
  ["standalone", "different"], ["sdk", "different"],
  ["standalone", "same"], ["sdk", "same"],
  ["standalone", "delete"], ["sdk", "delete"],
  ["standalone", "login"], ["sdk", "login"],
] as const)("serializes %s-first %s transactions with standalone Pi and the bundled SDK", async (first, scenario) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "shared-auth-lab-")); roots.push(root);
  const oauth = { type: "oauth", access: "synthetic-old-access", refresh: "synthetic-old-refresh", expires: 0 };
  await fs.promises.writeFile(path.join(root, "auth.json"), JSON.stringify({
    openai: scenario === "login" ? { type: "api_key", key: "synthetic-old-login" } : oauth,
    anthropic: { type: "api_key", key: "synthetic-other" },
  }), { mode: 0o600 });
  function launch(role: "a" | "b", engine: "standalone" | "sdk", action: "modify" | "delete", provider: string) {
    const agent = path.join(root, `agent-${role}`); fs.mkdirSync(agent, { mode: 0o700 });
    const child = spawn(engine === "standalone" ? binary! : "/usr/bin/node", engine === "standalone" ? [
      "--offline", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates",
      "--no-themes", "--no-context-files", "--no-tools", "-e", worker, "--print", "/unused",
    ] : [worker], {
      cwd: root, env: {
        HOME: root, PATH: "/usr/bin", LANG: "C.UTF-8", PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent,
        PI_AUTH_TEST_ROOT: root, PI_AUTH_TEST_ROLE: role, PI_AUTH_TEST_ACTION: action, PI_AUTH_TEST_PROVIDER: provider,
      }, stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    let output = "";
    child.stdout!.on("data", chunk => { output += chunk; });
    child.stderr!.on("data", chunk => { output += chunk; });
    const closed = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve() : reject(new Error(`${engine} exited ${code}: ${output}`)));
    });
    void closed.catch(() => {});
    return closed;
  }
  const second = first === "sdk" ? "standalone" : "sdk";
  const a = launch("a", first, "modify", "openai");
  const b = launch("b", second, scenario === "delete" ? "delete" : "modify",
    scenario === "different" ? "anthropic" : "openai");
  await Promise.all([wait(path.join(root, "a-ready")), wait(path.join(root, "b-ready"))]);
  fs.writeFileSync(path.join(root, "a-go"), "");
  await wait(path.join(root, "a-entered"));
  expect(fs.statSync(path.join(root, "auth.json.lock")).isDirectory()).toBe(true);
  fs.writeFileSync(path.join(root, "b-go"), "");
  await wait(path.join(root, "b-requested"));
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(fs.existsSync(path.join(root, "b-entered"))).toBe(false);
  expect(fs.existsSync(path.join(root, "b-done"))).toBe(false);
  fs.writeFileSync(path.join(root, "a-release"), "");
  if (scenario !== "delete") {
    await wait(path.join(root, "b-entered"));
    const prior = JSON.parse(fs.readFileSync(path.join(root, "b-prior.json"), "utf8"));
    if (scenario === "same") expect(prior.refresh).toBe("synthetic-a-refresh");
    if (scenario === "login") expect(prior.key).toBe("synthetic-a-login");
    fs.writeFileSync(path.join(root, "b-release"), "");
  }
  await Promise.all([a, b]);
  const data = JSON.parse(fs.readFileSync(path.join(root, "auth.json"), "utf8"));
  if (scenario === "different") {
    expect(data.openai.refresh).toBe("synthetic-a-refresh");
    expect(data.anthropic.key).toBe("synthetic-b-login");
  } else if (scenario === "same") expect(data.openai.refresh).toBe("synthetic-b-refresh");
  else if (scenario === "login") expect(data.openai.key).toBe("synthetic-b-login");
  else expect(data.openai).toBeUndefined();
  expect(fs.existsSync(path.join(root, "auth.json.lock"))).toBe(false);
  expect(fs.statSync(path.join(root, "auth.json")).mode & 0o777).toBe(0o600);
}, 30000);
