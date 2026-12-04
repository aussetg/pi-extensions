import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

const { assertEmptyOfflineAuthority, holdOfflinePrivateIdentity, readOfflineWorkflowUnits, withOfflineAdmission } =
  await import(pathToFileURL(path.resolve("scripts/offline-authority.mjs")).href);
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.promises.rm(root, { recursive: true });
});
async function fixture() {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "offline-release-authority-")); roots.push(root);
  const config = { bindingRoot: path.join(root, "bindings"), runRoot: path.join(root, "runs"),
    scheduleRoot: path.join(root, "schedules"), units: [] as string[] };
  for (const dir of [config.bindingRoot, config.runRoot, config.scheduleRoot]) await fs.promises.mkdir(dir, { mode: 0o700 });
  return { root, config };
}
it("admits only empty offline roots and fixed boundary services", async () => {
  const f = await fixture();
  await expect(assertEmptyOfflineAuthority({ ...f.config, units: [
    "pi-workflow-physical-broker.service", "pi-workflow-privileged-launch.service", "unrelated.service",
  ] })).resolves.toBeUndefined();
});
it.each(["bindingRoot", "runRoot", "scheduleRoot"] as const)("refuses opaque retained %s without changing it", async key => {
  const f = await fixture(), file = path.join(f.config[key], "unknown-old-format");
  await fs.promises.writeFile(file, "retained exact bytes");
  await expect(assertEmptyOfflineAuthority(f.config)).rejects.toThrow("retained workflow authority");
  expect(await fs.promises.readFile(file, "utf8")).toBe("retained exact bytes");
});
it.each([
  "pi-workflow-proposal-coordinator-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.service",
  "pi-workflow-coordinator-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.service",
  "pi-workflow-schedule-anything.service", "pi-workflow-schedule-anything.timer", "pi-workflow-privileged-launch@7.service",
])("refuses a loaded owner/schedule %s", async unit => {
  const f = await fixture();
  await expect(assertEmptyOfflineAuthority({ ...f.config, units: [unit] })).rejects.toThrow("loaded workflow owner");
});
it("refuses symlink and writable authority roots instead of repairing them", async () => {
  const f = await fixture();
  await fs.promises.rmdir(f.config.bindingRoot);
  await fs.promises.symlink(f.config.runRoot, f.config.bindingRoot);
  await expect(assertEmptyOfflineAuthority(f.config)).rejects.toThrow();
  await fs.promises.unlink(f.config.bindingRoot);
  await fs.promises.mkdir(f.config.bindingRoot, { mode: 0o700 });
  await fs.promises.chmod(f.config.bindingRoot, 0o777);
  await expect(assertEmptyOfflineAuthority(f.config)).rejects.toThrow();
  expect((await fs.promises.stat(f.config.bindingRoot)).mode & 0o777).toBe(0o777);
});
it("retains the actual private directory lease through the offline update", async () => {
  const f = await fixture(), identity = path.join(f.root, "identity");
  await fs.promises.mkdir(identity, { mode: 0o700 });
  const held = await holdOfflinePrivateIdentity(identity);
  try {
    await expect(holdOfflinePrivateIdentity(identity)).rejects.toThrow();
    // A killed child does not release the open description in the installer.
    const child = spawn("/usr/bin/flock", ["--exclusive", "--nonblock", "3"], {
      stdio: ["ignore", "ignore", "ignore", held.fd],
    });
    const [code] = await once(child, "close");
    expect(code).toBe(0);
    await expect(holdOfflinePrivateIdentity(identity)).rejects.toThrow();
  } finally { await held.close(); }
  const next = await holdOfflinePrivateIdentity(identity);
  await next.close();
});
it("establishes an absent identity lease instead of treating absence as idle authority", async () => {
  const f = await fixture(), identity = path.join(f.root, "fresh-identity");
  const held = await holdOfflinePrivateIdentity(identity);
  const before = await held.stat();
  try {
    expect(before.mode & 0o777).toBe(0o700);
    await expect(holdOfflinePrivateIdentity(identity)).rejects.toThrow();
  } finally { await held.close(); }
  expect((await fs.promises.stat(identity)).ino).toBe(before.ino);
  const next = await holdOfflinePrivateIdentity(identity);
  expect((await next.stat()).ino).toBe(before.ino);
  await next.close();
});

function managers(state: string, user: string, bus = false) {
  const lstat = fs.promises.lstat.bind(fs.promises);
  vi.spyOn(fs.promises, "lstat").mockImplementation((async target => {
    if (target !== "/run/user/1000/bus") return lstat(target);
    if (!bus) throw Object.assign(new Error("No bus"), { code: "ENOENT" });
    return {} as fs.Stats;
  }) as typeof fs.promises.lstat);
  return vi.fn(async (program: string, args: string[]) => ({
    stdout: program === "/usr/bin/setpriv" ? user
      : args[0] === "show" ? `${state}\n` : "unrelated.service loaded inactive dead\n",
  }));
}
it("does not start or contact an inactive, absent user manager", async () => {
  const execute = managers("inactive", "");
  expect(await readOfflineWorkflowUnits(execute)).toEqual(["unrelated.service"]);
  expect(execute).toHaveBeenCalledTimes(2);
});
it.each(["pi-workflow-schedule-demo.timer", "pi-workflow-physical-broker.service"])(
  "refuses user-manager authority %s even with no retained directories", async unit => {
    const execute = managers("active", `${unit} loaded active waiting\n`);
    await expect(readOfflineWorkflowUnits(execute)).rejects.toThrow("loaded user workflow owner");
    expect(execute.mock.calls[2]!.slice(0, 2)).toMatchObject([
      "/usr/bin/setpriv", expect.arrayContaining(["--reuid=1000", "--clear-groups", "--bounding-set=-all", "--user"]),
    ]);
  },
);
it.each(["activating", "deactivating", ""])("refuses uncertain user-manager state %s", async state => {
  await expect(readOfflineWorkflowUnits(managers(state, ""))).rejects.toThrow("transitioning");
});
it("refuses a stale/unreadable user bus instead of inferring absence", async () => {
  const execute = managers("inactive", "", true);
  execute.mockImplementation(async program => {
    if (program === "/usr/bin/setpriv") throw new Error("User manager inspection unavailable");
    return { stdout: "inactive\n" };
  });
  await expect(readOfflineWorkflowUnits(execute)).rejects.toThrow("inspection unavailable");
});
it("shuts admission down again after a partly successful activation", async () => {
  let active = false;
  const stop = vi.fn(async () => { active = false; });
  const failure = new Error("Second activation failed");
  await expect(withOfflineAdmission(async () => { active = true; throw failure; }, stop)).rejects.toBe(failure);
  expect(active).toBe(false);
  expect(stop).toHaveBeenCalledTimes(2);
});
it("retains both activation and shutdown failures", async () => {
  const failure = new Error("Activation failed"), shutdown = new Error("Shutdown failed");
  const stop = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(shutdown);
  try {
    await withOfflineAdmission(async () => { throw failure; }, stop);
    throw new Error("Expected failure");
  } catch (error) {
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([failure, shutdown]);
  }
});
